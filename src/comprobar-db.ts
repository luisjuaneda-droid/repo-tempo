// Comprueba la base de datos publicada (Turso): que se puede conectar y que hace lo que necesita la
// réplica de src/db.ts (transacciones de un solo viaje, claves ajenas, números exactos).
//   npm run comprobar-db        (lee TEMPO_DB_URL y TEMPO_DB_TOKEN de .env)

import { ClienteLibsql, filas } from './libsql.ts';
import { tokenBaseRemota, urlBaseRemota } from './turso-env.ts';

const url = urlBaseRemota();
if (!url) {
  console.error('Falta TEMPO_DB_URL (y TEMPO_DB_TOKEN) en .env: copia .env.ejemplo como .env y rellénalo.');
  process.exit(1);
}
const c = new ClienteLibsql(url, tokenBaseRemota());
let mal = 0;
async function paso(nombre: string, fn: () => Promise<string>) {
  try {
    console.log(`✓ ${nombre}: ${await fn()}`);
  } catch (e) {
    mal++;
    console.log(`✗ ${nombre}: ${(e as Error).message}`);
  }
}

await paso('Conexión', async () => {
  const [r] = await c.ejecutar([{ sql: 'SELECT sqlite_version() AS v' }]);
  return `${c.url} (SQLite ${filas(r)[0].v})`;
});
await paso('Transacción que se deshace si un paso falla', async () => {
  const r = await c.lote(
    [
      { sentencia: { sql: 'BEGIN IMMEDIATE' } },
      { condicion: { type: 'ok', step: 0 }, sentencia: { sql: 'SELECT CASE WHEN 1 = 2 THEN 1 ELSE abs(-9223372036854775808) END' } },
      { condicion: { type: 'ok', step: 1 }, sentencia: { sql: 'COMMIT' } },
      { condicion: { type: 'not', cond: { type: 'ok', step: 2 } }, sentencia: { sql: 'ROLLBACK' } },
    ],
    [{ sql: 'PRAGMA foreign_keys = ON' }],
  );
  if (!r.errores[1] || !/overflow/i.test(r.errores[1].message)) throw new Error(`el paso de control no ha fallado como se esperaba (${JSON.stringify(r.errores)})`);
  if (r.resultados[2] || !r.resultados[3]) throw new Error('no se ha deshecho la transacción');
  return 'correcto';
});
await paso('Números exactos', async () => {
  const [r] = await c.ejecutar([{ sql: 'SELECT json_array(1, 2.5, 3.0) AS j, typeof(?) AS t', args: [2] }]);
  const f = filas(r)[0];
  if (f.j !== '[1,2.5,3.0]' || f.t !== 'real') throw new Error(`${f.j} ${f.t}`);
  return 'correcto';
});
await paso('Datos', async () => {
  const [t] = await c.ejecutar([{ sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('_replica', 'personas', 'proyectos', 'imputaciones')" }]);
  const hay = new Set(filas(t).map((x) => String(x.name)));
  if (!hay.has('personas')) return 'base vacía (Tempo crea las tablas la primera vez que se abre, o con npm run subir-db)';
  const cuenta = async (tabla: string) => (hay.has(tabla) ? Number(filas((await c.ejecutar([{ sql: `SELECT count(*) AS n FROM ${tabla}` }]))[0])[0].n) : 0);
  const version = hay.has('_replica') ? Number(filas((await c.ejecutar([{ sql: 'SELECT version FROM _replica' }]))[0])[0].version) : 0;
  return `${await cuenta('personas')} personas, ${await cuenta('proyectos')} proyectos, ${await cuenta('imputaciones')} imputaciones (versión ${version})`;
});
console.log(mal ? `\n${mal} comprobación(es) fallida(s).` : '\nTodo correcto: Tempo puede usar esta base de datos.');
process.exit(mal ? 1 : 0);
