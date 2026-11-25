// Vista de cartera y exportación, con el lenguaje del seguimiento: Planned, consumido (horas imputadas
// y ajustes; en el código, «everhour»), % done y, para los Managers, desvío, Actual, ETC y Remaining.

import { all } from '../db.ts';
import { get as ruta, htmlResp, descarga, type Ctx } from '../http.ts';
import { proyectosVisibles, puede, exigirVerProyectos } from '../auth.ts';
import { squadsDeProyectos } from './squads.ts';
import { html, md, pct, chip, horas, opciones, raw, type Raw } from '../html.ts';
import { pagina, barra } from '../vistas/layout.ts';
import { esFechaValida, hoyMadrid } from '../domain/fechas.ts';
import { mdDesdeMh } from '../domain/horas.ts';
import { aCsv, type Celda } from '../csv.ts';
import { cargarLineas, resumirProyectos, ESTADOS, textoEstado, textoModalidad, totalizar, type Linea, type ResumenProyecto, type Totales } from '../servicios/proyectos.ts';
import { aplicarOrdenManual, columnasPermitidas, columnasVisibles, comparar, ordenFilas, registrarTabla, type Columna } from '../servicios/preferencias.ts';
import { cabeceraOrdenable, selectorColumnas } from '../vistas/columnas.ts';
import { desglosePorProyecto, type FilaDesglose } from '../servicios/desglose.ts';
import { nombres } from '../servicios/catalogos.ts';

type Filtros = {
  q: string;
  modalidad: string;
  estado: string;
  cliente: string;
  responsable: string;
  squad: string;
  desde: string;
  hasta: string;
};

function leerFiltros(q: URLSearchParams): Filtros {
  const f = (k: string) => (q.get(k) ?? '').trim();
  return {
    q: f('q'),
    modalidad: f('modalidad'),
    estado: q.has('estado') ? f('estado') : 'activos',
    cliente: f('cliente'),
    responsable: f('responsable'),
    squad: f('squad'),
    desde: esFechaValida(f('desde')) ? f('desde') : '',
    hasta: esFechaValida(f('hasta')) ? f('hasta') : '',
  };
}

export type FilaCartera = { r: ResumenProyecto };

export function datosCartera(ctx: Ctx, f: Filtros): FilaCartera[] {
  const u = ctx.user!;
  const lineas = cargarLineas({ proyectos: proyectosVisibles(u) });
  const squadsProy = squadsDeProyectos();
  const texto = f.q.toLowerCase();
  let resumenes = resumirProyectos(lineas).filter(({ proyecto: p, lineas: ls }) => {
    if (f.estado === 'activos' && (p.estado === 'cerrado' || p.estado === 'cancelado')) return false;
    if (f.estado && f.estado !== 'activos' && p.estado !== f.estado) return false;
    if (f.modalidad && !ls.some((l) => l.modalidad === f.modalidad)) return false;
    if (f.cliente && p.cliente !== f.cliente) return false;
    if (f.responsable && String(p.responsable_id) !== f.responsable) return false;
    if (f.squad && !(squadsProy.get(p.id) ?? []).some((s) => String(s.id) === f.squad)) return false;
    if (f.desde && (p.fin ?? '9999') < f.desde) return false;
    if (f.hasta && (p.inicio ?? '0000') > f.hasta) return false;
    if (texto) {
      const campos = [p.codigo, p.nombre, p.cliente, ...ls.map((l) => l.nombre)];
      if (!campos.some((c) => c.toLowerCase().includes(texto))) return false;
    }
    return true;
  });
  resumenes = resumenes.sort((a, b) => a.proyecto.transversal - b.proyecto.transversal || a.proyecto.nombre.localeCompare(b.proyecto.nombre, 'es'));
  return resumenes.map((r) => ({ r }));
}

// Desglose de un proyecto por fase y perfil, agrupado por fase con su subtotal.
function tablaDesglose(filas: FilaDesglose[], H: number, nom: Map<number, string>, proyectoId: number): Raw {
  const nombre = (id: number | null) => (id ? (nom.get(id) ?? '—') : 'Sin clasificar');
  const fases = [...new Set(filas.map((f) => f.fase_id))];
  const celdas = (est: number, con: number, tieneEst: boolean) => {
    const e = mdDesdeMh(est, H);
    const c = mdDesdeMh(con, H);
    const dif = c - e;
    return html`<td class="n">${tieneEst ? md(e) : html`<span class="muted">—</span>`}</td><td class="n peq muted">${tieneEst ? horas(est) : ''}</td><td class="n">${md(c)}</td><td class="n peq muted">${horas(con)}</td>
      <td class="n">${tieneEst ? md(Math.max(0, e - c)) : ''}</td>
      <td class="n">${tieneEst ? chip(`${dif > 0 ? '+' : ''}${md(dif)}`, dif > 0.05 ? 'mal' : 'ok', 'Consumido − estimado: positivo = se ha pasado') : html`<span class="peq muted">sin estimar</span>`}</td>
      <td class="n">${tieneEst && e > 0 ? html`${pct((c / e) * 100, 0)}${barra((c / e) * 100)}` : ''}</td>`;
  };
  const totEst = filas.reduce((s, f) => s + f.estMh, 0);
  const totCon = filas.reduce((s, f) => s + f.conMh, 0);
  return html`<table class="tabla-desglose">
    <thead><tr><th>Fase · perfil</th><th class="n">Estimado MD</th><th class="n">Estimado h</th><th class="n">Consumido MD</th><th class="n">Consumido h</th><th class="n">Restante MD</th><th class="n" title="Consumido − estimado">Diferencia MD</th><th class="n">% consumido</th></tr></thead>
    <tbody>${fases.map((fase) => {
      // Dentro de cada fase, primero los perfiles en los que más se ha consumido.
      const de = filas.filter((f) => f.fase_id === fase).sort((a, b) => b.conMh - a.conMh);
      const est = de.reduce((s, f) => s + f.estMh, 0);
      const con = de.reduce((s, f) => s + f.conMh, 0);
      return html`<tr class="desglose-fase"><td><strong>${nombre(fase)}</strong></td>${celdas(est, con, est > 0)}</tr>
        ${de.map((f) => html`<tr><td class="desglose-perfil">${nombre(fase)} · ${nombre(f.perfil_id)}</td>${celdas(f.estMh, f.conMh, f.estMh > 0)}</tr>`)}`;
    })}</tbody>
    <tfoot><tr><td>Total</td>${celdas(totEst, totCon, totEst > 0)}</tr></tfoot>
  </table>
  <p class="peq muted" style="margin:6px 0 0">Estimado: la estimación interna por fase y perfil de la versión vigente (pestaña Presupuesto). <a href="/proyectos/${proyectoId}?tab=horas">Ver las horas del proyecto</a></p>`;
}

// Fila de la tabla: un proyecto (todas sus líneas) o una de sus líneas, debajo.
type FilaTabla = {
  r: ResumenProyecto;
  ls: Linea[];
  i: Totales;
  esLinea: boolean;
  squads: string[];
};
// valor: con qué se ordenan las filas al pulsar la cabecera.
type ColCartera = Columna & { th?: string; n?: boolean; celda: (f: FilaTabla) => Raw | string; valor: (f: FilaTabla) => number | string | null };

// MD → horas con la H del proyecto (milihoras, para formatearlas con horas()). El consumido se suma
// exacto desde las horas de sus líneas.
const enHoras = (f: FilaTabla, md: number | null) => (md === null ? null : Math.round(md * f.r.proyecto.horas_por_md * 1000));
const everhourMh = (f: FilaTabla) => f.ls.reduce((s, l) => s + l.seg.everhourMh, 0);

// Columnas de la cartera. Proyecto es fija; el resto, cada persona elige cuáles ver. Por defecto: los
// Managers ven Planned, Actual, Remaining, % done y desvío; el resto, Planned, consumido, % consumido y % done.
const COLUMNAS: ColCartera[] = [
  {
    clave: 'proyecto', valor: (f) => f.r.proyecto.nombre, titulo: 'Proyecto', fija: true,
    celda: (f) => {
      if (f.esLinea) return html`<span class="peq">↳ ${f.ls[0].nombre}</span>`;
      const p = f.r.proyecto;
      return html`<a href="/proyectos/${p.id}">${p.nombre}</a><div class="muted peq">${[p.cliente, ...f.squads, f.r.lineas.length > 1 ? `${f.r.lineas.length} líneas` : ''].filter(Boolean).join(' · ')}</div>
        ${f.r.avisos.length ? html`<div class="peq" style="color:var(--aviso)" title="${f.r.avisos.join(' · ')}">⚠ ${f.r.avisos[0]}${f.r.avisos.length > 1 ? ` (+${f.r.avisos.length - 1})` : ''}</div>` : ''}`;
    },
  },
  { clave: 'estado', valor: (f) => textoEstado(f.r.proyecto.estado), titulo: 'Estado', celda: (f) => (f.esLinea ? '' : chip(textoEstado(f.r.proyecto.estado), f.r.proyecto.estado === 'en_curso' ? 'info' : 'neutro')) },
  { clave: 'responsable', valor: (f) => f.r.proyecto.responsable ?? null, titulo: 'Responsable', oculta: true, celda: (f) => (f.esLinea ? '' : html`<span class="peq">${f.r.proyecto.responsable ?? ''}</span>`) },
  { clave: 'resp_avance', valor: (f) => f.r.proyecto.responsable_avance ?? null, titulo: 'Resp. avance', th: 'Quien pone el % de avance cada semana', oculta: true, celda: (f) => (f.esLinea || !f.r.proyecto.avance_semanal ? '' : html`<span class="peq">${f.r.proyecto.responsable_avance ?? html`<span class="muted">Leads del squad</span>`}</span>`) },
  { clave: 'modalidad', valor: (f) => [...new Set(f.ls.map((l) => textoModalidad(l.modalidad)))].join(' + '), titulo: 'Modalidad', oculta: true, celda: (f) => [...new Set(f.ls.map((l) => textoModalidad(l.modalidad)))].join(' + ') },
  { clave: 'planned', valor: (f) => f.i.plannedMd, titulo: 'Planned MD', th: 'MD contratados (versión vigente del presupuesto)', n: true, celda: (f) => md(f.i.plannedMd) },
  { clave: 'planned_h', valor: (f) => enHoras(f, f.i.plannedMd), titulo: 'Planned h', th: 'MD contratados en horas (MD × H del proyecto)', n: true, oculta: true, celda: (f) => horas(enHoras(f, f.i.plannedMd)) },
  { clave: 'consumido', valor: (f) => f.i.everhourMd, titulo: 'Consumido MD', th: 'Consumido: horas imputadas y ajustes', n: true, ocultaSiGestion: true, celda: (f) => md(f.i.everhourMd) },
  { clave: 'consumido_h', valor: (f) => everhourMh(f), titulo: 'Consumido h', th: 'Horas consumidas: imputadas y ajustes', n: true, oculta: true, celda: (f) => horas(everhourMh(f)) },
  { clave: 'consumo_pct', valor: (f) => f.i.consumoPct, titulo: '% consumido', th: 'Consumido / Planned', n: true, ocultaSiGestion: true, celda: (f) => html`${pct(f.i.consumoPct, 0)}${barra(f.i.consumoPct)}` },
  { clave: 'actual', valor: (f) => f.i.actualMd, titulo: 'Actual MD', th: 'Consumido + desvío', n: true, gestion: true, celda: (f) => md(f.i.actualMd) },
  { clave: 'actual_h', valor: (f) => enHoras(f, f.i.actualMd), titulo: 'Actual h', th: 'Consumido + desvío, en horas', n: true, gestion: true, oculta: true, celda: (f) => horas(enHoras(f, f.i.actualMd)) },
  { clave: 'remaining', valor: (f) => f.i.remainingMd, titulo: 'Remaining MD', th: 'Planned − Actual', n: true, gestion: true, celda: (f) => (f.i.remainingMd !== null && f.i.remainingMd < -0.05 ? html`<span class="chip chip-mal" title="Actual por encima de Planned">${md(f.i.remainingMd)}</span>` : md(f.i.remainingMd)) },
  { clave: 'remaining_h', valor: (f) => enHoras(f, f.i.remainingMd), titulo: 'Remaining h', th: 'Planned − Actual, en horas', n: true, gestion: true, oculta: true, celda: (f) => horas(enHoras(f, f.i.remainingMd)) },
  { clave: 'avance', valor: (f) => f.i.avancePct, titulo: '% done', th: 'Avance real de los entregables', n: true, celda: (f) => (f.ls.some((l) => l.modalidad === 'entregable') ? pct(f.i.avancePct, 0) : '') },
  { clave: 'etc', valor: (f) => f.i.etcMd, titulo: 'ETC MD', th: 'Planned × (1 − % done validado)', n: true, gestion: true, oculta: true, celda: (f) => md(f.i.etcMd) },
  { clave: 'etc_h', valor: (f) => enHoras(f, f.i.etcMd), titulo: 'ETC h', th: 'ETC en horas', n: true, gestion: true, oculta: true, celda: (f) => horas(enHoras(f, f.i.etcMd)) },
  {
    clave: 'desvio', valor: (f) => f.i.desvioMd, titulo: 'Desvío MD', th: 'Desvío aprobado por el Manager (Actual = consumido + desvío)', n: true, gestion: true,
    celda: (f) => (f.i.desvioMd ? html`<span style="color:var(${f.i.desvioMd < 0 ? '--mal' : '--texto'})">${f.i.desvioMd > 0 ? '+' : ''}${md(f.i.desvioMd)}</span>` : ''),
  },
  { clave: 'desvio_h', valor: (f) => enHoras(f, f.i.desvioMd), titulo: 'Desvío h', th: 'Desvío aprobado, en horas', n: true, gestion: true, oculta: true, celda: (f) => (f.i.desvioMd ? horas(enHoras(f, f.i.desvioMd)) : '') },
];
registrarTabla('proyectos', '/proyectos', COLUMNAS);

ruta('/proyectos', (ctx) => {
  const u = ctx.user!;
  exigirVerProyectos(u);
  const f = leerFiltros(ctx.query);
  const datos = datosCartera(ctx, f);
  const todos = datosCartera(ctx, { ...f, q: '', modalidad: '', estado: '', cliente: '', responsable: '', squad: '', desde: '', hasta: '' });
  const squadsProy = squadsDeProyectos();
  const squads = all<{ id: number; nombre: string }>('SELECT id, nombre FROM squads WHERE activo = 1 AND es_cross = 0 ORDER BY nombre');
  const valores = (fn: (r: ResumenProyecto) => string) => [...new Set(todos.map((d) => fn(d.r)).filter(Boolean))].sort();
  const responsables = new Map(todos.filter((d) => d.r.proyecto.responsable_id).map((d) => [String(d.r.proyecto.responsable_id), d.r.proyecto.responsable!]));

  const columnas = columnasVisibles(u, 'proyectos', COLUMNAS);
  // Orden de las filas: el de por defecto, por una columna (pulsando su cabecera) o manual.
  const orden = ordenFilas(u, 'proyectos', columnasPermitidas(u, COLUMNAS).map((c) => c.clave), ctx.query);
  let grupos = datos.map(({ r }) => {
    const squads = (squadsProy.get(r.proyecto.id) ?? []).map((s) => s.nombre);
    return { r, squads, f: { r, ls: r.lineas, i: totalizar(r.lineas), esLinea: false, squads } as FilaTabla };
  });
  if (orden.modo === 'columna') {
    const col = COLUMNAS.find((c) => c.clave === orden.clave)!;
    grupos.sort((a, b) => comparar(col.valor(a.f), col.valor(b.f), orden.dir));
  } else if (orden.modo === 'manual') grupos = aplicarOrdenManual(u.id, 'proyectos', grupos, (g) => g.r.proyecto.id);
  const manual = orden.modo === 'manual';
  const claseCelda = (c: ColCartera) => (c.n ? 'n' : '');
  // lineaDe: las líneas de un proyecto con varias van plegadas debajo de él (se despliegan con ▸).
  const fila = (f: FilaTabla, clase: string, grupo: number, controles: Raw | string = '', lineaDe?: number) =>
    html`<tr class="${clase}" data-grupo="${grupo}" ${controles ? raw('draggable="true"') : ''} ${lineaDe ? raw(`data-linea-de="${lineaDe}" hidden`) : ''}>${columnas.map((c, k) => html`<td class="${claseCelda(c)}">${k === 0 ? html`<div class="celda-proyecto"><span class="celda-controles">${controles}</span><div class="celda-texto">${c.celda(f)}</div></div>` : c.celda(f)}</td>`)}</tr>`;
  // Con ▸ se despliegan las líneas del proyecto (si tiene varias) y su desglose por fase y perfil.
  const desglose = desglosePorProyecto(grupos.flatMap((g) => g.r.lineas));
  const nom = nombres();
  const filas = grupos.map(({ r, squads, f }, k) => {
    const varias = r.lineas.length > 1;
    const id = r.proyecto.id;
    const mover = manual
      ? html`<span class="mover-fila"><span class="asa" title="Arrastra para mover">⠿</span>${k > 0 ? html`<button class="enlace" form="orden-filas" name="mover" value="${id}:arriba" aria-label="Subir ${r.proyecto.nombre}">↑</button>` : ''}${k < grupos.length - 1 ? html`<button class="enlace" form="orden-filas" name="mover" value="${id}:abajo" aria-label="Bajar ${r.proyecto.nombre}">↓</button>` : ''}</span>`
      : '';
    const filasDesglose = desglose.get(id) ?? [];
    const plegable = varias || filasDesglose.length > 0;
    const titulo = varias ? `Ver sus ${r.lineas.length} líneas${filasDesglose.length ? ' y el desglose por fase y perfil' : ''}` : 'Ver el desglose por fase y perfil';
    const boton = plegable
      ? html`<button type="button" class="enlace desplegar" data-desplegar="${id}" aria-expanded="false" title="${titulo}" aria-label="${titulo}">▸</button>`
      : html`<span class="desplegar-hueco"></span>`;
    return html`${fila(f, varias ? 'grupo' : '', id, html`${mover}${boton}`)}
      ${varias ? r.lineas.map((l) => fila({ r, ls: [l], i: totalizar([l]), esLinea: true, squads }, 'linea', id, '', id)) : ''}
      ${plegable ? html`<tr class="desglose" data-desglose="${id}" data-grupo="${id}" hidden><td colspan="${columnas.length}">${tablaDesglose(filasDesglose, r.proyecto.horas_por_md, nom, id)}</td></tr>` : ''}`;
  });
  const enlaceOrden = (modo: string) => {
    const q = new URLSearchParams(ctx.url.search);
    for (const x of ['ok', 'error', 'aviso', 'dir']) q.delete(x);
    q.set('orden', modo);
    return `?${q}`;
  };
  const volverSinOrden = (() => {
    const q = new URLSearchParams(ctx.url.search);
    for (const x of ['ok', 'error', 'aviso', 'orden', 'dir']) q.delete(x);
    return ctx.url.pathname + (q.size ? `?${q}` : '');
  })();

  // Totales de la cartera (sin el trabajo transversal).
  const todasLineas = datos.flatMap((d) => d.r.lineas).filter((l) => !l.proyecto.transversal);
  const total = totalizar(todasLineas);
  const gestion = puede(u, 'gestion');
  const masFiltros = !!(f.modalidad || f.cliente || f.responsable || f.desde || f.hasta);

  const params = ctx.url.search;
  const kpi = (etq: string, val: Raw | string, nota: Raw | string = '') => html`<div class="kpi"><div class="kpi-etq">${etq}</div><div class="kpi-val">${val}</div>${nota ? html`<div class="kpi-nota">${nota}</div>` : ''}</div>`;
  const cuerpo = html`
    <div class="entre">
      <div><h1>Proyectos</h1>
        <p class="sub">${datos.length} proyectos.</p></div>
      <div class="acciones">
        ${puede(u, 'gestion') ? html`<a class="boton" href="/proyectos/nuevo">Nuevo proyecto</a>` : ''}
        ${selectorColumnas(ctx, 'proyectos', COLUMNAS, columnas)}
        <a class="boton sec" href="/proyectos.csv${params}">Exportar CSV</a>
      </div>
    </div>

    <form class="filtros auto" method="get">
      <div class="texto"><label>Buscar</label><input type="search" name="q" value="${f.q}" placeholder="Nombre, código o cliente…"></div>
      <div><label>Estado</label><select name="estado">${opciones([{ valor: 'activos', texto: 'Activos' }, ...ESTADOS], f.estado, 'Todos')}</select></div>
      <div><label>Squad</label><select name="squad">${opciones(squads.map((s) => ({ valor: String(s.id), texto: s.nombre })), f.squad, 'Todos')}</select></div>
      <div><button class="boton sec">Filtrar</button></div>
      <details class="mas-filtros" ${masFiltros ? raw('open') : ''}><summary class="peq">Más filtros${masFiltros ? ' (activos)' : ''}</summary>
        <div class="filtros">
          <div><label>Modalidad</label><select name="modalidad">${opciones([{ valor: 'bolsa', texto: 'Bolsa de MD' }, { valor: 'entregable', texto: 'Entregable' }], f.modalidad, 'Todas')}</select></div>
          <div><label>Cliente</label><select name="cliente">${opciones(valores((r) => r.proyecto.cliente).map((v) => ({ valor: v, texto: v })), f.cliente, 'Todos')}</select></div>
          <div><label>Responsable</label><select name="responsable">${opciones([...responsables].map(([v, t]) => ({ valor: v, texto: t })), f.responsable, 'Todos')}</select></div>
          <div><label>Activos desde</label><input type="date" name="desde" value="${f.desde}"></div>
          <div><label>Activos hasta</label><input type="date" name="hasta" value="${f.hasta}"></div>
        </div></details>
    </form>

    <div class="kpis">
      ${kpi('Planned', `${md(total.plannedMd)} MD`, total.lineasSinPlanned ? `${total.lineasSinPlanned} líneas sin MD contratados` : '')}
      ${gestion
        ? html`${kpi('Actual', `${md(total.actualMd)} MD`, `Consumido ${md(total.everhourMd)} + desvío ${md(total.desvioMd)}`)}
            ${kpi('Remaining', `${md(total.remainingMd)} MD`, 'Planned − Actual')}`
        : html`${kpi('Consumido', `${md(total.everhourMd)} MD`, 'Horas imputadas y ajustes')}${kpi('% consumido', pct(total.consumoPct, 0), 'Consumido / Planned')}`}
    </div>

    <div class="orden-filas fila peq">
      <span class="muted">Orden:</span>
      <a href="${enlaceOrden('defecto')}" class="${orden.modo === 'defecto' ? 'activo' : ''}">Por nombre</a>
      <a href="${enlaceOrden('manual')}" class="${manual ? 'activo' : ''}" title="Mueve los proyectos arrastrándolos o con ↑ ↓">Manual</a>
      ${orden.modo === 'columna' ? html`<span class="activo">Por ${COLUMNAS.find((c) => c.clave === orden.clave)!.titulo.toLowerCase()} ${orden.dir === 'asc' ? '▲' : '▼'}</span>` : ''}
      <span class="muted">· Pulsa una cabecera para ordenar por esa columna${manual ? '; arrastra las filas (o usa ↑ ↓) para moverlas' : ''}.</span>
    </div>
    ${manual
      ? html`<form method="post" action="/preferencias/filas" id="orden-filas"><input type="hidden" name="tabla" value="proyectos"><input type="hidden" name="volver" value="${volverSinOrden}">
          ${grupos.map((g) => html`<input type="hidden" name="id" value="${g.r.proyecto.id}">`)}</form>`
      : ''}
    <div class="fila peq" style="justify-content:flex-end;margin:-4px 0 6px"><button type="button" class="enlace" data-desplegar-todo>▸ Desplegar todos</button><button type="button" class="enlace" data-plegar-todo>▾ Plegar todos</button></div>
    <div class="tabla-envoltura">
      <table class="${manual ? 'filas-movibles' : ''}">
        <thead><tr>${columnas.map((c) => cabeceraOrdenable(ctx, c, orden, c.n ? 'n' : ''))}</tr></thead>
        <tbody>${filas.length ? filas : html`<tr><td colspan="${columnas.length}" class="muted">Ningún proyecto con estos filtros.</td></tr>`}</tbody>
      </table>
    </div>
  `;
  return htmlResp(pagina(ctx, 'Proyectos', cuerpo, { activo: 'proyectos', ancho: true }));
});

ruta('/proyectos.csv', (ctx) => {
  exigirVerProyectos(ctx.user);
  const f = leerFiltros(ctx.query);
  const datos = datosCartera(ctx, f);
  const cab: Celda[] = [
    'Código', 'Proyecto', 'Línea', 'Cliente', 'Estado', 'Responsable', 'Modalidad',
    'H por MD', 'Planned MD', 'Versión vigente', 'Horas imputadas', 'Ajustes horas', 'Consumido MD', '% consumido', '% done', 'Fecha avance',
  ];
  // El seguimiento para el cliente (desvío, Actual, ETC, Remaining) solo lo ve el Manager.
  const seguimiento = puede(ctx.user, 'gestion');
  if (seguimiento) cab.push('Desvío MD', 'Actual MD', 'ETC MD', 'Remaining MD');
  const filas: Celda[][] = [cab];
  for (const { r } of datos) {
    r.lineas.forEach((l) => {
      const p = l.proyecto;
      const fila: Celda[] = [
        p.codigo, p.nombre, l.nombre, p.cliente, textoEstado(p.estado), p.responsable, textoModalidad(l.modalidad),
        p.horas_por_md, l.seg.plannedMd, l.vigente?.numero, l.imputadoMh / 1000, l.ajustesMh / 1000, l.seg.everhourMd, l.seg.consumoPct, l.seg.avancePct, l.avance?.fecha,
        ...(seguimiento ? [l.desvio.desvioMd, l.desvio.actualMd, l.desvio.etcMd, l.desvio.remainingMd] : []),
      ];
      filas.push(fila);
    });
  }
  const meta: [string, Celda][] = [
    ['Tempo · cartera de proyectos', ''],
    ['Fecha', hoyMadrid()],
    ['Unidad', 'MD (horas / H por MD del proyecto)'],
    ['Planned', 'MD contratados, versión vigente'],
    ['Filtros', Object.entries(f).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(', ') || 'ninguno'],
  ];
  return descarga(`cartera-${hoyMadrid()}.csv`, 'text/csv; charset=utf-8', aCsv(filas, meta));
});

export function proyectosParaSelect(ctx: Ctx) {
  const v = proyectosVisibles(ctx.user!);
  return all<{ id: number; codigo: string; nombre: string }>('SELECT id, codigo, nombre FROM proyectos ORDER BY transversal, nombre').filter(
    (p) => v === 'todos' || v.has(p.id),
  );
}
