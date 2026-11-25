// Calendario mensual de la persona: cumplimiento por día, vacaciones y ausencias (RF34).

import { all, auditar, get, run, tx } from '../db.ts';
import { get as ruta, post, htmlResp, redirigir, conAviso, prohibido, peticionInvalida, type Ctx } from '../http.ts';
import { equipoVisible } from '../auth.ts';
import { html, horas, opciones } from '../html.ts';
import { pagina } from '../vistas/layout.ts';
import { diaSemana, esFechaValida, formatFecha, hoyMadrid, rangoFechas, sumarDias } from '../domain/fechas.ts';
import { parseDuracion } from '../domain/horas.ts';
import { resumirDias } from '../domain/jornada.ts';
import { diasPersona, type DiaPersona } from '../servicios/cumplimiento.ts';
import { enlaceSemana } from './mis-horas.ts';

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export const nombreMes = (mes: string) => `${MESES[Number(mes.slice(5, 7)) - 1]} de ${mes.slice(0, 4)}`;

function mesValido(t: string | null): string {
  return t && /^\d{4}-\d{2}$/.test(t) ? t : hoyMadrid().slice(0, 7);
}

const capital = (t: string) => t[0].toUpperCase() + t.slice(1);

// Tipo visual de cada día del calendario (lo que se ve primero: festivo, vacaciones, etc.).
type TipoDia = 'completo' | 'pendiente' | 'vacaciones' | 'ausencia' | 'justificada' | 'festivo' | 'finde' | 'futuro' | 'sin_configurar' | 'fuera' | 'no_imputa';

const ETIQUETA_DIA: Record<TipoDia, string> = {
  completo: 'Imputado completo',
  pendiente: 'Faltan horas',
  vacaciones: 'Vacaciones',
  ausencia: 'Ausencia legal',
  justificada: 'Ausencia justificada',
  festivo: 'Festivo',
  finde: 'Fin de semana',
  futuro: 'Por venir',
  sin_configurar: 'Sin configurar',
  fuera: 'Fuera de alta',
  no_imputa: 'No imputa horas',
};

function tipoDia(d: DiaPersona, futuro: boolean): TipoDia {
  if (d.motivoExento === 'fuera_de_alta') return 'fuera';
  if (d.motivoExento === 'no_imputa') return 'no_imputa';
  if (d.festivoNombre) return 'festivo';
  if (d.motivoExento === 'no_laborable') return 'finde';
  if (d.estado === 'sin_configurar') return 'sin_configurar';
  // Ausencia de día completo (o que deja el objetivo en cero).
  if (d.motivoExento === 'ausencia') return d.ausencias.some((a) => a.tipo === 'justificada') ? 'justificada' : d.ausencias.some((a) => a.tipo === 'vacaciones') ? 'vacaciones' : 'ausencia';
  if (futuro) return 'futuro';
  return d.estado === 'pendiente' ? 'pendiente' : 'completo';
}

export function finDeMes(mes: string): string {
  const [y, m] = mes.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function mesRelativo(mes: string, n: number): string {
  const [y, m] = mes.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

function persona(ctx: Ctx, campo: URLSearchParams) {
  const u = ctx.user!;
  const id = Number(campo.get('persona') ?? u.id);
  if (id !== u.id && !equipoVisible(u).includes(id)) throw prohibido('Solo puedes ver el calendario de tu equipo');
  const p = get<{ id: number; nombre: string }>('SELECT id, nombre FROM personas WHERE id = ?', id);
  if (!p) throw peticionInvalida('Persona no encontrada');
  return { ...p, propia: id === u.id };
}

ruta('/mi-calendario', (ctx) => {
  const p = persona(ctx, ctx.query);
  const mes = mesValido(ctx.query.get('mes'));
  const inicio = `${mes}-01`;
  const fin = finDeMes(mes);
  const hoy = hoyMadrid();
  const dias = diasPersona(p.id, inicio, fin);
  const pasados = dias.filter((d) => d.fecha < hoy);
  const r = resumirDias(pasados);
  // Horas de vacaciones y de ausencia legal registradas en el mes (un día completo cuenta su jornada).
  const horasDe = (tipo: 'vacaciones' | 'ausencia_legal' | 'justificada') =>
    dias.reduce((t, d) => t + d.ausencias.filter((a) => a.tipo === tipo).reduce((x, a) => x + (a.mh ?? d.baseMh ?? 0), 0), 0);
  const diasDe = (tipo: 'vacaciones' | 'ausencia_legal' | 'justificada') => dias.filter((d) => d.ausencias.some((a) => a.tipo === tipo)).length;
  const sufijo = p.propia ? '' : `&persona=${p.id}`;
  // Festivos de su calendario en los próximos meses, para marcarlos en el selector de fechas.
  const festivosProximos = p.propia ? diasPersona(p.id, sumarDias(hoy, -60), sumarDias(hoy, 400)).filter((d) => d.festivoNombre).map((d) => d.fecha) : [];

  const huecos = diaSemana(inicio);
  const celdas = [
    ...Array.from({ length: huecos }, () => html`<div class="dia fuera"></div>`),
    ...dias.map((d) => {
      const futuro = d.fecha > hoy;
      const tipo = tipoDia(d, futuro);
      const vac = d.ausencias.find((a) => a.tipo === 'vacaciones');
      const legal = d.ausencias.find((a) => a.tipo === 'ausencia_legal');
      const justificada = d.ausencias.find((a) => a.tipo === 'justificada');
      return html`<a class="dia t-${tipo} ${d.fecha === hoy ? 'hoy' : ''}" href="${enlaceSemana(p.propia ? null : p.id, d.fecha)}" title="${ETIQUETA_DIA[tipo]}${d.festivoNombre ? ` · ${d.festivoNombre}` : ''}">
        <div class="entre"><span class="num">${Number(d.fecha.slice(8))}</span>
          ${d.imputadoMh || (!futuro && d.objetivoMh) ? html`<span class="horas-dia">${horas(d.imputadoMh)}${d.objetivoMh ? html` / ${horas(d.objetivoMh)}` : ''} h</span>` : ''}</div>
        ${d.festivoNombre ? html`<div class="etq">${d.festivoNombre}</div>` : ''}
        ${vac ? html`<div class="etq">Vacaciones${vac.mh ? ` · ${horas(vac.mh)} h` : ''}</div>` : ''}
        ${legal ? html`<div class="etq">Ausencia legal${legal.mh ? ` · ${horas(legal.mh)} h` : ''}</div>` : ''}
        ${justificada ? html`<div class="etq">Ausencia justificada${justificada.mh ? ` · ${horas(justificada.mh)} h` : ''}</div>` : ''}
        ${tipo === 'pendiente' ? html`<div class="etq">Faltan ${horas(d.pendienteMh)} h</div>` : ''}
        ${tipo === 'sin_configurar' ? html`<div class="etq">Sin configurar</div>` : ''}
        ${d.avisos.length && tipo !== 'sin_configurar' ? html`<div class="etq" title="${d.avisos.join(' · ')}">⚠ Revisar</div>` : ''}
      </a>`;
    }),
  ];
  const leyenda = html`<div class="leyenda" aria-label="Leyenda">${(['completo', 'pendiente', 'vacaciones', 'ausencia', 'justificada', 'festivo', 'finde', 'futuro', 'sin_configurar'] as const).map(
    (t) => html`<span><i class="muestra t-${t}"></i>${ETIQUETA_DIA[t]}</span>`,
  )}<span><i class="muestra hoy"></i>Hoy</span></div>`;

  const ausencias = all<{ id: number; fecha: string; tipo: string; mh: number | null }>(
    'SELECT id, fecha, tipo, mh FROM ausencias WHERE persona_id = ? AND fecha BETWEEN ? AND ? ORDER BY fecha',
    p.id,
    inicio,
    fin,
  );

  const cuerpo = html`
    <div class="entre">
      <div>
        <h1>${p.propia ? 'Mi calendario' : `Calendario de ${p.nombre}`}</h1>
        <p class="sub">Objetivo según tu jornada, el calendario de tu oficina y tus ausencias.</p>
      </div>
    </div>
    ${p.propia
      ? html`<form method="post" action="/mi-calendario/ausencias" class="tarjeta registrar-ausencia">
          <h3>Registrar vacaciones o ausencia</h3>
          <input type="hidden" name="mes" value="${mes}">
          <div class="campos">
            <div><label>Tipo</label><select name="tipo">${opciones([{ valor: 'vacaciones', texto: 'Vacaciones' }, { valor: 'ausencia_legal', texto: 'Ausencia legal' }, { valor: 'justificada', texto: 'Ausencia justificada' }], 'vacaciones')}</select></div>
            <div class="rango-campo" data-rango data-festivos="${JSON.stringify(festivosProximos)}"><label>Fechas</label>
              <div class="rango-nativo"><input type="date" name="desde" required value="${hoy}" aria-label="Desde"><span>→</span><input type="date" name="hasta" required value="${hoy}" aria-label="Hasta"></div></div>
            <div><label>Horas (opcional)</label><input type="text" name="horas" placeholder="Día completo"></div>
            <div style="align-self:end"><button class="boton">Registrar</button></div>
          </div>
          <p class="ayuda">Deja las horas vacías para un día completo, o indícalas para una ausencia parcial (p. ej. 3). Los fines de semana y festivos se omiten. Las vacaciones se aprueban fuera de esta herramienta: aquí solo se registran. No se guarda el motivo de ninguna ausencia.</p>
        </form>`
      : ''}
    <div class="mes-nav">
      <a class="boton sec" href="/mi-calendario?mes=${mesRelativo(mes, -1)}${sufijo}">← ${capital(nombreMes(mesRelativo(mes, -1)).split(' de ')[0])}</a>
      <div class="mes-titulo">${capital(nombreMes(mes).replace(' de ', ' '))}
        ${mes !== hoy.slice(0, 7) ? html`<a class="peq" href="/mi-calendario?${p.propia ? '' : `persona=${p.id}`}">Ir al mes actual</a>` : ''}</div>
      <a class="boton sec" href="/mi-calendario?mes=${mesRelativo(mes, 1)}${sufijo}">${capital(nombreMes(mesRelativo(mes, 1)).split(' de ')[0])} →</a>
    </div>

    <div class="kpis">
      <div class="kpi ${r.pendienteMh ? 'mal' : 'ok'}"><div class="kpi-etq">Horas que faltan este mes</div><div class="kpi-val">${horas(r.pendienteMh)} h</div>
        <div class="kpi-nota">${r.diasPendientes ? `${r.diasPendientes} ${r.diasPendientes === 1 ? 'día pendiente' : 'días pendientes'}` : 'Todo imputado hasta ayer'}</div></div>
      <div class="kpi"><div class="kpi-etq">Vacaciones este mes</div><div class="kpi-val">${horas(horasDe('vacaciones'))} h</div>
        <div class="kpi-nota">${diasDe('vacaciones') === 1 ? '1 día' : `${diasDe('vacaciones')} días`}</div></div>
      <div class="kpi"><div class="kpi-etq">Ausencias este mes</div><div class="kpi-val">${horas(horasDe('ausencia_legal'))} h</div>
        <div class="kpi-nota">${diasDe('ausencia_legal') === 1 ? '1 día' : `${diasDe('ausencia_legal')} días`} · ausencia legal</div></div>
      ${diasDe('justificada') ? html`<div class="kpi"><div class="kpi-etq">Ausencia justificada este mes</div><div class="kpi-val">${horas(horasDe('justificada'))} h</div>
        <div class="kpi-nota">${diasDe('justificada') === 1 ? '1 día' : `${diasDe('justificada')} días`}</div></div>` : ''}
    </div>

    ${leyenda}
    <div class="mes">
      ${['lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'].map((d) => html`<div class="cab">${d}</div>`)}
      ${celdas}
    </div>
    <p class="muted peq">Pulsa un día para ir a su semana en ${p.propia ? 'Mis horas' : 'la hoja de horas'}.</p>

    <div class="tarjeta" style="margin-top:18px">
      <h3>Vacaciones y ausencias de ${nombreMes(mes)}</h3>
      ${ausencias.length
        ? html`<table><thead><tr><th>Fecha</th><th>Tipo</th><th class="n">Horas</th><th></th></tr></thead><tbody>
            ${ausencias.map(
              (a) => html`<tr><td>${formatFecha(a.fecha)}</td><td>${a.tipo === 'vacaciones' ? 'Vacaciones' : a.tipo === 'justificada' ? 'Ausencia justificada' : 'Ausencia legal'}</td>
                <td class="n">${a.mh ? horas(a.mh) : 'Día completo'}</td>
                <td>${p.propia ? html`<form method="post" action="/mi-calendario/ausencias/${a.id}/borrar"><button class="enlace">Quitar</button></form>` : ''}</td></tr>`,
            )}</tbody></table>`
        : html`<p class="muted">Sin vacaciones ni ausencias este mes.</p>`}
    </div>`;
  return htmlResp(pagina(ctx, 'Mi calendario', cuerpo, { activo: p.propia ? 'calendario' : 'equipo' }));
});

post('/mi-calendario/ausencias', (ctx) => {
  const u = ctx.user!;
  const desde = ctx.form.get('desde') ?? '';
  const hasta = ctx.form.get('hasta') ?? '';
  const tipo = ctx.form.get('tipo') === 'ausencia_legal' ? 'ausencia_legal' : ctx.form.get('tipo') === 'justificada' ? 'justificada' : 'vacaciones';
  const textoHoras = (ctx.form.get('horas') ?? '').trim();
  const volver = `/mi-calendario?mes=${desde.slice(0, 7)}`;
  if (!esFechaValida(desde) || !esFechaValida(hasta) || hasta < desde) throw peticionInvalida('Fechas no válidas');
  if (rangoFechas(desde, hasta).length > 62) throw peticionInvalida('Registra como máximo dos meses de una vez');
  const mh = textoHoras ? parseDuracion(textoHoras) : null;
  if (textoHoras && (mh === null || mh <= 0)) throw peticionInvalida('Horas no válidas');

  const dias = diasPersona(u.id, desde, hasta);
  // Una ausencia no puede dejar el día con más horas imputadas que su nuevo objetivo.
  const conflictos = dias
    .filter((d) => d.baseMh)
    .filter((d) => {
      const otras = d.ausencias.filter((a) => a.tipo !== tipo).reduce((s, a) => s + (a.mh ?? d.baseMh!), 0);
      const objetivo = Math.max(0, d.baseMh! - Math.min(d.baseMh!, otras + (mh ?? d.baseMh!)));
      return d.imputadoMh > objetivo;
    });
  if (conflictos.length) {
    return redirigir(conAviso(volver, 'error', `No se ha registrado nada: ${conflictos.map((d) => formatFecha(d.fecha)).join(', ')} ya tienen horas imputadas que superarían el objetivo del día. Quita antes esas horas.`));
  }
  let n = 0;
  tx(() => {
    for (const d of dias) {
      if (!d.baseMh) continue; // fin de semana, festivo, fuera de alta o sin configurar
      const previa = get<{ id: number; mh: number | null }>('SELECT id, mh FROM ausencias WHERE persona_id = ? AND fecha = ? AND tipo = ?', u.id, d.fecha, tipo);
      if (previa) run('UPDATE ausencias SET mh = ? WHERE id = ?', mh, previa.id);
      else run('INSERT INTO ausencias (persona_id, fecha, tipo, mh) VALUES (?, ?, ?, ?)', u.id, d.fecha, tipo, mh);
      auditar({ autorId: u.id, entidad: 'ausencia', entidadId: previa?.id ?? null, accion: previa ? 'modificar' : 'crear', antes: previa ?? undefined, despues: { fecha: d.fecha, tipo, mh } });
      n++;
    }
  });
  if (n === 0) return redirigir(conAviso(volver, 'error', 'No hay días laborables en ese intervalo'));
  return redirigir(conAviso(volver, 'ok', `Registrados ${n} ${n === 1 ? 'día' : 'días'}.`));
});

post('/mi-calendario/ausencias/:id/borrar', (ctx) => {
  const u = ctx.user!;
  const a = get<{ id: number; persona_id: number; fecha: string; tipo: string; mh: number | null }>('SELECT * FROM ausencias WHERE id = ?', Number(ctx.params.id));
  if (!a || a.persona_id !== u.id) throw prohibido();
  tx(() => {
    run('DELETE FROM ausencias WHERE id = ?', a.id);
    auditar({ autorId: u.id, entidad: 'ausencia', entidadId: a.id, accion: 'eliminar', antes: a });
  });
  return redirigir(conAviso(`/mi-calendario?mes=${a.fecha.slice(0, 7)}`, 'ok', 'Ausencia quitada'));
});
