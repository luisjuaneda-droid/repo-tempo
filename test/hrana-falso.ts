// Servidor libSQL de mentira para las pruebas: implementa lo que usa src/libsql.ts del protocolo
// Hrana sobre HTTP (/v2/pipeline: execute, batch con condiciones, sequence, close) sobre una base
// node:sqlite. Cada petición HTTP es una conexión nueva: lo que quede abierto se deshace al final.

import { createServer } from 'node:http';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { AddressInfo } from 'node:net';

type V = { type: 'null' } | { type: 'integer'; value: string } | { type: 'float'; value: number } | { type: 'text'; value: string } | { type: 'blob'; base64: string };
type Cond = { type: 'ok' | 'error'; step: number } | { type: 'not'; cond: Cond } | { type: 'and' | 'or'; conds: Cond[] };

const deV = (v: V): SQLInputValue =>
  v.type === 'null' ? null : v.type === 'integer' ? BigInt(v.value) : v.type === 'float' ? v.value : v.type === 'text' ? v.value : new Uint8Array(Buffer.from(v.base64, 'base64'));

const aV = (x: unknown): V =>
  x === null || x === undefined
    ? { type: 'null' }
    : typeof x === 'bigint'
      ? { type: 'integer', value: String(x) }
      : typeof x === 'number'
        ? { type: 'float', value: x }
        : typeof x === 'string'
          ? { type: 'text', value: x }
          : { type: 'blob', base64: Buffer.from(x as Uint8Array).toString('base64') };

export async function arrancarFalso(opts: { token?: string; puerto?: number } = {}) {
  const db = new DatabaseSync(':memory:');
  let peticiones = 0;
  // Para simular un error que solo da la base remota.
  const estado: { fallarSi: ((sql: string) => boolean) | null } = { fallarSi: null };

  function ejecutar(stmt: { sql: string; args?: V[] }) {
    if (estado.fallarSi?.(stmt.sql + ' ' + JSON.stringify(stmt.args ?? []))) throw new Error('rechazada en remoto');
    const st = db.prepare(stmt.sql);
    st.setReadBigInts(true);
    const rows = st.all(...(stmt.args ?? []).map(deV)) as Record<string, unknown>[];
    const cols = st.columns().map((c) => ({ name: c.name, decltype: c.type }));
    const { c, r } = db.prepare('SELECT changes() AS c, last_insert_rowid() AS r').get() as { c: number; r: number };
    return { cols, rows: rows.map((f) => cols.map((col) => aV(f[col.name]))), affected_row_count: cols.length ? 0 : c, last_insert_rowid: String(r) };
  }

  const servidor = createServer(async (req, res) => {
    peticiones++;
    if (req.method !== 'POST' || req.url !== '/v2/pipeline') return res.writeHead(404).end('no');
    if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) return res.writeHead(401).end('sin permiso');
    let cuerpo = '';
    for await (const t of req) cuerpo += t;
    const { requests } = JSON.parse(cuerpo) as { requests: any[] };
    const results = requests.map((r) => {
      try {
        if (r.type === 'execute') return { type: 'ok', response: { type: 'execute', result: ejecutar(r.stmt) } };
        if (r.type === 'sequence') {
          db.exec(r.sql);
          return { type: 'ok', response: { type: 'sequence' } };
        }
        if (r.type === 'close') return { type: 'ok', response: { type: 'close' } };
        if (r.type === 'batch') {
          const resultados: unknown[] = [];
          const errores: unknown[] = [];
          const cumple = (c: Cond): boolean =>
            c.type === 'ok' ? resultados[c.step] != null : c.type === 'error' ? errores[c.step] != null : c.type === 'not' ? !cumple(c.cond) : c.type === 'and' ? c.conds.every(cumple) : (c as { conds: Cond[] }).conds.some(cumple);
          r.batch.steps.forEach((paso: { condition: Cond | null; stmt: { sql: string; args?: V[] } }, i: number) => {
            resultados[i] = null;
            errores[i] = null;
            if (paso.condition && !cumple(paso.condition)) return;
            try {
              resultados[i] = ejecutar(paso.stmt);
            } catch (e) {
              errores[i] = { message: (e as Error).message };
            }
          });
          return { type: 'ok', response: { type: 'batch', result: { step_results: resultados, step_errors: errores } } };
        }
        return { type: 'error', error: { message: `petición no admitida: ${r.type}` } };
      } catch (e) {
        return { type: 'error', error: { message: (e as Error).message } };
      }
    });
    if (db.isTransaction) db.exec('ROLLBACK'); // la conexión se cierra
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ baton: null, base_url: null, results }));
  });
  await new Promise<void>((r) => servidor.listen(opts.puerto ?? 0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`,
    db,
    estado,
    peticiones: () => peticiones,
    cerrar: () => new Promise<void>((r) => servidor.close(() => r())),
  };
}
