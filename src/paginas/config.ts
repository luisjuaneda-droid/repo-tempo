// Configuración (solo Admin): personas, su acceso y sus vigencias, catálogos, jornadas, calendarios,
// parámetros generales y copia de seguridad.

import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { db, all, auditar, config, get, modoReplica, run, tx } from '../db.ts';
import { get as ruta, post, htmlResp, redirigir, conAviso, descarga, peticionInvalida, noEncontrado, prohibido, type Ctx, type Usuario } from '../http.ts';
import { exigir, puede, NOMBRE_ROL } from '../auth.ts';
import { html, opciones, chip, fecha, numInput, parseNumero, raw, type Raw } from '../html.ts';
import { pagina, tabs } from '../vistas/layout.ts';
import { esFechaValida, hoyMadrid, sumarDias, formatFecha } from '../domain/fechas.ts';
import { horasAMh, mhAHoras } from '../domain/horas.ts';
import { invalidarCaches } from '../servicios/cumplimiento.ts';
import { dedicacionEn, dedicacionesDe, textoDedicacion } from '../servicios/dedicacion.ts';
import { sembrar } from '../seed.ts';
import { COLUMNAS_EXPORTACION, ficheroExportacion, nombreExportacion, VERSION_EXPORTACION } from '../servicios/exportacion.ts';
import { estadosAcceso, generarEnlace, modoDemo, solicitudesPendientes, TEXTO_ACCESO, usuarioPropuesto, usuarioValido, type EstadoAcceso } from '../servicios/acceso.ts';

// Administración: solo los Managers marcados como Admin.
function exigirConfig(u: Usuario | null): asserts u is Usuario {
  if (!puede(u, 'admin')) throw prohibido('La configuración la gestiona un Admin');
}

function marco(ctx: Ctx, activo: string, titulo: string, cuerpo: Raw): Raw {
  const u = ctx.user!;
  const items: [string, string, boolean][] = [];
  if (puede(u, 'admin'))
    items.push(
      ['/config/personas', 'Personas', activo === 'personas'],
      ['/config/catalogos', 'Catálogos', activo === 'catalogos'],
      ['/config/jornadas', 'Jornadas', activo === 'jornadas'],
      ['/config/calendarios', 'Calendarios', activo === 'calendarios'],
      ['/config/general', 'General', activo === 'general'],
      ['/config/exportacion', 'Exportación', activo === 'exportacion'],
    );
  return pagina(ctx, titulo, html`<h1>Configuración</h1>${tabs(items)}${cuerpo}`, { activo: 'config', ancho: true });
}

const texto = (ctx: Ctx, k: string) => (ctx.form.get(k) ?? '').trim();
const fechaO = (ctx: Ctx, k: string) => (esFechaValida(texto(ctx, k)) ? texto(ctx, k) : null);

ruta('/config', (ctx) => {
  exigirConfig(ctx.user);
  return redirigir('/config/personas');
});

// ── Vigencias ───────────────────────────────────────────────────────────────

type Vig = { id: number; desde: string; hasta: string | null };

// Añade un periodo que empieza en `desde` y cierra el periodo abierto anterior el día previo.
// No admite solapes con periodos que empiecen después.
function nuevaVigencia(tabla: string, campoPersona: string, personaId: number, desde: string, hasta: string | null, valores: Record<string, unknown>) {
  const previos = all<Vig>(`SELECT id, desde, hasta FROM ${tabla} WHERE ${campoPersona} = ? ORDER BY desde`, personaId);
  if (previos.some((p) => p.desde >= desde)) throw peticionInvalida('Ya hay un periodo que empieza en esa fecha o después: no pueden solaparse');
  for (const p of previos) {
    if (p.hasta === null || p.hasta >= desde) run(`UPDATE ${tabla} SET hasta = ? WHERE id = ?`, sumarDias(desde, -1), p.id);
  }
  const campos = Object.keys(valores);
  return run(
    `INSERT INTO ${tabla} (${campoPersona}, desde, hasta, ${campos.join(', ')}) VALUES (?, ?, ?, ${campos.map(() => '?').join(', ')})`,
    personaId,
    desde,
    hasta,
    ...(Object.values(valores) as (string | number | null)[]),
  );
}

function tablaVigencias(filas: (Vig & { valor: Raw | string })[], titulo: string): Raw {
  return html`<table><thead><tr><th>${titulo}</th><th>Desde</th><th>Hasta</th></tr></thead><tbody>
    ${filas.length ? filas.map((f) => html`<tr><td>${f.valor}</td><td>${fecha(f.desde)}</td><td>${f.hasta ? fecha(f.hasta) : html`<span class="muted">vigente</span>`}</td></tr>`) : html`<tr><td colspan="3" class="muted">Sin datos</td></tr>`}
  </tbody></table>`;
}

// ── Personas ────────────────────────────────────────────────────────────────

ruta('/config/personas', (ctx) => {
  const u = ctx.user;
  exigirConfig(u);
  const hoy = hoyMadrid();
  const q = (ctx.query.get('q') ?? '').toLowerCase();
  const personas = all<{ id: number; nombre: string; usuario: string; rol: Usuario['rol']; admin: number; squads: string | null; baja: string | null; oficina: string | null; jornada: string | null }>(
    `SELECT p.id, p.nombre, p.usuario, p.rol, p.admin, p.baja,
       (SELECT GROUP_CONCAT(s.nombre, ', ') FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id WHERE ps.persona_id = p.id AND ps.desde <= ?1 AND (ps.hasta IS NULL OR ps.hasta >= ?1)) AS squads,
       (SELECT o.nombre FROM persona_oficinas x JOIN oficinas o ON o.id = x.oficina_id WHERE x.persona_id = p.id AND x.desde <= ?1 AND (x.hasta IS NULL OR x.hasta >= ?1)) AS oficina,
       (SELECT j.nombre FROM persona_jornadas x JOIN jornadas j ON j.id = x.jornada_id WHERE x.persona_id = p.id AND x.desde <= ?1 AND (x.hasta IS NULL OR x.hasta >= ?1)) AS jornada
     FROM personas p ORDER BY p.nombre`,
    hoy,
  ).filter((p) => !q || `${p.nombre} ${p.usuario}`.toLowerCase().includes(q));
  const acceso = estadosAcceso();
  const solicitudes = solicitudesPendientes();
  const sinClave = personas.filter((p) => (!p.baja || p.baja >= hoy) && acceso.get(p.id) === 'sin_clave').length;
  const cuerpo = html`
    ${solicitudes.length
      ? html`<div class="aviso aviso-aviso" role="status">Han pedido una contraseña nueva: ${solicitudes.map((x, i) => html`${i ? ', ' : ''}<a href="/config/personas/${x.persona_id}#acceso">${x.nombre}</a>`)}. Genera su enlace desde su ficha y pásaselo.</div>`
      : ''}
    <div class="entre"><form class="filtros" method="get"><div class="texto"><label>Buscar</label><input type="search" name="q" value="${ctx.query.get('q') ?? ''}"></div><div><button class="boton sec">Buscar</button></div></form>
      <div class="acciones">
        ${sinClave ? html`<form method="post" action="/config/personas/enlaces" data-confirmar="Se generará un enlace de un solo uso para cada una de las ${sinClave} personas sin contraseña. ¿Continuar?"><button class="boton sec">Enlaces para quien no tiene contraseña (${sinClave})</button></form>` : ''}
        <a class="boton" href="/config/personas/nueva">Nueva persona</a></div></div>
    <div class="tabla-envoltura"><table><thead><tr><th>Nombre</th><th>Oficina</th><th>Jornada</th><th>Tipo de usuario</th><th>Acceso</th><th>Squad</th></tr></thead>
    <tbody>${personas.map((p) => {
      return html`<tr><td><a href="/config/personas/${p.id}">${p.nombre}</a>${p.baja && p.baja < hoy ? html` ${chip('Dada de baja', 'neutro')}` : ''}<div class="muted peq">${p.usuario}</div></td>
        <td>${p.oficina ?? chip('Falta', 'aviso')}</td><td class="peq">${p.jornada ?? chip('Falta', 'aviso')}</td>
        <td>${NOMBRE_ROL[p.rol]}${p.admin ? html` ${chip('Admin', 'info')}` : ''}</td><td>${chipAcceso(acceso.get(p.id) ?? 'sin_clave')}</td><td class="peq">${p.squads ?? chip('Sin squad', 'aviso')}</td></tr>`;
    })}</tbody></table></div>`;
  return htmlResp(marco(ctx, 'personas', 'Personas', cuerpo));
});

const chipAcceso = (e: EstadoAcceso) => chip(TEXTO_ACCESO[e], e === 'activo' ? 'ok' : e === 'enlace' ? 'info' : 'neutro');

// Enlace completo para crear o cambiar la contraseña. En la versión publicada, con su dirección fija
// (TEMPO_URL), para no depender de la cabecera Host de la petición.
function urlEnlace(ctx: Ctx, token: string): string {
  if (process.env.TEMPO_URL) return `${process.env.TEMPO_URL.replace(/\/$/, '')}/clave/${token}`;
  const proto = String(ctx.req.headers['x-forwarded-proto'] ?? 'http').split(',')[0];
  return `${proto}://${ctx.req.headers.host ?? 'localhost:3000'}/clave/${token}`;
}

// Campo con el enlace y botón para copiarlo (app.js: .enlace-copiable).
const copiable = (url: string) =>
  html`<div class="enlace-copiable"><input type="text" value="${url}" readonly aria-label="Enlace"><button type="button" class="boton sec peq" data-copiar>Copiar</button></div>`;

// Enlace de una persona: se muestra una sola vez para copiarlo y pasárselo (no se envía ningún correo).
post('/config/personas/:id/enlace', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const p = get<{ id: number; nombre: string; usuario: string; baja: string | null }>('SELECT id, nombre, usuario, baja FROM personas WHERE id = ?', Number(ctx.params.id));
  if (!p) throw noEncontrado();
  if (p.baja && p.baja < hoyMadrid()) throw peticionInvalida('Esta persona está dada de baja');
  const { token, expira } = generarEnlace(p.id, u.id);
  const cuerpo = html`<p class="muted peq"><a href="/config/personas">Personas</a> › <a href="/config/personas/${p.id}">${p.nombre}</a> ›</p>
    <div class="tarjeta" style="max-width:720px"><h2 style="margin-top:0">Enlace para ${p.nombre}</h2>
      <p>Cópialo y pásaselo por Teams o en persona. Con él crea su contraseña (o una nueva si la ha olvidado) y entra con el usuario <strong>${p.usuario}</strong>.</p>
      <p class="peq muted">Pásaselo solo a esa persona, por un canal en el que sepas que es ella: quien tenga el enlace puede poner la contraseña.</p>
      ${copiable(urlEnlace(ctx, token))}
      <p class="peq muted">Sirve una sola vez y caduca el ${expira.slice(0, 16)} (UTC). Si generas otro, este deja de valer. Por seguridad no se vuelve a mostrar.</p>
      <p><a class="boton sec" href="/config/personas/${p.id}">Volver a la ficha</a></p></div>`;
  return htmlResp(marco(ctx, 'personas', `Enlace para ${p.nombre}`, cuerpo));
});

// Enlaces en bloque para todas las personas en activo que aún no tienen contraseña ni enlace vigente.
post('/config/personas/enlaces', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const acceso = estadosAcceso();
  const personas = all<{ id: number; nombre: string; usuario: string }>("SELECT id, nombre, usuario FROM personas WHERE baja IS NULL OR baja >= date('now') ORDER BY nombre").filter(
    (p) => acceso.get(p.id) === 'sin_clave',
  );
  const filas = personas.map((p) => ({ ...p, url: urlEnlace(ctx, generarEnlace(p.id, u.id).token) }));
  const cuerpo = html`<p class="muted peq"><a href="/config/personas">Personas</a> ›</p>
    <div class="tarjeta"><h2 style="margin-top:0">Enlaces para crear la contraseña (${filas.length})</h2>
      <p>Pásale a cada persona el suyo, por Teams o en persona. Sirven una sola vez y caducan en 72 horas. Por seguridad no se vuelven a mostrar: si alguien lo pierde, genera otro desde su ficha.</p>
      <div class="tabla-envoltura"><table><thead><tr><th>Persona</th><th>Usuario</th><th>Enlace</th></tr></thead>
        <tbody>${filas.map((f) => html`<tr><td>${f.nombre}</td><td class="peq">${f.usuario}</td><td style="min-width:420px">${copiable(f.url)}</td></tr>`)}</tbody></table></div></div>`;
  return htmlResp(marco(ctx, 'personas', 'Enlaces de acceso', cuerpo));
});

function formPersona(ctx: Ctx, p: Record<string, unknown> | null) {
  const oficinas = all<{ id: number; nombre: string }>('SELECT id, nombre FROM oficinas WHERE activo = 1 ORDER BY nombre');
  const jornadas = all<{ id: number; nombre: string }>('SELECT id, nombre FROM jornadas WHERE activo = 1 ORDER BY nombre');
  const perfiles = all<{ id: number; nombre: string }>("SELECT id, nombre FROM catalogo WHERE tipo = 'perfil' AND activo = 1 ORDER BY orden");
  const propia = p?.id === ctx.user!.id;
  return html`<form method="post" class="campos">
    <div><label>Nombre y apellidos</label><input type="text" name="nombre" required value="${p?.nombre ?? ''}"></div>
    <div><label>Usuario</label><input type="text" name="usuario" ${p ? '' : raw('placeholder="Vacío: nombre.apellido"')} value="${p?.usuario ?? ''}" autocapitalize="none" spellcheck="false" pattern="[a-z0-9][a-z0-9._\-]{1,39}">
      <div class="ayuda">Con el que entra, del tipo nombre.apellido: minúsculas, sin tildes ni espacios.${p ? '' : ' Si lo dejas vacío, se propone a partir del nombre.'}</div></div>
    <div><label>Alta</label><input type="date" name="alta" required value="${p?.alta ?? hoyMadrid()}"></div>
    <div><label>Baja</label><input type="date" name="baja" value="${p?.baja ?? ''}"></div>
    <div><label>Perfil profesional</label><select name="perfil_id">${opciones(perfiles.map((r) => ({ valor: r.id, texto: r.nombre })), p?.perfil_id as number, '—')}</select>
      <div class="ayuda">Se aplica a todas sus horas; no lo elige al imputar.</div></div>
    <div><label>Tipo de usuario</label><select name="rol" ${propia ? raw('disabled') : ''}>${opciones(Object.entries(NOMBRE_ROL).map(([valor, texto]) => ({ valor, texto })), (p?.rol as string) ?? 'normal')}</select>
      <div class="ayuda">Equipo: imputa sus horas y registra sus ausencias. Lead: además ve las horas de su squad y sus proyectos y pone el avance semanal. Manager: proyectos, squads, avance y desvío.</div>
      ${propia ? html`<div class="ayuda">No puedes cambiar tu propio tipo de usuario.</div>` : ''}</div>
    <div><label>Administración</label><select name="admin" ${propia ? raw('disabled') : ''}>${opciones([{ valor: 0, texto: 'No' }, { valor: 1, texto: 'Sí: Admin' }], (p?.admin as number) ?? 0)}</select>
      <div class="ayuda">Solo para Managers: personas y sus accesos, catálogos, jornadas, calendarios y configuración.</div>
      ${propia ? html`<div class="ayuda">No puedes quitarte la administración a ti mismo.</div>` : ''}</div>
    <div><label>Imputación de horas</label><select name="imputa">${opciones([{ valor: 1, texto: 'Imputa horas' }, { valor: 0, texto: 'No imputa horas' }], (p?.imputa as number) ?? 1)}</select>
      <div class="ayuda">Quien no imputa (p. ej. SM o Managers sin proyecto) no tiene horas exigibles ni avisos de horas pendientes.</div></div>
    ${!p
      ? html`<div><label>Oficina</label><select name="oficina_id" required>${opciones(oficinas.map((o) => ({ valor: o.id, texto: o.nombre })), null, 'Elige…')}</select></div>
          <div><label>Jornada</label><select name="jornada_id" required>${opciones(jornadas.map((j) => ({ valor: j.id, texto: j.nombre })), null, 'Elige…')}</select></div>`
      : ''}
    <div class="campo-ancho"><button class="boton">${p ? 'Guardar datos' : 'Crear persona'}</button></div>
  </form>`;
}

function leerPersona(ctx: Ctx, actual: { id: number; rol: string; admin?: unknown } | null) {
  const u = ctx.user!;
  const propia = actual?.id === u.id;
  const rol = propia ? actual!.rol : texto(ctx, 'rol');
  if (!['manager', 'lead', 'normal'].includes(rol)) throw peticionInvalida('Rol no válido');
  // Admin solo para Managers; nadie se quita la administración a sí mismo (siempre queda al menos uno).
  const admin = propia ? Number(actual!.admin ?? 0) : texto(ctx, 'admin') === '1' ? 1 : 0;
  if (admin && rol !== 'manager') throw peticionInvalida('La administración solo es para Managers');
  const nombre = texto(ctx, 'nombre');
  const datos = {
    nombre,
    usuario: (texto(ctx, 'usuario') || usuarioPropuesto(nombre)).toLowerCase(),
    alta: fechaO(ctx, 'alta'),
    baja: fechaO(ctx, 'baja'),
    perfil_id: Number(ctx.form.get('perfil_id')) || null,
    rol,
    imputa: texto(ctx, 'imputa') === '0' ? 0 : 1,
    admin,
  };
  if (!datos.nombre || !datos.alta) throw peticionInvalida('Nombre y alta son obligatorios');
  if (!usuarioValido(datos.usuario)) throw peticionInvalida('El usuario va en minúsculas, sin tildes ni espacios, del tipo nombre.apellido');
  if (datos.baja && datos.baja < datos.alta) throw peticionInvalida('La baja es anterior al alta');
  return datos;
}

ruta('/config/personas/nueva', (ctx) => {
  exigir(ctx.user, 'admin');
  return htmlResp(marco(ctx, 'personas', 'Nueva persona', html`<div class="tarjeta"><h2 style="margin-top:0">Nueva persona</h2>${formPersona(ctx, null)}</div>`));
});

post('/config/personas/nueva', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const d = leerPersona(ctx, null);
  if (get('SELECT id FROM personas WHERE usuario = ?', d.usuario)) throw peticionInvalida(`Ya existe el usuario ${d.usuario}: pon otro (p. ej. con el segundo apellido)`);
  const oficina = Number(ctx.form.get('oficina_id'));
  const jornada = Number(ctx.form.get('jornada_id'));
  if (!oficina || !jornada) throw peticionInvalida('Indica oficina y jornada');
  const id = tx(() => {
    const id = run(
      'INSERT INTO personas (nombre, usuario, alta, baja, perfil_id, rol, imputa, admin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      d.nombre, d.usuario, d.alta, d.baja, d.perfil_id, d.rol, d.imputa, d.admin,
    );
    run('INSERT INTO persona_oficinas (persona_id, oficina_id, desde) VALUES (?, ?, ?)', id, oficina, d.alta);
    run('INSERT INTO persona_jornadas (persona_id, jornada_id, desde) VALUES (?, ?, ?)', id, jornada, d.alta);
    auditar({ autorId: u.id, entidad: 'persona', entidadId: id, accion: 'crear', despues: d });
    return id;
  });
  return redirigir(conAviso(`/config/personas/${id}`, 'ok', `Persona creada con el usuario ${d.usuario}. Genera su enlace de acceso para que ponga su contraseña.`));
});

// Dedicación por cliente (% por periodos): limita lo que imputa cada semana en cada cliente.
// Debería sumar 100 %.
function tarjetaDedicacion(personaId: number, admin: boolean, hoy: string): Raw {
  const deds = dedicacionesDe(personaId);
  const { total, horasFijas } = dedicacionEn(personaId, hoy);
  const clientesActivos = all<{ id: number; nombre: string }>("SELECT id, nombre FROM catalogo WHERE tipo = 'cliente' AND activo = 1 ORDER BY orden, nombre");
  return html`<div class="tarjeta"><h3>Dedicación por cliente ${deds.length ? (Math.abs(total - 100) < 0.01 ? chip(`100 %${horasFijas ? ` + ${String(horasFijas).replace('.', ',')} h/semana` : ''}`, 'ok') : chip(`suma ${total} %`, 'aviso')) : chip('Sin configurar', 'aviso')}</h3>
    <table><thead><tr><th>Cliente</th><th class="n">Dedicación</th><th>Periodo</th><th></th></tr></thead>
    <tbody>${deds.length ? deds.map((d) => {
      const vigente = d.desde <= hoy && (!d.hasta || d.hasta >= hoy);
      return html`<tr class="${vigente || d.desde > hoy ? '' : 'muted'}"><td>${d.cliente}</td><td class="n">${textoDedicacion(d)}</td><td>${fecha(d.desde)}${d.hasta ? html` → ${fecha(d.hasta)}` : ''}</td>
        <td>${admin && (!d.hasta || d.hasta >= hoy) ? html`<form method="post" action="/config/personas/${personaId}/dedicacion/${d.id}/fin" data-confirmar="¿Terminar la dedicación a ${d.cliente} hoy?"><button class="enlace">Terminar hoy</button></form>` : ''}</td></tr>`;
    }) : html`<tr><td colspan="4" class="muted">Sin dedicación: puede imputar en cualquier cliente sin límite.</td></tr>`}</tbody></table>
    ${admin
      ? html`<form method="post" action="/config/personas/${personaId}/dedicacion" class="campos" style="margin-top:8px">
          <div><label>Cliente</label><select name="cliente_id" required>${opciones(clientesActivos.map((c) => ({ valor: c.id, texto: c.nombre })), null, 'Elige…')}</select></div>
          <div><label>% de dedicación</label><input type="text" name="pct" inputmode="decimal" placeholder="50"></div>
          <div><label>o horas fijas por semana</label><input type="text" name="horas_semana" inputmode="decimal" placeholder="13"></div>
          <div><label>Desde</label><input type="date" name="desde" required value="${hoy}"></div>
          <div style="align-self:end"><button class="boton sec">Guardar dedicación</button></div></form>`
      : ''}
    <p class="ayuda">En % o en horas fijas por semana: las horas fijas se descuentan primero y los % se reparten lo que queda de su jornada (deben sumar 100 %). Cada semana solo puede imputar en proyectos de un cliente hasta lo que le corresponde. Si cambia la dedicación a un cliente, se cierra el periodo anterior.</p></div>`;
}

post('/config/personas/:id/dedicacion', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const personaId = Number(ctx.params.id);
  if (!get('SELECT id FROM personas WHERE id = ?', personaId)) throw noEncontrado();
  const cliente = get<{ id: number; nombre: string }>("SELECT id, nombre FROM catalogo WHERE id = ? AND tipo = 'cliente'", Number(ctx.form.get('cliente_id')));
  if (!cliente) throw peticionInvalida('Elige un cliente de la lista');
  // En % o en horas fijas por semana, una de las dos.
  const pct = texto(ctx, 'pct') ? parseNumero(texto(ctx, 'pct').replace('%', '')) : null;
  const horasSemana = texto(ctx, 'horas_semana') ? parseNumero(texto(ctx, 'horas_semana').replace(/h/i, '')) : null;
  if ((pct === null) === (horasSemana === null)) throw peticionInvalida('Indica el % de dedicación o las horas fijas por semana (una de las dos)');
  if (pct !== null && (pct <= 0 || pct > 100)) throw peticionInvalida('El % de dedicación va de 1 a 100');
  if (horasSemana !== null && (horasSemana <= 0 || horasSemana > 60)) throw peticionInvalida('Las horas fijas por semana van de 1 a 60');
  const desde = fechaO(ctx, 'desde');
  if (!desde) throw peticionInvalida('Indica desde cuándo');
  tx(() => {
    // Un nuevo % para el mismo cliente cierra el periodo anterior el día antes.
    run('UPDATE persona_clientes SET hasta = ? WHERE persona_id = ? AND cliente_id = ? AND desde < ? AND (hasta IS NULL OR hasta >= ?)', sumarDias(desde, -1), personaId, cliente.id, desde, desde);
    run('DELETE FROM persona_clientes WHERE persona_id = ? AND cliente_id = ? AND desde >= ?', personaId, cliente.id, desde);
    const id = run('INSERT INTO persona_clientes (persona_id, cliente_id, pct, horas_semana, desde) VALUES (?, ?, ?, ?, ?)', personaId, cliente.id, pct, horasSemana, desde);
    auditar({ autorId: u.id, entidad: 'dedicacion', entidadId: id, accion: 'nueva vigencia', despues: { persona: personaId, cliente: cliente.nombre, pct, horas_semana: horasSemana, desde } });
  });
  const { total } = dedicacionEn(personaId, desde);
  return redirigir(conAviso(`/config/personas/${personaId}`, Math.abs(total - 100) < 0.01 ? 'ok' : 'aviso', `Dedicación a ${cliente.nombre}: ${pct !== null ? `${pct} %` : `${String(horasSemana).replace('.', ',')} h por semana`} desde el ${formatFecha(desde)}.${Math.abs(total - 100) < 0.01 ? '' : ` Ojo: ese día la dedicación suma ${total} %, no 100 %.`}`));
});

post('/config/personas/:id/dedicacion/:did/fin', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const personaId = Number(ctx.params.id);
  const d = get<{ id: number; desde: string }>('SELECT id, desde FROM persona_clientes WHERE id = ? AND persona_id = ?', Number(ctx.params.did), personaId);
  if (!d) throw noEncontrado();
  const hoy = hoyMadrid();
  tx(() => {
    if (d.desde > hoy) run('DELETE FROM persona_clientes WHERE id = ?', d.id);
    else run('UPDATE persona_clientes SET hasta = ? WHERE id = ?', hoy, d.id);
    auditar({ autorId: u.id, entidad: 'dedicacion', entidadId: d.id, accion: 'terminar', despues: { hasta: hoy } });
  });
  return redirigir(conAviso(`/config/personas/${personaId}`, 'ok', 'Dedicación terminada'));
});

// Squads de una persona: puede estar en varios a la vez. Se gestionan aquí o desde cada squad.
function tarjetaSquads(personaId: number, admin: boolean, hoy: string): Raw {
  const filas = all<{ id: number; squad_id: number; nombre: string; es_cross: number; desde: string; hasta: string | null }>(
    `SELECT ps.id, s.id AS squad_id, s.nombre, s.es_cross, ps.desde, ps.hasta FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id
     WHERE ps.persona_id = ? ORDER BY (ps.hasta IS NOT NULL AND ps.hasta < ?), s.nombre, ps.desde`,
    personaId,
    hoy,
  );
  const actuales = filas.filter((f) => !f.hasta || f.hasta >= hoy);
  const libres = all<{ id: number; nombre: string }>('SELECT id, nombre FROM squads WHERE activo = 1 ORDER BY nombre').filter((x) => !actuales.some((f) => f.squad_id === x.id));
  return html`<div class="tarjeta"><h3>Squads</h3>
    <table><thead><tr><th>Squad</th><th>Periodo</th><th></th></tr></thead>
    <tbody>${filas.length ? filas.map((f) => {
      const vigente = !f.hasta || f.hasta >= hoy;
      return html`<tr class="${vigente ? '' : 'muted'}"><td><a href="/squads/${f.squad_id}">${f.nombre}</a> ${f.es_cross ? chip('Cross', 'info') : ''}</td>
        <td>${fecha(f.desde)}${f.hasta ? html` → ${fecha(f.hasta)}` : ''}</td>
        <td>${admin && vigente ? html`<form method="post" action="/squads/${f.squad_id}/miembros/quitar" data-confirmar="¿Sacar a esta persona de ${f.nombre} hoy?">
          <input type="hidden" name="mid" value="${f.id}"><input type="hidden" name="volver" value="/config/personas/${personaId}"><button class="enlace">Sacar hoy</button></form>` : ''}</td></tr>`;
    }) : html`<tr><td colspan="3">${chip('Sin squad', 'aviso')}</td></tr>`}</tbody></table>
    ${admin && libres.length
      ? html`<form method="post" action="/config/personas/${personaId}/squad" class="campos" style="margin-top:8px">
          <div><label>Squad</label><select name="squad_id" required>${opciones(libres.map((x) => ({ valor: x.id, texto: x.nombre })), null, 'Elige…')}</select></div>
          <div><label>Desde</label><input type="date" name="desde" required value="${hoy}"></div>
          <div style="align-self:end"><button class="boton sec">Añadir a squad</button></div></form>`
      : ''}
    <p class="ayuda">Puede estar en varios squads a la vez: ve e imputa en los proyectos de todos ellos.</p></div>`;
}

post('/config/personas/:id/squad', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const personaId = Number(ctx.params.id);
  if (!get('SELECT id FROM personas WHERE id = ?', personaId)) throw noEncontrado();
  const sq = get<{ id: number; nombre: string }>('SELECT id, nombre FROM squads WHERE id = ? AND activo = 1', Number(ctx.form.get('squad_id')));
  if (!sq) throw peticionInvalida('Squad no válido');
  const desde = esFechaValida(ctx.form.get('desde') ?? '') ? ctx.form.get('desde')! : hoyMadrid();
  if (get('SELECT id FROM persona_squads WHERE persona_id = ? AND squad_id = ? AND (hasta IS NULL OR hasta >= ?)', personaId, sq.id, desde)) {
    throw peticionInvalida('Ya es miembro de ese squad en esa fecha');
  }
  tx(() => {
    const id = run('INSERT INTO persona_squads (persona_id, squad_id, desde) VALUES (?, ?, ?)', personaId, sq.id, desde);
    auditar({ autorId: u.id, entidad: 'squad_miembro', entidadId: id, accion: 'añadir', despues: { squad: sq.nombre, persona: personaId, desde } });
  });
  return redirigir(conAviso(`/config/personas/${personaId}`, 'ok', `Añadida a ${sq.nombre} desde el ${formatFecha(desde)}`));
});

// Acceso de la persona: si tiene contraseña, si tiene un enlace vigente o si lo ha pedido.
function tarjetaAcceso(personaId: number): Raw {
  const estado = estadosAcceso().get(personaId) ?? 'sin_clave';
  const pedido = solicitudesPendientes().find((x) => x.persona_id === personaId);
  const ultimo = get<{ creado: string; expira: string; usado: string | null }>('SELECT creado, expira, usado FROM enlaces_clave WHERE persona_id = ? ORDER BY id DESC LIMIT 1', personaId);
  return html`<div class="tarjeta" id="acceso"><h3>Acceso ${chipAcceso(estado)}</h3>
    ${pedido ? html`<div class="aviso aviso-aviso">Ha pedido una contraseña nueva (${pedido.creado.slice(0, 16)} UTC).</div>` : ''}
    <p class="peq muted">${estado === 'activo'
      ? 'Entra con su usuario y su contraseña.'
      : estado === 'enlace'
        ? `Tiene un enlace sin usar que caduca el ${ultimo?.expira.slice(0, 16)} (UTC).`
        : 'Aún no tiene contraseña: genera un enlace para que la cree.'}${ultimo ? ` Último enlace generado el ${ultimo.creado.slice(0, 16)} (UTC).` : ''}</p>
    <form method="post" action="/config/personas/${personaId}/enlace" ${estado === 'enlace' ? raw('data-confirmar="El enlace anterior dejará de valer. ¿Generar otro?"') : ''}>
      <button class="boton sec">${estado === 'activo' ? 'Generar enlace para cambiar la contraseña' : 'Generar enlace para crear la contraseña'}</button></form>
    <p class="ayuda">Para dar de alta a alguien o resetear su contraseña: el enlace se muestra una vez para que lo copies y se lo pases por Teams; la aplicación no envía correos. Sirve una sola vez, caduca en 72 horas y, al usarlo, se cierran sus sesiones abiertas.</p></div>`;
}

ruta('/config/personas/:id', (ctx) => {
  const u = ctx.user;
  exigirConfig(u);
  const p = get<Record<string, unknown> & { id: number; nombre: string }>('SELECT id, nombre, usuario, alta, baja, perfil_id, rol, imputa, admin FROM personas WHERE id = ?', Number(ctx.params.id));
  if (!p) throw noEncontrado();
  const admin = puede(u, 'admin');
  const oficinas = all<Vig & { nombre: string }>('SELECT x.id, x.desde, x.hasta, o.nombre FROM persona_oficinas x JOIN oficinas o ON o.id = x.oficina_id WHERE persona_id = ? ORDER BY desde', p.id);
  const jornadas = all<Vig & { nombre: string }>('SELECT x.id, x.desde, x.hasta, j.nombre FROM persona_jornadas x JOIN jornadas j ON j.id = x.jornada_id WHERE persona_id = ? ORDER BY desde', p.id);
  const hoy = hoyMadrid();
  const formVig = (accion: string, campo: Raw) => html`<form method="post" action="/config/personas/${p.id}/${accion}" class="campos" style="margin-top:8px">
    ${campo}<div><label>Desde</label><input type="date" name="desde" required value="${hoy}"></div><div style="align-self:end"><button class="boton sec">Añadir periodo</button></div></form>`;
  const cuerpo = html`<p class="muted peq"><a href="/config/personas">Personas</a> ›</p><h2>${p.nombre}</h2>
    ${admin ? html`<div class="tarjeta"><h3>Datos y tipo de usuario</h3>${formPersona(ctx, p)}</div>` : ''}
    ${admin ? tarjetaAcceso(p.id) : ''}
    <div class="rejilla">
      <div class="tarjeta"><h3>Oficina (calendario)</h3>${tablaVigencias(oficinas.map((o) => ({ ...o, valor: o.nombre })), 'Oficina')}
        ${admin ? formVig('oficina', html`<div><label>Oficina</label><select name="oficina_id" required>${opciones(all<{ id: number; nombre: string }>('SELECT id, nombre FROM oficinas WHERE activo = 1').map((o) => ({ valor: o.id, texto: o.nombre })), null, 'Elige…')}</select></div>`) : ''}
        <p class="ayuda">Se asigna expresamente; no se deduce de la ubicación de conexión.</p></div>
      <div class="tarjeta"><h3>Jornada</h3>${tablaVigencias(jornadas.map((j) => ({ ...j, valor: j.nombre })), 'Jornada')}
        ${admin ? formVig('jornada', html`<div><label>Jornada</label><select name="jornada_id" required>${opciones(all<{ id: number; nombre: string }>('SELECT id, nombre FROM jornadas WHERE activo = 1').map((o) => ({ valor: o.id, texto: o.nombre })), null, 'Elige…')}</select></div>`) : ''}
        <p class="ayuda">La persona no puede cambiar su propia jornada. Las horas exigibles no dependen de la equivalencia MD.</p></div>
    </div>
    ${tarjetaDedicacion(p.id, admin, hoy)}
    ${tarjetaSquads(p.id, admin, hoy)}`;
  return htmlResp(marco(ctx, 'personas', p.nombre, cuerpo));
});

post('/config/personas/:id', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const actual = get<{ id: number; rol: string; usuario: string } & Record<string, unknown>>('SELECT id, nombre, usuario, alta, baja, perfil_id, rol, imputa, admin FROM personas WHERE id = ?', Number(ctx.params.id));
  if (!actual) throw noEncontrado();
  const d = leerPersona(ctx, actual);
  if (d.usuario !== actual.usuario && get('SELECT id FROM personas WHERE usuario = ? AND id <> ?', d.usuario, actual.id)) throw peticionInvalida(`Ya existe el usuario ${d.usuario}`);
  tx(() => {
    run(
      'UPDATE personas SET nombre = ?, usuario = ?, alta = ?, baja = ?, perfil_id = ?, rol = ?, imputa = ?, admin = ? WHERE id = ?',
      d.nombre, d.usuario, d.alta, d.baja, d.perfil_id, d.rol, d.imputa, d.admin, actual.id,
    );
    auditar({ autorId: u.id, entidad: 'persona', entidadId: actual.id, accion: 'modificar', antes: actual, despues: d });
  });
  return redirigir(conAviso(`/config/personas/${actual.id}`, 'ok', 'Datos guardados'));
});

for (const [accion, tabla, campo] of [['oficina', 'persona_oficinas', 'oficina_id'], ['jornada', 'persona_jornadas', 'jornada_id']] as const) {
  post(`/config/personas/:id/${accion}`, (ctx) => {
    const u = ctx.user;
    exigir(u, 'admin');
    const personaId = Number(ctx.params.id);
    const desde = fechaO(ctx, 'desde');
    const valor = Number(ctx.form.get(campo));
    if (!desde || !valor) throw peticionInvalida('Faltan datos');
    tx(() => {
      const id = nuevaVigencia(tabla, 'persona_id', personaId, desde, null, { [campo]: valor });
      auditar({ autorId: u.id, entidad: accion, entidadId: id, accion: 'nueva vigencia', despues: { persona: personaId, [campo]: valor, desde } });
    });
    invalidarCaches();
    return redirigir(conAviso(`/config/personas/${personaId}`, 'ok', `Nueva ${accion} desde el ${formatFecha(desde)}`));
  });
}

// ── Catálogos ───────────────────────────────────────────────────────────────

const TIPOS_CATALOGO: [string, string, string][] = [
  ['cliente', 'Clientes', 'Lista cerrada de clientes que se eligen en cada proyecto y en la dedicación de cada persona.'],
  ['perfil', 'Perfiles', 'Para estimar y analizar el esfuerzo.'],
  ['fase', 'Fases', 'Para localizar consumo y desvíos.'],
  ['actividad', 'Actividades', 'Para saber en qué se emplea el tiempo.'],
];

ruta('/config/catalogos', (ctx) => {
  exigir(ctx.user, 'admin');
  const usos = new Map(
    all<{ id: number; n: number }>(
      `SELECT id, CASE WHEN tipo = 'cliente' THEN (SELECT COUNT(*) FROM proyectos p WHERE p.cliente = c.nombre)
         ELSE (SELECT COUNT(*) FROM imputaciones i WHERE i.fase_id = c.id OR i.actividad_id = c.id OR i.perfil_id = c.id) END AS n FROM catalogo c`,
    ).map((r) => [r.id, r.n]),
  );
  const unidad = (tipo: string, n: number) => (tipo === 'cliente' ? (n === 1 ? 'proyecto' : 'proyectos') : n === 1 ? 'registro' : 'registros');
  const cuerpo = html`<div class="rejilla">${TIPOS_CATALOGO.map(([tipo, titulo, desc]) => {
    const items = all<{ id: number; nombre: string; activo: number }>('SELECT id, nombre, activo FROM catalogo WHERE tipo = ? ORDER BY orden, nombre', tipo);
    return html`<div class="tarjeta"><h3>${titulo}</h3><p class="muted peq">${desc}</p>
      <table><tbody>${items.map((i) => html`<tr><td>
        <form method="post" action="/config/catalogos/${i.id}" class="fila" style="flex-wrap:nowrap">
          <input type="text" name="nombre" value="${i.nombre}">
          <select name="activo" style="width:auto">${opciones([{ valor: 1, texto: 'Activo' }, { valor: 0, texto: 'Inactivo' }], i.activo)}</select>
          <button class="boton sec peq">Guardar</button></form></td><td class="n muted peq" title="${tipo === 'cliente' ? 'Proyectos de este cliente' : 'Registros de horas que usan este valor'}">${(usos.get(i.id) ?? 0).toLocaleString('es-ES')} ${unidad(tipo, usos.get(i.id) ?? 0)}</td></tr>`)}</tbody></table>
      <form method="post" action="/config/catalogos" class="fila" style="margin-top:8px"><input type="hidden" name="tipo" value="${tipo}">
        <input type="text" name="nombre" required placeholder="Nuevo valor" style="max-width:220px"><button class="boton sec">Añadir</button></form></div>`;
  })}</div><p class="muted peq">La cifra de la derecha es cuántos registros de horas usan cada valor (en clientes, cuántos proyectos). Los valores no se borran: al desactivarlos dejan de ofrecerse, pero lo que ya los usa los conserva. Renombrar un cliente lo cambia también en sus proyectos.</p>`;
  return htmlResp(marco(ctx, 'catalogos', 'Catálogos', cuerpo));
});

post('/config/catalogos', (ctx) => {
  exigir(ctx.user, 'admin');
  const tipo = texto(ctx, 'tipo');
  const nombre = texto(ctx, 'nombre');
  if (!TIPOS_CATALOGO.some(([t]) => t === tipo) || !nombre) throw peticionInvalida('Datos no válidos');
  if (get('SELECT id FROM catalogo WHERE tipo = ? AND nombre = ?', tipo, nombre)) throw peticionInvalida('Ese valor ya existe');
  tx(() => {
    const orden = get<{ n: number }>('SELECT COALESCE(MAX(orden), 0) + 1 AS n FROM catalogo WHERE tipo = ?', tipo)!.n;
    const id = run('INSERT INTO catalogo (tipo, nombre, orden) VALUES (?, ?, ?)', tipo, nombre, orden);
    auditar({ autorId: ctx.user!.id, entidad: 'catalogo', entidadId: id, accion: 'crear', despues: { tipo, nombre } });
  });
  return redirigir(conAviso('/config/catalogos', 'ok', 'Valor añadido'));
});

post('/config/catalogos/:id', (ctx) => {
  exigir(ctx.user, 'admin');
  const c = get<{ id: number; tipo: string; nombre: string; activo: number }>('SELECT id, tipo, nombre, activo FROM catalogo WHERE id = ?', Number(ctx.params.id));
  if (!c) throw noEncontrado();
  const nombre = texto(ctx, 'nombre') || c.nombre;
  const activo = texto(ctx, 'activo') === '0' ? 0 : 1;
  if (nombre !== c.nombre && get('SELECT id FROM catalogo WHERE tipo = ? AND nombre = ? AND id <> ?', c.tipo, nombre, c.id)) throw peticionInvalida('Ese valor ya existe');
  tx(() => {
    run('UPDATE catalogo SET nombre = ?, activo = ? WHERE id = ?', nombre, activo, c.id);
    // Los proyectos guardan el nombre del cliente: al renombrarlo, se cambia en ellos.
    if (c.tipo === 'cliente' && nombre !== c.nombre) run('UPDATE proyectos SET cliente = ? WHERE cliente = ?', nombre, c.nombre);
    auditar({ autorId: ctx.user!.id, entidad: 'catalogo', entidadId: c.id, accion: 'modificar', antes: c, despues: { nombre, activo } });
  });
  return redirigir(conAviso('/config/catalogos', 'ok', 'Guardado'));
});

// ── Jornadas ────────────────────────────────────────────────────────────────

const DIAS = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];

ruta('/config/jornadas', (ctx) => {
  exigir(ctx.user, 'admin');
  const jornadas = all<{ id: number; nombre: string; personas: number }>(
    `SELECT j.id, j.nombre, (SELECT COUNT(DISTINCT persona_id) FROM persona_jornadas x WHERE x.jornada_id = j.id AND (x.hasta IS NULL OR x.hasta >= ?)) AS personas
     FROM jornadas j ORDER BY j.nombre`,
    hoyMadrid(),
  );
  const cuerpo = html`
    <div class="aviso aviso-aviso">Cambiar las horas de una plantilla afecta a todas las fechas, también pasadas. Para cambiar la jornada de alguien a partir de una fecha, crea otra plantilla y asígnala con vigencia en su ficha.</div>
    ${jornadas.map((j) => {
      const periodos = all<{ id: number; nombre: string; desde_mmdd: string | null; hasta_mmdd: string | null; horas_mh: string }>('SELECT * FROM jornada_periodos WHERE jornada_id = ? ORDER BY desde_mmdd IS NOT NULL, desde_mmdd', j.id);
      return html`<div class="tarjeta"><h3>${j.nombre} <span class="muted peq">· ${j.personas} personas</span></h3>
        <table><thead><tr><th>Periodo</th><th>Desde (MM-DD)</th><th>Hasta (MM-DD)</th>${DIAS.map((d) => html`<th class="c">${d}</th>`)}<th></th></tr></thead><tbody>
        ${periodos.map((p) => {
          const hs = JSON.parse(p.horas_mh) as number[];
          return html`<tr><td colspan="11"><form method="post" action="/config/jornadas/periodo/${p.id}" class="fila" style="flex-wrap:nowrap">
            <input type="text" name="nombre" value="${p.nombre}" style="width:120px">
            <input type="text" name="desde" value="${p.desde_mmdd ?? ''}" placeholder="ordinaria" style="width:90px">
            <input type="text" name="hasta" value="${p.hasta_mmdd ?? ''}" style="width:90px">
            ${hs.map((h, i) => html`<input type="text" name="h${i}" value="${numInput(mhAHoras(h))}" style="width:48px;text-align:right" inputmode="decimal">`)}
            <button class="boton sec peq">Guardar</button></form></td></tr>`;
        })}</tbody></table>
        <form method="post" action="/config/jornadas/${j.id}/periodo" class="fila" style="margin-top:8px">
          <input type="text" name="nombre" placeholder="Periodo especial" style="width:140px" required>
          <input type="text" name="desde" placeholder="07-16" style="width:80px" required><input type="text" name="hasta" placeholder="09-15" style="width:80px" required>
          ${DIAS.map((d, i) => html`<input type="text" name="h${i}" placeholder="${d}" style="width:44px" inputmode="decimal" value="${i < 5 ? '' : '0'}">`)}
          <button class="boton sec peq">Añadir periodo</button></form>
        <p class="ayuda">Un periodo con fechas (ambos extremos incluidos) tiene prioridad sobre la ordinaria.</p></div>`;
    })}
    <form method="post" action="/config/jornadas" class="tarjeta campos">
      <div><label>Nueva plantilla</label><input type="text" name="nombre" required></div>
      ${DIAS.map((d, i) => html`<div><label>${d} (h)</label><input type="text" name="h${i}" value="${i < 5 ? '8' : '0'}" inputmode="decimal"></div>`)}
      <div style="align-self:end"><button class="boton sec">Crear plantilla</button></div></form>`;
  return htmlResp(marco(ctx, 'jornadas', 'Jornadas', cuerpo));
});

function horasSemana(ctx: Ctx): string {
  const hs = DIAS.map((_, i) => {
    const n = parseNumero(texto(ctx, `h${i}`)) ?? 0;
    if (n < 0 || n > 24) throw peticionInvalida('Horas diarias no válidas');
    return horasAMh(n);
  });
  return JSON.stringify(hs);
}

function mmdd(t: string): string | null {
  if (!t) return null;
  if (!/^\d{2}-\d{2}$/.test(t) || !esFechaValida(`2024-${t}`)) throw peticionInvalida(`"${t}" no es una fecha MM-DD válida`);
  return t;
}

post('/config/jornadas', (ctx) => {
  exigir(ctx.user, 'admin');
  const nombre = texto(ctx, 'nombre');
  if (!nombre || get('SELECT id FROM jornadas WHERE nombre = ?', nombre)) throw peticionInvalida('Nombre vacío o repetido');
  tx(() => {
    const id = run('INSERT INTO jornadas (nombre) VALUES (?)', nombre);
    run("INSERT INTO jornada_periodos (jornada_id, nombre, horas_mh) VALUES (?, 'Ordinaria', ?)", id, horasSemana(ctx));
    auditar({ autorId: ctx.user!.id, entidad: 'jornada', entidadId: id, accion: 'crear', despues: { nombre } });
  });
  invalidarCaches();
  return redirigir(conAviso('/config/jornadas', 'ok', 'Plantilla creada'));
});

post('/config/jornadas/:id/periodo', (ctx) => {
  exigir(ctx.user, 'admin');
  const desde = mmdd(texto(ctx, 'desde'));
  const hasta = mmdd(texto(ctx, 'hasta'));
  if (!desde || !hasta) throw peticionInvalida('Un periodo especial necesita fechas de inicio y fin');
  tx(() => {
    const id = run('INSERT INTO jornada_periodos (jornada_id, nombre, desde_mmdd, hasta_mmdd, horas_mh) VALUES (?, ?, ?, ?, ?)', Number(ctx.params.id), texto(ctx, 'nombre'), desde, hasta, horasSemana(ctx));
    auditar({ autorId: ctx.user!.id, entidad: 'jornada_periodo', entidadId: id, accion: 'crear', despues: { desde, hasta } });
  });
  invalidarCaches();
  return redirigir(conAviso('/config/jornadas', 'ok', 'Periodo añadido'));
});

post('/config/jornadas/periodo/:id', (ctx) => {
  exigir(ctx.user, 'admin');
  const p = get<Record<string, unknown> & { id: number }>('SELECT * FROM jornada_periodos WHERE id = ?', Number(ctx.params.id));
  if (!p) throw noEncontrado();
  const desde = mmdd(texto(ctx, 'desde'));
  const hasta = mmdd(texto(ctx, 'hasta'));
  if ((desde === null) !== (hasta === null)) throw peticionInvalida('Indica las dos fechas o ninguna');
  const horasMh = horasSemana(ctx);
  tx(() => {
    run('UPDATE jornada_periodos SET nombre = ?, desde_mmdd = ?, hasta_mmdd = ?, horas_mh = ? WHERE id = ?', texto(ctx, 'nombre'), desde, hasta, horasMh, p.id);
    auditar({ autorId: ctx.user!.id, entidad: 'jornada_periodo', entidadId: p.id, accion: 'modificar', antes: p, despues: { desde, hasta, horasMh } });
  });
  invalidarCaches();
  return redirigir(conAviso('/config/jornadas', 'ok', 'Periodo guardado'));
});

// ── Calendarios ─────────────────────────────────────────────────────────────

ruta('/config/calendarios', (ctx) => {
  exigir(ctx.user, 'admin');
  const oficinas = all<{ id: number; nombre: string }>('SELECT id, nombre FROM oficinas ORDER BY nombre');
  const anioActual = Number(hoyMadrid().slice(0, 4));
  const oficina = Number(ctx.query.get('oficina')) || oficinas[0]?.id;
  const anio = Number(ctx.query.get('anio')) || anioActual;
  const cal = get<{ id: number; fuente: string; revisado: number }>('SELECT id, fuente, revisado FROM calendarios WHERE oficina_id = ? AND anio = ?', oficina, anio);
  const festivos = cal ? all<{ id: number; fecha: string; nombre: string; ambito: string }>('SELECT id, fecha, nombre, ambito FROM festivos WHERE calendario_id = ? ORDER BY fecha', cal.id) : [];
  const resumen = all<{ oficina: string; anio: number; revisado: number; n: number }>(
    'SELECT o.nombre AS oficina, c.anio, c.revisado, (SELECT COUNT(*) FROM festivos f WHERE f.calendario_id = c.id) AS n FROM calendarios c JOIN oficinas o ON o.id = c.oficina_id ORDER BY c.anio DESC, o.nombre',
  );
  const cuerpo = html`
    <form class="filtros auto" method="get">
      <div><label>Oficina</label><select name="oficina">${opciones(oficinas.map((o) => ({ valor: o.id, texto: o.nombre })), oficina)}</select></div>
      <div><label>Año</label><select name="anio">${opciones([anioActual - 1, anioActual, anioActual + 1].map((a) => ({ valor: a, texto: String(a) })), anio)}</select></div>
    </form>
    ${cal
      ? html`<div class="tarjeta"><h3>Calendario ${anio} ${cal.revisado ? chip('Revisado', 'ok') : chip('Sin revisar: los días salen como configuración pendiente', 'aviso')}</h3>
          <form method="post" action="/config/calendarios/${cal.id}" class="campos">
            <div class="campo-ancho"><label>Fuente</label><input type="text" name="fuente" value="${cal.fuente}" placeholder="BOE, boletín autonómico, ayuntamiento…"></div>
            <div><label>Estado</label><select name="revisado">${opciones([{ valor: 1, texto: 'Revisado' }, { valor: 0, texto: 'Sin revisar' }], cal.revisado)}</select></div>
            <div style="align-self:end"><button class="boton sec">Guardar</button></div></form>
          <table><thead><tr><th>Fecha</th><th>Festivo</th><th>Ámbito</th><th></th></tr></thead><tbody>
            ${festivos.map((f) => html`<tr><td>${fecha(f.fecha)}</td><td>${f.nombre}</td><td>${f.ambito}</td><td><form method="post" action="/config/festivos/${f.id}/borrar"><button class="enlace">Quitar</button></form></td></tr>`)}
          </tbody></table>
          <form method="post" action="/config/calendarios/${cal.id}/festivos" class="fila" style="margin-top:8px">
            <input type="date" name="fecha" required style="width:auto" min="${anio}-01-01" max="${anio}-12-31"><input type="text" name="nombre" required placeholder="Nombre" style="max-width:240px">
            <select name="ambito" style="width:auto">${opciones(['nacional', 'autonomico', 'local', 'empresa'].map((a) => ({ valor: a, texto: a })), 'local')}</select>
            <button class="boton sec">Añadir festivo</button></form></div>`
      : html`<div class="tarjeta"><p>No hay calendario de ${anio} para esta oficina: sus días aparecerán como configuración pendiente.</p>
          <form method="post" action="/config/calendarios" class="fila"><input type="hidden" name="oficina_id" value="${oficina}"><input type="hidden" name="anio" value="${anio}">
            <button class="boton">Crear calendario ${anio}</button></form></div>`}
    <div class="tarjeta"><h3>Todos los calendarios</h3><table><thead><tr><th>Oficina</th><th>Año</th><th class="n">Festivos</th><th>Estado</th></tr></thead>
      <tbody>${resumen.map((r) => html`<tr><td>${r.oficina}</td><td>${r.anio}</td><td class="n">${r.n}</td><td>${r.revisado ? chip('Revisado', 'ok') : chip('Sin revisar', 'aviso')}</td></tr>`)}</tbody></table>
      <form method="post" action="/config/oficinas" class="fila" style="margin-top:8px"><input type="text" name="nombre" required placeholder="Nueva oficina" style="max-width:220px"><button class="boton sec">Añadir oficina</button></form></div>
    <p class="muted peq">Referencias oficiales: Comunidad de Madrid y municipios, Ayuntamiento de Barcelona y Ayuntamiento de Málaga. Revisa la carga de cada año antes de usarla para exigir horas. Las fechas se tratan en horario de Europe/Madrid.</p>`;
  return htmlResp(marco(ctx, 'calendarios', 'Calendarios', cuerpo));
});

post('/config/calendarios', (ctx) => {
  exigir(ctx.user, 'admin');
  const oficina = Number(ctx.form.get('oficina_id'));
  const anio = Number(ctx.form.get('anio'));
  if (!oficina || !(anio > 2000)) throw peticionInvalida('Datos no válidos');
  tx(() => {
    const id = run('INSERT INTO calendarios (oficina_id, anio) VALUES (?, ?)', oficina, anio);
    auditar({ autorId: ctx.user!.id, entidad: 'calendario', entidadId: id, accion: 'crear', despues: { oficina, anio } });
  });
  return redirigir(conAviso(`/config/calendarios?oficina=${oficina}&anio=${anio}`, 'ok', 'Calendario creado sin revisar: añade sus festivos y márcalo como revisado'));
});

post('/config/calendarios/:id', (ctx) => {
  exigir(ctx.user, 'admin');
  const c = get<{ id: number; oficina_id: number; anio: number; fuente: string; revisado: number }>('SELECT * FROM calendarios WHERE id = ?', Number(ctx.params.id));
  if (!c) throw noEncontrado();
  const revisado = texto(ctx, 'revisado') === '1' ? 1 : 0;
  tx(() => {
    run('UPDATE calendarios SET fuente = ?, revisado = ? WHERE id = ?', texto(ctx, 'fuente'), revisado, c.id);
    auditar({ autorId: ctx.user!.id, entidad: 'calendario', entidadId: c.id, accion: 'modificar', antes: c, despues: { fuente: texto(ctx, 'fuente'), revisado } });
  });
  return redirigir(conAviso(`/config/calendarios?oficina=${c.oficina_id}&anio=${c.anio}`, 'ok', 'Calendario guardado'));
});

post('/config/calendarios/:id/festivos', (ctx) => {
  exigir(ctx.user, 'admin');
  const c = get<{ id: number; oficina_id: number; anio: number }>('SELECT * FROM calendarios WHERE id = ?', Number(ctx.params.id));
  if (!c) throw noEncontrado();
  const f = fechaO(ctx, 'fecha');
  if (!f || Number(f.slice(0, 4)) !== c.anio) throw peticionInvalida('La fecha debe ser del año del calendario');
  // Un festivo coincidente se aplica una sola vez: la fecha es única en cada calendario.
  if (get('SELECT id FROM festivos WHERE calendario_id = ? AND fecha = ?', c.id, f)) throw peticionInvalida('Ese día ya es festivo en este calendario');
  const ambito = ['nacional', 'autonomico', 'local', 'empresa'].includes(texto(ctx, 'ambito')) ? texto(ctx, 'ambito') : 'local';
  tx(() => {
    const id = run('INSERT INTO festivos (calendario_id, fecha, nombre, ambito) VALUES (?, ?, ?, ?)', c.id, f, texto(ctx, 'nombre'), ambito);
    auditar({ autorId: ctx.user!.id, entidad: 'festivo', entidadId: id, accion: 'crear', despues: { fecha: f, nombre: texto(ctx, 'nombre') } });
  });
  return redirigir(conAviso(`/config/calendarios?oficina=${c.oficina_id}&anio=${c.anio}`, 'ok', 'Festivo añadido'));
});

post('/config/festivos/:id/borrar', (ctx) => {
  exigir(ctx.user, 'admin');
  const f = get<{ id: number; calendario_id: number; fecha: string; nombre: string }>('SELECT * FROM festivos WHERE id = ?', Number(ctx.params.id));
  if (!f) throw noEncontrado();
  const c = get<{ oficina_id: number; anio: number }>('SELECT oficina_id, anio FROM calendarios WHERE id = ?', f.calendario_id)!;
  tx(() => {
    run('DELETE FROM festivos WHERE id = ?', f.id);
    auditar({ autorId: ctx.user!.id, entidad: 'festivo', entidadId: f.id, accion: 'eliminar', antes: f });
  });
  return redirigir(conAviso(`/config/calendarios?oficina=${c.oficina_id}&anio=${c.anio}`, 'ok', 'Festivo quitado'));
});

post('/config/oficinas', (ctx) => {
  exigir(ctx.user, 'admin');
  const nombre = texto(ctx, 'nombre');
  if (!nombre || get('SELECT id FROM oficinas WHERE nombre = ?', nombre)) throw peticionInvalida('Nombre vacío o repetido');
  const id = run('INSERT INTO oficinas (nombre) VALUES (?)', nombre);
  auditar({ autorId: ctx.user!.id, entidad: 'oficina', entidadId: id, accion: 'crear', despues: { nombre } });
  return redirigir(conAviso(`/config/calendarios?oficina=${id}`, 'ok', 'Oficina añadida'));
});

// ── General ─────────────────────────────────────────────────────────────────

const PARAMETROS: [string, string, string][] = [
  ['horas_por_md', 'Horas por MD (valor general)', 'Se aplica a los proyectos nuevos; cada proyecto guarda la suya.'],
  ['plazo_imputacion_dias', 'Plazo de imputación (días)', 'Días tras los que se avisa de horas pendientes.'],
  ['total_diario_inusual_h', 'Total diario inusual (h)', 'Al superarlo se avisa al guardar horas.'],
  ['alerta_consumo_pct', 'Aviso de consumo de bolsa (%)', 'Avisa cuando una bolsa llega a este % consumido. Por defecto, 80.'],
  ['alerta_desvio_pct', 'Aviso de sobreconsumo (%)', 'Avisa cuando un entregable ha consumido más de lo que justifica su % done, en % de su Planned. Por defecto, 10.'],
  ['tolerancia_desvio_md', 'Tolerancia del desvío (MD)', 'Diferencia entre Remaining y ETC a partir de la cual se propone un desvío. Por defecto, 0.'],
  ['alerta_avance_dias', 'Avance desactualizado tras (días)', ''],
];

ruta('/config/general', (ctx) => {
  exigir(ctx.user, 'admin');
  const cuerpo = html`
    <form method="post" class="tarjeta"><h3>Parámetros</h3><div class="campos">
      ${PARAMETROS.map(([k, t, ayuda]) => html`<div><label>${t}</label><input type="text" name="${k}" value="${(config(k) ?? (k === 'tolerancia_desvio_md' ? '0' : '')).replace('.', ',')}" inputmode="decimal">${ayuda ? html`<div class="ayuda">${ayuda}</div>` : ''}</div>`)}
    </div><button class="boton">Guardar</button></form>
    <div class="rejilla">
      <div class="tarjeta"><h3>Copia de seguridad</h3><p>Descarga una copia completa de la base de datos (fichero SQLite), con los nombres y las horas de todos: guárdala en un sitio seguro. ${modoReplica() ? html`Para restaurarla, quien administra la instalación usa <code>npm run subir-db</code> (ver <code>docs/publicar.md</code>).` : html`Para restaurarla, sustituye <code>data/tempo.db</code> con la aplicación parada.`}</p>
        <a class="boton sec" href="/config/copia">Descargar copia</a></div>
      ${modoDemo()
        ? html`<div class="tarjeta"><h3>Datos de demostración</h3><p>Borra todo y vuelve a cargar los datos ficticios iniciales. Solo existe en el modo demo.</p>
            <form method="post" action="/config/restaurar-demo" data-confirmar="Se borrarán TODOS los datos y se cargarán los de demostración. ¿Continuar?"><button class="boton peligro">Restaurar datos de demostración</button></form></div>`
        : ''}
    </div>`;
  return htmlResp(marco(ctx, 'general', 'General', cuerpo));
});

post('/config/general', (ctx) => {
  exigir(ctx.user, 'admin');
  const cambios: Record<string, number> = {};
  for (const [k] of PARAMETROS) {
    const n = parseNumero(texto(ctx, k));
    if (n === null || n < 0 || (k === 'horas_por_md' && n === 0)) throw peticionInvalida(`Valor no válido en ${k}`);
    cambios[k] = n;
  }
  tx(() => {
    for (const [k, v] of Object.entries(cambios)) run('INSERT INTO config (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor', k, String(v));
    auditar({ autorId: ctx.user!.id, entidad: 'config', entidadId: null, accion: 'modificar', despues: cambios });
  });
  return redirigir(conAviso('/config/general', 'ok', 'Parámetros guardados'));
});

ruta('/config/copia', (ctx) => {
  exigir(ctx.user, 'admin');
  const ruta = join(tmpdir(), `tempo-copia-${Date.now()}.db`);
  db.exec(`VACUUM INTO '${ruta.replace(/'/g, "''")}'`);
  const contenido = readFileSync(ruta);
  rmSync(ruta, { force: true });
  auditar({ autorId: ctx.user!.id, entidad: 'sistema', entidadId: null, accion: 'copia de seguridad' });
  return descarga(`tempo-${hoyMadrid()}.db`, 'application/octet-stream', contenido);
});

// ── Exportación ─────────────────────────────────────────────────────────────
// Todo el histórico en un .xlsx, para la parte económica que vive fuera de Tempo (docs/exportacion.md).

const DESCRIPCION_HOJAS: Record<string, string> = {
  info: 'Versión del formato, fecha de generación y periodo que cubre.',
  personas: 'Una fila por persona: su usuario (la clave), oficina, squads actuales, tipo de usuario y fechas de alta y baja.',
  proyectos: 'Una fila por proyecto: su código (la clave), cliente, estado, fechas, horas por MD y squads.',
  lineas: 'El seguimiento de cada línea a hoy: Planned, consumido, % done, desvío, Actual y Remaining.',
  horas: 'Cada imputación: fecha, persona, proyecto, línea, fase, actividad, perfil y horas.',
  ajustes: 'Correcciones, traslados, repartos y saldos iniciales, con su signo.',
  ausencias: 'Vacaciones, ausencias legales y justificadas, sin motivo.',
  avances: 'El historial del % de avance, con quién lo puso y quién lo validó.',
  desvios: 'Los desvíos aprobados, en MD.',
  capacidad: 'Por persona y mes: horas de su jornada, de ausencia, exigibles e imputadas.',
};

ruta('/config/exportacion', (ctx) => {
  exigirConfig(ctx.user);
  const cuerpo = html`<div class="tarjeta">
      <h3>Exportar para la parte económica</h3>
      <p>Descarga un Excel con todo el histórico de Tempo, una hoja por tipo de dato. Es lo único que sale de Tempo hacia la parte económica: en Tempo no hay importes, tarifas ni empresas, así que el fichero tampoco los tiene.</p>
      <p>Para cruzarlo con otros ficheros, usa el <strong>usuario</strong> de cada persona y el <strong>código</strong> de cada proyecto: los nombres pueden cambiar. Cada descarga trae todo desde el principio, así que sustituye a la anterior.</p>
      <p><a class="boton" href="/config/exportacion.xlsx">Descargar exportación</a> <span class="peq muted">Formato versión ${VERSION_EXPORTACION}</span></p>
    </div>
    <div class="tarjeta"><h3>Qué hojas trae</h3>
      <table><thead><tr><th>Hoja</th><th>Qué contiene</th><th>Columnas</th></tr></thead>
      <tbody>${Object.entries(COLUMNAS_EXPORTACION).map(([hoja, cols]) => html`<tr><td><strong>${hoja}</strong></td><td>${DESCRIPCION_HOJAS[hoja]}</td><td class="peq">${cols.join(', ')}</td></tr>`)}</tbody></table>
      <p class="ayuda">Horas en horas decimales; MD = horas ÷ horas por MD del proyecto; fechas AAAA-MM-DD. Cada descarga queda en el historial.</p></div>`;
  return htmlResp(marco(ctx, 'exportacion', 'Exportación', cuerpo));
});

ruta('/config/exportacion.xlsx', (ctx) => {
  exigirConfig(ctx.user);
  const contenido = ficheroExportacion();
  auditar({ autorId: ctx.user!.id, entidad: 'sistema', entidadId: null, accion: 'exportación', despues: { version: VERSION_EXPORTACION, bytes: contenido.length } });
  return descarga(nombreExportacion(), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', contenido);
});

post('/config/restaurar-demo', (ctx) => {
  exigir(ctx.user, 'admin');
  if (!modoDemo()) throw noEncontrado();
  sembrar();
  return redirigir('/login');
});
