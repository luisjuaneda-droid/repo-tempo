// Sube una base local de Tempo (fichero SQLite) a la base publicada, sustituyendo lo que haya:
//   npm run subir-db -- <fichero.db>              enseña qué se va a sustituir
//   npm run subir-db -- <fichero.db> --confirmar  lo sustituye
// Sirve para la primera carga de los datos reales y para restaurar una copia de seguridad
// (Configuración › General). Solo sube tablas y columnas de Tempo: si el fichero trae otras (p. ej.
// de la parte económica), no sube nada.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ClienteLibsql, filas, type Paso } from './libsql.ts';
import { tokenBaseRemota, urlBaseRemota } from './turso-env.ts';

const args = process.argv.slice(2);
const fichero = args.find((a) => !a.startsWith('--'));
const confirmar = args.includes('--confirmar');
const url = urlBaseRemota();
if (!fichero || !existsSync(fichero)) {
  console.error('Uso: npm run subir-db -- <fichero.db> [--confirmar]');
  process.exit(1);
}
if (!url) {
  console.error('Falta TEMPO_DB_URL (y TEMPO_DB_TOKEN) en .env: copia .env.ejemplo como .env y rellénalo.');
  process.exit(1);
}

const local = new DatabaseSync(fichero, { readOnly: true });
const esquema = new DatabaseSync(':memory:');
esquema.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'schema.sql'), 'utf8'));
const columnas = (d: DatabaseSync, t: string) => (d.prepare(`PRAGMA table_info("${t}")`).all() as { name: string }[]).map((c) => c.name);
const nombres = (d: DatabaseSync) => (d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_replica' ORDER BY rowid").all() as { name: string }[]).map((t) => t.name);

// Solo lo que es de Tempo.
const permitidas = new Set(nombres(esquema));
const tablas = nombres(local);
const ajenas = tablas.filter((t) => !permitidas.has(t)).map((t) => `tabla ${t}`);
for (const t of tablas.filter((t) => permitidas.has(t))) {
  const validas = columnas(esquema, t);
  for (const c of columnas(local, t)) if (!validas.includes(c)) ajenas.push(`columna ${t}.${c}`);
}
if (ajenas.length) {
  console.error(`No se sube: ${fichero} tiene cosas que no son de Tempo:\n  ${ajenas.join('\n  ')}`);
  process.exit(1);
}
if (!tablas.includes('personas')) {
  console.error(`${fichero} no parece una base de Tempo.`);
  process.exit(1);
}

const remoto = new ClienteLibsql(url, tokenBaseRemota());
const [rt] = await remoto.ejecutar([{ sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_replica'" }]);
const remotas = filas(rt).map((f) => String(f.name));
const cuenta = (d: DatabaseSync, t: string) => (d.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n;
const remotaCuenta = async (t: string) => (remotas.includes(t) ? Number(filas((await remoto.ejecutar([{ sql: `SELECT count(*) AS n FROM "${t}"` }]))[0])[0].n) : 0);

console.log(`Base publicada: ${remoto.url}`);
console.log(`  ahora:         ${await remotaCuenta('personas')} personas, ${await remotaCuenta('imputaciones')} imputaciones`);
console.log(`  tras subirla:  ${cuenta(local, 'personas')} personas, ${cuenta(local, 'imputaciones')} imputaciones`);
if (!confirmar) {
  console.log('\nSe sustituirá TODO lo que hay en la base publicada. Para hacerlo, repite con --confirmar.');
  process.exit(0);
}

// Valores como literales SQL (más compacto que parámetros): enteros, reales (con su punto, para que
// sigan siendo REAL), textos y NULL.
const literal = (v: unknown): string =>
  v === null || v === undefined
    ? 'NULL'
    : typeof v === 'bigint'
      ? String(v)
      : typeof v === 'number'
        ? Number.isInteger(v) && Math.abs(v) < 1e15 ? `${v}.0` : String(v)
        : typeof v === 'string'
          ? `'${v.replace(/'/g, "''")}'`
          : `X'${Buffer.from(v as Uint8Array).toString('hex')}'`;

const sentencias: string[] = remotas.map((t) => `DROP TABLE IF EXISTS "${t}"`);
const objetos = local.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND tbl_name <> '_replica' ORDER BY rowid").all() as { type: string; sql: string }[];
for (const o of objetos.filter((o) => o.type === 'table')) sentencias.push(o.sql);
for (const t of tablas) {
  const cols = columnas(local, t);
  const st = local.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${t}" ORDER BY rowid`);
  st.setReadBigInts(true);
  let lote: string[] = [];
  const volcar = () => {
    if (lote.length) sentencias.push(`INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES ${lote.join(', ')}`);
    lote = [];
  };
  for (const f of st.all() as Record<string, unknown>[]) {
    lote.push(`(${cols.map((c) => literal(f[c])).join(', ')})`);
    if (lote.length >= 500) volcar();
  }
  volcar();
}
for (const o of objetos.filter((o) => o.type !== 'table')) sentencias.push(o.sql);
sentencias.push('CREATE TABLE IF NOT EXISTS _replica (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)');
sentencias.push('INSERT INTO _replica (id, version) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET version = version + 1');

const pasos: Paso[] = [{ sentencia: { sql: 'BEGIN IMMEDIATE' } }, ...sentencias.map((sql) => ({ sentencia: { sql } })), { sentencia: { sql: 'COMMIT' } }];
pasos.forEach((p, i) => i > 0 && (p.condicion = { type: 'ok', step: i - 1 }));
const commit = pasos.length - 1;
pasos.push({ condicion: { type: 'not', cond: { type: 'ok', step: commit } }, sentencia: { sql: 'ROLLBACK' } });
const tamaño = JSON.stringify(sentencias).length;
console.log(`\nSubiendo (${(tamaño / 1024 / 1024).toFixed(1)} MB)…`);
const r = await remoto.lote(pasos, [{ sql: 'PRAGMA foreign_keys = OFF' }]);
if (!r.resultados[commit]) {
  const i = r.errores.findIndex((e) => e);
  console.error(`No se ha subido nada: ${r.errores[i]?.message} (en: ${pasos[i]?.sentencia.sql.slice(0, 100)})`);
  process.exit(1);
}
remotas.push('personas', 'imputaciones');
console.log(`Hecho: ${await remotaCuenta('personas')} personas y ${await remotaCuenta('imputaciones')} imputaciones en la base publicada.`);
console.log('Tempo la recarga sola en la siguiente petición.');
