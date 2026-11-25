// Avance semanal: una sola pantalla para que el Lead (y el Manager) actualice de golpe el % de
// avance de todos los entregables que le tocan, y corrija lo que puso esta semana si se equivocó.

import { all, get } from '../db.ts';
import { get as ruta, post, htmlResp, redirigir, conAviso, peticionInvalida, prohibido } from '../http.ts';
import { esManager, veEquipo } from '../auth.ts';
import { html, chip, pct, numInput, parseNumero, type Raw } from '../html.ts';
import { pagina } from '../vistas/layout.ts';
import { avanceSemanalVencido, formatFecha, horaMadrid, hoyMadrid, lunesDe, sumarDias } from '../domain/fechas.ts';
import type { Linea } from '../servicios/proyectos.ts';
import { avanceCorregible, decidirAvance, lineasDeAvance, registrarAvance } from '../servicios/avances.ts';
import { squadsDeProyectos } from './squads.ts';
import { confirmarBajadas, type Bajada } from '../vistas/bajada.ts';

const TONO_ESTADO: Record<string, 'aviso' | 'ok' | 'mal'> = { pendiente: 'aviso', validado: 'ok', rechazado: 'mal' };
const TEXTO_ESTADO: Record<string, string> = { pendiente: 'pendiente de validar', validado: 'validado', rechazado: 'rechazado' };

ruta('/avance', (ctx) => {
  const u = ctx.user!;
  if (!veEquipo(u)) throw prohibido('El avance lo actualizan los Leads y los Managers');
  const hoy = hoyMadrid();
  const lunes = lunesDe(hoy);
  const vencido = avanceSemanalVencido(hoy, horaMadrid());
  const manager = esManager(u);
  const squads = squadsDeProyectos();
  // Avances de Leads pendientes de validar (el último de cada línea): el Manager los decide aquí.
  const pendientes = new Map<number, { id: number; pct: number; autor_id: number }>();
  if (manager) {
    for (const a of all<{ id: number; linea_id: number; pct: number; autor_id: number }>(
      "SELECT id, linea_id, pct, autor_id FROM avances WHERE estado = 'pendiente' AND autor_id <> ? ORDER BY fecha, id",
      u.id,
    )) pendientes.set(a.linea_id, a);
  }
  const ls = lineasDeAvance(u).sort((a, b) => {
    // Primero lo que falta esta semana, luego lo pendiente de validar.
    const prioridad = (l: Linea) => (l.proyecto.avance_semanal && (!l.avance || l.avance.fecha < lunes) ? 0 : pendientes.has(l.id) ? 1 : 2);
    return prioridad(a) - prioridad(b) || a.proyecto.nombre.localeCompare(b.proyecto.nombre) || a.id - b.id;
  });
  const varias = new Map<number, number>();
  for (const l of ls) varias.set(l.proyecto_id, (varias.get(l.proyecto_id) ?? 0) + 1);
  const autores = new Map(all<{ id: number; nombre: string }>('SELECT id, nombre FROM personas').map((p) => [p.id, p.nombre]));
  const ultimos = new Map(
    all<{ linea_id: number; autor_id: number | null }>(
      `SELECT linea_id, autor_id FROM (SELECT linea_id, autor_id, ROW_NUMBER() OVER (PARTITION BY linea_id ORDER BY fecha DESC, id DESC) AS n
       FROM avances WHERE estado <> 'rechazado') WHERE n = 1`,
    ).map((r) => [r.linea_id, r.autor_id]),
  );
  const faltan = ls.filter((l) => l.proyecto.avance_semanal && (!l.avance || l.avance.fecha < lunes)).length;
  const recientes = all<{ fecha: string; pct: number; estado: string; codigo: string; proyecto: string; linea: string; multi: number; nota: string; original: number | null; validador: string | null; motivo: string }>(
    `SELECT a.fecha, a.pct, a.estado, p.codigo, p.nombre AS proyecto, l.nombre AS linea, a.nota, a.pct_original AS original,
       (SELECT nombre FROM personas WHERE id = a.validador_id) AS validador, a.motivo_validacion AS motivo,
       (SELECT COUNT(*) FROM lineas l2 WHERE l2.proyecto_id = p.id) AS multi
     FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id
     WHERE a.autor_id = ? AND a.fecha >= ? ORDER BY a.fecha DESC, a.id DESC LIMIT 30`,
    u.id,
    sumarDias(lunes, -14),
  );

  const filas = ls.map((l) => {
    const propio = avanceCorregible(u.id, l.id, manager);
    const hechoSemana = !!l.avance && l.avance.fecha >= lunes;
    const estadoFila = hechoSemana ? chip('Hecho esta semana', 'ok') : l.proyecto.avance_semanal ? chip(vencido ? 'Fuera de plazo' : 'Falta esta semana', vencido ? 'mal' : 'aviso') : html`<span class="muted peq">Sin avance semanal</span>`;
    const nombre = `${l.proyecto.nombre}${(varias.get(l.proyecto_id) ?? 0) > 1 || l.nombre !== l.proyecto.nombre ? ` · ${l.nombre}` : ''}`;
    return html`<tr>
      <td><a href="/proyectos/${l.proyecto_id}?tab=avance">${nombre}</a><div class="peq muted">${[...(squads.get(l.proyecto_id) ?? []).map((s) => s.nombre), manager ? `Responsable: ${l.proyecto.responsable_avance ?? 'Leads del squad'}` : ''].filter(Boolean).join(' · ')}</div>
        <input type="hidden" name="linea" value="${l.id}"><input type="hidden" name="antes_${l.id}" value="${propio ? numInput(propio.pct, 0) : ''}"></td>
      <td>${l.avance
        ? html`<strong>${pct(l.avance.pct, 0)}</strong> <span class="peq muted">el ${formatFecha(l.avance.fecha)} · ${autores.get(ultimos.get(l.id) ?? 0) ?? '—'}</span>
            <div>${chip(TEXTO_ESTADO[l.avance.estado] ?? l.avance.estado, TONO_ESTADO[l.avance.estado] ?? 'neutro')}</div>`
        : html`<span class="muted">Sin avance</span>`}
        ${pendientes.has(l.id)
          ? html`<input type="hidden" name="pend_${l.id}" value="${pendientes.get(l.id)!.id}">
              <div class="fila acciones-validar"><button class="boton peq" name="accion" value="validar:${l.id}" title="Valida el ${pct(pendientes.get(l.id)!.pct, 0)}; si has escrito otro %, lo corrige y lo valida">✓ Validar</button>
                <button class="boton sec peq" name="accion" value="ajustar:${l.id}" data-ajustar="${l.id}" data-pct="${numInput(pendientes.get(l.id)!.pct, 0)}" title="Pon el % correcto: queda validado y el Lead lo ve como aviso">✎ Ajustar</button></div>`
          : ''}</td>
      <td>${estadoFila}</td>
      <td><input type="text" name="pct_${l.id}" data-antes="${l.avance?.pct ?? ''}" data-nombre="${nombre}" inputmode="decimal" value="${propio ? numInput(propio.pct, 0) : ''}" placeholder="${l.avance ? numInput(l.avance.pct, 0) : '%'}" style="width:72px" aria-label="Nuevo % de ${nombre}">
        ${propio ? html`<div class="peq muted">Tuyo de esta semana: cámbialo para corregirlo</div>` : ''}</td>
      <td><input type="text" name="nota_${l.id}" value="${propio?.nota ?? ''}" placeholder="Nota (opcional)" style="min-width:200px"></td>
    </tr>`;
  });

  const cuerpo = html`
    <h1>Avance semanal</h1>
    <p class="sub">El % de avance real de los entregables ${manager ? '' : 'de tus squads '}que piden avance semanal, todos en una tabla. Plazo: el jueves a las 12:00. ${manager ? 'Como Manager, tu avance queda validado.' : 'Tu avance cuenta desde que lo guardas y queda pendiente de que un Manager lo valide.'}</p>
    <div class="kpis">
      <div class="kpi ${faltan ? (vencido ? 'mal' : 'aviso') : 'ok'}"><div class="kpi-etq">Faltan esta semana</div><div class="kpi-val">${faltan}</div><div class="kpi-nota">${vencido ? 'Fuera de plazo' : 'Antes del jueves a las 12:00'}</div></div>
      ${manager ? html`<div class="kpi ${pendientes.size ? 'aviso' : ''}"><div class="kpi-etq">Pendientes de validar</div><div class="kpi-val">${ls.filter((l) => pendientes.has(l.id)).length}</div><div class="kpi-nota">Avances de los Leads</div></div>` : ''}
      <div class="kpi"><div class="kpi-etq">Entregables</div><div class="kpi-val">${ls.length}</div></div>
    </div>
    ${ls.length
      ? html`<form method="post" action="/avance">
          <div class="fila" style="margin-bottom:10px"><button class="boton">Guardar avances</button>
            ${manager && ls.filter((l) => pendientes.has(l.id)).length > 1 ? html`<button class="boton sec" name="validar_todos" value="1" data-confirmar="¿Validar tal cual todos los avances pendientes de los Leads?">✓ Validar todos los pendientes</button>` : ''}</div>
          <div class="tabla-envoltura"><table>
            <thead><tr><th>Proyecto</th><th>Último avance</th><th>Esta semana</th><th>Nuevo %</th><th>Nota</th></tr></thead>
            <tbody>${filas}</tbody>
          </table></div>
          <div class="fila" style="margin-top:12px"><button class="boton">Guardar avances</button>
            <span class="ayuda">Solo se guardan las filas con un % nuevo. Si te equivocas, cambia aquí el que pusiste esta semana${manager ? '' : ' mientras siga pendiente de validar'}.${manager ? ' Los avances pendientes de un Lead se validan o rechazan con sus botones; para corregir uno, escribe el % y pulsa ✓ Validar.' : ''}</span></div>
        </form>`
      : html`<div class="aviso aviso-ok">No tienes entregables en curso en los que registrar avance.</div>`}

    <h2>Tus avances de las últimas semanas</h2>
    ${recientes.length
      ? html`<div class="tabla-envoltura"><table><thead><tr><th>Fecha</th><th>Proyecto</th><th class="n">Avance</th><th>Estado</th><th>Nota</th></tr></thead>
          <tbody>${recientes.map((r) => html`<tr class="${r.estado === 'rechazado' ? 'muted' : ''}"><td>${formatFecha(r.fecha)}</td><td>${r.proyecto}${r.multi > 1 ? ` · ${r.linea}` : ''}</td>
            <td class="n">${r.original !== null ? html`<s class="muted">${pct(r.original, 0)}</s> ` : ''}${pct(r.pct, 0)}</td>
            <td>${r.original !== null ? html`${chip('ajustado por el Manager', 'info')}<div class="peq muted">${r.validador ?? ''}${r.motivo ? `: ${r.motivo}` : ''}</div>` : chip(TEXTO_ESTADO[r.estado] ?? r.estado, TONO_ESTADO[r.estado] ?? 'neutro')}</td><td class="peq">${r.nota}</td></tr>`)}</tbody></table></div>`
      : html`<p class="muted">Aún no has registrado avances.</p>`}`;
  return htmlResp(pagina(ctx, 'Avance semanal', cuerpo, { activo: 'avance', ancho: true }));
});

post('/avance', (ctx) => {
  const u = ctx.user!;
  if (!veEquipo(u)) throw prohibido();
  const permitidas = new Map(lineasDeAvance(u).map((l) => [l.id, l]));
  const manager = esManager(u);
  const validarTodos = manager && ctx.form.get('validar_todos') === '1';
  // Botón de una fila: «validar:<línea>» o «ajustar:<línea>».
  const [accionFila, lineaAccion] = (ctx.form.get('accion') ?? '').split(':');
  // Bajar un % ya guardado pide confirmación.
  const bajadas: Bajada[] = [];
  for (const id of ctx.form.getAll('linea').map(Number)) {
    const l = permitidas.get(id);
    const texto = (ctx.form.get(`pct_${id}`) ?? '').trim().replace('%', '');
    if (!l || !l.avance || !texto || texto === (ctx.form.get(`antes_${id}`) ?? '').trim()) continue;
    const v = parseNumero(texto);
    if (v !== null && v < l.avance.pct) bajadas.push({ nombre: `${l.proyecto.nombre}${l.nombre !== l.proyecto.nombre ? ` · ${l.nombre}` : ''}`, antes: l.avance.pct, despues: v });
  }
  const confirmar = confirmarBajadas(ctx, bajadas);
  if (confirmar) return confirmar;
  let nuevos = 0;
  let corregidos = 0;
  const decididos = { validados: 0, corregidos: 0 };
  const errores: string[] = [];
  for (const id of ctx.form.getAll('linea').map(Number)) {
    const texto = (ctx.form.get(`pct_${id}`) ?? '').trim().replace('%', '');
    const nota = (ctx.form.get(`nota_${id}`) ?? '').trim();
    // El Manager decide sobre el avance pendiente de un Lead en esa línea.
    const pendId = manager ? Number(ctx.form.get(`pend_${id}`)) : 0;
    if (pendId) {
      const l = permitidas.get(id);
      const pend = get<{ id: number; pct: number }>("SELECT id, pct FROM avances WHERE id = ? AND linea_id = ? AND estado = 'pendiente'", pendId, id);
      if (!l || !pend) continue; // ya decidido por otro
      const v = texto ? parseNumero(texto) : null;
      const decision = Number(lineaAccion) === id ? accionFila : null;
      try {
        if (decision === 'ajustar' && (v === null || v === pend.pct)) {
          throw new Error('para ajustarlo, indica el % correcto');
        } else if (v !== null && v !== pend.pct) {
          // Ajuste (con ✎ Ajustar, ✓ Validar o Guardar): queda validado con el % del Manager y el Lead
          // lo ve como aviso, sin tener que hacer nada.
          decidirAvance(u, pend.id, 'corregir', { pct: v, motivo: nota });
          decididos.corregidos++;
        } else if (decision === 'validar' || validarTodos) {
          decidirAvance(u, pend.id, 'validar', { motivo: nota });
          decididos.validados++;
        }
      } catch (e) {
        errores.push(`${l.proyecto.nombre}: ${(e as Error).message}`);
      }
      continue;
    }
    if (!texto || texto === (ctx.form.get(`antes_${id}`) ?? '').trim()) continue; // sin cambios
    const l = permitidas.get(id);
    if (!l) throw prohibido('No puedes actualizar el avance de esa línea');
    const v = parseNumero(texto);
    if (v === null || v < 0 || v > 100) {
      errores.push(`${l.proyecto.nombre}: el avance debe estar entre 0 y 100`);
      continue;
    }
    const r = registrarAvance(u, { id: l.id, nombre: l.nombre, proyecto_id: l.proyecto_id }, v, nota || 'Avance semanal');
    if (r.corregido) corregidos++;
    else nuevos++;
  }
  const hechos = nuevos + corregidos + decididos.validados + decididos.corregidos;
  if (!hechos && errores.length) throw peticionInvalida(errores.join(' · '));
  const n = (x: number, uno: string, varios: string) => (x ? `${x} ${x === 1 ? uno : varios}` : '');
  const partes = [
    n(nuevos, 'avance guardado', 'avances guardados'),
    n(corregidos, 'corregido', 'corregidos'),
    n(decididos.validados, 'validado', 'validados'),
    n(decididos.corregidos, 'ajustado y validado', 'ajustados y validados'),
  ].filter(Boolean);
  const texto = partes.length ? partes.join(' y ') : 'No había cambios que guardar';
  return redirigir(conAviso('/avance', errores.length ? 'aviso' : 'ok', errores.length ? `${texto}. Revisa: ${errores.join(' · ')}` : texto));
});

export type { Raw };
