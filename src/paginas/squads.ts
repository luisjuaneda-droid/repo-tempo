// Squads: equipos de trabajo con sus proyectos. Qué consume cada squad, en qué proyectos
// imputan sus miembros y gestión de miembros y proyectos vinculados.

import { all, auditar, get, run, tx } from '../db.ts';
import { get as ruta, post, htmlResp, redirigir, conAviso, peticionInvalida, noEncontrado, prohibido, type Ctx, type Usuario } from '../http.ts';
import { esManager, exigir, puede, squadsDe } from '../auth.ts';
import { html, md, pct, horas, chip, fecha, opciones, type Raw } from '../html.ts';
import { pagina, barra } from '../vistas/layout.ts';
import { esFechaValida, hoyMadrid, sumarDias, formatFecha } from '../domain/fechas.ts';
import { mdDesdeMh } from '../domain/horas.ts';
import { cargarLineas, resumirProyectos, textoEstado, textoModalidad } from '../servicios/proyectos.ts';

type Squad = { id: number; nombre: string; descripcion: string; es_cross: number; activo: number; manager_id: number | null };

export function squadsDeProyectos(): Map<number, { id: number; nombre: string }[]> {
  const m = new Map<number, { id: number; nombre: string }[]>();
  for (const r of all<{ proyecto_id: number; id: number; nombre: string }>(
    'SELECT pq.proyecto_id, s.id, s.nombre FROM proyecto_squads pq JOIN squads s ON s.id = pq.squad_id WHERE s.activo = 1 ORDER BY s.nombre',
  )) m.set(r.proyecto_id, [...(m.get(r.proyecto_id) ?? []), { id: r.id, nombre: r.nombre }]);
  return m;
}

// Los squads solo los consultan (y gestionan) los Managers.
const SOLO_MANAGERS = 'Los squads solo los consultan los Managers';

function squadVisible(ctx: Ctx): Squad {
  const u = ctx.user!;
  const s = get<Squad>('SELECT * FROM squads WHERE id = ?', Number(ctx.params.id));
  if (!s) throw noEncontrado('Squad no encontrado');
  if (!esManager(u)) throw prohibido(SOLO_MANAGERS);
  return s;
}

// Lista de casillas con buscador (el buscador filtra con JavaScript; sin él se ve la lista entera).
function listaCheck(nombre: string, buscar: string, items: { valor: number; texto: Raw; detalle: string }[]): Raw {
  return html`<input type="search" class="filtro-lista" placeholder="${buscar}" aria-label="${buscar}">
    <div class="lista-check">${items.map((i) => html`<label><input type="checkbox" name="${nombre}" value="${i.valor}"> <span>${i.texto}${i.detalle ? html` <span class="muted peq">${i.detalle}</span>` : ''}</span></label>`)}</div>`;
}

const PERIODOS = [
  { valor: 'mes', texto: 'Este mes' },
  { valor: 'mes_anterior', texto: 'Mes anterior' },
  { valor: '3_meses', texto: 'Últimos 3 meses' },
  { valor: 'anio', texto: 'Este año' },
];

function rango(periodo: string, hoy: string): [string, string] {
  const inicioMes = `${hoy.slice(0, 7)}-01`;
  if (periodo === 'mes_anterior') return [`${sumarDias(inicioMes, -1).slice(0, 7)}-01`, sumarDias(inicioMes, -1)];
  if (periodo === '3_meses') return [sumarDias(hoy, -90), hoy];
  if (periodo === 'anio') return [`${hoy.slice(0, 4)}-01-01`, hoy];
  return [inicioMes, hoy];
}

ruta('/squads', (ctx) => {
  const u = ctx.user!;
  if (!esManager(u)) throw prohibido(SOLO_MANAGERS);
  const hoy = hoyMadrid();
  const [desde, hasta] = rango('mes', hoy);
  const mios = new Set(squadsDe(u.id).map((s) => s.id));
  const squads = all<Squad & { miembros: number; proyectos: number; mh: number | null; manager: string | null }>(
    `SELECT s.*, (SELECT nombre FROM personas WHERE id = s.manager_id) AS manager,
       (SELECT COUNT(DISTINCT ps.persona_id) FROM persona_squads ps WHERE ps.squad_id = s.id AND ps.desde <= ?1 AND (ps.hasta IS NULL OR ps.hasta >= ?1)) AS miembros,
       (SELECT COUNT(*) FROM proyecto_squads pq WHERE pq.squad_id = s.id) AS proyectos,
       (SELECT SUM(i.mh) FROM imputaciones i JOIN persona_squads ps ON ps.persona_id = i.persona_id AND ps.squad_id = s.id
          AND i.fecha >= ps.desde AND (ps.hasta IS NULL OR i.fecha <= ps.hasta) WHERE i.fecha BETWEEN ?2 AND ?3) AS mh
     FROM squads s ORDER BY s.activo DESC, s.es_cross, s.nombre`,
    hoy,
    desde,
    hasta,
  );
  const cuerpo = html`
    <h1>Squads</h1>
    <p class="sub">Equipos de trabajo y sus proyectos. Horas del mes en curso imputadas por los miembros de cada squad.</p>
    <div class="rejilla">${squads.map(
      (s) => html`<a class="tarjeta" href="/squads/${s.id}" style="color:inherit;text-decoration:none">
        <h3>${s.nombre} ${s.es_cross ? chip('Cross', 'info') : ''} ${mios.has(s.id) ? chip('Mi squad', 'ok') : ''} ${s.activo ? '' : chip('Inactivo', 'neutro')}</h3>
        <p class="muted peq">${s.descripcion}${s.manager ? html`<br>Manager: ${s.manager}` : ''}</p>
        <div class="kpis" style="margin:8px 0 0">
          <div class="kpi"><div class="kpi-etq">Miembros</div><div class="kpi-val">${s.miembros}</div></div>
          <div class="kpi"><div class="kpi-etq">Proyectos</div><div class="kpi-val">${s.es_cross ? 'Todos' : s.proyectos}</div></div>
          <div class="kpi"><div class="kpi-etq">Horas este mes</div><div class="kpi-val">${horas(s.mh ?? 0)}</div></div>
        </div></a>`,
    )}</div>
    ${squads.length ? '' : html`<p class="muted">No perteneces a ningún squad.</p>`}
    ${puede(u, 'gestion')
      ? html`<form method="post" action="/squads" class="tarjeta campos">
          <div><label>Nuevo squad</label><input type="text" name="nombre" required></div>
          <div class="campo-ancho"><label>Descripción</label><input type="text" name="descripcion"></div>
          <div><label>Tipo</label><select name="es_cross">${opciones([{ valor: 0, texto: 'Squad de proyectos' }, { valor: 1, texto: 'Cross: ve todos los proyectos' }], 0)}</select></div>
          <div style="align-self:end"><button class="boton sec">Crear squad</button></div>
        </form>`
      : ''}`;
  return htmlResp(pagina(ctx, 'Squads', cuerpo, { activo: 'squads' }));
});

post('/squads', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const nombre = (ctx.form.get('nombre') ?? '').trim();
  if (!nombre || get('SELECT id FROM squads WHERE nombre = ?', nombre)) throw peticionInvalida('Nombre vacío o repetido');
  const esCross = ctx.form.get('es_cross') === '1' ? 1 : 0;
  const id = tx(() => {
    const id = run('INSERT INTO squads (nombre, descripcion, es_cross) VALUES (?, ?, ?)', nombre, (ctx.form.get('descripcion') ?? '').trim(), esCross);
    auditar({ autorId: u.id, entidad: 'squad', entidadId: id, accion: 'crear', despues: { nombre, esCross } });
    return id;
  });
  return redirigir(conAviso(`/squads/${id}`, 'ok', 'Squad creado: añade sus miembros y proyectos'));
});

ruta('/squads/:id', (ctx) => {
  const u = ctx.user!;
  const s = squadVisible(ctx);
  const hoy = hoyMadrid();
  const periodo = PERIODOS.some((p) => p.valor === ctx.query.get('periodo')) ? ctx.query.get('periodo')! : 'mes';
  const [desde, hasta] = rango(periodo, hoy);
  const gestion = puede(u, 'gestion'); // vincular y desvincular proyectos
  const admin = puede(u, 'gestion');

  const miembros = all<{ id: number; persona_id: number; nombre: string; perfil: string | null; rol: Usuario['rol']; desde: string; hasta: string | null }>(
    `SELECT ps.id, p.id AS persona_id, p.nombre, c.nombre AS perfil, p.rol, ps.desde, ps.hasta FROM persona_squads ps
     JOIN personas p ON p.id = ps.persona_id LEFT JOIN catalogo c ON c.id = p.perfil_id
     WHERE ps.squad_id = ? ORDER BY (ps.hasta IS NOT NULL AND ps.hasta < ?), p.nombre`,
    s.id,
    hoy,
  );
  const vigentes = miembros.filter((m) => !m.hasta || m.hasta >= hoy);
  const proyectosSquad = all<{ proyecto_id: number }>('SELECT proyecto_id FROM proyecto_squads WHERE squad_id = ?', s.id).map((r) => r.proyecto_id);
  const enSquad = new Set(proyectosSquad);

  // Horas del periodo imputadas por quien era miembro del squad en la fecha de cada registro.
  const regs = all<{ persona_id: number; fecha: string; proyecto_id: number; codigo: string; proyecto: string; transversal: number; H: number; mh: number }>(
    `SELECT i.persona_id, i.fecha, p.id AS proyecto_id, p.codigo, p.nombre AS proyecto, p.transversal, p.horas_por_md AS H, i.mh
     FROM imputaciones i JOIN persona_squads ps ON ps.persona_id = i.persona_id AND ps.squad_id = ?
       AND i.fecha >= ps.desde AND (ps.hasta IS NULL OR i.fecha <= ps.hasta)
     JOIN lineas l ON l.id = i.linea_id JOIN proyectos p ON p.id = l.proyecto_id
     WHERE i.fecha BETWEEN ? AND ?`,
    s.id,
    desde,
    hasta,
  );
  type Destino = { codigo: string; proyecto: string; proyecto_id: number; tipo: 'squad' | 'otro' | 'transversal'; mh: number; md: number };
  const destinos = new Map<number, Destino>();
  const porPersona = new Map<number, number>();
  let total = 0;
  let totalMd = 0;
  for (const r of regs) {
    let d = destinos.get(r.proyecto_id);
    if (!d) destinos.set(r.proyecto_id, (d = { codigo: r.codigo, proyecto: r.proyecto, proyecto_id: r.proyecto_id, tipo: r.transversal ? 'transversal' : enSquad.has(r.proyecto_id) || s.es_cross ? 'squad' : 'otro', mh: 0, md: 0 }));
    d.mh += r.mh;
    d.md += mdDesdeMh(r.mh, r.H);
    total += r.mh;
    totalMd += mdDesdeMh(r.mh, r.H);
    porPersona.set(r.persona_id, (porPersona.get(r.persona_id) ?? 0) + r.mh);
  }
  const lista = [...destinos.values()].sort((a, b) => b.mh - a.mh);
  const enPropios = lista.filter((d) => d.tipo === 'squad').reduce((x, d) => x + d.mh, 0);

  // Proyectos del squad (si es cross, los proyectos en los que imputan sus miembros) con sus indicadores.
  const idsTabla = new Set(s.es_cross ? lista.filter((d) => d.tipo !== 'transversal').map((d) => d.proyecto_id) : proyectosSquad);
  const resumenes = resumirProyectos(cargarLineas({ proyectos: idsTabla }));
  const horasPeriodoProyecto = new Map(
    all<{ proyecto_id: number; mh: number }>(
      `SELECT l.proyecto_id, SUM(i.mh) AS mh FROM imputaciones i JOIN lineas l ON l.id = i.linea_id WHERE i.fecha BETWEEN ? AND ? GROUP BY 1`,
      desde,
      hasta,
    ).map((r) => [r.proyecto_id, r.mh]),
  );
  // Otros squads (activos) de cada persona hoy y de cada proyecto: una persona y un proyecto pueden estar en varios.
  const squadsPersona = new Map<number, { id: number; nombre: string }[]>();
  for (const r of all<{ persona_id: number; id: number; nombre: string }>(
    `SELECT ps.persona_id, s.id, s.nombre FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id
     WHERE s.activo = 1 AND ps.desde <= ?1 AND (ps.hasta IS NULL OR ps.hasta >= ?1) ORDER BY s.nombre`,
    hoy,
  )) squadsPersona.set(r.persona_id, [...(squadsPersona.get(r.persona_id) ?? []), { id: r.id, nombre: r.nombre }]);
  const squadsProyecto = squadsDeProyectos();
  const otros = (lista: { id: number; nombre: string }[] | undefined) => (lista ?? []).filter((x) => x.id !== s.id);
  const enlacesSquads = (lista: { id: number; nombre: string }[]) => lista.map((x) => html` <a href="/squads/${x.id}">${chip(x.nombre, 'neutro')}</a>`);
  const vinculables = gestion
    ? all<{ id: number; codigo: string; nombre: string; estado: string }>('SELECT id, codigo, nombre, estado FROM proyectos WHERE transversal = 0 ORDER BY nombre').filter((p) => !enSquad.has(p.id))
    : [];
  const personas = admin
    ? all<{ id: number; nombre: string; perfil: string | null }>(
        'SELECT p.id, p.nombre, c.nombre AS perfil FROM personas p LEFT JOIN catalogo c ON c.id = p.perfil_id WHERE p.baja IS NULL OR p.baja >= ? ORDER BY p.nombre',
        hoy,
      ).filter((p) => !vigentes.some((m) => m.persona_id === p.id))
    : [];
  const antiguos = miembros.filter((m) => m.hasta && m.hasta < hoy);
  const gestionProyectos = gestion && !s.es_cross;

  const cuerpo = html`
    <p class="muted peq"><a href="/squads">Squads</a> ›</p>
    <div class="entre"><div><h1>${s.nombre} ${s.es_cross ? chip('Cross', 'info') : ''}</h1>
      <p class="sub">${s.descripcion}${s.descripcion ? ' · ' : ''}Manager: <strong>${get<{ nombre: string }>('SELECT nombre FROM personas WHERE id = ?', s.manager_id ?? 0)?.nombre ?? 'sin asignar'}</strong> (valida los avances de sus proyectos)</p></div></div>
    <div class="tabs" style="margin-top:0">${PERIODOS.map((p) => html`<a href="/squads/${s.id}?periodo=${p.valor}" class="${p.valor === periodo ? 'activo' : ''}">${p.texto}</a>`)}</div>
    <p class="muted">Del ${formatFecha(desde)} al ${formatFecha(hasta)} · horas imputadas por quien era miembro del squad en cada fecha.</p>
    <div class="kpis">
      <div class="kpi"><div class="kpi-etq">Miembros</div><div class="kpi-val">${vigentes.length}</div></div>
      <div class="kpi"><div class="kpi-etq">Horas del periodo</div><div class="kpi-val">${horas(total)} h</div><div class="kpi-nota">${md(totalMd)} MD</div></div>
      ${!s.es_cross ? html`<div class="kpi"><div class="kpi-etq">En proyectos del squad</div><div class="kpi-val">${pct(total ? (enPropios / total) * 100 : null, 0)}</div><div class="kpi-nota">${horas(total - enPropios)} h fuera</div></div>` : ''}
    </div>

    <h2>${s.es_cross ? 'Proyectos en los que imputan sus miembros' : 'Proyectos del squad'}</h2>
    <div class="tabla-envoltura"><table>
      <thead><tr>${gestionProyectos ? html`<th></th>` : ''}<th>Proyecto</th><th>Estado</th><th>Modalidad</th><th class="n">Planned MD</th><th class="n">Consumido MD</th><th class="n">% consumido</th><th class="n">% done</th>${gestion ? html`<th class="n">Desvío MD</th><th class="n">Actual MD</th><th class="n">Remaining MD</th>` : ''}<th class="n">Horas del periodo</th></tr></thead>
      <tbody>${resumenes.length ? resumenes.map((r) => {
        const p = r.proyecto;
        const t = r.total;
        const tambien = otros(squadsProyecto.get(p.id));
        return html`<tr>${gestionProyectos ? html`<td><input type="checkbox" name="proyecto_id" value="${p.id}" form="quitar-proyectos" aria-label="Seleccionar ${p.nombre}"></td>` : ''}
          <td><a href="/proyectos/${p.id}">${p.nombre}</a>${tambien.length ? html`<div class="peq muted">También en${enlacesSquads(tambien)}</div>` : ''}</td><td>${textoEstado(p.estado)}</td>
          <td>${[...new Set(r.lineas.map((l) => textoModalidad(l.modalidad)))].join(' + ')}</td>
          <td class="n">${md(t.plannedMd)}</td><td class="n">${md(t.everhourMd)}</td><td class="n">${pct(t.consumoPct, 0)}${barra(t.consumoPct)}</td>
          <td class="n">${t.avancePct !== null ? pct(t.avancePct, 0) : ''}</td>
          ${gestion ? html`<td class="n">${t.desvioMd ? `${t.desvioMd > 0 ? '+' : ''}${md(t.desvioMd)}` : ''}</td><td class="n">${md(t.actualMd)}</td><td class="n">${md(t.remainingMd)}</td>` : ''}
          <td class="n">${horas(horasPeriodoProyecto.get(p.id) ?? 0)}</td></tr>`;
      }) : html`<tr><td colspan="12" class="muted">${s.es_cross ? 'Sus miembros no han imputado en este periodo.' : 'Sin proyectos vinculados.'}</td></tr>`}</tbody>
    </table></div>
    ${gestionProyectos
      ? html`<div class="gestion-squad">
          ${resumenes.length
            ? html`<form method="post" action="/squads/${s.id}/proyectos/quitar" id="quitar-proyectos" data-confirmar="¿Desvincular los proyectos marcados? Los miembros del squad dejarán de verlos si no los tienen asignados o por otro squad.">
                <button class="boton sec">Desvincular los marcados</button></form>`
            : ''}
          ${vinculables.length
            ? html`<details><summary>Vincular proyectos</summary>
                <form method="post" action="/squads/${s.id}/proyectos" class="tarjeta">
                  ${listaCheck('proyecto_id', 'Buscar proyecto…', vinculables.map((p) => ({
                    valor: p.id,
                    texto: html`${p.nombre}`,
                    detalle: [textoEstado(p.estado), ...(squadsProyecto.get(p.id) ?? []).map((x) => x.nombre)].join(' · '),
                  })))}
                  <div class="fila" style="margin-top:10px"><button class="boton">Vincular los marcados</button>
                    <span class="ayuda">Un proyecto puede estar en varios squads; los miembros de todos ellos lo ven e imputan en él.</span></div>
                </form></details>`
            : ''}
        </div>`
      : ''}

    <div class="tarjeta" style="margin-top:16px"><h3>Miembros (${vigentes.length})</h3>
      <div class="tabla-envoltura"><table><thead><tr>${admin ? html`<th></th>` : ''}<th>Persona</th><th>Perfil</th><th>Tipo de usuario</th><th>También en</th><th>Desde</th><th class="n">Horas del periodo</th></tr></thead>
      <tbody>${vigentes.length ? vigentes.map((m) => html`<tr>${admin ? html`<td><input type="checkbox" name="mid" value="${m.id}" form="quitar-miembros" aria-label="Seleccionar ${m.nombre}"></td>` : ''}
          <td>${admin ? html`<a href="/config/personas/${m.persona_id}">${m.nombre}</a>` : m.nombre}</td><td>${m.perfil ?? ''}</td><td>${m.rol === 'lead' ? chip('Lead', 'info') : m.rol === 'manager' ? 'Manager' : ''}</td>
          <td>${enlacesSquads(otros(squadsPersona.get(m.persona_id)))}</td>
          <td>${fecha(m.desde)}${m.hasta ? html` → ${fecha(m.hasta)}` : ''}</td><td class="n">${horas(porPersona.get(m.persona_id) ?? 0)}</td></tr>`)
        : html`<tr><td colspan="7" class="muted">Sin miembros.</td></tr>`}</tbody></table></div>
      ${admin
        ? html`<div class="gestion-squad">
            ${vigentes.length
              ? html`<form method="post" action="/squads/${s.id}/miembros/quitar" id="quitar-miembros" class="fila" data-confirmar="¿Sacar del squad a las personas marcadas? Dejarán de ver sus proyectos si no los tienen asignados o por otro squad.">
                  <label style="margin:0">Salen el</label><input type="date" name="hasta" value="${hoy}" style="width:auto">
                  <button class="boton sec">Sacar a los marcados</button></form>`
              : ''}
            ${personas.length
              ? html`<details><summary>Añadir personas</summary>
                  <form method="post" action="/squads/${s.id}/miembros" class="tarjeta">
                    ${listaCheck('persona_id', 'Buscar persona…', personas.map((p) => ({
                      valor: p.id,
                      texto: html`${p.nombre}`,
                      detalle: [p.perfil ?? '', ...(squadsPersona.get(p.id) ?? []).map((x) => x.nombre)].filter(Boolean).join(' · '),
                    })))}
                    <div class="fila" style="margin-top:10px"><label style="margin:0">Entran el</label><input type="date" name="desde" value="${hoy}" style="width:auto">
                      <button class="boton">Añadir las marcadas</button></div>
                  </form></details>`
              : ''}
            <p class="ayuda">Una persona puede estar en varios squads a la vez: ve e imputa en los proyectos de todos ellos. Sacarla no borra su historial: las fechas conservan a qué squads pertenecía cada hora.</p>
          </div>`
        : ''}
      ${antiguos.length
        ? html`<details><summary>Antiguos miembros (${antiguos.length})</summary>
            <table><thead><tr><th>Persona</th><th>Perfil</th><th>Periodo</th><th class="n">Horas del periodo</th></tr></thead>
            <tbody>${antiguos.map((m) => html`<tr class="muted"><td>${m.nombre}</td><td>${m.perfil ?? ''}</td><td>${fecha(m.desde)} → ${fecha(m.hasta)}</td><td class="n">${horas(porPersona.get(m.persona_id) ?? 0)}</td></tr>`)}</tbody></table></details>`
        : ''}
    </div>

    <div class="tarjeta"><h3>En qué imputan sus miembros</h3>
      <table><thead><tr><th>Proyecto</th><th class="n">Horas</th><th class="n">MD</th><th class="n">%</th></tr></thead>
      <tbody>${lista.length ? lista.map((d) => html`<tr><td>${d.proyecto} ${d.tipo === 'otro' ? chip('Fuera del squad', 'aviso') : d.tipo === 'transversal' ? chip('Transversal', 'neutro') : ''}</td>
        <td class="n">${horas(d.mh)}</td><td class="n">${md(d.md)}</td><td class="n">${pct(total ? (d.mh / total) * 100 : null, 0)}</td></tr>`) : html`<tr><td colspan="4" class="muted">Sin horas en este periodo.</td></tr>`}</tbody></table></div>
    ${admin
      ? html`<form method="post" action="/squads/${s.id}" class="tarjeta campos">
          <div><label>Nombre</label><input type="text" name="nombre" value="${s.nombre}" required></div>
          <div class="campo-ancho"><label>Descripción</label><input type="text" name="descripcion" value="${s.descripcion}"></div>
          <div><label>Tipo</label><select name="es_cross">${opciones([{ valor: 0, texto: 'Squad de proyectos' }, { valor: 1, texto: 'Cross: sus Leads ven todo' }], s.es_cross)}</select></div>
          <div><label>Manager asignado</label><select name="manager_id">${opciones(all<{ id: number; nombre: string }>("SELECT id, nombre FROM personas WHERE rol = 'manager' ORDER BY nombre").map((m) => ({ valor: m.id, texto: m.nombre })), s.manager_id, 'Sin asignar')}</select></div>
          <div><label>Estado</label><select name="activo">${opciones([{ valor: 1, texto: 'Activo' }, { valor: 0, texto: 'Inactivo' }], s.activo)}</select></div>
          <div style="align-self:end"><button class="boton sec">Guardar</button></div></form>`
      : ''}`;
  return htmlResp(pagina(ctx, s.nombre, cuerpo, { activo: 'squads', ancho: true }));
});

post('/squads/:id', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  const nombre = (ctx.form.get('nombre') ?? '').trim() || s.nombre;
  if (nombre !== s.nombre && get('SELECT id FROM squads WHERE nombre = ? AND id <> ?', nombre, s.id)) throw peticionInvalida('Ya hay un squad con ese nombre');
  const managerId = Number(ctx.form.get('manager_id')) || null;
  if (managerId && !get("SELECT 1 FROM personas WHERE id = ? AND rol = 'manager'", managerId)) throw peticionInvalida('El Manager asignado debe tener el tipo de usuario Manager');
  const datos = { nombre, descripcion: (ctx.form.get('descripcion') ?? '').trim(), es_cross: ctx.form.get('es_cross') === '1' ? 1 : 0, activo: ctx.form.get('activo') === '0' ? 0 : 1, manager_id: managerId };
  tx(() => {
    run('UPDATE squads SET nombre = ?, descripcion = ?, es_cross = ?, activo = ?, manager_id = ? WHERE id = ?', datos.nombre, datos.descripcion, datos.es_cross, datos.activo, datos.manager_id, s.id);
    auditar({ autorId: u.id, entidad: 'squad', entidadId: s.id, accion: 'modificar', antes: s, despues: datos });
  });
  return redirigir(conAviso(`/squads/${s.id}`, 'ok', 'Squad guardado'));
});

// Ids marcados en un formulario de casillas.
const marcados = (ctx: Ctx, campo: string) => [...new Set(ctx.form.getAll(campo).map(Number).filter((x) => x > 0))];

// Añade a varias personas al squad desde una fecha. Se saltan las que ya son miembros en esa fecha.
post('/squads/:id/miembros', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  const ids = marcados(ctx, 'persona_id');
  const desde = esFechaValida(ctx.form.get('desde') ?? '') ? ctx.form.get('desde')! : hoyMadrid();
  if (!ids.length) throw peticionInvalida('Marca al menos una persona');
  let añadidas = 0;
  tx(() => {
    for (const personaId of ids) {
      if (!get('SELECT id FROM personas WHERE id = ?', personaId)) throw peticionInvalida('Persona no válida');
      if (get('SELECT id FROM persona_squads WHERE persona_id = ? AND squad_id = ? AND (hasta IS NULL OR hasta >= ?)', personaId, s.id, desde)) continue;
      const id = run('INSERT INTO persona_squads (persona_id, squad_id, desde) VALUES (?, ?, ?)', personaId, s.id, desde);
      auditar({ autorId: u.id, entidad: 'squad_miembro', entidadId: id, accion: 'añadir', despues: { squad: s.nombre, persona: personaId, desde } });
      añadidas++;
    }
  });
  const saltadas = ids.length - añadidas;
  return redirigir(conAviso(`/squads/${s.id}`, 'ok', `${añadidas === 1 ? '1 persona añadida' : `${añadidas} personas añadidas`}${saltadas ? ` (${saltadas} ya eran miembros)` : ''}`));
});

// Saca a varios miembros del squad en una fecha (último día como miembro). Si sale el mismo día
// en que entró y ese día aún no ha pasado, se entiende que se añadió por error y se borra.
post('/squads/:id/miembros/quitar', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  const ids = marcados(ctx, 'mid');
  if (!ids.length) throw peticionInvalida('Marca al menos una persona');
  const hoy = hoyMadrid();
  const hasta = esFechaValida(ctx.form.get('hasta') ?? '') ? ctx.form.get('hasta')! : hoy;
  tx(() => {
    for (const mid of ids) {
      const m = get<{ id: number; persona_id: number; desde: string }>('SELECT id, persona_id, desde FROM persona_squads WHERE id = ? AND squad_id = ?', mid, s.id);
      if (!m) throw peticionInvalida('Miembro no válido');
      if (hasta < m.desde) throw peticionInvalida(`La fecha de salida es anterior a la de entrada (${formatFecha(m.desde)})`);
      if (hasta === m.desde && m.desde >= hoy) {
        run('DELETE FROM persona_squads WHERE id = ?', m.id);
        auditar({ autorId: u.id, entidad: 'squad_miembro', entidadId: m.id, accion: 'borrar', antes: { squad: s.nombre, persona: m.persona_id, desde: m.desde } });
      } else {
        run('UPDATE persona_squads SET hasta = ? WHERE id = ?', hasta, m.id);
        auditar({ autorId: u.id, entidad: 'squad_miembro', entidadId: m.id, accion: 'sacar', despues: { squad: s.nombre, persona: m.persona_id, hasta } });
      }
    }
  });
  // Desde la ficha de la persona se vuelve a ella.
  const volver = /^\/config\/personas\/\d+$/.test(ctx.form.get('volver') ?? '') ? ctx.form.get('volver')! : `/squads/${s.id}`;
  return redirigir(conAviso(volver, 'ok', `${ids.length === 1 ? 'Sale 1 persona' : `Salen ${ids.length} personas`} de ${s.nombre} el ${formatFecha(hasta)}`));
});

post('/squads/:id/proyectos', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  if (s.es_cross) throw peticionInvalida('Un squad cross ve todos los proyectos: no se vinculan');
  const ids = marcados(ctx, 'proyecto_id');
  if (!ids.length) throw peticionInvalida('Marca al menos un proyecto');
  tx(() => {
    for (const proyectoId of ids) {
      if (!get('SELECT id FROM proyectos WHERE id = ? AND transversal = 0', proyectoId)) throw peticionInvalida('Proyecto no válido');
      if (get('SELECT 1 FROM proyecto_squads WHERE proyecto_id = ? AND squad_id = ?', proyectoId, s.id)) continue;
      run('INSERT INTO proyecto_squads (proyecto_id, squad_id) VALUES (?, ?)', proyectoId, s.id);
      auditar({ autorId: u.id, entidad: 'proyecto_squad', entidadId: s.id, proyectoId, accion: 'vincular', despues: { squad: s.nombre } });
    }
  });
  return redirigir(conAviso(`/squads/${s.id}`, 'ok', ids.length === 1 ? 'Proyecto vinculado' : `${ids.length} proyectos vinculados`));
});

post('/squads/:id/proyectos/quitar', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  const ids = marcados(ctx, 'proyecto_id');
  if (!ids.length) throw peticionInvalida('Marca al menos un proyecto');
  tx(() => {
    for (const proyectoId of ids) {
      if (!get('SELECT 1 FROM proyecto_squads WHERE proyecto_id = ? AND squad_id = ?', proyectoId, s.id)) continue;
      run('DELETE FROM proyecto_squads WHERE proyecto_id = ? AND squad_id = ?', proyectoId, s.id);
      auditar({ autorId: u.id, entidad: 'proyecto_squad', entidadId: s.id, proyectoId, accion: 'desvincular', despues: { squad: s.nombre } });
    }
  });
  return redirigir(conAviso(`/squads/${s.id}`, 'ok', ids.length === 1 ? 'Proyecto desvinculado' : `${ids.length} proyectos desvinculados`));
});

export type { Raw };
