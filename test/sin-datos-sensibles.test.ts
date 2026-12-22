// Vigilancia: Tempo es la parte que se publica, así que no puede guardar ni enseñar nada económico,
// ni la empresa de cada persona, ni emails, ni la marca de nadie. Si una de estas pruebas falla, algo
// sensible ha entrado en Tempo: hay que quitarlo, no cambiar la prueba.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';

const dir = mkdtempSync(join(tmpdir(), 'tempo-vigilancia-'));
process.env.TEMPO_DB = join(dir, 'test.db');
// Como la versión publicada: sin modo demo (npm test lo activa para el resto de pruebas).
process.env.TEMPO_DEMO = '0';

const { iniciar } = await import('../src/server.ts');
const { all, get } = await import('../src/db.ts');
const { COLUMNAS_EXPORTACION } = await import('../src/servicios/exportacion.ts');

const servidor = await iniciar(0);
await new Promise((r) => servidor.on('listening', r));
const base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
after(() => {
  servidor.close();
  rmSync(dir, { recursive: true, force: true });
});

const raiz = join(import.meta.dirname, '..');
function ficheros(carpeta: string): string[] {
  return readdirSync(join(raiz, carpeta)).flatMap((n) => {
    const rel = join(carpeta, n);
    return statSync(join(raiz, rel)).isDirectory() ? ficheros(rel) : [rel];
  });
}
const codigo = [...ficheros('src'), ...ficheros('public')];

// Columnas que no pueden existir en Tempo.
const COLUMNA_PROHIBIDA = /eur|importe|coste|tarifa|precio|margen|venta|categoria|empresa|email|correo|probabilidad|firma|wo_cr|engagement|everhour|nota_ausencia/i;

test('la base de datos no tiene tablas ni columnas de dinero, empresa o email', () => {
  const tablas = all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((t) => t.name);
  for (const t of ['empresas', 'categorias', 'categoria_tarifas', 'persona_categorias', 'persona_tarifas', 'venta_versiones', 'liquidaciones', 'reportes_semanales', 'wo_cr', 'importaciones']) {
    assert.ok(!tablas.includes(t), `tabla ${t}`);
  }
  for (const t of tablas) {
    for (const c of all<{ name: string }>(`PRAGMA table_info(${t})`)) assert.doesNotMatch(c.name, COLUMNA_PROHIBIDA, `${t}.${c.name}`);
  }
  // Las ausencias no guardan motivo ni nota.
  assert.deepEqual(all<{ name: string }>('PRAGMA table_info(ausencias)').map((c) => c.name).sort(), ['fecha', 'id', 'mh', 'persona_id', 'tipo']);
});

test('no hay código económico ni de la parte privada', () => {
  for (const f of ['src/domain/economia.ts', 'src/servicios/economia.ts', 'src/paginas/economics.ts', 'src/paginas/oportunidades.ts', 'src/paginas/liquidacion.ts', 'src/paginas/informes.ts', 'src/paginas/importar.ts']) {
    assert.ok(!codigo.includes(f), f);
  }
  for (const f of codigo.filter((x) => x.endsWith('.ts'))) {
    const t = readFileSync(join(raiz, f), 'utf8');
    assert.doesNotMatch(t, /from '[^']*(economia|bolsa|prevision|liquidacion|historico|report-semanal)\.ts'/, f);
    assert.doesNotMatch(t, /eur_hora|br_eur_md|importe_cerrado|coste_eur|Tarifario/, f);
    // Tampoco textos de la parte económica (en pantallas, ayudas o avisos).
    assert.doesNotMatch(t, /coste de estructura|su coste|precio de venta|precio cerrado|lo vendido|rentabilidad|margen previsto|margen real|burn rate|backlog/i, f);
  }
});

test('ni la marca ni el nombre de otra empresa: diseño neutro', () => {
  assert.ok(!codigo.some((f) => f.startsWith('public/marca')), 'sin logotipos de terceros');
  for (const f of codigo.filter((x) => !/\.(jpg|jpeg|png|ico)$/i.test(x))) {
    const t = readFileSync(join(raiz, f), 'utf8');
    assert.doesNotMatch(t, /\bEY\b|EYTempo|EYProject|Project Pulse|#ffe600|eyverhour/i, f);
  }
});

test('el modo demo solo existe con TEMPO_DEMO=1 y la base real empieza vacía', async () => {
  assert.equal(get<{ n: number }>('SELECT COUNT(*) AS n FROM personas')!.n, 0, 'sin datos de demostración');
  const login = await (await fetch(base + '/login')).text();
  assert.doesNotMatch(login, /modo demo/i);
  assert.equal((await fetch(base + '/login/demo')).status, 404);
});

test('la dirección de Tempo muestra la entrada y responde también a HEAD', async () => {
  const raiz = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(raiz.status, 200);
  assert.match(await raiz.text(), /Entrar/);
  const head = await fetch(base + '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(base + '/login', { method: 'HEAD' })).status, 200);
});

test('cabeceras de seguridad en todas las respuestas', async () => {
  for (const ruta of ['/login', '/static/estilos.css', '/no-existe']) {
    const r = await fetch(base + ruta);
    assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'self'.*frame-ancestors 'none'/, ruta);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', ruta);
    assert.equal(r.headers.get('x-frame-options'), 'DENY', ruta);
  }
  // Sin JavaScript en línea, que la política bloquearía.
  for (const f of codigo.filter((x) => x.endsWith('.ts'))) assert.doesNotMatch(readFileSync(join(raiz, f), 'utf8'), /\son(click|change|submit|input|load)=|javascript:/, f);
});

// Lee un .xlsx (ZIP) y devuelve el texto de cada fichero de dentro.
function leerZip(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  const fin = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const n = buf.readUInt16LE(fin + 10);
  let p = buf.readUInt32LE(fin + 16);
  for (let i = 0; i < n; i++) {
    const tam = buf.readUInt32LE(p + 20);
    const largo = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const nombre = buf.subarray(p + 46, p + 46 + largo).toString('utf8');
    const local = buf.readUInt32LE(p + 42);
    const inicio = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out.set(nombre, inflateRawSync(buf.subarray(inicio, inicio + tam)).toString('utf8'));
    p += 46 + largo + extra;
  }
  return out;
}

test('la exportación: solo las hojas y columnas acordadas, sin nada económico', async () => {
  const { sembrar } = await import('../src/seed.ts');
  const { crearSesion } = await import('../src/auth.ts');
  sembrar();
  try {
    const admin = get<{ id: number }>("SELECT id FROM personas WHERE rol = 'manager' AND admin = 1 LIMIT 1")!.id;
    const noAdmin = get<{ id: number }>("SELECT id FROM personas WHERE rol = 'manager' AND admin = 0 LIMIT 1")!.id;
    assert.equal((await fetch(base + '/config/exportacion.xlsx', { headers: { cookie: `sesion=${crearSesion(noAdmin)}` }, redirect: 'manual' })).status, 403);
    const r = await fetch(base + '/config/exportacion.xlsx', { headers: { cookie: `sesion=${crearSesion(admin)}` } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /spreadsheetml/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const zip = leerZip(Buffer.from(await r.arrayBuffer()));
    const libro = zip.get('xl/workbook.xml')!;
    const hojas = [...libro.matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(hojas, Object.keys(COLUMNAS_EXPORTACION));
    const todo = [...zip.values()].join('\n');
    assert.doesNotMatch(todo, /€|eur_hora|importe|coste|tarifa|margen|@/i);
    hojas.forEach((h, i) => {
      const xml = zip.get(`xl/worksheets/sheet${i + 1}.xml`)!;
      const cabecera = [...xml.split('</row>')[0].matchAll(/<t xml:space="preserve">([^<]*)<\/t>/g)].map((m) => m[1]);
      assert.deepEqual(cabecera, COLUMNAS_EXPORTACION[h], h);
    });
    // Hay datos: horas con su usuario y proyecto, y la capacidad por persona y mes.
    const horas = zip.get(`xl/worksheets/sheet${hojas.indexOf('horas') + 1}.xml`)!;
    assert.ok((horas.match(/<row /g) ?? []).length > 100);
    const usuarios = new Set(all<{ usuario: string }>('SELECT usuario FROM personas').map((p) => p.usuario));
    const primerUsuario = /<row r="2">.*?<c r="B2"[^>]*><is><t xml:space="preserve">([^<]+)</.exec(horas)![1];
    assert.ok(usuarios.has(primerUsuario));
    assert.ok(get('SELECT 1 FROM auditoria WHERE accion = ?', 'exportación'), 'la descarga queda en el historial');
  } finally {
    const { db } = await import('../src/db.ts');
    db.exec('PRAGMA foreign_keys = OFF');
    for (const { name } of all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) db.exec(`DELETE FROM "${name}"`);
    db.exec('PRAGMA foreign_keys = ON');
  }
});
