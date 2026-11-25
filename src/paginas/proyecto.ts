// Detalle del proyecto en cuatro pestañas: Resumen (seguimiento: Planned, consumido, % done y,
// para los Managers, desvío, Actual, ETC y Remaining), Presupuesto, Horas (consumo, registros y ajustes)
// y Avance (% de avance y desvíos). Equipo e Historial, con un enlace al final.

import { all } from '../db.ts';
import { get as ruta, htmlResp, descarga, noEncontrado, prohibido, type Ctx } from '../http.ts';
import { exigirProyecto, puede, puedeAvance, veEquipo, veProyecto } from '../auth.ts';
import { squadsDeProyectos } from './squads.ts';
import { html, md, pct, horas, chip, fecha, opciones, numInput, raw, type Raw } from '../html.ts';
import { pagina, tabs, barra } from '../vistas/layout.ts';
import { esFechaValida, hoyMadrid } from '../domain/fechas.ts';
import { mdDesdeMh } from '../domain/horas.ts';
import { rejillaEstimacion } from '../vistas/estimacion.ts';
import { aCsv } from '../csv.ts';
import { cargarLineas, cargarProyecto, textoEstado, textoModalidad, versionesEsfuerzo, type Linea, type Proyecto } from '../servicios/proyectos.ts';
import { catalogo, nombres } from '../servicios/catalogos.ts';
import './proyecto-acciones.ts';

export function cargarDetalle(ctx: Ctx) {
  const id = Number(ctx.params.id);
  const p = cargarProyecto(id);
  if (!p) throw noEncontrado('Proyecto no encontrado');
  exigirProyecto(ctx.user!, id);
  const lineas = cargarLineas({ proyectos: 'todos', proyectoId: id, incluirInactivas: true });
  return { p, lineas };
}

const TIPOS_VERSION: Record<string, string> = { inicial: 'Inicial', ampliacion: 'Ampliación comercial', reestimacion: 'Reestimación técnica' };
export const TIPOS_AJUSTE: Record<string, string> = {
  correccion: 'Corrección',
  traslado: 'Traslado',
  reparto: 'Reparto',
  sin_registro: 'Horas sin registro detallado',
  saldo_inicial: 'Saldo inicial',
};

function kpi(etq: string, val: Raw | string, nota: Raw | string = '', tono = ''): Raw {
  return html`<div class="kpi ${tono}"><div class="kpi-etq">${etq}</div><div class="kpi-val">${val}</div>${nota ? html`<div class="kpi-nota">${nota}</div>` : ''}</div>`;
}

// Seguimiento de una línea con un solo lenguaje. Todos ven Planned, consumido, % consumido y % done; los
// Managers, además, el desvío, Actual = consumido + desvío, ETC y Remaining (lo que se presenta al cliente).
function tarjetaLinea(l: Linea, varias: boolean, gestion: boolean): Raw {
  const v = l.vigente;
  const g = l.seg;
  const d = l.desvio;
  const cuadra = d.diferenciaMd !== null && d.diferenciaMd > -0.05 && d.diferenciaMd < 0.05;
  return html`<div class="tarjeta">
    <div class="entre"><h3 style="margin:0">${varias ? l.nombre : 'Seguimiento'} ${chip(textoModalidad(l.modalidad), 'info')} ${l.activo ? '' : chip('Inactiva', 'neutro')}</h3>
      <span class="muted peq">H = ${md(l.proyecto.horas_por_md)} h/MD · versión ${v?.numero ?? '—'} del presupuesto</span></div>
    <div class="kpis">
      ${kpi('Planned', html`${md(g.plannedMd)} MD`, 'MD contratados')}
      ${kpi('Consumido', html`${md(g.everhourMd)} MD`, html`${pct(g.consumoPct, 0)} consumido${barra(g.consumoPct)}`, g.consumoPct !== null && g.consumoPct > 100 ? 'mal' : '')}
      ${l.modalidad === 'entregable' ? kpi('% done', pct(g.avancePct, 0), l.avance ? html`a ${fecha(l.avance.fecha)}${l.avance.estado === 'pendiente' ? html` · ${chip('pendiente de validar', 'aviso')}` : ''}` : 'Sin actualizar') : ''}
      ${gestion
        ? html`${kpi('Desvío', html`${d.desvioMd > 0 ? '+' : ''}${md(d.desvioMd)} MD`, 'Aprobado por el Manager', d.desvioMd < 0 ? 'mal' : '')}
            ${kpi('Actual', html`${md(d.actualMd)} MD`, 'Consumido + desvío')}
            ${l.modalidad === 'entregable' ? kpi('ETC', html`${md(d.etcMd)} MD`, l.avanceValidado ? html`Planned × (1 − ${pct(l.avanceValidado.pct, 0)} validado)` : 'Falta un avance validado') : ''}
            ${kpi('Remaining', html`${md(d.remainingMd)} MD`, d.diferenciaMd === null ? 'Planned − Actual' : cuadra ? 'Cuadra con el ETC' : html`${d.diferenciaMd > 0 ? '+' : ''}${md(d.diferenciaMd)} MD respecto al ETC`, d.diferenciaMd === null || cuadra ? '' : 'aviso')}`
        : ''}
    </div>
    ${g.avisos.length ? html`<ul class="avisos">${g.avisos.map((a) => html`<li>${a}</li>`)}</ul>` : ''}
  </div>`;
}

function ficha(p: Proyecto): Raw {
  const dato = (k: string, v: unknown) => html`<div><div class="kpi-etq">${k}</div><div>${v === '' || v === null ? raw('<span class="vacio">Pendiente</span>') : v}</div></div>`;
  return html`<div class="tarjeta"><div class="campos" style="margin:0">
    ${dato('Código', p.codigo)}${dato('Cliente', p.cliente)}${dato('Responsable', p.responsable)}
    ${p.avance_semanal ? dato('Responsable del avance', p.responsable_avance ?? html`<span class="muted">Los Leads de sus squads</span>`) : ''}
    ${dato('Inicio', fecha(p.inicio))}${dato('Fin', fecha(p.fin))}${dato('Equivalencia', `${numInput(p.horas_por_md)} h por MD`)}
    ${p.descripcion ? html`<div class="campo-ancho"><div class="kpi-etq">Descripción</div><div>${p.descripcion}</div></div>` : ''}
  </div></div>`;
}

type Agregado = { fase_id: number | null; perfil_id: number | null; mh: number };

// Consumo agregado por fase y perfil (imputaciones + ajustes) frente a la estimación interna vigente.
function matrizFasePerfil(lineas: Linea[], nom: Map<number, string>): Raw {
  const ids = lineas.map((l) => l.id);
  const marcas = ids.map(() => '?').join(',');
  const consumo = [
    ...all<Agregado>(`SELECT fase_id, perfil_id, SUM(mh) AS mh FROM imputaciones WHERE linea_id IN (${marcas}) GROUP BY 1, 2`, ...ids),
    ...all<Agregado>(`SELECT fase_id, perfil_id, SUM(mh) AS mh FROM ajustes WHERE linea_id IN (${marcas}) GROUP BY 1, 2`, ...ids),
  ];
  const vigentes = lineas.map((l) => l.vigente?.id).filter((x): x is number => !!x);
  const estim = vigentes.length
    ? all<Agregado>(`SELECT fase_id, perfil_id, SUM(mh) AS mh FROM estimacion_detalle WHERE version_id IN (${vigentes.map(() => '?').join(',')}) GROUP BY 1, 2`, ...vigentes)
    : [];
  const H = lineas[0].proyecto.horas_por_md;
  const clave = (a: Agregado) => `${a.fase_id ?? 0}|${a.perfil_id ?? 0}`;
  const mapa = new Map<string, { fase_id: number | null; perfil_id: number | null; est: number; con: number }>();
  for (const [lista, campo] of [[estim, 'est'], [consumo, 'con']] as const) {
    for (const a of lista) {
      const k = clave(a);
      if (!mapa.has(k)) mapa.set(k, { fase_id: a.fase_id, perfil_id: a.perfil_id, est: 0, con: 0 });
      mapa.get(k)![campo] += a.mh;
    }
  }
  const totalInterno = lineas.reduce((s, l) => s + (l.vigente?.estimacion_interna_md ?? 0), 0);
  const asignado = estim.reduce((s, e) => s + e.mh, 0);
  const filas = [...mapa.values()].sort(
    (a, b) => (a.fase_id ?? 1e9) - (b.fase_id ?? 1e9) || (a.perfil_id ?? 1e9) - (b.perfil_id ?? 1e9),
  );
  const totCon = filas.reduce((s, f) => s + f.con, 0);
  return html`<div class="tabla-envoltura"><table>
    <thead><tr><th>Fase</th><th>Perfil</th><th class="n">Estimación MD</th><th class="n">Estimación h</th><th class="n">Consumo MD</th><th class="n">Consumo h</th><th class="n">Diferencia MD</th><th class="n">% consumido</th></tr></thead>
    <tbody>${filas.map((f) => {
      const est = mdDesdeMh(f.est, H);
      const con = mdDesdeMh(f.con, H);
      return html`<tr><td>${f.fase_id ? nom.get(f.fase_id) : html`<span class="muted">Sin clasificar</span>`}</td>
        <td>${f.perfil_id ? nom.get(f.perfil_id) : html`<span class="muted">Sin clasificar</span>`}</td>
        <td class="n">${f.est ? md(est) : ''}</td><td class="n peq muted">${f.est ? horas(f.est) : ''}</td><td class="n">${md(con)}</td><td class="n peq muted">${horas(f.con)}</td>
        <td class="n">${f.est ? chip(md(con - est).toString(), con > est ? 'aviso' : 'ok') : ''}</td>
        <td class="n">${f.est ? html`${pct((con / est) * 100, 0)}${barra((con / est) * 100)}` : ''}</td></tr>`;
    })}
    ${totalInterno ? html`<tr><td colspan="2" class="muted">Pendiente de asignación en la estimación</td><td class="n">${md(totalInterno - mdDesdeMh(asignado, H))}</td><td colspan="5"></td></tr>` : ''}
    </tbody>
    <tfoot><tr><td colspan="2">Total</td><td class="n">${md(totalInterno || null)}</td><td class="n peq">${totalInterno ? horas(Math.round(totalInterno * H * 1000)) : ''}</td><td class="n">${md(mdDesdeMh(totCon, H))}</td><td class="n peq">${horas(totCon)}</td><td colspan="2"></td></tr></tfoot>
  </table></div>`;
}

ruta('/proyectos/:id', (ctx) => {
  const u = ctx.user!;
  const { p, lineas } = cargarDetalle(ctx);
  const gestion = puede(u, 'gestion');
  // Pestañas antiguas (consumo, registros, ajustes) llevan a Horas.
  const pedida = ctx.query.get('tab') ?? 'resumen';
  const tab = ['consumo', 'registros', 'ajustes'].includes(pedida) ? 'horas' : pedida;
  const varias = lineas.length > 1;
  const nom = nombres();
  const base = `/proyectos/${p.id}`;
  const pestañas: [string, string, boolean][] = [
    [`${base}`, 'Resumen', tab === 'resumen'],
    [`${base}?tab=presupuesto`, 'Presupuesto', tab === 'presupuesto'],
    [`${base}?tab=horas`, 'Horas', tab === 'horas'],
    [`${base}?tab=avance`, 'Avance', tab === 'avance'],
  ];
  // Equipo e Historial, solo para gestores, en un enlace discreto al final de la página.
  if (gestion && (tab === 'equipo' || tab === 'historial')) pestañas.push([`${base}?tab=${tab}`, tab === 'equipo' ? 'Equipo' : 'Historial', true]);

  let contenido: Raw;
  if (tab === 'presupuesto') contenido = tabPresupuesto(ctx, p, lineas, nom);
  else if (tab === 'horas') contenido = tabHoras(ctx, p, lineas, nom, pedida);
  else if (tab === 'avance') contenido = tabAvance(ctx, p, lineas);
  else if (tab === 'equipo' && gestion) contenido = tabEquipo(ctx, p);
  else if (tab === 'historial' && gestion) contenido = tabHistorial(ctx, p);
  else {
    contenido = html`${ficha(p)}${lineas.map((l) => tarjetaLinea(l, varias, gestion))}`;
  }

  const cuerpo = html`
    <p class="muted peq"><a href="/proyectos">Proyectos</a> ›</p>
    <div class="entre">
      <div><h1>${p.nombre}</h1>
        <p class="sub">${chip(textoEstado(p.estado), p.estado === 'en_curso' ? 'info' : 'neutro')} ${p.cliente ? `· ${p.cliente}` : ''} ${p.transversal ? '· Trabajo transversal' : ''}
          ${(squadsDeProyectos().get(p.id) ?? []).map((s) => html` ${chip(s.nombre, 'neutro')}`)}
          ${p.avance_semanal ? html` ${chip('Avance semanal', 'info', 'El % de avance se actualiza cada semana antes del jueves a las 12:00')}` : ''}</p></div>
      <div class="acciones">
        ${gestion ? html`<a class="boton sec" href="${base}/editar">Editar ficha y líneas</a>` : ''}
      </div>
    </div>
    ${tabs(pestañas)}
    ${contenido}
    ${gestion ? html`<p class="peq muted" style="margin-top:24px"><a href="${base}?tab=equipo">Equipo y asignaciones</a> · <a href="${base}?tab=historial">Historial de cambios</a></p>` : ''}`;
  return htmlResp(pagina(ctx, p.nombre, cuerpo, { activo: 'proyectos', ancho: true }));
});

function selectLinea(lineas: Linea[], nombre = 'linea_id'): Raw {
  return html`<select name="${nombre}" required>${opciones(lineas.filter((l) => l.activo).map((l) => ({ valor: l.id, texto: l.nombre })), lineas.length === 1 ? lineas[0].id : null, lineas.length > 1 ? 'Elige línea…' : undefined)}</select>`;
}

function tabPresupuesto(ctx: Ctx, p: Proyecto, lineas: Linea[], nom: Map<number, string>): Raw {
  const u = ctx.user!;
  const gestion = puede(u, 'gestion');
  const versiones = versionesEsfuerzo(lineas.map((l) => l.id));
  return html`${lineas.map((l) => {
    const vs = versiones.filter((v) => v.linea_id === l.id);
    const det = l.vigente
      ? new Map(all<{ fase_id: number; perfil_id: number; mh: number }>('SELECT fase_id, perfil_id, mh FROM estimacion_detalle WHERE version_id = ?', l.vigente.id).map((d) => [`${d.fase_id}|${d.perfil_id}`, d.mh]))
      : new Map<string, number>();
    const H = p.horas_por_md;
    return html`<div class="tarjeta">
      <h3>${lineas.length > 1 ? `${l.nombre} · ` : ''}Versiones del presupuesto de esfuerzo</h3>
      <div class="tabla-envoltura"><table>
        <thead><tr><th>Nº</th><th>Tipo</th><th>Fecha</th><th>Autor</th><th>Motivo</th><th class="n">MD contratados</th><th class="n">Estimación interna MD</th></tr></thead>
        <tbody>${vs.length ? vs.map((v) => html`<tr><td>${v.numero}${v.id === l.vigente?.id ? html` ${chip('Vigente', 'ok')}` : ''}</td><td>${TIPOS_VERSION[v.tipo]}</td><td>${fecha(v.fecha)}</td><td>${v.autor ?? ''}</td><td>${v.motivo}</td><td class="n">${md(v.md_contratados)}</td><td class="n">${md(v.estimacion_interna_md)}</td></tr>`) : html`<tr><td colspan="7" class="muted">Sin presupuesto todavía.</td></tr>`}</tbody>
      </table></div>
      ${gestion && l.activo
        ? html`<details><summary>${vs.length ? 'Nueva versión (ampliación o reestimación)' : 'Crear presupuesto inicial'}</summary>
            <form method="post" action="/proyectos/${p.id}/versiones" class="campos">
              <input type="hidden" name="linea_id" value="${l.id}">
              ${vs.length ? html`<div><label>Tipo</label><select name="tipo">${opciones([{ valor: 'ampliacion', texto: 'Ampliación (cambia los MD contratados)' }, { valor: 'reestimacion', texto: 'Reestimación técnica (no cambia los MD contratados)' }], 'reestimacion')}</select></div>` : html`<input type="hidden" name="tipo" value="inicial">`}
              <div><label>MD contratados</label><input type="text" name="md_contratados" value="${numInput(l.vigente?.md_contratados)}" inputmode="decimal"></div>
              <div><label>Estimación interna (MD)</label><input type="text" name="estimacion_interna_md" value="${numInput(l.vigente?.estimacion_interna_md)}" inputmode="decimal" placeholder="Suma del desglose">
                <div class="ayuda">Vacía: la suma del desglose de abajo.</div></div>
              <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
              <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required></div>
              <div class="campo-ancho"><label>Estimación por fase y perfil (MD)</label>${rejillaEstimacion(H, { det, personaId: u.id, volver: `/proyectos/${p.id}?tab=presupuesto` })}
                <div class="ayuda">Cuántos MD de cada perfil (FE, BE, PO, QA…) hacen falta en cada fase. ${vs.length ? 'Parte del desglose de la versión vigente: cámbialo si cambia el reparto.' : 'Opcional: también se puede rellenar después.'}</div></div>
              <div><button class="boton">Guardar versión</button></div>
            </form>
            <p class="ayuda">Una reestimación técnica conserva los MD contratados de la versión anterior aunque cambies el campo.</p>
          </details>`
        : ''}

      ${l.vigente
        ? html`<h3>Desglose de la estimación interna (versión ${l.vigente.numero}) en MD</h3>
          <form method="post" action="/proyectos/${p.id}/desglose">
            <input type="hidden" name="version_id" value="${l.vigente.id}">
            ${rejillaEstimacion(H, { det, editable: gestion, pie: ` de ${md(l.vigente.estimacion_interna_md)}`, personaId: u.id, volver: `/proyectos/${p.id}?tab=presupuesto` })}
            ${gestion ? html`<div class="acciones"><button class="boton sec">Guardar desglose</button><span class="muted peq">Lo no repartido figura como pendiente de asignación; repartir no aumenta el total.</span></div>` : ''}
          </form>`
        : ''}

    </div>`;
  })}`;
}

// Horas: consumo de la línea (horas imputadas y ajustes), por fase y perfil frente a la estimación, y en secciones
// plegables el detalle por persona y los registros (Leads y Managers), los ajustes (Managers) y la
// distribución por actividad y meses.
function tabHoras(ctx: Ctx, p: Proyecto, lineas: Linea[], nom: Map<number, string>, pedida: string): Raw {
  const gestion = puede(ctx.user, 'gestion');
  const lead = veEquipo(ctx.user);
  const conFiltros = ['persona', 'linea', 'fase', 'desde', 'hasta'].some((k) => ctx.query.get(k));
  const seccion = (titulo: string, abierta: boolean, cuerpo: Raw) =>
    html`<details class="tarjeta seccion-horas" ${abierta ? raw('open') : ''}><summary><strong>${titulo}</strong></summary>${cuerpo}</details>`;
  return html`${tabConsumo(ctx, p, lineas, nom)}
    ${lead ? seccion('Registros', pedida === 'registros' || conFiltros, tabRegistros(ctx, p, lineas, nom)) : ''}
    ${gestion ? seccion('Ajustes, traslados y repartos', pedida === 'ajustes', tabAjustes(ctx, p, lineas, nom)) : ''}`;
}

function tabConsumo(ctx: Ctx, p: Proyecto, lineas: Linea[], nom: Map<number, string>): Raw {
  const u = ctx.user!;
  const gestion = puede(u, 'gestion');
  const ids = lineas.map((l) => l.id);
  const marcas = ids.map(() => '?').join(',');
  const H = p.horas_por_md;
  const porActividad = all<{ actividad_id: number | null; mh: number }>(
    `SELECT actividad_id, SUM(mh) AS mh FROM imputaciones WHERE linea_id IN (${marcas}) GROUP BY 1 ORDER BY 2 DESC`,
    ...ids,
  );
  const totAct = porActividad.reduce((s, a) => s + a.mh, 0);
  const porMes = all<{ mes: string; imp: number; aj: number }>(
    `SELECT mes, SUM(imp) AS imp, SUM(aj) AS aj FROM (
       SELECT substr(fecha, 1, 7) AS mes, mh AS imp, 0 AS aj FROM imputaciones WHERE linea_id IN (${marcas})
       UNION ALL SELECT substr(fecha, 1, 7), 0, mh FROM ajustes WHERE linea_id IN (${marcas})
     ) GROUP BY mes ORDER BY mes`,
    ...ids,
    ...ids,
  );
  let acumulado = 0;
  const porPersona = gestion
    ? all<{ persona_id: number; nombre: string; mh: number }>(
        `SELECT i.persona_id, p.nombre, SUM(i.mh) AS mh FROM imputaciones i
         JOIN personas p ON p.id = i.persona_id
         WHERE i.linea_id IN (${marcas}) GROUP BY 1 ORDER BY mh DESC`,
        ...ids,
      )
    : [];
  return html`
    <div class="tarjeta"><h3>Consumido: horas imputadas y ajustes</h3>
      <div class="tabla-envoltura"><table>
        <thead><tr><th>Línea</th><th class="n">Horas imputadas</th><th class="n">Ajustes</th><th class="n">Consumido (h)</th><th class="n">Consumido MD</th></tr></thead>
        <tbody>${lineas.map((l) => html`<tr><td>${l.nombre}</td><td class="n">${horas(l.imputadoMh)}</td><td class="n">${l.ajustesMh ? (l.ajustesMh > 0 ? '+' : '') + horas(l.ajustesMh) : '0'}</td><td class="n">${horas(l.seg.everhourMh)}</td><td class="n">${md(l.seg.everhourMd)}</td></tr>`)}</tbody>
        ${lineas.length > 1 ? html`<tfoot><tr><td>Total</td><td class="n">${horas(lineas.reduce((s, l) => s + l.imputadoMh, 0))}</td><td class="n">${horas(lineas.reduce((s, l) => s + l.ajustesMh, 0))}</td><td class="n">${horas(lineas.reduce((s, l) => s + l.seg.everhourMh, 0))}</td><td class="n">${md(lineas.reduce((s, l) => s + l.seg.everhourMd, 0))}</td></tr></tfoot>` : ''}
      </table></div></div>

    <div class="tarjeta"><h3>Consumo por fase y perfil frente a la estimación</h3>
      ${matrizFasePerfil(lineas, nom)}
      <p class="muted peq">Las horas sin fase o sin perfil (por ejemplo, saldos históricos sin desglose) se muestran como no clasificadas: no se inventa el detalle.</p></div>

    <details class="tarjeta seccion-horas"><summary><strong>Por actividad y por mes</strong></summary><div class="rejilla">
      <div><h3>Por actividad</h3><table>
        <thead><tr><th>Actividad</th><th class="n">Horas</th><th class="n">%</th></tr></thead>
        <tbody>${porActividad.map((a) => html`<tr><td>${a.actividad_id ? nom.get(a.actividad_id) : 'Sin actividad'}</td><td class="n">${horas(a.mh)}</td><td class="n">${pct((a.mh / totAct) * 100, 0)}</td></tr>`)}</tbody></table></div>
      <div><h3>Evolución mensual</h3><table>
        <thead><tr><th>Mes</th><th class="n">Imputado (h)</th><th class="n">Ajustes (h)</th><th class="n">Acumulado h</th><th class="n">Acumulado MD</th></tr></thead>
        <tbody>${porMes.map((m) => {
          acumulado += m.imp + m.aj;
          return html`<tr><td>${m.mes}</td><td class="n">${horas(m.imp)}</td><td class="n">${m.aj ? horas(m.aj) : ''}</td><td class="n">${horas(acumulado)}</td><td class="n">${md(mdDesdeMh(acumulado, H))}</td></tr>`;
        })}</tbody></table></div>
    </div></details>

    ${gestion
      ? html`<details class="tarjeta seccion-horas"><summary><strong>Por persona</strong></summary><div class="tabla-envoltura"><table>
          <thead><tr><th>Persona</th><th class="n">Horas</th><th class="n">MD</th><th></th></tr></thead>
          <tbody>${porPersona.map((r) => {
            return html`<tr><td>${r.nombre}</td><td class="n">${horas(r.mh)}</td><td class="n">${md(mdDesdeMh(r.mh, H))}</td>
              <td><a href="/proyectos/${p.id}?tab=horas&persona=${r.persona_id}">Registros</a></td></tr>`;
          })}</tbody></table></div></details>`
      : html`<p class="muted">Como colaborador ves el consumo agregado del proyecto; el detalle por persona lo ven los gestores.</p>`}`;
}

function filtrosRegistros(ctx: Ctx) {
  const q = ctx.query;
  return {
    persona: Number(q.get('persona')) || null,
    linea: Number(q.get('linea')) || null,
    fase: Number(q.get('fase')) || null,
    desde: esFechaValida(q.get('desde') ?? '') ? q.get('desde')! : '',
    hasta: esFechaValida(q.get('hasta') ?? '') ? q.get('hasta')! : '',
  };
}

function consultaRegistros(lineas: Linea[], f: ReturnType<typeof filtrosRegistros>) {
  const cond = [`i.linea_id IN (${lineas.map(() => '?').join(',')})`];
  const params: (number | string)[] = lineas.map((l) => l.id);
  if (f.persona) (cond.push('i.persona_id = ?'), params.push(f.persona));
  if (f.linea) (cond.push('i.linea_id = ?'), params.push(f.linea));
  if (f.fase) (cond.push('i.fase_id = ?'), params.push(f.fase));
  if (f.desde) (cond.push('i.fecha >= ?'), params.push(f.desde));
  if (f.hasta) (cond.push('i.fecha <= ?'), params.push(f.hasta));
  return all<{ id: number; fecha: string; persona: string; linea: string; fase_id: number | null; actividad_id: number | null; perfil_id: number | null; mh: number; nota: string }>(
    `SELECT i.id, i.fecha, p.nombre AS persona, l.nombre AS linea, i.fase_id, i.actividad_id, i.perfil_id, i.mh, i.nota
     FROM imputaciones i JOIN personas p ON p.id = i.persona_id JOIN lineas l ON l.id = i.linea_id
     WHERE ${cond.join(' AND ')} ORDER BY i.fecha DESC, p.nombre`,
    ...params,
  );
}

function tabRegistros(ctx: Ctx, p: Proyecto, lineas: Linea[], nom: Map<number, string>): Raw {
  const f = filtrosRegistros(ctx);
  const filas = consultaRegistros(lineas, f);
  const personas = all<{ id: number; nombre: string }>(
    `SELECT DISTINCT p.id, p.nombre FROM imputaciones i JOIN personas p ON p.id = i.persona_id WHERE i.linea_id IN (${lineas.map(() => '?').join(',')}) ORDER BY p.nombre`,
    ...lineas.map((l) => l.id),
  );
  const total = filas.reduce((s, r) => s + r.mh, 0);
  const qs = new URLSearchParams(ctx.query);
  qs.delete('tab');
  return html`
    <form class="filtros auto" method="get">
      <input type="hidden" name="tab" value="horas">
      <div><label>Persona</label><select name="persona">${opciones(personas.map((x) => ({ valor: x.id, texto: x.nombre })), f.persona, 'Todas')}</select></div>
      ${lineas.length > 1 ? html`<div><label>Línea</label><select name="linea">${opciones(lineas.map((l) => ({ valor: l.id, texto: l.nombre })), f.linea, 'Todas')}</select></div>` : ''}
      <div><label>Fase</label><select name="fase">${opciones(catalogo('fase', false).map((c) => ({ valor: c.id, texto: c.nombre })), f.fase, 'Todas')}</select></div>
      <div><label>Desde</label><input type="date" name="desde" value="${f.desde}"></div>
      <div><label>Hasta</label><input type="date" name="hasta" value="${f.hasta}"></div>
      <div><a class="boton sec" href="/proyectos/${p.id}/registros.csv?${qs.toString()}">Exportar CSV</a></div>
    </form>
    <p class="muted">${filas.length} registros · ${horas(total)} h · ${md(mdDesdeMh(total, p.horas_por_md))} MD${filas.length > 500 ? ' · se muestran los 500 más recientes' : ''}</p>
    <div class="tabla-envoltura"><table>
      <thead><tr><th>Fecha</th><th>Persona</th>${lineas.length > 1 ? html`<th>Línea</th>` : ''}<th>Fase</th><th>Actividad</th><th>Perfil</th><th class="n">Horas</th><th>Nota</th></tr></thead>
      <tbody>${filas.slice(0, 500).map((r) => html`<tr><td>${fecha(r.fecha)}</td><td>${r.persona}</td>${lineas.length > 1 ? html`<td>${r.linea}</td>` : ''}
        <td>${r.fase_id ? nom.get(r.fase_id) : ''}</td><td>${r.actividad_id ? nom.get(r.actividad_id) : ''}</td><td>${r.perfil_id ? nom.get(r.perfil_id) : ''}</td>
        <td class="n">${horas(r.mh)}</td><td class="peq">${r.nota}</td></tr>`)}</tbody>
    </table></div>`;
}

ruta('/proyectos/:id/registros.csv', (ctx) => {
  if (!veEquipo(ctx.user)) throw prohibido();
  const { p, lineas } = cargarDetalle(ctx);
  const nom = nombres();
  const f = filtrosRegistros(ctx);
  const filas = consultaRegistros(lineas, f).map((r) => [
    r.fecha, r.persona, r.linea, r.fase_id ? nom.get(r.fase_id) : '', r.actividad_id ? nom.get(r.actividad_id) : '', r.perfil_id ? nom.get(r.perfil_id) : '', r.mh / 1000, r.nota,
  ]);
  return descarga(
    `registros-${p.nombre.normalize('NFD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase()}.csv`,
    'text/csv; charset=utf-8',
    aCsv([['Fecha', 'Persona', 'Línea', 'Fase', 'Actividad', 'Perfil', 'Horas', 'Nota'], ...filas], [
      ['Proyecto', p.nombre],
      ['Filtros', Object.entries(f).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(', ') || 'ninguno'],
      ['Unidad', 'horas'],
    ]),
  );
});

function tabAjustes(ctx: Ctx, p: Proyecto, lineas: Linea[], nom: Map<number, string>): Raw {
  const ajustes = all<{ id: number; fecha: string; linea: string; mh: number; tipo: string; fase_id: number | null; perfil_id: number | null; persona: string | null; grupo: string | null; origen: string; motivo: string; autor: string | null }>(
    `SELECT a.id, a.fecha, l.nombre AS linea, a.mh, a.tipo, a.fase_id, a.perfil_id, pe.nombre AS persona, a.grupo, a.origen, a.motivo, au.nombre AS autor
     FROM ajustes a JOIN lineas l ON l.id = a.linea_id LEFT JOIN personas pe ON pe.id = a.persona_id LEFT JOIN personas au ON au.id = a.autor_id
     WHERE l.proyecto_id = ? ORDER BY a.fecha DESC, a.id DESC`,
    p.id,
  );
  // Destinos de traslado: líneas activas de cualquier proyecto abierto.
  const destinos = all<{ id: number; texto: string }>(
    `SELECT l.id, p.nombre || ' · ' || l.nombre AS texto FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id
     WHERE l.activo = 1 AND p.estado NOT IN ('cerrado', 'cancelado') ORDER BY p.nombre, l.orden`,
  );
  const personas = all<{ id: number; nombre: string }>('SELECT id, nombre FROM personas ORDER BY nombre');
  const fases = catalogo('fase').map((c) => ({ valor: c.id, texto: c.nombre }));
  const perfiles = catalogo('perfil').map((c) => ({ valor: c.id, texto: c.nombre }));
  return html`
    <div class="tabla-envoltura"><table>
      <thead><tr><th>Fecha</th>${lineas.length > 1 ? html`<th>Línea</th>` : ''}<th>Tipo</th><th class="n">Horas</th><th>Fase / perfil</th><th>Persona</th><th>Origen</th><th>Motivo</th><th>Autor</th></tr></thead>
      <tbody>${ajustes.length ? ajustes.map((a) => html`<tr><td>${fecha(a.fecha)}</td>${lineas.length > 1 ? html`<td>${a.linea}</td>` : ''}
        <td>${TIPOS_AJUSTE[a.tipo]}${a.grupo ? html` <span class="muted peq" title="Movimientos enlazados">#${a.grupo.slice(-4)}</span>` : ''}</td>
        <td class="n">${chip((a.mh > 0 ? '+' : '') + horas(a.mh), a.mh > 0 ? 'info' : 'aviso')}</td>
        <td>${[a.fase_id && nom.get(a.fase_id), a.perfil_id && nom.get(a.perfil_id)].filter(Boolean).join(' · ') || html`<span class="muted">Sin clasificar</span>`}</td>
        <td>${a.persona ?? ''}</td><td>${a.origen}</td><td>${a.motivo}</td><td>${a.autor ?? ''}</td></tr>`)
        : html`<tr><td colspan="9" class="muted">Sin ajustes.</td></tr>`}</tbody>
    </table></div>
    <p class="muted peq">Los ajustes se guardan aparte de las imputaciones originales. Consumo = horas imputadas + ajustes de trabajo ya realizado.</p>

    <div class="rejilla" style="margin-top:12px">
      <div class="tarjeta"><h3>Ajuste de horas</h3>
        <form method="post" action="/proyectos/${p.id}/ajustes" class="campos">
          <div><label>Línea</label>${selectLinea(lineas)}</div>
          <div><label>Tipo</label><select name="tipo">${opciones([
            { valor: 'correccion', texto: 'Corrección neta' },
            { valor: 'sin_registro', texto: 'Horas sin registro detallado' },
            { valor: 'saldo_inicial', texto: 'Saldo inicial (migración)' },
          ], 'correccion')}</select></div>
          <div><label>Horas (con signo)</label><input type="text" name="horas" required placeholder="+10 o −8,5" inputmode="decimal"></div>
          <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
          <div><label>Fase</label><select name="fase_id">${opciones(fases, null, 'Sin clasificar')}</select></div>
          <div><label>Perfil</label><select name="perfil_id">${opciones(perfiles, null, 'Sin clasificar')}</select></div>
          <div><label>Persona (si se conoce)</label><select name="persona_id">${opciones(personas.map((x) => ({ valor: x.id, texto: x.nombre })), null, '—')}</select></div>
          <div><label>Origen</label><input type="text" name="origen" placeholder="Revisión, Excel…"></div>
          <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required></div>
          <div><button class="boton">Registrar ajuste</button></div>
        </form></div>

      <div class="tarjeta"><h3>Traslado a otra línea o proyecto</h3>
        <form method="post" action="/proyectos/${p.id}/traslado" class="campos">
          <div><label>Desde la línea</label>${selectLinea(lineas, 'origen_id')}</div>
          <div class="campo-ancho"><label>Hacia</label><select name="destino_id" required>${opciones(destinos.map((d) => ({ valor: d.id, texto: d.texto })), null, 'Elige destino…')}</select></div>
          <div><label>Horas a trasladar</label><input type="text" name="horas" required inputmode="decimal"></div>
          <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
          <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required></div>
          <div><button class="boton">Trasladar</button></div>
        </form>
        <p class="ayuda">Retira las horas del origen y añade las mismas al destino, enlazadas entre sí.</p></div>

      ${lineas.filter((l) => l.activo).length > 1
        ? html`<div class="tarjeta"><h3>Reparto entre líneas</h3>
          <form method="post" action="/proyectos/${p.id}/reparto" id="form-reparto" class="campos">
            <div><label>Total a repartir (h)</label><input type="text" name="horas" required inputmode="decimal" placeholder="1.032,5"></div>
            <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
            ${lineas.filter((l) => l.activo).map((l) => html`<div><label>% a ${l.nombre}</label><input type="text" class="pct" name="pct_${l.id}" inputmode="decimal"></div>`)}
            <div><label>Suma</label><span class="suma-reparto chip">0 %</span></div>
            <div class="campo-ancho"><label>Origen</label><input type="text" name="origen" placeholder="Hoja de horas, revisión…"></div>
            <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required></div>
            <div><button class="boton">Repartir</button></div>
          </form>
          <p class="ayuda">Distribuye un total (por ejemplo, horas sin desglose) conservándolo exactamente.</p></div>`
        : ''}
    </div>`;
}

const TIPO_DESVIO: Record<string, string> = { propuesta: 'Propuesta aprobada', descartada: 'Propuesta descartada', manual: 'Manual' };

// Desvío de la línea (solo Manager): desvío manual e historial.
function bloqueDesvio(p: Proyecto, l: Linea, gestion: boolean): Raw {
  const H = p.horas_por_md;
  // Propuesta del último avance validado aún sin decidir (aplicar o descartar).
  const propuesta = gestion && l.activo && l.propuestaPendiente && l.desvio.propuestaMh !== null && l.avanceValidado ? mdDesdeMh(l.desvio.propuestaMh, H) : null;
  const historial = all<{ fecha: string; mh: number; tipo: string; propuesto_mh: number | null; motivo: string; autor: string | null; avance: number | null }>(
    `SELECT d.fecha, d.mh, d.tipo, d.propuesto_mh, d.motivo, p.nombre AS autor, a.pct AS avance FROM desvios d
     LEFT JOIN personas p ON p.id = d.autor_id LEFT JOIN avances a ON a.id = d.avance_id WHERE d.linea_id = ? ORDER BY d.fecha DESC, d.id DESC`,
    l.id,
  );
  return html`<div style="border-top:1px solid var(--borde);margin-top:12px;padding-top:4px">
    <h3 style="margin-bottom:4px">Desvío ${l.desvio.desvioMd ? html`<span class="peq muted">· acumulado ${l.desvio.desvioMd > 0 ? '+' : ''}${md(l.desvio.desvioMd)} MD</span>` : ''}</h3>
    ${propuesta !== null
      ? html`<div class="aviso aviso-aviso"><strong>Propuesta de desvío: ${propuesta > 0 ? '+' : ''}${md(propuesta)} MD</strong>, la que iguala el Remaining y el ETC con el avance validado del ${pct(l.avanceValidado!.pct, 0)}. Aplícala (puedes cambiar la cifra) o descártala.
          <form method="post" action="/proyectos/${p.id}/desvio" class="campos" style="margin:8px 0 0">
            <input type="hidden" name="linea_id" value="${l.id}"><input type="hidden" name="avance_id" value="${l.avanceValidado!.id}">
            <div><label>MD de desvío</label><input type="text" name="md" inputmode="decimal" value="${numInput(propuesta)}"></div>
            <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
            <div class="campo-ancho"><label>Motivo (opcional)</label><input type="text" name="motivo"></div>
            <div style="align-self:end" class="fila"><button class="boton" name="accion" value="aplicar">Aplicar</button><button class="boton sec" name="accion" value="descartar">Descartar</button></div>
          </form></div>`
      : html`<p class="peq muted" style="margin-top:0">${l.modalidad === 'entregable' ? 'Cuando haya un avance validado que no cuadre con el consumo, aquí saldrá la propuesta de desvío. También' : 'En las bolsas el desvío solo se añade a mano. Además,'} puedes añadir uno manual.</p>`}
    ${gestion && l.activo
      ? html`<details><summary>Añadir desvío manual</summary>
          <form method="post" action="/proyectos/${p.id}/desvio" class="campos">
            <input type="hidden" name="linea_id" value="${l.id}">
            <div><label>MD de desvío (con signo)</label><input type="text" name="md" required inputmode="decimal" placeholder="+5 o -3"></div>
            <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
            <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required placeholder="Compensar el desvío de otro proyecto…"></div>
            <div style="align-self:end"><button class="boton sec">Añadir desvío</button></div>
          </form>
          <p class="ayuda">Positivo: sube el Actual MD y baja el Remaining (el equipo ve que quedan menos MD). Negativo: al revés.</p></details>`
      : ''}
    ${historial.length
      ? html`<h3>Historial de desvíos</h3><div class="tabla-envoltura"><table><thead><tr><th>Fecha</th><th>Tipo</th><th class="n">Desvío MD</th><th class="n">Propuesto MD</th><th>Motivo</th><th>Manager</th></tr></thead>
          <tbody>${historial.map((d) => html`<tr class="${d.tipo === 'descartada' ? 'muted' : ''}"><td>${fecha(d.fecha)}</td>
            <td>${TIPO_DESVIO[d.tipo]}${d.avance !== null ? html` <span class="peq muted">(avance ${pct(d.avance, 0)})</span>` : ''}</td>
            <td class="n">${d.tipo === 'descartada' ? '' : md(mdDesdeMh(d.mh, H))}</td><td class="n">${d.propuesto_mh !== null ? md(mdDesdeMh(d.propuesto_mh, H)) : ''}</td>
            <td>${d.motivo}</td><td>${d.autor ?? ''}</td></tr>`)}</tbody></table></div>`
      : ''}
  </div>`;
}

// Avance: el % done de cada entregable (actualizarlo, historial y validación) y, para los Managers, el
// desvío (añadir uno manual e historial).
function tabAvance(ctx: Ctx, p: Proyecto, lineas: Linea[]): Raw {
  const gestion = puede(ctx.user, 'gestion');
  // El Lead actualiza el % de avance de los proyectos de su squad con avance semanal.
  const avance = puedeAvance(ctx.user!, p.id);
  return html`${lineas.map((l) => {
    const avances = all<{ id: number; fecha: string; pct: number; nota: string; autor: string | null; estado: string; pct_original: number | null; validador: string | null; motivo_validacion: string }>(
      `SELECT a.id, a.fecha, a.pct, a.nota, p.nombre AS autor, a.estado, a.pct_original, v.nombre AS validador, a.motivo_validacion
       FROM avances a LEFT JOIN personas p ON p.id = a.autor_id LEFT JOIN personas v ON v.id = a.validador_id
       WHERE linea_id = ? ORDER BY fecha DESC, a.id DESC`,
      l.id,
    );
    const entregable = l.modalidad === 'entregable';
    return html`<div class="tarjeta">
      <h3>${lineas.length > 1 ? `${l.nombre} · ` : ''}${textoModalidad(l.modalidad)}</h3>
      ${entregable
        ? html`<div class="kpis">${kpi('% done', pct(l.seg.avancePct, 0), l.avance ? html`a ${fecha(l.avance.fecha)}${l.avance.estado === 'pendiente' ? html` · ${chip('pendiente de validar', 'aviso')}` : ''}` : 'Sin dato')}</div>`
        : html`<p class="muted">En las bolsas no hay % de avance: el seguimiento es lo consumido (${pct(l.seg.consumoPct, 0)} de la bolsa).</p>`}
      ${entregable && avance && l.activo
        ? html`<form method="post" action="/proyectos/${p.id}/avance" class="campos">
            <input type="hidden" name="linea_id" value="${l.id}">
            <div><label>% done</label><input type="text" name="pct" required inputmode="decimal" value="${numInput(l.avance?.pct, 0)}" data-antes="${l.avance?.pct ?? ''}" data-nombre="${l.nombre}"></div>
            <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
            <div class="campo-ancho"><label>Nota explicativa</label><input type="text" name="nota" required></div>
            <div style="align-self:end"><button class="boton">Actualizar avance</button></div>
          </form>`
        : ''}
      ${entregable && avances.length
        ? html`<h3>Historial de avance</h3><div class="tabla-envoltura"><table><thead><tr><th>Fecha</th><th class="n">% done</th><th>Nota</th><th>Autor</th><th>Validación</th></tr></thead>
            <tbody>${avances.map((a) => html`<tr class="${a.estado === 'rechazado' ? 'muted' : ''}"><td>${fecha(a.fecha)}</td>
              <td class="n">${a.estado === 'rechazado' ? html`<s>${pct(a.pct, 0)}</s>` : pct(a.pct, 0)}${a.pct_original !== null ? html`<div class="peq muted">antes ${pct(a.pct_original, 0)}</div>` : ''}</td>
              <td>${a.nota}</td><td>${a.autor ?? ''}</td>
              <td>${a.estado === 'pendiente'
                ? html`${chip('Pendiente de validar', 'aviso')}
                    ${gestion
                      ? html`<form method="post" action="/proyectos/${p.id}/avances/${a.id}/validar" class="fila" style="margin-top:6px;flex-wrap:wrap;gap:6px">
                          <input type="text" name="pct" value="${numInput(a.pct, 0)}" inputmode="decimal" style="width:64px" title="% correcto si lo ajustas" data-antes="${a.pct}" data-nombre="${l.nombre}">
                          <input type="text" name="motivo" placeholder="Comentario para el Lead (opcional)" style="width:220px">
                          <button class="boton peq" name="accion" value="aprobar">✓ Validar</button>
                          <button class="boton sec peq" name="accion" value="corregir">✎ Ajustar y validar</button>
                        </form>`
                      : ''}`
                : a.estado === 'rechazado'
                  ? html`${chip('Rechazado', 'mal')} <span class="peq">${a.validador ?? ''}${a.motivo_validacion ? ` · ${a.motivo_validacion}` : ''}</span>`
                  : html`${chip(a.pct_original !== null ? 'Ajustado y validado' : 'Validado', 'ok')} <span class="peq muted">${a.validador ?? ''}${a.motivo_validacion ? ` · ${a.motivo_validacion}` : ''}</span>`}</td></tr>`)}</tbody></table></div>`
        : ''}
      ${gestion ? bloqueDesvio(p, l, gestion) : ''}
    </div>`;
  })}`;
}

function tabEquipo(ctx: Ctx, p: Proyecto): Raw {
  const asign = all<{ id: number; persona_id: number; nombre: string; perfil: string | null; desde: string; hasta: string | null }>(
    `SELECT a.id, a.persona_id, pe.nombre, c.nombre AS perfil, a.desde, a.hasta
     FROM asignaciones a JOIN personas pe ON pe.id = a.persona_id LEFT JOIN catalogo c ON c.id = pe.perfil_id
     WHERE a.proyecto_id = ? ORDER BY (a.hasta IS NOT NULL), pe.nombre`,
    p.id,
  );
  const personas = all<{ id: number; nombre: string }>('SELECT id, nombre FROM personas WHERE baja IS NULL ORDER BY nombre');
  const hoy = hoyMadrid();
  return html`
    ${p.transversal ? html`<p class="aviso aviso-info">Proyecto transversal: todas las personas pueden imputar en él sin asignación.</p>` : ''}
    <div class="tabla-envoltura"><table>
      <thead><tr><th>Persona</th><th>Perfil</th><th>Desde</th><th>Hasta</th><th></th></tr></thead>
      <tbody>${asign.map((a) => html`<tr><td>${a.nombre}</td><td>${a.perfil ?? ''}</td><td>${fecha(a.desde)}</td><td>${fecha(a.hasta)}</td>
        <td>${!a.hasta || a.hasta >= hoy ? html`<form method="post" action="/proyectos/${p.id}/asignaciones/${a.id}/fin" class="fila"><input type="date" name="hasta" value="${hoy}" style="width:auto"><button class="enlace">Finalizar</button></form>` : chip('Finalizada', 'neutro')}</td></tr>`)}</tbody>
    </table></div>
    <div class="tarjeta" style="margin-top:12px"><h3>Asignar persona</h3>
      <form method="post" action="/proyectos/${p.id}/asignaciones" class="campos">
        <div><label>Persona</label><select name="persona_id" required>${opciones(personas.map((x) => ({ valor: x.id, texto: x.nombre })), null, 'Elige…')}</select></div>
        <div><label>Desde</label><input type="date" name="desde" value="${hoy}"></div>
        <div><label>Hasta (opcional)</label><input type="date" name="hasta"></div>
        <div><button class="boton">Asignar</button></div>
      </form>
      <p class="ayuda">La asignación da acceso al proyecto. Las personas de los squads del proyecto ya lo tienen sin asignarlas. El perfil es el de la ficha de cada persona.</p></div>`;
}

function tabHistorial(ctx: Ctx, p: Proyecto): Raw {
  const filas = all<{ ts: string; autor: string | null; entidad: string; accion: string; antes: string | null; despues: string | null; motivo: string }>(
    `SELECT a.ts, pe.nombre AS autor, a.entidad, a.accion, a.antes, a.despues, a.motivo FROM auditoria a LEFT JOIN personas pe ON pe.id = a.autor_id
     WHERE a.proyecto_id = ? ORDER BY a.id DESC LIMIT 300`,
    p.id,
  );
  return html`<div class="tabla-envoltura"><table>
    <thead><tr><th>Cuándo</th><th>Quién</th><th>Qué</th><th>Antes</th><th>Después</th><th>Motivo</th></tr></thead>
    <tbody>${filas.length ? filas.map((f) => html`<tr><td class="peq">${f.ts}</td><td>${f.autor ?? ''}</td><td>${f.entidad} · ${f.accion}</td>
      <td class="peq"><code>${f.antes ?? ''}</code></td><td class="peq"><code>${f.despues ?? ''}</code></td><td>${f.motivo}</td></tr>`)
      : html`<tr><td colspan="6" class="muted">Sin cambios registrados desde la carga de datos.</td></tr>`}</tbody>
  </table></div>`;
}
