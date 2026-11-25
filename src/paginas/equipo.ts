// Cumplimiento de horas del equipo (RF37): objetivo, imputado, ausencias y días pendientes.

import { all } from '../db.ts';
import { get as ruta, htmlResp, descarga, prohibido, type Ctx } from '../http.ts';
import { equipoVisible } from '../auth.ts';
import { html, horas, opciones, chip } from '../html.ts';
import { pagina } from '../vistas/layout.ts';
import { diaSemana, esFechaValida, hoyMadrid, lunesDe, rangoFechas, sumarDias, formatFecha } from '../domain/fechas.ts';
import { resumirDias } from '../domain/jornada.ts';
import { diasPersona, TEXTO_ESTADO } from '../servicios/cumplimiento.ts';
import { aCsv } from '../csv.ts';

type PersonaEq = { id: number; nombre: string; oficina: string | null; oficina_id: number | null };

function cargar(ctx: Ctx) {
  const u = ctx.user!;
  const ids = equipoVisible(u);
  if (!ids.length) throw prohibido('Solo los Leads y Managers ven las horas del equipo');
  const hoy = hoyMadrid();
  const q = ctx.query;
  const periodo = PERIODOS.some((x) => x.valor === q.get('periodo')) ? q.get('periodo')! : 'semana';
  let desde: string;
  let hasta: string;
  if (periodo === 'personalizado') {
    hasta = esFechaValida(q.get('hasta') ?? '') ? q.get('hasta')! : hoy;
    desde = esFechaValida(q.get('desde') ?? '') ? q.get('desde')! : lunesDe(hasta);
  } else [desde, hasta] = rangoPeriodo(periodo, hoy);
  if (desde > hasta) desde = hasta;
  if (rangoFechas(desde, hasta).length > 62) desde = sumarDias(hasta, -61);
  // Solo cuentan los días ya pasados: hoy y los futuros se muestran, pero no generan pendientes.
  const ultimoContado = hasta < hoy ? hasta : sumarDias(hoy, -1);
  const oficina = Number(q.get('oficina')) || null;
  const soloPendientes = q.get('pendientes') === '1';
  const personas = all<PersonaEq>(
    `SELECT p.id, p.nombre,
       (SELECT o.nombre FROM persona_oficinas po JOIN oficinas o ON o.id = po.oficina_id WHERE po.persona_id = p.id AND po.desde <= ? AND (po.hasta IS NULL OR po.hasta >= ?) LIMIT 1) AS oficina,
       (SELECT po.oficina_id FROM persona_oficinas po WHERE po.persona_id = p.id AND po.desde <= ? AND (po.hasta IS NULL OR po.hasta >= ?) LIMIT 1) AS oficina_id
     FROM personas p
     WHERE p.id IN (${ids.map(() => '?').join(',')}) ORDER BY p.nombre`,
    hasta, hasta, hasta, hasta, ...ids,
  ).filter((p) => !oficina || p.oficina_id === oficina);
  const filas = personas
    .map((p) => {
      const dias = diasPersona(p.id, desde, hasta);
      return { p, dias, r: resumirDias(dias.filter((d) => d.fecha <= ultimoContado)) };
    })
    .filter((f) => !soloPendientes || f.r.diasPendientes > 0 || f.r.diasSinConfigurar > 0);
  return { periodo, desde, hasta, hoy, oficina, soloPendientes, filas };
}

const PERIODOS = [
  { valor: 'semana', texto: 'Esta semana' },
  { valor: 'semana_anterior', texto: 'Semana anterior' },
  { valor: 'mes', texto: 'Este mes' },
  { valor: 'mes_anterior', texto: 'Mes anterior' },
  { valor: '4_semanas', texto: 'Últimas 4 semanas' },
  { valor: 'personalizado', texto: 'Personalizado' },
];

function rangoPeriodo(periodo: string, hoy: string): [string, string] {
  const lunes = lunesDe(hoy);
  const inicioMes = `${hoy.slice(0, 7)}-01`;
  switch (periodo) {
    case 'semana_anterior': return [sumarDias(lunes, -7), sumarDias(lunes, -1)];
    case 'mes': return [inicioMes, sumarDias(`${sumarDias(inicioMes, 32).slice(0, 7)}-01`, -1)];
    case 'mes_anterior': return [`${sumarDias(inicioMes, -1).slice(0, 7)}-01`, sumarDias(inicioMes, -1)];
    case '4_semanas': return [sumarDias(lunes, -21), sumarDias(lunes, 6)];
    default: return [lunes, sumarDias(lunes, 6)];
  }
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const fechaLarga = (f: string) => `${Number(f.slice(8))} de ${MESES[Number(f.slice(5, 7)) - 1]} de ${f.slice(0, 4)}`;

// Cabecera de meses sobre los días: [nombre del mes, nº de columnas].
function agruparMeses(fechas: string[]): [string, number][] {
  const out: [string, number][] = [];
  for (const f of fechas) {
    const nombre = `${MESES[Number(f.slice(5, 7)) - 1]} ${f.slice(0, 4)}`;
    if (out.length && out[out.length - 1][0] === nombre) out[out.length - 1][1]++;
    else out.push([nombre, 1]);
  }
  return out;
}

ruta('/equipo', (ctx) => {
  const { periodo, desde, hasta, hoy, oficina, soloPendientes, filas } = cargar(ctx);
  const enlacePeriodo = (valor: string) => {
    const q = new URLSearchParams(ctx.query);
    q.set('periodo', valor);
    q.delete('desde');
    q.delete('hasta');
    if (valor === 'personalizado') q.set('desde', desde), q.set('hasta', hasta);
    return `/equipo?${q}`;
  };
  const fechas = rangoFechas(desde, hasta);
  const oficinas = all<{ id: number; nombre: string }>('SELECT id, nombre FROM oficinas ORDER BY nombre');
  const tot = filas.reduce(
    (s, f) => ({ obj: s.obj + f.r.objetivoMh, imp: s.imp + f.r.imputadoMh, pend: s.pend + f.r.pendienteMh, personas: s.personas + (f.r.diasPendientes ? 1 : 0), sinConf: s.sinConf + f.r.diasSinConfigurar }),
    { obj: 0, imp: 0, pend: 0, personas: 0, sinConf: 0 },
  );
  const cuerpo = html`
    <div class="entre"><div><h1>Cumplimiento del equipo</h1>
      <p class="sub"><strong>Del ${fechaLarga(desde)} al ${fechaLarga(hasta)}</strong> · ${filas.length} personas.
        ${hasta >= hoy ? 'Los totales cuentan hasta ayer; hoy y los días siguientes se muestran pero aún no generan pendientes.' : ''}</p></div>
      <a class="boton sec" href="/equipo.csv${ctx.url.search}">Exportar CSV</a></div>
    <div class="tabs" style="margin-top:0">${PERIODOS.map((x) => html`<a href="${enlacePeriodo(x.valor)}" class="${x.valor === periodo ? 'activo' : ''}">${x.texto}</a>`)}</div>
    <form class="filtros auto" method="get">
      <input type="hidden" name="periodo" value="${periodo}">
      ${periodo === 'personalizado'
        ? html`<div><label>Desde</label><input type="date" name="desde" value="${desde}"></div>
            <div><label>Hasta (incluido)</label><input type="date" name="hasta" value="${hasta}"></div>`
        : ''}
      <div><label>Oficina</label><select name="oficina">${opciones(oficinas.map((o) => ({ valor: o.id, texto: o.nombre })), oficina, 'Todas')}</select></div>
      <div><label>Mostrar</label><select name="pendientes">${opciones([{ valor: '1', texto: 'Solo con incidencias' }], soloPendientes ? '1' : '', 'Todas las personas')}</select></div>
    </form>
    <div class="kpis">
      <div class="kpi"><div class="kpi-etq">Objetivo</div><div class="kpi-val">${horas(tot.obj)} h</div></div>
      <div class="kpi"><div class="kpi-etq">Imputado</div><div class="kpi-val">${horas(tot.imp)} h</div></div>
      <div class="kpi ${tot.pend ? 'mal' : 'ok'}"><div class="kpi-etq">Horas pendientes</div><div class="kpi-val">${horas(tot.pend)} h</div><div class="kpi-nota">${tot.personas} personas con días pendientes</div></div>
      ${tot.sinConf ? html`<div class="kpi aviso"><div class="kpi-etq">Días sin configurar</div><div class="kpi-val">${tot.sinConf}</div><div class="kpi-nota">Falta jornada, oficina o calendario</div></div>` : ''}
    </div>
    <div class="tabla-envoltura"><table class="matriz">
      <thead><tr><th></th>${agruparMeses(fechas).map(([mes, n]) => html`<th class="c mes-cab" colspan="${n}">${mes}</th>`)}<th colspan="3"></th></tr>
        <tr><th>Persona</th>${fechas.map((f) => html`<th class="c ${f === hoy ? 'hoy' : ''}" title="${formatFecha(f)}">${['L', 'M', 'X', 'J', 'V', 'S', 'D'][diaSemana(f)]}<br>${Number(f.slice(8))}</th>`)}
        <th class="n">Objetivo</th><th class="n">Imputado</th><th class="n">Pendiente</th></tr></thead>
      <tbody>${filas.map(({ p, dias, r }) => html`<tr>
        <td style="white-space:nowrap"><a href="/mi-calendario?persona=${p.id}&mes=${hasta.slice(0, 7)}">${p.nombre}</a>
          <div class="muted peq">${p.oficina ?? 'sin oficina'}</div></td>
        ${dias.map((d) => html`<td class="d ${d.fecha >= hoy ? 'futuro' : `e-${d.estado}`}" title="${formatFecha(d.fecha)} · ${TEXTO_ESTADO[d.estado]}${d.festivoNombre ? ` · ${d.festivoNombre}` : ''}${d.ausencias.length ? ' · ausencia' : ''}${d.avisos.length ? ` · ${d.avisos.join(' · ')}` : ''}">
          <a href="/mis-horas?persona=${p.id}&semana=${lunesDe(d.fecha)}" style="color:inherit">${d.estado === 'exento' ? (d.ausencias.length ? 'A' : d.festivoNombre ? 'F' : '') : horas(d.imputadoMh)}</a></td>`)}
        <td class="n">${horas(r.objetivoMh)}</td><td class="n">${horas(r.imputadoMh)}</td>
        <td class="n">${r.pendienteMh ? chip(horas(r.pendienteMh).toString(), 'mal') : '0'}</td></tr>`)}</tbody>
    </table></div>
    <p class="muted peq">A = ausencia o vacaciones · F = festivo · Verde completo · Rojo pendiente · Ámbar sin configurar · Sin color: hoy y días futuros. Pulsa una celda para ver la hoja de horas de esa semana.</p>`;
  return htmlResp(pagina(ctx, 'Equipo', cuerpo, { activo: 'equipo', ancho: true }));
});

ruta('/equipo.csv', (ctx) => {
  const { desde, hasta, filas } = cargar(ctx);
  const datos = filas.flatMap(({ p, dias }) =>
    dias.map((d) => [p.nombre, p.oficina, d.fecha, TEXTO_ESTADO[d.estado], (d.objetivoMh ?? 0) / 1000, d.imputadoMh / 1000, d.ausenciaMh / 1000, d.pendienteMh / 1000, d.excesoMh / 1000, d.avisos.join(' · ')]),
  );
  return descarga(
    `cumplimiento-${desde}-${hasta}.csv`,
    'text/csv; charset=utf-8',
    aCsv([['Persona', 'Oficina', 'Fecha', 'Estado', 'Objetivo h', 'Imputado h', 'Ausencia h', 'Pendiente h', 'Exceso h', 'Avisos'], ...datos], [
      ['Cumplimiento de horas', `${desde} a ${hasta}`],
      ['Unidad', 'horas'],
    ]),
  );
});
