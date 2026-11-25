// Cliente mínimo de una base de datos libSQL (Turso) por HTTP, sin dependencias: protocolo Hrana
// sobre /v2/pipeline (https://github.com/tursodatabase/libsql/blob/main/docs/HRANA_3_SPEC.md).
// Cada llamada abre su propia conexión y la cierra: no se mantiene estado entre peticiones.

export type Valor = null | number | bigint | string | Uint8Array;

type ValorHrana =
  | { type: 'null' }
  | { type: 'integer'; value: string }
  | { type: 'float'; value: number }
  | { type: 'text'; value: string }
  | { type: 'blob'; base64: string };

export type Sentencia = { sql: string; args?: Valor[] };

export type Condicion =
  | { type: 'ok' | 'error'; step: number }
  | { type: 'not'; cond: Condicion }
  | { type: 'and' | 'or'; conds: Condicion[] };

type ResultadoSentencia = { cols: { name: string }[]; rows: ValorHrana[][]; affected_row_count: number; last_insert_rowid: string | null };
type ErrorHrana = { message: string; code?: string | null };

export type Paso = { condicion?: Condicion; sentencia: Sentencia };
export type ResultadoLote = { resultados: (ResultadoSentencia | null)[]; errores: (ErrorHrana | null)[] };

export class ErrorLibsql extends Error {}

// node:sqlite enlaza los números de JavaScript siempre como REAL y los bigint como INTEGER: se
// envían igual para que la réplica local y la base remota guarden exactamente lo mismo.
function aHrana(v: Valor): ValorHrana {
  if (v === null) return { type: 'null' };
  if (typeof v === 'bigint') return { type: 'integer', value: String(v) };
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new ErrorLibsql(`Número no válido para la base de datos: ${v}`);
    return { type: 'float', value: v };
  }
  if (typeof v === 'string') return { type: 'text', value: v };
  if (v instanceof Uint8Array) return { type: 'blob', base64: Buffer.from(v).toString('base64') };
  throw new ErrorLibsql(`Tipo no admitido para la base de datos: ${typeof v}`);
}

export function deHrana(v: ValorHrana): Valor {
  switch (v.type) {
    case 'null':
      return null;
    case 'integer': {
      const n = BigInt(v.value);
      return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
    }
    case 'float':
      return v.value;
    case 'text':
      return v.value;
    case 'blob':
      return new Uint8Array(Buffer.from(v.base64, 'base64'));
  }
}

const stmt = (s: Sentencia) => ({ sql: s.sql, args: (s.args ?? []).map(aHrana), want_rows: true });

export class ClienteLibsql {
  readonly url: string;
  private readonly token: string | undefined;

  constructor(url: string, token?: string) {
    // libsql://base-organizacion.turso.io → https://base-organizacion.turso.io
    this.url = url.replace(/^libsql:\/\//, 'https://').replace(/\/$/, '');
    this.token = token || undefined;
  }

  private async pipeline(peticiones: unknown[]): Promise<({ type: 'ok'; response: any } | { type: 'error'; error: ErrorHrana })[]> {
    let resp: Response;
    try {
      resp = await fetch(`${this.url}/v2/pipeline`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: JSON.stringify({ baton: null, requests: [...peticiones, { type: 'close' }] }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new ErrorLibsql(`No se puede conectar con la base de datos: ${(e as Error).message}`);
    }
    const texto = await resp.text();
    if (!resp.ok) throw new ErrorLibsql(`La base de datos ha respondido ${resp.status}: ${texto.slice(0, 300)}`);
    return JSON.parse(texto).results;
  }

  // Varias sentencias seguidas en la misma conexión; falla si alguna da error.
  async ejecutar(sentencias: Sentencia[]): Promise<ResultadoSentencia[]> {
    const res = await this.pipeline(sentencias.map((s) => ({ type: 'execute', stmt: stmt(s) })));
    return res.slice(0, sentencias.length).map((r, i) => {
      if (r.type === 'error') throw new ErrorLibsql(`${r.error.message} (en: ${sentencias[i].sql.slice(0, 120)})`);
      return r.response.result as ResultadoSentencia;
    });
  }

  // Un lote con condiciones entre pasos (para transacciones de un solo viaje). Antes se pueden
  // ejecutar sentencias sueltas en la misma conexión (p. ej. PRAGMA foreign_keys).
  async lote(pasos: Paso[], antes: Sentencia[] = []): Promise<ResultadoLote> {
    const res = await this.pipeline([
      ...antes.map((s) => ({ type: 'execute', stmt: stmt(s) })),
      { type: 'batch', batch: { steps: pasos.map((p) => ({ condition: p.condicion ?? null, stmt: stmt(p.sentencia) })) } },
    ]);
    antes.forEach((s, i) => {
      const r = res[i];
      if (r.type === 'error') throw new ErrorLibsql(`${r.error.message} (en: ${s.sql})`);
    });
    const r = res[antes.length];
    if (r.type === 'error') throw new ErrorLibsql(r.error.message);
    const { step_results, step_errors } = r.response.result as { step_results: (ResultadoSentencia | null)[]; step_errors: (ErrorHrana | null)[] };
    return { resultados: step_results, errores: step_errors };
  }
}

// Filas como objetos { columna: valor }.
export function filas(r: ResultadoSentencia): Record<string, Valor>[] {
  return r.rows.map((fila) => Object.fromEntries(r.cols.map((c, i) => [c.name, deHrana(fila[i])])));
}
