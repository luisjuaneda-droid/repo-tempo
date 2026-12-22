// Modo réplica (como en Vercel): la base de verdad es remota (aquí un servidor libSQL de mentira,
// test/hrana-falso.ts) y la aplicación trabaja con una copia en memoria. Comprueba que lo que se
// escribe llega igual a la base remota, que lo escrito por otra instancia se ve, que los
// conflictos se resuelven repitiendo y que lo deshecho no se manda.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { arrancarFalso } from './hrana-falso.ts';

const falso = await arrancarFalso({ token: 'secreto' });
process.env.TEMPO_DB_URL = falso.url;
process.env.TEMPO_DB_TOKEN = 'secreto';
process.env.TEMPO_DEMO = '1'; // con datos de demostración, sembrados a través de la réplica

const { iniciar } = await import('../src/server.ts');
const dbm = await import('../src/db.ts');
const { get, run, tx, enUnidad, partirSql } = dbm;
const { hoyMadrid, lunesDe, sumarDias } = await import('../src/domain/fechas.ts');
const { diasPersona } = await import('../src/servicios/cumplimiento.ts');

const servidor = await iniciar(0);
await new Promise((r) => servidor.on('listening', r));
const base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
after(async () => {
  servidor.close();
  await falso.cerrar();
});

const remota = <T>(sql: string, ...p: (string | number | null)[]) => falso.db.prepare(sql).get(...p) as T | undefined;
const escribirFuera = (sql: string, ...p: (string | number | null)[]) => {
  falso.db.prepare(sql).run(...p);
  falso.db.exec('UPDATE _replica SET version = version + 1');
};

// Columnas con DEFAULT (datetime('now')): pueden diferir en un segundo entre la copia y la remota.
const HORA = new Set(['creado', 'ts', 'actualizado', 'validado_ts']);
function iguales(): string[] {
  const distintas: string[] = [];
  const tablas = falso.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_replica'").all() as { name: string }[];
  const locales = (dbm.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name).sort();
  assert.deepEqual(tablas.map((t) => t.name).sort(), locales);
  for (const { name } of tablas) {
    const limpiar = (filas: Record<string, unknown>[]) => JSON.stringify(filas.map((f) => Object.entries(f).filter(([k]) => !HORA.has(k))));
    const r = limpiar(falso.db.prepare(`SELECT rowid AS _r, * FROM "${name}" ORDER BY rowid`).all() as Record<string, unknown>[]);
    const l = limpiar(dbm.db.prepare(`SELECT rowid AS _r, * FROM "${name}" ORDER BY rowid`).all() as Record<string, unknown>[]);
    if (r !== l) distintas.push(name);
  }
  return distintas;
}

async function entrar(personaId: number): Promise<string> {
  const r = await fetch(`${base}/login`, { method: 'POST', body: new URLSearchParams({ persona_id: String(personaId) }), redirect: 'manual' });
  return r.headers.get('set-cookie')!.split(';')[0];
}
const pedir = (cookie: string, ruta: string, cuerpo?: Record<string, string>) =>
  fetch(base + ruta, { method: cuerpo ? 'POST' : 'GET', headers: { cookie }, body: cuerpo ? new URLSearchParams(cuerpo) : undefined, redirect: 'manual' });

test('partirSql: comillas, comentarios y triggers', () => {
  assert.deepEqual(partirSql("INSERT INTO t VALUES ('a;b', 'it''s'); -- fin; nada\nDELETE FROM t /* ; */ WHERE x = \"c;d\";"), [
    "INSERT INTO t VALUES ('a;b', 'it''s')",
    'DELETE FROM t  WHERE x = "c;d"',
  ]);
  assert.deepEqual(partirSql('CREATE TRIGGER g AFTER INSERT ON t BEGIN UPDATE u SET n = n + 1; DELETE FROM v; END; SELECT 1'), [
    'CREATE TRIGGER g AFTER INSERT ON t BEGIN UPDATE u SET n = n + 1; DELETE FROM v; END',
    'SELECT 1',
  ]);
});

test('la base remota vacía recibe el esquema y los datos de demostración, idénticos a la copia', () => {
  assert.ok((remota<{ n: number }>('SELECT count(*) AS n FROM imputaciones')?.n ?? 0) > 1000);
  assert.ok((remota<{ version: number }>('SELECT version FROM _replica')?.version ?? 0) >= 2);
  assert.deepEqual(iguales(), []);
});

test('lo que se guarda por la web llega a la base remota', async (t) => {
  const normal = get<{ id: number }>("SELECT id FROM personas WHERE rol = 'normal' AND imputa = 1 AND baja IS NULL ORDER BY id LIMIT 1")!.id;
  const c = await entrar(normal);
  assert.ok(remota('SELECT 1 FROM sesiones WHERE persona_id = ?', normal), 'la sesión se guarda en la base remota');
  assert.equal((await pedir(c, '/mis-horas')).status, 200);

  const plegado = (await pedir(c, '/preferencias/menu', { volver: '/mis-horas' })).status;
  assert.equal(plegado, 303);
  assert.ok(remota("SELECT 1 FROM preferencias WHERE persona_id = ? AND clave = 'menu_plegado'", normal));

  const hoy = hoyMadrid();
  const dia = diasPersona(normal, lunesDe(hoy), sumarDias(lunesDe(hoy), 6)).find((d) => d.pendienteMh >= 1000);
  if (dia) {
    const linea = get<{ id: number }>(
      `SELECT l.id FROM lineas l JOIN asignaciones a ON a.proyecto_id = l.proyecto_id JOIN proyectos p ON p.id = l.proyecto_id
       WHERE a.persona_id = ? AND a.hasta IS NULL AND p.estado = 'en_curso' LIMIT 1`,
      normal,
    )!.id;
    const r = await pedir(c, '/mis-horas', { semana: lunesDe(hoy), n: '1', k_0: `${linea}.0.0.0`, [`h_0_${dia.fecha}`]: '1', nota_0: 'réplica' });
    assert.equal(r.status, 303);
    assert.equal(remota<{ mh: number }>("SELECT mh FROM imputaciones WHERE persona_id = ? AND fecha = ? AND nota = 'réplica'", normal, dia.fecha)?.mh, 1000);
  } else t.diagnostic('Esta semana no tiene días con horas pendientes: no se prueba la imputación');
  assert.deepEqual(iguales(), []);
});

test('lo que escribe otra instancia se ve en la siguiente petición', async () => {
  const manager = get<{ id: number }>("SELECT id FROM personas WHERE rol = 'manager' AND admin = 1 ORDER BY id LIMIT 1")!.id;
  const c = await entrar(manager);
  const persona = get<{ id: number; nombre: string }>("SELECT id, nombre FROM personas WHERE rol = 'normal' ORDER BY id LIMIT 1")!;
  escribirFuera('UPDATE personas SET nombre = ? WHERE id = ?', 'Nombre Cambiado Fuera', persona.id);
  const html = await (await pedir(c, '/config/personas')).text();
  assert.match(html, /Nombre Cambiado Fuera/);
  assert.deepEqual(iguales(), []);
});

test('si otra instancia escribe a la vez, la petición se repite sobre los datos nuevos', async () => {
  let vueltas = 0;
  await enUnidad(() => {
    vueltas++;
    if (vueltas === 1) escribirFuera("INSERT INTO config (clave, valor) VALUES ('prueba_fuera', '1')");
    run("INSERT INTO config (clave, valor) VALUES ('prueba_dentro', ?)", String(vueltas));
  });
  assert.equal(vueltas, 2);
  assert.equal(remota<{ valor: string }>("SELECT valor FROM config WHERE clave = 'prueba_fuera'")?.valor, '1');
  assert.equal(remota<{ valor: string }>("SELECT valor FROM config WHERE clave = 'prueba_dentro'")?.valor, '2');
  assert.deepEqual(iguales(), []);
});

test('lo deshecho en una tx no se manda; lo escrito antes de un error sí, como en local', async () => {
  await enUnidad(() => {
    run("INSERT INTO config (clave, valor) VALUES ('fuera_de_tx', '1')");
    try {
      tx(() => {
        run("INSERT INTO config (clave, valor) VALUES ('tx_deshecha', '1')");
        throw new Error('se deshace');
      });
    } catch {}
  });
  assert.ok(remota("SELECT 1 FROM config WHERE clave = 'fuera_de_tx'"));
  assert.equal(remota("SELECT 1 FROM config WHERE clave = 'tx_deshecha'"), undefined);

  await assert.rejects(
    enUnidad(() => {
      run("INSERT INTO config (clave, valor) VALUES ('antes_del_error', '1')");
      throw new Error('fallo de la petición');
    }),
    /fallo de la petición/,
  );
  assert.ok(remota("SELECT 1 FROM config WHERE clave = 'antes_del_error'"));
  assert.deepEqual(iguales(), []);
});

test('un error de la base remota deshace también la copia', async () => {
  falso.estado.fallarSi = (sql) => sql.includes('rechazada');
  try {
    await assert.rejects(enUnidad(() => run("INSERT INTO config (clave, valor) VALUES ('rechazada', '1')")), /No se ha podido guardar: rechazada en remoto/);
  } finally {
    falso.estado.fallarSi = null;
  }
  await enUnidad(() => assert.equal(get("SELECT 1 FROM config WHERE clave = 'rechazada'"), undefined));
  assert.deepEqual(iguales(), []);
});

test('escribir fuera de una petición es un error', () => {
  assert.throws(() => run("INSERT INTO config (clave, valor) VALUES ('suelta', '1')"), /fuera de una petición/);
});

test('sin base de datos, la web responde 503 con un mensaje claro', async () => {
  await falso.cerrar();
  const r = await fetch(`${base}/login`);
  assert.equal(r.status, 503);
  assert.match(await r.text(), /No se puede leer la base de datos/);
});
