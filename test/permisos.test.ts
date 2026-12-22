// Pruebas de extremo a extremo sobre una base de datos temporal con los datos de demostración:
// permisos por tipo de usuario (Normal, Lead, Manager), imputación, ajustes, avance semanal y
// doble importación.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

const dir = mkdtempSync(join(tmpdir(), 'tempo-test-'));
process.env.TEMPO_DB = join(dir, 'test.db');

const { iniciar } = await import('../src/server.ts');
const { get, all } = await import('../src/db.ts');
const { hoyMadrid, lunesDe, sumarDias } = await import('../src/domain/fechas.ts');
const { diasPersona } = await import('../src/servicios/cumplimiento.ts');
const { proyectosPropios } = await import('../src/auth.ts');
type Usuario = import('../src/http.ts').Usuario;

const servidor = await iniciar(0);
await new Promise((r) => servidor.on('listening', r));
const base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;

after(() => {
  servidor.close();
  rmSync(dir, { recursive: true, force: true });
});

async function entrar(personaId: number): Promise<string> {
  const r = await fetch(`${base}/login`, { method: 'POST', body: new URLSearchParams({ persona_id: String(personaId) }), redirect: 'manual' });
  return r.headers.get('set-cookie')!.split(';')[0];
}

const pedir = (cookie: string, ruta: string, cuerpo?: Record<string, string>) =>
  fetch(base + ruta, {
    method: cuerpo ? 'POST' : 'GET',
    headers: { cookie },
    body: cuerpo ? new URLSearchParams(cuerpo) : undefined,
    redirect: 'manual',
  });

// Texto del aviso (?ok= o ?error=) de una redirección.
const aviso = (r: Response) => {
  const u = new URL(r.headers.get('location')!, base);
  return u.searchParams.get('ok') ?? u.searchParams.get('aviso') ?? u.searchParams.get('error') ?? '';
};

const idDe = (sql: string) => get<{ id: number }>(sql)!.id;
const manager = idDe("SELECT id FROM personas WHERE rol = 'manager' ORDER BY id LIMIT 1");
// Lead de un squad de proyectos (no cross).
const lead = idDe(
  `SELECT p.id FROM personas p JOIN persona_squads ps ON ps.persona_id = p.id JOIN squads s ON s.id = ps.squad_id AND s.es_cross = 0
   WHERE p.rol = 'lead' AND ps.hasta IS NULL ORDER BY p.id LIMIT 1`,
);
const squadDelLead = idDe(`SELECT ps.squad_id AS id FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id AND s.es_cross = 0 WHERE ps.persona_id = ${lead} LIMIT 1`);
const leadCross = idDe("SELECT p.id FROM personas p JOIN persona_squads ps ON ps.persona_id = p.id JOIN squads s ON s.id = ps.squad_id AND s.es_cross = 1 WHERE p.rol = 'lead' LIMIT 1");
// Normal de un squad de proyectos, con asignación vigente.
const normal = idDe(
  `SELECT p.id FROM personas p JOIN asignaciones a ON a.persona_id = p.id JOIN persona_squads ps ON ps.persona_id = p.id
   JOIN squads s ON s.id = ps.squad_id AND s.es_cross = 0
   WHERE p.rol = 'normal' AND a.hasta IS NULL ORDER BY p.id LIMIT 1`,
);
const proyectoDelLead = idDe(`SELECT proyecto_id AS id FROM proyecto_squads WHERE squad_id = ${squadDelLead} ORDER BY proyecto_id LIMIT 1`);
const visiblesNormal = proyectosPropios({ id: normal, rol: 'normal' } as Usuario);
const proyectoAjeno = all<{ id: number }>('SELECT id FROM proyectos WHERE transversal = 0 ORDER BY id').find((p) => !visiblesNormal.has(p.id))!.id;

test('las acciones y páginas restringidas devuelven 403', async () => {
  const l = await entrar(lead);
  const n = await entrar(normal);
  const linea = idDe(`SELECT id FROM lineas WHERE proyecto_id = ${proyectoDelLead} LIMIT 1`);
  // El Lead no gestiona squads, proyectos ni configuración.
  for (const ruta of ['/squads', `/squads/${squadDelLead}`, '/config/personas', '/config/exportacion', '/config/exportacion.xlsx', '/proyectos/nuevo', `/proyectos/${proyectoDelLead}/editar`]) {
    assert.equal((await pedir(l, ruta)).status, 403, `Lead ${ruta}`);
  }
  assert.equal((await pedir(l, `/proyectos/${proyectoDelLead}/ajustes`, { linea_id: String(linea), tipo: 'correccion', horas: '5', motivo: 'x' })).status, 403);
  assert.equal((await pedir(l, `/proyectos/${proyectoDelLead}/desvio`, { linea_id: String(linea), md: '5', motivo: 'x' })).status, 403);
  // El Equipo tampoco ve proyectos, ni siquiera los suyos.
  const suyo = [...visiblesNormal].find((id) => !get('SELECT 1 FROM proyectos WHERE id = ? AND transversal = 1', id))!;
  for (const ruta of ['/proyectos', '/proyectos.csv', `/proyectos/${suyo}`, `/proyectos/${suyo}?tab=horas`, `/proyectos/${proyectoAjeno}`, '/avance', '/equipo', '/squads', `/squads/${squadDelLead}`]) {
    assert.equal((await pedir(n, ruta)).status, 403, `Normal ${ruta}`);
  }
  assert.equal((await pedir(n, `/proyectos/${proyectoDelLead}/ajustes`, { linea_id: String(linea), tipo: 'correccion', horas: '5', motivo: 'x' })).status, 403);
});

test('el Normal imputa sus horas y queda en el historial', async (t) => {
  const c = await entrar(normal);
  const hoy = hoyMadrid();
  const linea = idDe(
    `SELECT l.id FROM lineas l JOIN asignaciones a ON a.proyecto_id = l.proyecto_id JOIN proyectos p ON p.id = l.proyecto_id
     WHERE a.persona_id = ${normal} AND a.hasta IS NULL AND p.estado = 'en_curso' LIMIT 1`,
  );
  const dia = diasPersona(normal, lunesDe(hoy), sumarDias(lunesDe(hoy), 6)).find((d) => d.pendienteMh >= 3500);
  if (!dia) return t.skip('Esta semana no tiene días con horas pendientes');
  const r = await pedir(c, '/mis-horas', { semana: lunesDe(hoy), n: '1', k_0: `${linea}.0.0.0`, [`h_0_${dia.fecha}`]: '3:30', nota_0: 'test' });
  assert.equal(r.status, 303);
  assert.match(aviso(r), /Horas guardadas/);
  const fila = get<{ mh: number }>('SELECT mh FROM imputaciones WHERE persona_id = ? AND fecha = ? AND linea_id = ? AND fase_id IS NULL', normal, dia.fecha, linea);
  assert.equal(fila?.mh, 3500);
  assert.ok(all("SELECT 1 FROM auditoria WHERE entidad = 'imputacion' AND autor_id = ?", normal).length > 0);
});

test('nunca se imputan más horas que el objetivo del día ni en semanas anteriores sin «Editar semana»', async () => {
  const c = await entrar(normal);
  const hoy = hoyMadrid();
  const linea = idDe(
    `SELECT l.id FROM lineas l JOIN asignaciones a ON a.proyecto_id = l.proyecto_id JOIN proyectos p ON p.id = l.proyecto_id
     WHERE a.persona_id = ${normal} AND a.hasta IS NULL AND p.estado = 'en_curso' LIMIT 1`,
  );
  const antes = all('SELECT id FROM imputaciones WHERE persona_id = ?', normal).length;
  const dia = diasPersona(normal, lunesDe(hoy), sumarDias(lunesDe(hoy), 6)).find((d) => (d.objetivoMh ?? 0) > 0)!;
  const exceso = await pedir(c, '/mis-horas', { semana: lunesDe(hoy), n: '1', k_0: `${linea}.0.0.1`, [`h_0_${dia.fecha}`]: '20' });
  assert.match(aviso(exceso), /No se ha guardado nada/);
  const pasada = sumarDias(lunesDe(hoy), -7);
  const atras = await pedir(c, '/mis-horas', { semana: pasada, n: '1', k_0: `${linea}.0.0.1`, [`h_0_${pasada}`]: '1' });
  assert.match(aviso(atras), /Editar semana/);
  assert.equal(all('SELECT id FROM imputaciones WHERE persona_id = ?', normal).length, antes);
});

test('una semana pasada se corrige con motivo y el Lead del squad recibe el aviso', async () => {
  const c = await entrar(normal);
  const hoy = hoyMadrid();
  const pasada = sumarDias(lunesDe(hoy), -7);
  assert.match(await (await pedir(c, `/mis-horas?semana=${pasada}`)).text(), /Editar semana/);
  assert.match(await (await pedir(c, `/mis-horas?semana=${pasada}&editar=1`)).text(), /Estás corrigiendo una semana pasada/);
  const dia = diasPersona(normal, pasada, sumarDias(pasada, 6)).find((d) => d.imputadoMh > 500)!;
  const fila = get<{ linea_id: number; fase_id: number | null; actividad_id: number | null; perfil_id: number | null; mh: number }>(
    'SELECT linea_id, fase_id, actividad_id, perfil_id, mh FROM imputaciones WHERE persona_id = ? AND fecha = ? LIMIT 1', normal, dia.fecha,
  )!;
  const k = `${fila.linea_id}.${fila.fase_id ?? 0}.${fila.actividad_id ?? 0}.${fila.perfil_id ?? 0}`;
  const sinMotivo = await pedir(c, '/mis-horas', { semana: pasada, correccion: '1', n: '1', k_0: k, [`h_0_${dia.fecha}`]: '0' });
  assert.match(aviso(sinMotivo), /motivo/);
  const r = await pedir(c, '/mis-horas', { semana: pasada, correccion: '1', motivo: 'Me equivoqué de día', n: '1', k_0: k, [`h_0_${dia.fecha}`]: String((fila.mh - 500) / 1000).replace('.', ',') });
  assert.match(aviso(r), /Corrección guardada/);
  const leadDelNormal = all<{ id: number }>(
    `SELECT DISTINCT p.id FROM persona_squads a JOIN persona_squads b ON b.squad_id = a.squad_id JOIN personas p ON p.id = b.persona_id
     WHERE a.persona_id = ${normal} AND p.rol = 'lead' AND a.hasta IS NULL AND b.hasta IS NULL`,
  )[0].id;
  assert.match(await (await pedir(await entrar(leadDelNormal), '/alertas')).text(), /corrigió la semana/);
});

test('un reparto del Manager conserva el total exacto', async () => {
  const m = await entrar(manager);
  const proyecto = idDe('SELECT proyecto_id AS id FROM lineas GROUP BY proyecto_id HAVING COUNT(*) > 1 LIMIT 1');
  const lineas = all<{ id: number }>('SELECT id FROM lineas WHERE proyecto_id = ? ORDER BY id', proyecto);
  const r = await pedir(m, `/proyectos/${proyecto}/reparto`, {
    horas: '1.032,5', fecha: hoyMadrid(), [`pct_${lineas[0].id}`]: '30', [`pct_${lineas[1].id}`]: '70', origen: 'test', motivo: 'test',
  });
  assert.equal(r.status, 303);
  const filas = all<{ mh: number }>("SELECT mh FROM ajustes WHERE tipo = 'reparto' AND origen = 'test' ORDER BY linea_id");
  assert.deepEqual(filas.map((f) => f.mh), [309750, 722750]);
});

test('el Lead actualiza el avance semanal de los proyectos de su squad y el Normal no', async () => {
  const l = await entrar(lead);
  const semanal = get<{ id: number; linea: number }>(
    `SELECT p.id, l.id AS linea FROM proyectos p JOIN lineas l ON l.proyecto_id = p.id AND l.modalidad = 'entregable'
     JOIN proyecto_squads pq ON pq.proyecto_id = p.id WHERE pq.squad_id = ? AND p.avance_semanal = 1 LIMIT 1`,
    squadDelLead,
  );
  const noSemanal = get<{ id: number; linea: number }>(
    `SELECT p.id, l.id AS linea FROM proyectos p JOIN lineas l ON l.proyecto_id = p.id AND l.modalidad = 'entregable'
     JOIN proyecto_squads pq ON pq.proyecto_id = p.id WHERE pq.squad_id = ? AND p.avance_semanal = 0 LIMIT 1`,
    squadDelLead,
  );
  if (semanal) {
    const r = await pedir(l, `/proyectos/${semanal.id}/avance`, { confirmar_bajada: '1', linea_id: String(semanal.linea), pct: '65', nota: 'Revisión semanal', fecha: hoyMadrid() });
    assert.match(aviso(r), /Avance enviado/);
  }
  if (noSemanal) {
    assert.equal((await pedir(l, `/proyectos/${noSemanal.id}/avance`, { confirmar_bajada: '1', linea_id: String(noSemanal.linea), pct: '65', nota: 'x' })).status, 403);
  }
  const n = await entrar(normal);
  const algunSemanal = get<{ id: number; linea: number }>(
    "SELECT p.id, l.id AS linea FROM proyectos p JOIN lineas l ON l.proyecto_id = p.id AND l.modalidad = 'entregable' WHERE p.avance_semanal = 1 LIMIT 1",
  )!;
  assert.equal((await pedir(n, `/proyectos/${algunSemanal.id}/avance`, { confirmar_bajada: '1', linea_id: String(algunSemanal.linea), pct: '65', nota: 'x' })).status, 403);
});

test('el aviso de avance semanal sale antes del jueves a las 12:00 y vence después', async () => {
  const { avanceSemanalVencido } = await import('../src/domain/fechas.ts');
  // Semana del lunes 12 de octubre de 2026: el jueves es el 15.
  assert.equal(avanceSemanalVencido('2026-10-13', '18:00'), false);
  assert.equal(avanceSemanalVencido('2026-10-15', '11:59'), false);
  assert.equal(avanceSemanalVencido('2026-10-15', '12:00'), true);
  assert.equal(avanceSemanalVencido('2026-10-16', '09:00'), true);
  // Un proyecto con avance semanal sin actualizar esta semana aparece en los avisos del Manager.
  const html = await (await pedir(await entrar(manager), '/alertas')).text();
  assert.match(html, /Avance semanal/);
});

test('el Lead cross ve todos los proyectos, pero no gestiona ni ve los squads', async () => {
  const x = await entrar(leadCross);
  for (const p of all<{ id: number }>('SELECT id FROM proyectos WHERE transversal = 0')) assert.equal((await pedir(x, `/proyectos/${p.id}`)).status, 200);
  for (const s of all<{ id: number }>('SELECT id FROM squads')) assert.equal((await pedir(x, `/squads/${s.id}`)).status, 403);
  const linea = idDe(`SELECT id FROM lineas WHERE proyecto_id = ${proyectoAjeno} LIMIT 1`);
  assert.equal((await pedir(x, `/proyectos/${proyectoAjeno}/ajustes`, { linea_id: String(linea), tipo: 'correccion', horas: '1', motivo: 'x' })).status, 403);
});

test('la ayuda se adapta al tipo de usuario', async () => {
  const n = await (await pedir(await entrar(normal), '/ayuda')).text();
  assert.match(n, /id="mis-horas"/);
  for (const id of ['equipo', 'proyectos', 'ficha-proyecto', 'avance-semanal', 'squads', 'desvio', 'configuracion', 'exportacion']) assert.doesNotMatch(n, new RegExp(`id="${id}"`));
  const l = await (await pedir(await entrar(lead), '/ayuda')).text();
  for (const id of ['avance-semanal', 'proyectos', 'ficha-proyecto']) assert.match(l, new RegExp(`id="${id}"`));
  for (const id of ['squads', 'desvio', 'configuracion']) assert.doesNotMatch(l, new RegExp(`id="${id}"`));
  assert.match(l, /pendiente de validar/);
  const admin = idDe("SELECT id FROM personas WHERE rol = 'manager' AND admin = 1 LIMIT 1");
  const m = await (await pedir(await entrar(admin), '/ayuda')).text();
  for (const id of ['squads', 'desvio', 'configuracion', 'exportacion']) assert.match(m, new RegExp(`id="${id}"`));
  // Solo lo de su tipo de usuario: no hay forma de ver la del resto, ni menciones a otros roles.
  const todo = await (await pedir(await entrar(normal), '/ayuda?todo=1')).text();
  assert.doesNotMatch(todo, /id="configuracion"/);
  const cuerpoN = n.split('<main')[1];
  assert.doesNotMatch(cuerpoN, /Lead cross|Gestión<\/strong>|Validar todos/);
  assert.match(cuerpoN, /Tu tipo de usuario: Equipo/);
  assert.doesNotMatch(l.split('<main')[1], /Validar todos los pendientes/);
  assert.match(m.split('<main')[1], /Validar todos los pendientes/);
  // Nada de la parte económica ni de la marca anterior.
  for (const h of [n, l, m]) assert.doesNotMatch(h, /Economics|Project Pulse|EYTempo|Everhour|oportunidad|liquidac/i);
});

test('el tutorial lleva paso a paso según el tipo de usuario y se ofrece la primera vez', async () => {
  const { pasosTutorial } = await import('../src/servicios/tutorial.ts');
  const un = get<Usuario>('SELECT id, nombre, usuario, rol, admin FROM personas WHERE id = ?', normal)!;
  const um = get<Usuario>('SELECT id, nombre, usuario, rol, admin FROM personas WHERE id = ?', manager)!;
  const pn = pasosTutorial(un);
  assert.equal(pn[0].ruta, '/mis-horas');
  assert.ok(!pn.some((p) => ['/avance', '/proyectos', '/squads', '/config/personas'].includes(p.ruta)), 'el Normal no ve pasos de Lead ni de Manager');
  const pl = pasosTutorial(get<Usuario>('SELECT id, nombre, usuario, rol, admin FROM personas WHERE id = ?', lead)!);
  assert.ok(pl.some((p) => p.ruta === '/proyectos') && pl.some((p) => p.ruta === '/avance') && !pl.some((p) => p.ruta === '/squads'), 'el Lead: proyectos y avance, sin squads');
  assert.ok(pasosTutorial(um).some((p) => p.ruta === '/squads'));
  const c = await entrar(normal);
  // Primera vez: invitación.
  assert.match(await (await pedir(c, '/mis-horas')).text(), /tutorial-invitacion/);
  // Empezar: va al primer paso y la página muestra la tarjeta con su selector.
  const r = await pedir(c, '/tutorial/empezar');
  assert.equal(r.headers.get('location'), '/mis-horas');
  const galletas = `${c}; tutorial=0; tutorial_visto=1`;
  const pagina = await (await pedir(galletas, '/mis-horas')).text();
  assert.match(pagina, new RegExp(`Tutorial · paso 1 de ${pn.length}`));
  assert.match(pagina, /data-selector="\.kpis"/);
  for (const p of pn) assert.equal((await pedir(c, p.ruta)).status, 200, p.ruta);
  // Salir: no se vuelve a ofrecer.
  const s = await pedir(galletas, '/tutorial/salir?volver=/mis-horas');
  assert.match(String(s.headers.get('set-cookie')), /tutorial_visto=1/);
  assert.doesNotMatch(await (await pedir(`${c}; tutorial_visto=1`, '/mis-horas')).text(), /tutorial-invitacion|Tutorial · paso/);
});

test('el avance del Lead queda pendiente, cuenta ya y el Manager lo valida, corrige o rechaza', async () => {
  const l = await entrar(lead);
  const m = await entrar(manager);
  const semanal = get<{ id: number; linea: number }>(
    `SELECT p.id, l.id AS linea FROM proyectos p JOIN lineas l ON l.proyecto_id = p.id AND l.modalidad = 'entregable'
     JOIN proyecto_squads pq ON pq.proyecto_id = p.id WHERE pq.squad_id = ? AND p.avance_semanal = 1 LIMIT 1`,
    squadDelLead,
  );
  if (!semanal) return;
  const ultimo = () => get<{ id: number; pct: number; estado: string; pct_original: number | null }>('SELECT id, pct, estado, pct_original FROM avances WHERE linea_id = ? ORDER BY fecha DESC, id DESC LIMIT 1', semanal.linea)!;
  const { cargarLineas } = await import('../src/servicios/proyectos.ts');
  const avanceVigente = () => cargarLineas({ proyectos: 'todos', proyectoId: semanal.id }).find((x) => x.id === semanal.linea)!.avance;

  // El Lead envía: pendiente, pero ya cuenta.
  assert.match(aviso(await pedir(l, `/proyectos/${semanal.id}/avance`, { confirmar_bajada: '1', linea_id: String(semanal.linea), pct: '70', nota: 'Semana 1', fecha: hoyMadrid() })), /pendiente de que un Manager lo valide/);
  assert.equal(ultimo().estado, 'pendiente');
  assert.equal(avanceVigente()?.pct, 70);
  // El Lead no puede validar.
  assert.equal((await pedir(l, `/proyectos/${semanal.id}/avances/${ultimo().id}/validar`, { accion: 'aprobar' })).status, 403);
  // El Manager lo corrige: se guarda el original.
  await pedir(m, `/proyectos/${semanal.id}/avances/${ultimo().id}/validar`, { confirmar_bajada: '1', accion: 'corregir', pct: '65', motivo: 'Falta la parte de pruebas' });
  assert.deepEqual([ultimo().estado, ultimo().pct, ultimo().pct_original], ['validado', 65, 70]);

  // Otro envío rechazado: deja de contar y el Lead recibe el aviso.
  await pedir(l, `/proyectos/${semanal.id}/avance`, { confirmar_bajada: '1', linea_id: String(semanal.linea), pct: '90', nota: 'Semana 2', fecha: hoyMadrid() });
  assert.match(await (await pedir(m, '/alertas')).text(), /pendiente de validar/);
  await pedir(m, `/proyectos/${semanal.id}/avances/${ultimo().id}/validar`, { confirmar_bajada: '1', accion: 'rechazar', motivo: 'No cuadra con la demo al cliente' });
  assert.equal(ultimo().estado, 'rechazado');
  assert.equal(avanceVigente()?.pct, 65);
  assert.match(await (await pedir(l, '/alertas')).text(), /fue rechazado/);

  // El avance del Manager nace validado.
  await pedir(m, `/proyectos/${semanal.id}/avance`, { confirmar_bajada: '1', linea_id: String(semanal.linea), pct: '72', nota: 'Revisión', fecha: hoyMadrid() });
  assert.equal(ultimo().estado, 'validado');
});

test('el Manager añade y saca a varias personas y proyectos de un squad; el Lead no', async () => {
  const m = await entrar(manager);
  const l = await entrar(lead);
  const otro = idDe(`SELECT id FROM squads WHERE es_cross = 0 AND id <> ${squadDelLead} ORDER BY id LIMIT 1`);
  // Dos personas que hoy no son del otro squad; una de ellas es del squad del Lead (quedará en dos).
  const libres = all<{ id: number }>(
    `SELECT DISTINCT ps.persona_id AS id FROM persona_squads ps WHERE ps.squad_id = ${squadDelLead} AND ps.hasta IS NULL
       AND ps.persona_id NOT IN (SELECT persona_id FROM persona_squads WHERE squad_id = ${otro}) ORDER BY 1 LIMIT 2`,
  ).map((x) => x.id);
  assert.equal(libres.length, 2);
  const form = (campo: string, ids: number[], extra: Record<string, string> = {}) => {
    const b = new URLSearchParams(extra);
    for (const id of ids) b.append(campo, String(id));
    return b;
  };
  const enviar = (cookie: string, ruta: string, cuerpo: URLSearchParams) => fetch(base + ruta, { method: 'POST', headers: { cookie }, body: cuerpo, redirect: 'manual' });

  assert.equal((await enviar(l, `/squads/${otro}/miembros`, form('persona_id', libres))).status, 403);
  const r = await enviar(m, `/squads/${otro}/miembros`, form('persona_id', libres, { desde: hoyMadrid() }));
  assert.match(aviso(r), /2 personas añadidas/);
  // Sigue en su squad y además en el otro: ve los proyectos de los dos.
  const proyOtro = idDe(`SELECT proyecto_id AS id FROM proyecto_squads WHERE squad_id = ${otro} LIMIT 1`);
  const u = get<Usuario>('SELECT id, nombre, usuario, rol, admin FROM personas WHERE id = ?', libres[0])!;
  assert.ok(proyectosPropios(u).has(proyOtro));
  assert.ok(proyectosPropios(u).has(proyectoDelLead));

  // Sacarlas el mismo día en que entraron borra la pertenencia (se añadieron por error).
  const mids = all<{ id: number }>(`SELECT id FROM persona_squads WHERE squad_id = ${otro} AND persona_id IN (${libres.join(',')})`).map((x) => x.id);
  assert.equal((await enviar(l, `/squads/${otro}/miembros/quitar`, form('mid', mids))).status, 403);
  assert.match(aviso(await enviar(m, `/squads/${otro}/miembros/quitar`, form('mid', mids, { hasta: hoyMadrid() }))), /Salen 2 personas/);
  assert.equal(all(`SELECT 1 FROM persona_squads WHERE squad_id = ${otro} AND persona_id IN (${libres.join(',')})`).length, 0);
  assert.ok(!proyectosPropios(u).has(proyOtro) || all(`SELECT 1 FROM asignaciones WHERE persona_id = ${u.id} AND proyecto_id = ${proyOtro}`).length > 0);

  // Vincular y desvincular varios proyectos: un proyecto puede quedar en varios squads.
  const ajenos = all<{ id: number }>(
    `SELECT id FROM proyectos WHERE transversal = 0 AND id NOT IN (SELECT proyecto_id FROM proyecto_squads WHERE squad_id = ${otro}) ORDER BY id LIMIT 2`,
  ).map((x) => x.id);
  assert.equal((await enviar(l, `/squads/${otro}/proyectos`, form('proyecto_id', ajenos))).status, 403);
  assert.match(aviso(await enviar(m, `/squads/${otro}/proyectos`, form('proyecto_id', ajenos))), /2 proyectos vinculados/);
  assert.equal(all(`SELECT 1 FROM proyecto_squads WHERE squad_id = ${otro} AND proyecto_id IN (${ajenos.join(',')})`).length, 2);
  assert.match(aviso(await enviar(m, `/squads/${otro}/proyectos/quitar`, form('proyecto_id', ajenos))), /2 proyectos desvinculados/);
  assert.equal(all(`SELECT 1 FROM proyecto_squads WHERE squad_id = ${otro} AND proyecto_id IN (${ajenos.join(',')})`).length, 0);
  assert.ok(all("SELECT 1 FROM auditoria WHERE entidad = 'proyecto_squad' AND accion = 'desvincular'").length >= 2);
});

test('la ficha de la persona muestra sus squads y el Manager la añade a otro', async () => {
  const m = await entrar(manager);
  const otro = idDe(`SELECT id FROM squads WHERE es_cross = 0 AND id <> ${squadDelLead} ORDER BY id DESC LIMIT 1`);
  assert.match(await (await pedir(m, `/config/personas/${normal}`)).text(), /<h3>Squads<\/h3>/);
  assert.match(aviso(await pedir(m, `/config/personas/${normal}/squad`, { squad_id: String(otro), desde: hoyMadrid() })), /Añadida a/);
  assert.equal((await pedir(m, `/config/personas/${normal}/squad`, { squad_id: String(otro), desde: hoyMadrid() })).status, 400);
  const mid = idDe(`SELECT id FROM persona_squads WHERE persona_id = ${normal} AND squad_id = ${otro}`);
  const r = await pedir(m, `/squads/${otro}/miembros/quitar`, { mid: String(mid), volver: `/config/personas/${normal}` });
  assert.match(r.headers.get('location')!, new RegExp(`^/config/personas/${normal}`));
});

test('cada persona elige las columnas de Proyectos entre las que puede ver; Responsable oculta por defecto', async () => {
  const m = await entrar(manager);
  const l = await entrar(lead);
  const cabecera = async (c: string) => [...(await (await pedir(c, '/proyectos')).text()).split('<thead>')[1].split('</thead>')[0].matchAll(/>([^<>▲▼]+?)(?: [▲▼])?<\/a><\/th>/g)].map((x) => x[1]);
  // Por defecto: el Manager ve Planned, Actual, Remaining, % done y desvío; el Lead, Planned, Consumido, % consumido y % done.
  assert.deepEqual(await cabecera(m), ['Proyecto', 'Estado', 'Planned MD', 'Actual MD', 'Remaining MD', '% done', 'Desvío MD']);
  assert.deepEqual(await cabecera(l), ['Proyecto', 'Estado', 'Planned MD', 'Consumido MD', '% consumido', '% done']);

  // El Manager añade Responsable; se guarda solo para él.
  const enviar = (cookie: string, cuerpo: URLSearchParams) => fetch(base + '/preferencias/columnas', { method: 'POST', headers: { cookie }, body: cuerpo, redirect: 'manual' });
  const cols = new URLSearchParams({ tabla: 'proyectos', volver: '/proyectos?estado=' });
  for (const c of ['responsable', 'estado', 'consumido']) cols.append('col', c);
  const r = await enviar(m, cols);
  assert.equal(r.headers.get('location')!.split('?')[0], '/proyectos');
  // Se respeta el orden en que se eligieron (Responsable antes que Estado).
  assert.deepEqual(await cabecera(m), ['Proyecto', 'Responsable', 'Estado', 'Consumido MD']);
  assert.ok(!(await cabecera(l)).includes('Responsable'));

  // Aunque el Lead pida columnas de gestión (o que no existen), no se le envían.
  const pide = new URLSearchParams({ tabla: 'proyectos' });
  for (const c of ['venta', 'margen', 'consumido', 'actual', 'desvio']) pide.append('col', c);
  await enviar(l, pide);
  assert.deepEqual(await cabecera(l), ['Proyecto', 'Consumido MD']);

  // Restablecer vuelve a las columnas por defecto; una tabla desconocida no se acepta.
  await enviar(m, new URLSearchParams({ tabla: 'proyectos', accion: 'restablecer' }));
  assert.ok(!(await cabecera(m)).includes('Responsable'));
  assert.equal((await enviar(m, new URLSearchParams({ tabla: 'otra' }))).status, 400);
  await enviar(l, new URLSearchParams({ tabla: 'proyectos', accion: 'restablecer' }));
});

test('el menú lateral se pliega y se despliega para cada persona', async () => {
  const n = await entrar(normal);
  const plegado = async () => /class="app con-lateral plegado"/.test(await (await pedir(n, '/mis-horas')).text());
  assert.equal(await plegado(), false);
  assert.equal((await pedir(n, '/preferencias/menu', { volver: '/mis-horas' })).headers.get('location'), '/mis-horas');
  assert.equal(await plegado(), true);
  await pedir(n, '/preferencias/menu', { volver: '//fuera.example' });
  assert.equal(await plegado(), false);
  assert.equal((await pedir(n, '/preferencias/menu', { volver: '/\\fuera.example' })).headers.get('location'), '/');
});

test('Mi calendario: el registro de ausencias va arriba, vacaciones y ausencias por separado y sin cierre de mes', async () => {
  const n = await entrar(normal);
  const pagina = await (await pedir(n, '/mi-calendario')).text();
  assert.ok(pagina.indexOf('Registrar vacaciones o ausencia') < pagina.indexOf('class="mes"'), 'el formulario está antes del calendario');
  assert.match(pagina, /Vacaciones este mes/);
  assert.match(pagina, /Ausencias este mes/);
  assert.doesNotMatch(pagina, /Cierre del mes|Cerrar /);
  assert.equal((await pedir(n, '/mi-calendario/cerrar', { mes: '2026-01' })).status, 404);
});

test('la campana de la cabecera muestra una bolita con el número de avisos', async () => {
  const { calcularAvisos } = await import('../src/servicios/avisos.ts');
  const m = await entrar(manager);
  const total = calcularAvisos(get<Usuario>('SELECT id, nombre, usuario, rol, admin FROM personas WHERE id = ?', manager)!).length;
  assert.ok(total > 0);
  const html = await (await pedir(m, '/proyectos')).text();
  assert.match(html, new RegExp(`🔔<span class="bolita[^"]*" title="${total} avisos">${total > 99 ? '99\\+' : total}</span>`));
});

test('Avance semanal: el Lead actualiza varios entregables de golpe y corrige el suyo mientras está pendiente', async () => {
  const { lineasDeAvance } = await import('../src/servicios/avances.ts');
  const u = get<Usuario>('SELECT id, nombre, usuario, rol, admin FROM personas WHERE id = ?', lead)!;
  const l = await entrar(lead);
  const pagina = await (await pedir(l, '/avance')).text();
  assert.match(pagina, /Guardar avances/);
  assert.match(await (await pedir(l, '/proyectos')).text(), /href="\/avance"[^>]*>Avance semanal/, 'está en el menú');
  const mias = lineasDeAvance(u);
  assert.ok(mias.length > 0);
  // Solo puede las de su ámbito.
  const ajena = idDe(`SELECT l.id FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id WHERE l.modalidad = 'entregable' AND p.transversal = 0 AND l.id NOT IN (${mias.map((x) => x.id).join(',')}) LIMIT 1`);
  assert.equal((await pedir(l, '/avance', { linea: String(ajena), [`pct_${ajena}`]: '50' })).status, 403);

  const enviar = (pares: [number, string, string][]) => {
    const b = new URLSearchParams({ confirmar_bajada: '1' });
    for (const [id, v, antes] of pares) {
      b.append('linea', String(id));
      b.set(`pct_${id}`, v);
      b.set(`antes_${id}`, antes);
    }
    return fetch(base + '/avance', { method: 'POST', headers: { cookie: l }, body: b, redirect: 'manual' });
  };
  const [a, b2] = mias;
  const ultimoDe = (id: number) => get<{ id: number; pct: number; estado: string; autor_id: number }>('SELECT id, pct, estado, autor_id FROM avances WHERE linea_id = ? ORDER BY fecha DESC, id DESC LIMIT 1', id)!;
  const pares: [number, string, string][] = [[a.id, '41', '']];
  if (b2) pares.push([b2.id, '42', '']);
  assert.match(aviso(await enviar(pares)), new RegExp(`${pares.length} avances? guardados?`));
  const primero = ultimoDe(a.id);
  assert.deepEqual([primero.pct, primero.estado, primero.autor_id], [41, 'pendiente', lead]);

  // Se equivocó: lo cambia esta semana y se corrige el mismo registro, sin crear otro.
  assert.match(aviso(await enviar([[a.id, '44', '41']])), /1 corregido/);
  const corregido = ultimoDe(a.id);
  assert.deepEqual([corregido.id, corregido.pct], [primero.id, 44]);
  // Sin cambios no se guarda nada.
  assert.match(aviso(await enviar([[a.id, '44', '44']])), /No había cambios/);
  // Una vez validado por un Manager, cambiarlo crea uno nuevo pendiente.
  const m = await entrar(manager);
  const linea = get<{ proyecto_id: number }>('SELECT proyecto_id FROM lineas WHERE id = ?', a.id)!;
  await pedir(m, `/proyectos/${linea.proyecto_id}/avances/${corregido.id}/validar`, { confirmar_bajada: '1', accion: 'aprobar' });
  await enviar([[a.id, '46', '']]);
  const nuevo = ultimoDe(a.id);
  assert.notEqual(nuevo.id, corregido.id);
  assert.equal(get<{ estado: string }>('SELECT estado FROM avances WHERE id = ?', corregido.id)!.estado, 'validado');
});

test('Proyectos: cada persona mueve columnas, ordena por columna y ordena filas a mano', async () => {
  const n = await entrar(normal);
  const m = await entrar(manager);
  const cabecera = async (c: string, q = '') =>
    [...(await (await pedir(c, `/proyectos${q}`)).text()).split('<thead>')[1].split('</thead>')[0].matchAll(/>([^<>▲▼]+?)(?: [▲▼])?<\/a><\/th>/g)].map((x) => x[1]);
  // El código ya no se muestra: se sacan los ids de los enlaces de cada proyecto y se traducen a su código.
  const proys = all<{ id: number; codigo: string; nombre: string; transversal: number }>('SELECT id, codigo, nombre, transversal FROM proyectos');
  const codigos = async (c: string, q = '') =>
    [...new Set([...(await (await pedir(c, `/proyectos${q}`)).text()).split('<tbody>').slice(1).join('').matchAll(/href="\/proyectos\/(\d+)">/g)].map((x) => Number(x[1])))].map(
      (id) => proys.find((p) => p.id === id)!.codigo,
    );
  const porCodigo = (c: string) => proys.find((p) => p.codigo === c)!;

  // Mover columnas: se guardan en el orden enviado; Proyecto sigue primero.
  const cols = new URLSearchParams({ tabla: 'proyectos' });
  for (const c of ['actual', 'estado', 'avance']) cols.append('col', c);
  await fetch(base + '/preferencias/columnas', { method: 'POST', headers: { cookie: m }, body: cols, redirect: 'manual' });
  assert.deepEqual(await cabecera(m), ['Proyecto', 'Actual MD', 'Estado', '% done']);

  // Ordenar por columna (descendente) y que se recuerde sin el parámetro.
  const desc = await codigos(m, '?orden=actual&dir=desc');
  const { cargarLineas, resumirProyectos } = await import('../src/servicios/proyectos.ts');
  const esperado = resumirProyectos(cargarLineas({ proyectos: 'todos' }))
    .filter((r) => ['planificacion', 'listo', 'en_curso', 'en_pausa'].includes(r.proyecto.estado))
    .sort((a, b) => b.total.actualMd - a.total.actualMd)
    .map((r) => r.proyecto.codigo);
  assert.deepEqual(desc.slice(0, 3), esperado.slice(0, 3));
  assert.deepEqual(await codigos(m), desc, 'el orden se recuerda');
  assert.deepEqual(await codigos(n), [...(await codigos(n))].sort((a, b) => porCodigo(a).transversal - porCodigo(b).transversal || porCodigo(a).nombre.localeCompare(porCodigo(b).nombre, 'es')), 'solo para quien lo eligió');

  // Orden manual: subir el segundo lo pone primero.
  const base0 = await codigos(m, '?orden=manual');
  const ids = all<{ id: number; codigo: string }>('SELECT id, codigo FROM proyectos');
  const idDeCodigo = (c: string) => ids.find((x) => x.codigo === c)!.id;
  const cuerpo = new URLSearchParams({ tabla: 'proyectos', volver: '/proyectos', mover: `${idDeCodigo(base0[1])}:arriba` });
  for (const c of base0) cuerpo.append('id', String(idDeCodigo(c)));
  await fetch(base + '/preferencias/filas', { method: 'POST', headers: { cookie: m }, body: cuerpo, redirect: 'manual' });
  const tras = await codigos(m);
  assert.deepEqual(tras.slice(0, 2), [base0[1], base0[0]]);
  // Vuelve al orden por defecto.
  await pedir(m, '/proyectos?orden=defecto');
  await fetch(base + '/preferencias/columnas', { method: 'POST', headers: { cookie: m }, body: new URLSearchParams({ tabla: 'proyectos', accion: 'restablecer' }), redirect: 'manual' });
});

test('Avance semanal: el Manager valida, corrige o rechaza ahí mismo los avances de los Leads y añade los que faltan', async () => {
  const { lineasDeAvance } = await import('../src/servicios/avances.ts');
  // Un Lead con varios entregables en sus squads (p. ej. un SM de dos equipos).
  const ul = all<Usuario>("SELECT id, nombre, usuario, rol, admin FROM personas WHERE rol = 'lead' ORDER BY id")
    .find((x) => lineasDeAvance(x).filter((y) => y.avance?.estado !== 'pendiente').length >= 2)!;
  const l = await entrar(ul.id);
  const m = await entrar(manager);
  const mias = lineasDeAvance(ul).filter((x) => x.avance?.estado !== 'pendiente').slice(0, 3);
  assert.ok(mias.length >= 2);
  // El Lead envía avances (pendientes).
  const b = new URLSearchParams({ confirmar_bajada: '1' });
  mias.forEach((x, i) => { b.append('linea', String(x.id)); b.set(`pct_${x.id}`, String(50 + i)); });
  await fetch(base + '/avance', { method: 'POST', headers: { cookie: l }, body: b, redirect: 'manual' });
  const pend = (id: number) => get<{ id: number; pct: number; estado: string; pct_original: number | null; validador_id: number | null }>('SELECT id, pct, estado, pct_original, validador_id FROM avances WHERE linea_id = ? ORDER BY fecha DESC, id DESC LIMIT 1', id)!;
  for (const x of mias) assert.equal(pend(x.id).estado, 'pendiente');
  assert.match(await (await pedir(m, '/avance')).text(), /Pendientes de validar/);

  // El Manager: valida el primero, corrige el segundo y rechaza el tercero (si hay) sin motivo → error solo en ese.
  const [a, c, d] = mias;
  const formulario = (extra: Record<string, string>) => {
    const f = new URLSearchParams({ confirmar_bajada: '1', ...extra });
    for (const x of mias) { f.append('linea', String(x.id)); f.set(`pend_${x.id}`, String(pend(x.id).id)); }
    return f;
  };
  const enviarM = (f: URLSearchParams) => fetch(base + '/avance', { method: 'POST', headers: { cookie: m }, body: f, redirect: 'manual' });
  // ✓ Validar en la primera fila: solo valida esa.
  assert.match(aviso(await enviarM(formulario({ accion: `validar:${a.id}` }))), /1 validado/);
  assert.equal(pend(c.id).estado, 'pendiente');
  // ✎ Ajustar con el % correcto: queda validado con ese % y el Lead lo ve como aviso, sin hacer nada.
  assert.match(aviso(await enviarM(formulario({ accion: `ajustar:${c.id}`, [`pct_${c.id}`]: '58', [`nota_${c.id}`]: 'Falta cerrar las pruebas' }))), /1 ajustado y validado/);
  assert.deepEqual([pend(a.id).estado, pend(a.id).validador_id], ['validado', manager]);
  assert.deepEqual([pend(c.id).pct, pend(c.id).pct_original, pend(c.id).estado], [58, 51, 'validado']);
  const avisosLead = await (await pedir(l, '/alertas')).text();
  assert.match(avisosLead, /Avance ajustado/);
  assert.match(avisosLead, /se ajustó a 58 %/);
  assert.match(avisosLead, /Falta cerrar las pruebas/);
  assert.match(await (await pedir(l, '/avance')).text(), /ajustado por el Manager/);
  if (d) {
    // Ajustar sin indicar otro % no hace nada.
    assert.match(aviso(await enviarM(formulario({ accion: `ajustar:${d.id}` }))), /indica el % correcto/);
    assert.equal(pend(d.id).estado, 'pendiente');
    // «Validar todos los pendientes» valida lo que queda.
    const t = new URLSearchParams({ linea: String(d.id), [`pend_${d.id}`]: String(pend(d.id).id), validar_todos: '1' });
    await fetch(base + '/avance', { method: 'POST', headers: { cookie: m }, body: t, redirect: 'manual' });
    assert.equal(pend(d.id).estado, 'validado');
  }
  // El Lead no puede decidir: sus campos pend_ se ignoran.
  const x = new URLSearchParams({ linea: String(a.id), [`pend_${a.id}`]: '1', accion: `validar:${a.id}` });
  assert.match(aviso(await fetch(base + '/avance', { method: 'POST', headers: { cookie: l }, body: x, redirect: 'manual' })), /No había cambios/);
});

test('nuevos proyectos: cliente de la lista cerrada y responsable solo Manager', async () => {
  const m = await entrar(manager);
  const datos = (extra: Record<string, string>) => ({
    nombre: `Prueba ${Math.random().toString(36).slice(2, 6)}`, estado: 'planificacion', horas_por_md: '8,4', linea: 'General', modalidad: 'entregable', responsable_id: String(manager), cliente: 'Grupo Mirador', ...extra,
  });
  assert.equal((await pedir(m, '/proyectos/nuevo', datos({ cliente: 'Otro cliente' }))).status, 400);
  assert.equal((await pedir(m, '/proyectos/nuevo', datos({ responsable_id: String(lead) }))).status, 400);
  const ok = datos({});
  assert.equal((await pedir(m, '/proyectos/nuevo', ok)).status, 303);
  assert.equal(get<{ cliente: string }>('SELECT cliente FROM proyectos WHERE nombre = ?', ok.nombre)!.cliente, 'Grupo Mirador');
  // El formulario solo ofrece Managers como responsables.
  const form = await (await pedir(m, '/proyectos/nuevo')).text();
  const ofrecidos = [...form.split('name="responsable_id"')[1].split('</select>')[0].matchAll(/value="(\d+)"/g)].map((x) => Number(x[1]));
  assert.ok(ofrecidos.length > 0 && ofrecidos.every((id) => get<{ rol: string }>('SELECT rol FROM personas WHERE id = ?', id)!.rol === 'manager'));
  // Renombrar un cliente en el catálogo lo cambia en sus proyectos.
  const mirador = idDe("SELECT id FROM catalogo WHERE tipo = 'cliente' AND nombre = 'Grupo Mirador'");
  await pedir(m, `/config/catalogos/${mirador}`, { nombre: 'Grupo Mirador SL', activo: '1' });
  assert.equal(get<{ cliente: string }>('SELECT cliente FROM proyectos WHERE nombre = ?', ok.nombre)!.cliente, 'Grupo Mirador SL');
  await pedir(m, `/config/catalogos/${mirador}`, { nombre: 'Grupo Mirador', activo: '1' });
});

test('bajar un % de avance ya guardado pide confirmación a quien lo cambie', async () => {
  const m = await entrar(manager);
  const l = get<{ id: number; proyecto_id: number; pct: number }>(
    `SELECT l.id, l.proyecto_id, a.pct FROM lineas l JOIN avances a ON a.linea_id = l.id JOIN proyectos p ON p.id = l.proyecto_id
     WHERE l.modalidad = 'entregable' AND p.estado = 'en_curso' AND a.estado <> 'rechazado' AND a.pct >= 10
     ORDER BY a.fecha DESC, a.id DESC LIMIT 1`,
  )!;
  const ultimo = () => get<{ pct: number }>("SELECT pct FROM avances WHERE linea_id = ? AND estado <> 'rechazado' ORDER BY fecha DESC, id DESC LIMIT 1", l.id)!.pct;
  const antes = ultimo();
  const menos = String(antes - 5);
  // Sin confirmar: página de confirmación y no se guarda nada.
  for (const [ruta, cuerpo] of [
    [`/proyectos/${l.proyecto_id}/avance`, { linea_id: String(l.id), pct: menos, nota: 'x' }],
    ['/avance', { linea: String(l.id), [`pct_${l.id}`]: menos }],
  ] as const) {
    const r = await pedir(m, ruta, cuerpo);
    assert.equal(r.status, 200, ruta);
    const t = await r.text();
    assert.match(t, /Estás bajando el avance/);
    assert.match(t, /name="confirmar_bajada" value="1"/);
    assert.equal(ultimo(), antes);
  }
  // Confirmado: se guarda. Subir no pide nada.
  assert.equal((await pedir(m, '/avance', { linea: String(l.id), [`pct_${l.id}`]: menos, confirmar_bajada: '1' })).status, 303);
  assert.equal(ultimo(), antes - 5);
  assert.equal((await pedir(m, '/avance', { linea: String(l.id), [`pct_${l.id}`]: String(antes - 5) })).status, 303);
  assert.equal((await pedir(m, '/avance', { linea: String(l.id), [`pct_${l.id}`]: String(antes) })).status, 303);
  assert.equal(ultimo(), antes);
});

test('dedicación por cliente: límite semanal al imputar y quien no imputa', async () => {
  const { limitesSemana, dedicacionEn } = await import('../src/servicios/dedicacion.ts');
  const { lunesDe } = await import('../src/domain/fechas.ts');
  const m = await entrar(manager);
  const lunes = lunesDe(hoyMadrid());

  // Hugo Castillo: 50 % Grupo Mirador y 50 % Brisa Hoteles. No puede pasar del 50 % de su semana en un cliente.
  const hugo = idDe("SELECT id FROM personas WHERE nombre = 'Hugo Castillo'");
  assert.deepEqual(dedicacionEn(hugo, hoyMadrid()).porCliente.map((d) => [d.cliente, d.pct]).sort(), [['Brisa Hoteles', 50], ['Grupo Mirador', 50]]);
  const lim = limitesSemana(hugo, lunes);
  const brisa = lim.find((x) => x.cliente === 'Brisa Hoteles')!;
  assert.ok(brisa.maxMh > 0);
  const lineaHot = idDe("SELECT l.id FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id WHERE p.cliente = 'Brisa Hoteles' LIMIT 1");
  const dias = diasPersona(hugo, lunes, sumarDias(lunes, 6)).filter((d) => (d.objetivoMh ?? 0) > 0 && d.imputadoMh === 0);
  if (dias.length) {
    const c = await entrar(hugo);
    // Todo el día en Brisa Hoteles supera su 50 % de la semana si ya va justo; probamos a pasarnos claramente.
    const cuerpo: Record<string, string> = { semana: lunes, n: '1', k_0: `${lineaHot}.0.0.0` };
    for (const d of dias) cuerpo[`h_0_${d.fecha}`] = String((d.objetivoMh ?? 0) / 1000).replace('.', ',');
    const r = await pedir(c, '/mis-horas', cuerpo);
    const restante = brisa.maxMh - brisa.imputadoMh;
    const intento = dias.reduce((s, d) => s + (d.objetivoMh ?? 0), 0);
    if (intento > restante) assert.match(aviso(r), /En Brisa Hoteles tienes un 50 % de dedicación/);
    assert.match(await (await pedir(c, `/mis-horas?semana=${lunes}`)).text(), /Brisa Hoteles · 50 % de dedicación/);
  }

  // Quien no imputa: no tiene horas exigibles ni puede imputar.
  const eva = idDe("SELECT id FROM personas WHERE nombre = 'Eva Morales'");
  assert.equal(get<{ imputa: number }>('SELECT imputa FROM personas WHERE id = ?', eva)!.imputa, 0);
  const diasEva = diasPersona(eva, sumarDias(lunes, -14), lunes);
  assert.ok(diasEva.every((d) => d.estado !== 'pendiente'));
  assert.ok(diasEva.some((d) => d.motivoExento === 'no_imputa'));
  const a = await entrar(eva);
  assert.match(await (await pedir(a, '/mis-horas')).text(), /No imputas horas/);
  const lineaMirador = idDe("SELECT l.id FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id WHERE p.codigo = 'PRJ-001' LIMIT 1");
  const r2 = await pedir(a, '/mis-horas', { semana: lunes, n: '1', k_0: `${lineaMirador}.0.0.0`, [`h_0_${lunes}`]: '2' });
  assert.match(aviso(r2), /No se ha guardado nada/);

  // Configurar la dedicación: un nuevo % cierra el anterior; avisa si no suma 100 %.
  const normalId = normal;
  const mirador = idDe("SELECT id FROM catalogo WHERE tipo = 'cliente' AND nombre = 'Grupo Mirador'");
  const r3 = await pedir(m, `/config/personas/${normalId}/dedicacion`, { cliente_id: String(mirador), pct: '80', desde: sumarDias(hoyMadrid(), 1) });
  assert.match(aviso(r3), /suma 80 %/);
  assert.equal(all('SELECT 1 FROM persona_clientes WHERE persona_id = ? AND cliente_id = ? AND hasta IS NULL', normalId, mirador).length, 1);
  await pedir(m, `/config/personas/${normalId}/dedicacion`, { cliente_id: String(mirador), pct: '100', desde: sumarDias(hoyMadrid(), 1) });
});

test('Proyectos: cada proyecto se despliega con su desglose por fase y perfil (estimado, consumido, diferencia)', async () => {
  const { desglosePorProyecto } = await import('../src/servicios/desglose.ts');
  const { cargarLineas } = await import('../src/servicios/proyectos.ts');
  const m = await entrar(manager);
  const html = await (await pedir(m, '/proyectos')).text();
  const p = get<{ id: number; H: number }>(
    `SELECT p.id, p.horas_por_md AS H FROM proyectos p JOIN lineas l ON l.proyecto_id = p.id JOIN esfuerzo_versiones v ON v.linea_id = l.id
     JOIN estimacion_detalle d ON d.version_id = v.id WHERE p.estado = 'en_curso' LIMIT 1`,
  )!;
  // Plegado de inicio, con su botón.
  assert.match(html, new RegExp(`data-desplegar="${p.id}"`));
  assert.match(html, new RegExp(`<tr class="desglose" data-desglose="${p.id}" data-grupo="${p.id}" hidden>`));
  const bloque = html.split(`data-desglose="${p.id}"`)[1].split('</tr></tfoot>')[0];
  assert.match(bloque, /Estimado MD/);
  assert.match(bloque, /Diferencia MD/);
  assert.match(bloque, /UAT · (QA|PO)/);
  // Los totales cuadran con el consumo del proyecto.
  const filas = desglosePorProyecto(cargarLineas({ proyectos: 'todos', proyectoId: p.id })).get(p.id)!;
  const consumo = cargarLineas({ proyectos: 'todos', proyectoId: p.id }).reduce((s, l) => s + l.seg.everhourMh, 0);
  assert.equal(filas.reduce((s, f) => s + f.conMh, 0), consumo);
  assert.ok(filas.some((f) => f.estMh > 0));
  // El Lead también lo ve (no es un dato económico).
  assert.match(await (await pedir(await entrar(lead), '/proyectos')).text(), /data-desplegar=/);
});

test('el trabajo transversal no muestra avisos de presupuesto', async () => {
  const m = await entrar(manager);
  const html = await (await pedir(m, '/proyectos?estado=')).text();
  const fila = html.split('INT-001')[2]?.split('</tr>')[0] ?? '';
  assert.doesNotMatch(fila, /Sin MD contratados/);
  const { cargarLineas } = await import('../src/servicios/proyectos.ts');
  assert.ok(cargarLineas({ proyectos: 'todos' }).filter((l) => l.proyecto.transversal).every((l) => l.seg.avisos.length === 0));
});

test('Mis horas: vacaciones y ausencia legal como filas para añadirlas, cambiarlas o quitarlas', async () => {
  const c = await entrar(normal);
  const { lunesDe } = await import('../src/domain/fechas.ts');
  const lunes = lunesDe(hoyMadrid());
  // Se ofrecen en el selector y, al elegirlas, aparece su fila.
  const hoja = await (await pedir(c, `/mis-horas?semana=${lunes}`)).text();
  assert.match(hoja, /value="aus\.vacaciones" ?>Vacaciones \(ausencia\)/);
  const r0 = await pedir(c, `/mis-horas?semana=${lunes}&linea=aus.vacaciones`);
  assert.match(r0.headers.get('location')!, /fila=aus\.vacaciones/);
  assert.match(await (await pedir(c, r0.headers.get('location')!)).text(), /name="aus_vacaciones_/);

  // Un día laborable de esta semana sin horas imputadas.
  const d = diasPersona(normal, lunes, sumarDias(lunes, 6)).find((x) => (x.baseMh ?? 0) > 0 && x.imputadoMh === 0 && !x.ausencias.length);
  if (!d) return;
  const base = (d.baseMh ?? 0) / 1000;
  const enviar = (valor: string, extra: Record<string, string> = {}) => pedir(c, '/mis-horas', { semana: lunes, n: '0', aus: 'vacaciones', [`aus_vacaciones_${d.fecha}`]: valor, ...extra });
  // Día completo: se guarda como ausencia de día completo y el objetivo baja a 0.
  assert.equal((await enviar(String(base).replace('.', ','))).status, 303);
  const aus = () => get<{ mh: number | null }>("SELECT mh FROM ausencias WHERE persona_id = ? AND fecha = ? AND tipo = 'vacaciones'", normal, d.fecha);
  assert.equal(aus()?.mh, null);
  assert.equal(diasPersona(normal, d.fecha, d.fecha)[0].objetivoMh, 0);
  // Media jornada.
  await enviar(String(base / 2).replace('.', ','));
  assert.equal(aus()?.mh, (d.baseMh ?? 0) / 2);
  // Más que la jornada: no se guarda.
  assert.match(aviso(await enviar(String(base + 1).replace('.', ','))), /la jornada es de/);
  // Vacío: se quita.
  await enviar('');
  assert.equal(aus(), undefined);
  assert.ok(all("SELECT 1 FROM auditoria WHERE entidad = 'ausencia' AND motivo = 'Desde Mis horas'").length >= 3);
});

test('«Ausencia justificada» es un tipo de ausencia más, sin motivo: en Mi calendario y como fila en Mis horas', async () => {
  const c = await entrar(normal);
  const { lunesDe } = await import('../src/domain/fechas.ts');
  const lunes = sumarDias(lunesDe(hoyMadrid()), 14);
  const d = diasPersona(normal, lunes, sumarDias(lunes, 4)).find((x) => (x.baseMh ?? 0) > 0 && !x.ausencias.length);
  if (!d) return;
  // Aunque se envíe una nota, no se guarda: Tempo no guarda el motivo de las ausencias.
  const r = await pedir(c, '/mi-calendario/ausencias', { tipo: 'justificada', desde: d.fecha, hasta: d.fecha, nota: 'médico' });
  assert.match(aviso(r), /Registrados 1 día/);
  assert.equal(get<{ tipo: string }>('SELECT tipo FROM ausencias WHERE persona_id = ? AND fecha = ?', normal, d.fecha)?.tipo, 'justificada');
  assert.ok(!all<{ name: string }>('PRAGMA table_info(ausencias)').some((x) => x.name === 'nota'));
  assert.equal(diasPersona(normal, d.fecha, d.fecha)[0].objetivoMh, 0);
  const hoja = await (await pedir(c, `/mis-horas?semana=${lunes}`)).text();
  assert.match(hoja, new RegExp(`name="aus_justificada_${d.fecha}"`));
  const cal = await (await pedir(c, `/mi-calendario?mes=${d.fecha.slice(0, 7)}`)).text();
  assert.match(cal, /t-justificada/);
  assert.doesNotMatch(cal, /médico|name="nota"/);
  await pedir(c, '/mis-horas', { semana: lunes, n: '0', aus: 'justificada', [`aus_justificada_${d.fecha}`]: '' });
  assert.equal(get('SELECT 1 FROM ausencias WHERE persona_id = ? AND fecha = ?', normal, d.fecha), undefined);
});

test('al crear el proyecto y en cada versión se estima por fase y perfil (FE, BE, PO, QA…)', async () => {
  const m = await entrar(manager);
  const fase = (n: string) => idDe(`SELECT id FROM catalogo WHERE tipo = 'fase' AND nombre = '${n}'`);
  const perfil = (n: string) => idDe(`SELECT id FROM catalogo WHERE tipo = 'perfil' AND nombre = '${n}'`);
  const [des, uat, fe, be, qa] = [fase('Desarrollo'), fase('UAT'), perfil('FE'), perfil('BE'), perfil('QA')];
  assert.match(await (await pedir(m, '/proyectos/nuevo')).text(), new RegExp(`name="d_${des}_${fe}"`));
  // Alta con estimación: versión inicial con su desglose; la estimación interna es la suma.
  const r = await pedir(m, '/proyectos/nuevo', {
    nombre: 'Proyecto estimado', estado: 'planificacion', horas_por_md: '8,4', linea: 'General', modalidad: 'entregable', responsable_id: String(manager), cliente: 'Grupo Mirador',
    md_contratados: '20', [`d_${des}_${fe}`]: '8', [`d_${des}_${be}`]: '6,5', [`d_${uat}_${qa}`]: '3',
  });
  assert.equal(r.status, 303);
  const p = get<{ id: number }>("SELECT id FROM proyectos WHERE nombre = 'Proyecto estimado'")!;
  const v = get<{ id: number; md_contratados: number; estimacion_interna_md: number }>(
    'SELECT v.id, v.md_contratados, v.estimacion_interna_md FROM esfuerzo_versiones v JOIN lineas l ON l.id = v.linea_id WHERE l.proyecto_id = ?', p.id)!;
  assert.deepEqual([v.md_contratados, v.estimacion_interna_md], [20, 17.5]);
  const det = all<{ fase_id: number; perfil_id: number; mh: number }>('SELECT fase_id, perfil_id, mh FROM estimacion_detalle WHERE version_id = ? ORDER BY mh DESC', v.id);
  assert.deepEqual(det.map((d) => [d.fase_id, d.perfil_id, d.mh]), [[des, fe, 67200], [des, be, 54600], [uat, qa, 25200]]);
  // Nueva versión con otro reparto: se guarda el de la rejilla, no el de la anterior.
  const l = idDe(`SELECT id FROM lineas WHERE proyecto_id = ${p.id}`);
  await pedir(m, `/proyectos/${p.id}/versiones`, { linea_id: String(l), tipo: 'reestimacion', motivo: 'Más QA', [`d_${des}_${fe}`]: '8', [`d_${uat}_${qa}`]: '6' });
  const v2 = get<{ id: number; estimacion_interna_md: number }>('SELECT id, estimacion_interna_md FROM esfuerzo_versiones WHERE linea_id = ? AND numero = 2', l)!;
  assert.equal(v2.estimacion_interna_md, 14);
  assert.equal(all('SELECT 1 FROM estimacion_detalle WHERE version_id = ?', v2.id).length, 2);
  // El desglose no puede superar la estimación interna indicada.
  assert.equal((await pedir(m, `/proyectos/${p.id}/versiones`, { linea_id: String(l), tipo: 'reestimacion', motivo: 'x', estimacion_interna_md: '5', [`d_${des}_${fe}`]: '8' })).status, 400);
});

test('estimación: se añaden fases y perfiles nuevos, solo se ven los usados y la tabla se puede girar', async () => {
  const m = await entrar(manager);
  const fase = idDe("SELECT id FROM catalogo WHERE tipo = 'fase' AND nombre = 'Desarrollo'");
  const fe = idDe("SELECT id FROM catalogo WHERE tipo = 'perfil' AND nombre = 'FE'");
  // Perfil nuevo (UX) y fase nueva (Hypercare) desde la propia tabla: se crean en el catálogo.
  await pedir(m, '/proyectos/nuevo', {
    nombre: 'Proyecto con perfiles nuevos', estado: 'planificacion', horas_por_md: '8,4', linea: 'General', modalidad: 'entregable', responsable_id: String(manager), cliente: 'Grupo Mirador',
    [`d_${fase}_${fe}`]: '4', [`d_${fase}_n0`]: '2', np_n0: 'UX', d_n0_n0: '1', nf_n0: 'Hypercare',
  });
  const ux = idDe("SELECT id FROM catalogo WHERE tipo = 'perfil' AND nombre = 'UX'");
  const hyper = idDe("SELECT id FROM catalogo WHERE tipo = 'fase' AND nombre = 'Hypercare'");
  const p = idDe("SELECT id FROM proyectos WHERE nombre = 'Proyecto con perfiles nuevos'");
  const det = all<{ fase_id: number; perfil_id: number }>(
    'SELECT d.fase_id, d.perfil_id FROM estimacion_detalle d JOIN esfuerzo_versiones v ON v.id = d.version_id JOIN lineas l ON l.id = v.linea_id WHERE l.proyecto_id = ? ORDER BY d.mh DESC', p);
  assert.deepEqual(det.map((d) => [d.fase_id, d.perfil_id]), [[fase, fe], [fase, ux], [hyper, ux]]);
  assert.ok(all("SELECT 1 FROM auditoria WHERE entidad = 'catalogo' AND accion = 'crear' AND despues LIKE '%UX%'").length);
  // Un perfil nuevo con el nombre de uno que ya existe reutiliza el existente.
  const l = idDe(`SELECT id FROM lineas WHERE proyecto_id = ${p}`);
  await pedir(m, `/proyectos/${p}/versiones`, { linea_id: String(l), tipo: 'reestimacion', motivo: 'x', [`d_${fase}_n3`]: '5', np_n3: 'fe' });
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM catalogo WHERE tipo = 'perfil' AND lower(nombre) = 'fe'")!.n, 1);
  // La tabla muestra solo las fases y perfiles usados, en la orientación de cada persona.
  const ficha = async () => (await (await pedir(m, `/proyectos/${p}?tab=presupuesto`)).text()).split('Desglose de la estimación interna')[1];
  let html = await ficha();
  assert.match(html, /Fase \\ Perfil/);
  assert.doesNotMatch(html.split('</table>')[0], />QA</);
  const r = await pedir(m, '/preferencias/estimacion', { volver: `/proyectos/${p}?tab=presupuesto` });
  assert.equal(r.status, 303);
  html = await ficha();
  assert.match(html, /Perfil \\ Fase/);
  await pedir(m, '/preferencias/estimacion', { orientacion: 'fases' });
  assert.match(await ficha(), /Fase \\ Perfil/);
});

test('abierta en la red: sin usuario y contraseña correctos no se entra', async () => {
  const { crearServidor } = await import('../src/http.ts');
  const srv = crearServidor({ dirPublico: '.', usuarioDeSesion: () => null, paginaError: () => ({ status: 404, headers: {}, body: '' }) as never, acceso: { usuario: 'prueba', clave: 'secreta' } }).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/login`;
  const con = (u: string) => fetch(url, { headers: { authorization: `Basic ${Buffer.from(u).toString('base64')}` } });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await con('prueba:mala')).status, 401);
  assert.notEqual((await con('prueba:secreta')).status, 401);
  srv.close();
});

test('Proyectos: columnas en horas y proyectos con varias líneas plegados', async () => {
  const m = await entrar(manager);
  const l = await entrar(lead);
  const cabecera = async (c: string) => [...(await (await pedir(c, '/proyectos')).text()).split('<thead>')[1].split('</thead>')[0].matchAll(/>([^<>▲▼]+?)(?: [▲▼])?<\/a><\/th>/g)].map((x) => x[1]);
  const enviar = (cookie: string, cols: string[]) => {
    const cuerpo = new URLSearchParams({ tabla: 'proyectos' });
    for (const c of cols) cuerpo.append('col', c);
    return fetch(base + '/preferencias/columnas', { method: 'POST', headers: { cookie }, body: cuerpo, redirect: 'manual' });
  };
  // Las columnas en horas están disponibles (ocultas por defecto); las del seguimiento, solo para el Manager.
  assert.ok(!(await cabecera(m)).includes('Consumido h'));
  await enviar(m, ['planned', 'planned_h', 'consumido_h', 'actual_h', 'remaining_h']);
  assert.deepEqual(await cabecera(m), ['Proyecto', 'Planned MD', 'Planned h', 'Consumido h', 'Actual h', 'Remaining h']);
  await enviar(l, ['planned_h', 'consumido_h', 'actual_h', 'desvio_h']);
  assert.deepEqual(await cabecera(l), ['Proyecto', 'Planned h', 'Consumido h']);
  // Consumido h = horas imputadas + ajustes del proyecto.
  const { cargarLineas } = await import('../src/servicios/proyectos.ts');
  const ls = cargarLineas({ proyectos: 'todos' });
  const varias = ls.find((x) => !x.proyecto.transversal && ls.filter((y) => y.proyecto_id === x.proyecto_id).length > 1)!;
  const mh = ls.filter((y) => y.proyecto_id === varias.proyecto_id).reduce((s, y) => s + y.imputadoMh + y.ajustesMh, 0);
  const { formatHoras } = await import('../src/domain/horas.ts');
  const html = await (await pedir(m, '/proyectos?estado=')).text();
  const filaProyecto = html.split(`href="/proyectos/${varias.proyecto_id}">`)[1].split('</tr>')[0];
  assert.ok(filaProyecto.includes(`>${formatHoras(mh)}<`), 'Consumido h del proyecto');
  // Sus líneas van plegadas debajo y se despliegan con ▸ (junto con el desglose).
  assert.match(filaProyecto, /\d líneas/);
  assert.match(html, new RegExp(`<tr class="linea" data-grupo="${varias.proyecto_id}"\\s+data-linea-de="${varias.proyecto_id}" hidden>`));
  assert.match(html, new RegExp(`data-desplegar="${varias.proyecto_id}"[^>]*title="Ver sus \\d líneas`));
  await enviar(m, []);
  await fetch(base + '/preferencias/columnas', { method: 'POST', headers: { cookie: m }, body: new URLSearchParams({ tabla: 'proyectos', accion: 'restablecer' }), redirect: 'manual' });
  await fetch(base + '/preferencias/columnas', { method: 'POST', headers: { cookie: l }, body: new URLSearchParams({ tabla: 'proyectos', accion: 'restablecer' }), redirect: 'manual' });
});

test('Administración: solo los Managers marcados como Admin; los demás Managers gestionan proyectos y squads', async () => {
  const admin = idDe("SELECT id FROM personas WHERE rol = 'manager' AND admin = 1 ORDER BY id LIMIT 1");
  const noAdmin = idDe("SELECT id FROM personas WHERE rol = 'manager' AND admin = 0 ORDER BY id LIMIT 1");
  const a = await entrar(admin);
  const m = await entrar(noAdmin);
  // La etiqueta de arriba: Manager y, si lo es, Admin.
  assert.match(await (await pedir(a, '/proyectos')).text(), /chip-rol">Manager<\/span> <span class="chip chip-rol"[^>]*>Admin</);
  assert.doesNotMatch(await (await pedir(m, '/proyectos')).text(), />Admin</);
  for (const ruta of ['/config', '/config/personas', '/config/calendarios', '/config/jornadas', '/config/general', '/config/catalogos', '/config/exportacion', '/config/exportacion.xlsx']) {
    assert.equal((await pedir(m, ruta)).status, 403, `Manager sin Admin ${ruta}`);
    assert.equal((await pedir(a, ruta)).status, ruta === '/config' ? 303 : 200, `Admin ${ruta}`);
  }
  for (const ruta of ['/squads', '/proyectos/nuevo']) assert.equal((await pedir(m, ruta)).status, 200, `Manager ${ruta}`);
  // Un Admin no puede dar Admin a quien no es Manager, ni quitárselo a sí mismo.
  const lider = idDe("SELECT id FROM personas WHERE rol = 'lead' LIMIT 1");
  const p = get<Record<string, string | number>>('SELECT * FROM personas WHERE id = ?', lider)!;
  const datos = { nombre: String(p.nombre), usuario: String(p.usuario), alta: String(p.alta), rol: 'lead', imputa: String(p.imputa), admin: '1' };
  assert.equal((await pedir(a, `/config/personas/${lider}`, datos)).status, 400);
  const yo = get<Record<string, string | number>>('SELECT * FROM personas WHERE id = ?', admin)!;
  await pedir(a, `/config/personas/${admin}`, { nombre: String(yo.nombre), usuario: String(yo.usuario), alta: String(yo.alta), imputa: String(yo.imputa), admin: '0' });
  assert.equal(get<{ admin: number }>('SELECT admin FROM personas WHERE id = ?', admin)!.admin, 1);
});

test('responsable de avance: solo él (y los Managers) pone el % del proyecto y solo a él le avisa', async () => {
  const { lineasDeAvance, avancesQueFaltan } = await import('../src/servicios/avances.ts');
  const { calcularAvisos } = await import('../src/servicios/avisos.ts');
  const usuario = (id: number) => get<Usuario>('SELECT id, nombre, usuario, rol, admin FROM personas WHERE id = ?', id)!;
  // En la demo, cada proyecto con un PO en su squad lo tiene como responsable.
  const proy = get<{ id: number; responsable_avance_id: number; squad_id: number }>(
    `SELECT p.id, p.responsable_avance_id, pq.squad_id FROM proyectos p JOIN proyecto_squads pq ON pq.proyecto_id = p.id
     WHERE p.avance_semanal = 1 AND p.estado = 'en_curso' AND p.responsable_avance_id IS NOT NULL LIMIT 1`,
  )!;
  const resp = proy.responsable_avance_id;
  assert.equal(get<{ perfil: string }>('SELECT c.nombre AS perfil FROM personas p JOIN catalogo c ON c.id = p.perfil_id WHERE p.id = ?', resp)!.perfil, 'PO');
  // Otro Lead del mismo squad ya no puede ponerlo; el responsable sí.
  const otro = get<{ id: number }>(
    `SELECT p.id FROM personas p JOIN persona_squads ps ON ps.persona_id = p.id AND ps.hasta IS NULL WHERE ps.squad_id = ? AND p.rol = 'lead' AND p.id <> ? LIMIT 1`,
    proy.squad_id,
    resp,
  );
  const linea = idDe(`SELECT id FROM lineas WHERE proyecto_id = ${proy.id} AND modalidad = 'entregable' AND activo = 1 LIMIT 1`);
  if (otro) {
    assert.equal((await pedir(await entrar(otro.id), `/proyectos/${proy.id}/avance`, { linea_id: String(linea), pct: '50', nota: 'x', confirmar_bajada: '1' })).status, 403);
    assert.ok(!lineasDeAvance(usuario(otro.id)).some((l) => l.proyecto_id === proy.id));
  }
  assert.ok(lineasDeAvance(usuario(resp)).some((l) => l.proyecto_id === proy.id));
  // El aviso de avance semanal cuenta lo mismo que la bolita: solo lo que cada uno puede poner.
  for (const id of all<{ id: number }>("SELECT id FROM personas WHERE rol IN ('lead', 'manager')").map((x) => x.id)) {
    const u = usuario(id);
    const aviso = calcularAvisos(u).filter((a) => a.tipo === 'Avance semanal');
    const n = avancesQueFaltan(u);
    if (n === 0) assert.equal(aviso.length, 0, `${u.nombre}: sin avances que poner, sin aviso`);
    else if (n > 3) assert.match(String(aviso[0].texto), new RegExp(`Faltan ${n} avances`));
    else assert.equal(aviso.length, n);
  }
  // Se puede cambiar desde la ficha (Lead o Manager) y queda en la ficha.
  const m = await entrar(manager);
  const ficha = await (await pedir(m, `/proyectos/${proy.id}/editar`)).text();
  assert.match(ficha, /name="responsable_avance_id"/);
  assert.match(await (await pedir(m, `/proyectos/${proy.id}`)).text(), /Responsable del avance/);
});

test('acceso con usuario y contraseña: alta con enlace de un solo uso del Admin, entrar, bloqueo tras intentos fallidos y contraseña olvidada', async () => {
  const { olvidarFallos } = await import('../src/servicios/acceso.ts');
  const admin = idDe("SELECT id FROM personas WHERE rol = 'manager' AND admin = 1 ORDER BY id LIMIT 1");
  const noAdmin = idDe("SELECT id FROM personas WHERE rol = 'manager' AND admin = 0 ORDER BY id LIMIT 1");
  const persona = get<{ id: number; usuario: string }>("SELECT id, usuario FROM personas WHERE rol = 'normal' AND baja IS NULL ORDER BY id LIMIT 1")!;
  assert.match(persona.usuario, /^[a-z0-9]+\.[a-z0-9]+$/, 'usuario del tipo nombre.apellido');
  const a = await entrar(admin);
  // La pantalla de entrada pide usuario y contraseña (nada de email), con el modo demo abajo.
  const login = await (await fetch(base + '/login')).text();
  assert.match(login, /name="usuario"[\s\S]*name="clave"/);
  assert.doesNotMatch(login, /type="email"|name="email"/);
  assert.match(login, /href="\/login\/demo/);
  assert.equal((await fetch(base + '/login/demo')).status, 200);
  // Solo un Admin genera enlaces.
  assert.equal((await pedir(await entrar(noAdmin), `/config/personas/${persona.id}/enlace`, {})).status, 403);
  const pagina = await (await pedir(a, `/config/personas/${persona.id}/enlace`, {})).text();
  const token = /\/clave\/([A-Za-z0-9_-]{20,})"/.exec(pagina)![1];
  assert.equal(get<{ n: number }>('SELECT COUNT(*) AS n FROM enlaces_clave WHERE token_hash = ?', token)?.n ?? 0, 0, 'no se guarda el token, solo su hash');
  assert.match(await (await fetch(`${base}/clave/${token}`)).text(), /Crea tu contraseña/);
  const guardar = (nueva: string, repetida = nueva) => fetch(`${base}/clave/${token}`, { method: 'POST', body: new URLSearchParams({ nueva, repetida }), redirect: 'manual' });
  assert.equal((await guardar('corta')).status, 400);
  assert.equal((await guardar('unaclavelarga1', 'otraclavelarga1')).status, 400);
  // No puede contener el usuario ni el nombre.
  assert.equal((await guardar(`${persona.usuario}123456`)).status, 400);
  const ok = await guardar('unaclavelarga1');
  assert.equal(ok.status, 303);
  assert.match(aviso(ok), /Contraseña guardada/);
  // El enlace ya no vale.
  assert.match(await (await fetch(`${base}/clave/${token}`)).text(), /Enlace no válido/);
  // Entrar con usuario y contraseña.
  const login2 = (usuario: string, clave: string) => fetch(`${base}/login`, { method: 'POST', body: new URLSearchParams({ usuario, clave, volver: '/mis-horas' }), redirect: 'manual' });
  const mal = await login2(persona.usuario, 'incorrecta123');
  assert.match(aviso(mal), /incorrectos/);
  assert.equal(mal.headers.get('set-cookie'), null);
  const bien = await login2(persona.usuario.toUpperCase(), 'unaclavelarga1');
  assert.equal(bien.headers.get('location'), '/mis-horas');
  const cookie = bien.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await pedir(cookie, '/mis-horas')).status, 200);
  // Cambiar la propia contraseña: cierra sus sesiones en otros navegadores, no la actual.
  const otroNavegador = (await login2(persona.usuario, 'unaclavelarga1')).headers.get('set-cookie')!.split(';')[0];
  assert.equal((await pedir(otroNavegador, '/mis-horas')).status, 200);
  assert.match(aviso(await pedir(cookie, '/mi-clave', { actual: 'mala-actual-1', nueva: 'otraclavelarga2', repetida: 'otraclavelarga2' })), /actual no es correcta/);
  assert.match(aviso(await pedir(cookie, '/mi-clave', { actual: 'unaclavelarga1', nueva: 'otraclavelarga2', repetida: 'otraclavelarga2' })), /Contraseña guardada/);
  assert.equal((await pedir(cookie, '/mis-horas')).status, 200);
  assert.match((await pedir(otroNavegador, '/mis-horas')).headers.get('location') ?? '', /^\/login/);
  // La sesión caduca a los 30 días también en el servidor (no solo la cookie).
  const { enUnidad, run } = await import('../src/db.ts');
  const vieja = (await login2(persona.usuario, 'otraclavelarga2')).headers.get('set-cookie')!.split(';')[0];
  await enUnidad(() => run("UPDATE sesiones SET creado = datetime('now', '-31 days') WHERE token = ?", decodeURIComponent(vieja.slice('sesion='.length))));
  assert.match((await pedir(vieja, '/mis-horas')).headers.get('location') ?? '', /^\/login/);
  // Tras 5 intentos fallidos, el usuario queda bloqueado aunque luego la contraseña sea buena (se
  // cuenta en la base de datos, para que valga en todas las instancias de la versión publicada).
  for (let i = 0; i < 5; i++) await login2(persona.usuario, 'fallo-numero-' + i);
  assert.equal(get<{ n: number }>('SELECT n FROM intentos_entrada WHERE usuario = ?', persona.usuario)?.n, 5);
  assert.match(aviso(await login2(persona.usuario, 'otraclavelarga2')), /Demasiados intentos/);
  await olvidarFallos();
  assert.equal((await login2(persona.usuario, 'otraclavelarga2')).headers.get('location'), '/mis-horas');
  // El destino de vuelta no puede salir de Tempo, tampoco con una barra invertida.
  const loginFuera = await fetch(`${base}/login`, { method: 'POST', body: new URLSearchParams({ usuario: persona.usuario, clave: 'otraclavelarga2', volver: '/\\evil.example' }), redirect: 'manual' });
  assert.equal(loginFuera.headers.get('location'), '/');
  const pantallaFuera = await (await fetch(`${base}/login?volver=${encodeURIComponent('/\\evil.example')}`)).text();
  assert.match(pantallaFuera, /name="volver" value="\/"/);
  // Tras 20 fallos desde la misma conexión, esa conexión queda bloqueada aunque el usuario sea otro.
  await olvidarFallos();
  for (let i = 0; i < 20; i++) await login2('nadie' + i + '.nadie', 'fallo-red-' + i);
  assert.equal(get<{ n: number }>('SELECT n FROM intentos_entrada_ip WHERE ip = ?', '127.0.0.1')?.n, 20);
  assert.match(aviso(await login2(persona.usuario, 'otraclavelarga2')), /Demasiados intentos/);
  await olvidarFallos();
  assert.equal((await login2(persona.usuario, 'otraclavelarga2')).headers.get('location'), '/mis-horas');
  // «¿Has olvidado tu contraseña?»: misma respuesta exista o no el usuario; aviso para los Admins.
  const pedirClave = (usuario: string) => fetch(`${base}/clave/olvidada`, { method: 'POST', body: new URLSearchParams({ usuario }), redirect: 'manual' });
  const r1 = aviso(await pedirClave('nadie.nadie'));
  const r2 = aviso(await pedirClave(persona.usuario));
  assert.equal(r1, r2);
  const avisosAdmin = await (await pedir(a, '/alertas')).text();
  assert.match(avisosAdmin, /ha pedido una contraseña nueva/);
  await pedir(a, `/config/personas/${persona.id}/enlace`, {});
  assert.doesNotMatch(await (await pedir(a, '/alertas')).text(), /ha pedido una contraseña nueva/);
  // Sin TEMPO_DEMO=1 (la versión publicada) no hay modo demo: ni enlace, ni selector, ni entrar eligiendo la persona.
  process.env.TEMPO_DEMO = '0';
  try {
    assert.doesNotMatch(await (await fetch(base + '/login')).text(), /modo demo/i);
    assert.equal((await fetch(base + '/login/demo')).status, 404);
    const r = await fetch(`${base}/login`, { method: 'POST', body: new URLSearchParams({ persona_id: String(persona.id) }), redirect: 'manual' });
    assert.equal(r.headers.get('set-cookie'), null);
  } finally {
    process.env.TEMPO_DEMO = '1';
  }
  assert.match(await (await fetch(base + '/login')).text(), /Entrar en modo demo/);
});

test('el menú depende del rol: el Equipo solo tiene horas y calendario, el Lead además equipo, proyectos y avance', async () => {
  const menu = (html: string) => [.../<nav class="nav"[\s\S]*?<\/nav>/.exec(html)![0].matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
  const de = async (id: number) => menu(await (await pedir(await entrar(id), '/mis-horas')).text());
  assert.deepEqual(await de(normal), ['/mis-horas', '/mi-calendario']);
  assert.deepEqual(await de(lead), ['/mis-horas', '/mi-calendario', '/equipo', '/proyectos', '/avance']);
  const sinAdmin = idDe("SELECT id FROM personas WHERE rol = 'manager' AND admin = 0 LIMIT 1");
  assert.deepEqual(await de(sinAdmin), ['/mis-horas', '/mi-calendario', '/equipo', '/proyectos', '/avance', '/squads']);
  const admin = idDe("SELECT id FROM personas WHERE rol = 'manager' AND admin = 1 LIMIT 1");
  assert.deepEqual(await de(admin), ['/mis-horas', '/mi-calendario', '/equipo', '/proyectos', '/avance', '/squads', '/config']);
  // Un solo espacio y sin selector Tempo / Pulse.
  const html = await (await pedir(await entrar(admin), '/proyectos')).text();
  assert.doesNotMatch(html, /class="espacios"|espacio-pulse|Project Pulse/);
});

test('dedicación en horas fijas por semana: límite semanal y reparto del resto en %', async () => {
  const { repartoSemana, limitesSemana } = await import('../src/servicios/dedicacion.ts');
  // Reparto: 13 h fijas a un cliente y el resto (27 h de una semana de 40 h) a otro al 100 %.
  const ded = (cliente_id: number, pct: number | null, horas: number | null) => ({ id: cliente_id, cliente_id, cliente: String(cliente_id), pct, horas_semana: horas, desde: '2026-01-01', hasta: null });
  const semana = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'].map((fecha) => ({ fecha, mh: 8000 }));
  const r = repartoSemana(semana, [ded(1, null, 13), ded(2, 100, null)]);
  const suma = (c: number) => [...r.values()].reduce((s, m) => s + (m.get(c) ?? 0), 0);
  assert.equal(Math.round(suma(1)), 13000);
  assert.equal(Math.round(suma(2)), 27000);

  // De extremo a extremo: un Admin crea un cliente nuevo y la dedicación en horas.
  const admin = idDe("SELECT id FROM personas WHERE rol = 'manager' AND admin = 1 ORDER BY id LIMIT 1");
  const a = await entrar(admin);
  await pedir(a, '/config/catalogos', { tipo: 'cliente', nombre: 'Cliente interno' });
  const interno = idDe("SELECT id FROM catalogo WHERE tipo = 'cliente' AND nombre = 'Cliente interno'");
  const persona = idDe(`SELECT p.id FROM personas p JOIN persona_clientes pc ON pc.persona_id = p.id WHERE p.imputa = 1 AND p.baja IS NULL AND pc.pct = 100 AND pc.hasta IS NULL ORDER BY p.id LIMIT 1`);
  const lunes = lunesDe(sumarDias(hoyMadrid(), 7));
  // Las dos a la vez o ninguna: error.
  assert.equal((await pedir(a, `/config/personas/${persona}/dedicacion`, { cliente_id: String(interno), pct: '30', horas_semana: '13', desde: hoyMadrid() })).status, 400);
  await pedir(a, `/config/personas/${persona}/dedicacion`, { cliente_id: String(interno), horas_semana: '13', desde: hoyMadrid() });
  assert.equal(get<{ h: number }>('SELECT horas_semana AS h FROM persona_clientes WHERE persona_id = ? AND cliente_id = ?', persona, interno)!.h, 13);
  const lim = limitesSemana(persona, lunes).find((l) => l.cliente === 'Cliente interno');
  assert.ok(lim && lim.horasSemana === 13 && lim.maxMh <= 13000);
  assert.match(await (await pedir(a, `/config/personas/${persona}`)).text(), /13 h\/semana/);
});

test('horas fijas por semana: se restan del total útil de la semana (con vacaciones, lo que queda es para el resto)', async () => {
  const { repartoSemana } = await import('../src/servicios/dedicacion.ts');
  const ded = (cliente_id: number, pct: number | null, horas: number | null) => ({ id: cliente_id, cliente_id, cliente: String(cliente_id), pct, horas_semana: horas, consume_backlog: 1, desde: '2026-01-01', hasta: null });
  const deds = [ded(1, null, 13), ded(2, 100, null)];
  const total = (dias: { fecha: string; mh: number }[], c: number) => Math.round([...repartoSemana(dias, deds).values()].reduce((s, m) => s + (m.get(c) ?? 0), 0));
  // Semana con 3 días de vacaciones: el total útil son 16 h (los días de vacaciones tienen objetivo 0).
  const conVacaciones = [{ fecha: '2026-11-02', mh: 0 }, { fecha: '2026-11-03', mh: 0 }, { fecha: '2026-11-04', mh: 0 }, { fecha: '2026-11-05', mh: 8000 }, { fecha: '2026-11-06', mh: 8000 }];
  assert.equal(total(conVacaciones, 1), 13000, 'las 13 h fijas se mantienen');
  assert.equal(total(conVacaciones, 2), 3000, 'para el resto queda el total útil − 13 h');
  // Si la semana útil tiene menos de 13 h, todo va a las horas fijas y no queda nada para el resto.
  const unDia = [{ fecha: '2026-11-02', mh: 8000 }, { fecha: '2026-11-03', mh: 0 }];
  assert.equal(total(unDia, 1), 8000);
  assert.equal(total(unDia, 2), 0);
});
