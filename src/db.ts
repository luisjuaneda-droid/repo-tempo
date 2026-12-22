// Base de datos. Dos modos con el mismo código de consultas (síncrono, node:sqlite):
//
// - Local (por defecto): un fichero SQLite (TEMPO_DB, o data/tempo.db).
// - Réplica (con TEMPO_DB_URL o TEMPO_TURSO_URL, p. ej. en Grok Build, que no tiene disco): la base de verdad es remota
//   (libSQL/Turso) y cada instancia trabaja sobre una copia en memoria. Cada petición es una
//   «unidad»: antes se comprueba que la copia está al día (una consulta pequeña a la versión) y, si
//   ha escrito algo, sus cambios se mandan al final en una sola transacción remota que solo se
//   aplica si nadie ha escrito entretanto. Si alguien lo ha hecho, se recarga la copia y la
//   petición se repite. Así todas las lecturas son locales y las consultas no cambian.

import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClienteLibsql, ErrorLibsql, filas, type Paso, type Sentencia, type Valor } from './libsql.ts';
import { tokenBaseRemota, urlBaseRemota } from './turso-env.ts';

export { tokenBaseRemota, urlBaseRemota };

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RUTA_DB = process.env.TEMPO_DB ?? join(raiz, 'data', 'tempo.db');
const URL_REMOTA = urlBaseRemota();
export const modoReplica = () => Boolean(URL_REMOTA);
// En el hosting no hay disco. Sin Turso se arranca igual, con una base en memoria, para que la
// dirección de Tempo responda con la pantalla de entrada. Los datos de verdad solo viven en Turso.
const publicado = Boolean(process.env.CURSOR_APP_ID) || Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production';
if (publicado && !URL_REMOTA) console.error('Falta TEMPO_TURSO_URL (y TEMPO_TURSO_TOKEN) o TEMPO_DB_URL (y TEMPO_DB_TOKEN): la base publicada está en Turso.');

export type Param = SQLInputValue;

const esquemaSql = () => {
  const embebido = (globalThis as { __TEMPO_ESQUEMA?: string }).__TEMPO_ESQUEMA;
  if (embebido) return embebido;
  return readFileSync(join(raiz, 'src', 'schema.sql'), 'utf8');
};

export function abrir(ruta = RUTA_DB): DatabaseSync {
  if (ruta !== ':memory:') mkdirSync(dirname(ruta), { recursive: true });
  const nueva = new DatabaseSync(ruta);
  if (ruta !== ':memory:') nueva.exec('PRAGMA journal_mode = WAL');
  const esquema = esquemaSql();
  nueva.exec(esquema);
  migrar(nueva, esquema);
  return nueva;
}

// Cambios de esquema que CREATE TABLE IF NOT EXISTS no aplica a una base existente. SQLite no
// permite cambiar un CHECK: la tabla se rehace con la definición actual y se copian los datos.
// marcador: texto que solo tiene la definición nueva. Ej.: ['ausencias', "'justificada'"].
const REHACER: [tabla: string, marcador: string][] = [];

// Columnas nuevas que se pueden añadir sin rehacer la tabla: [tabla, columna, definición].
const AÑADIR: [tabla: string, columna: string, definicion: string][] = [];

function migrar(d: DatabaseSync, esquema: string): void {
  for (const [tabla, marcador] of REHACER) {
    const actual = (d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tabla) as { sql: string } | undefined)?.sql ?? '';
    if (actual.includes(marcador)) continue;
    const crear = esquema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${tabla} \\([\\s\\S]*?\\n\\);`))![0].replace(`IF NOT EXISTS ${tabla}`, `${tabla}_nueva`);
    // Solo se copian las columnas que existen en las dos versiones de la tabla.
    const nombresDe = (t: string) => (d.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    const viejas = nombresDe(tabla);
    d.exec('PRAGMA foreign_keys = OFF');
    d.exec('SAVEPOINT migrar');
    try {
      d.exec(crear);
      const columnas = nombresDe(`${tabla}_nueva`).filter((c) => viejas.includes(c)).map((c) => `"${c}"`).join(', ');
      d.exec(`INSERT INTO ${tabla}_nueva (${columnas}) SELECT ${columnas} FROM ${tabla}`);
      d.exec(`DROP TABLE ${tabla}`);
      d.exec(`ALTER TABLE ${tabla}_nueva RENAME TO ${tabla}`);
      d.exec('RELEASE migrar');
    } catch (e) {
      d.exec('ROLLBACK TO migrar');
      d.exec('RELEASE migrar');
      throw e;
    } finally {
      d.exec('PRAGMA foreign_keys = ON');
    }
  }
  for (const [tabla, columna, definicion] of AÑADIR) {
    const columnas = (d.prepare(`PRAGMA table_info(${tabla})`).all() as { name: string }[]).map((c) => c.name);
    if (!columnas.includes(columna)) d.exec(`ALTER TABLE ${tabla} ADD COLUMN ${columna} ${definicion}`);
  }
}

// En modo réplica empieza con el esquema vacío (para que existan las tablas) hasta la primera carga.
export let db: DatabaseSync = URL_REMOTA || publicado ? abrir(':memory:') : abrir();

// Solo para tests: sustituye la conexión por otra (p. ej. en memoria).
export function usarDb(otra: DatabaseSync): void {
  db = otra;
}

export function all<T>(sql: string, ...params: Param[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function get<T>(sql: string, ...params: Param[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}

export function run(sql: string, ...params: Param[]): number {
  return Number(db.prepare(sql).run(...params).lastInsertRowid);
}

// Transacción anidable (SAVEPOINT): vale dentro de otra tx y dentro de una unidad en modo réplica.
let nivelTx = 0;
export function tx<T>(fn: () => T): T {
  const nombre = `tx${++nivelTx}`;
  const marca = captura?.length;
  db.exec(`SAVEPOINT ${nombre}`);
  try {
    const r = fn();
    db.exec(`RELEASE ${nombre}`);
    return r;
  } catch (e) {
    db.exec(`ROLLBACK TO ${nombre}`);
    db.exec(`RELEASE ${nombre}`);
    if (captura && marca !== undefined) captura.length = marca; // lo deshecho no se manda
    throw e;
  } finally {
    nivelTx--;
  }
}

export function config(clave: string): string | undefined {
  return get<{ valor: string }>('SELECT valor FROM config WHERE clave = ?', clave)?.valor;
}

export function auditar(a: {
  autorId: number | null;
  entidad: string;
  entidadId: number | null;
  proyectoId?: number | null;
  accion: string;
  antes?: unknown;
  despues?: unknown;
  motivo?: string;
}): void {
  run(
    `INSERT INTO auditoria (autor_id, entidad, entidad_id, proyecto_id, accion, antes, despues, motivo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    a.autorId,
    a.entidad,
    a.entidadId,
    a.proyectoId ?? null,
    a.accion,
    a.antes === undefined ? null : JSON.stringify(a.antes),
    a.despues === undefined ? null : JSON.stringify(a.despues),
    a.motivo ?? '',
  );
}

// ── Unidades (una por petición) ──────────────────────────────────────────────────────────────
// En modo local solo ejecutan la función. En modo réplica: copia al día → función → cambios a la
// base remota en una transacción. Las escrituras hechas fuera de una tx() fallida se guardan
// aunque la función lance un error, igual que en modo local.

export class ErrorBaseDatos extends Error {}

// Avisos para vaciar lo que se guarde en memoria a partir de los datos (p. ej. cachés): en modo
// réplica, cuando se recarga la copia o se deshace una unidad.
const oyentes: (() => void)[] = [];
export const alCambiarDatos = (fn: () => void) => void oyentes.push(fn);
const avisar = () => oyentes.forEach((fn) => fn());

export function enUnidad<T>(fn: () => T | Promise<T>): Promise<T> {
  if (!URL_REMOTA) return Promise.resolve().then(fn);
  // Una unidad cada vez por instancia: todas comparten la copia en memoria.
  const r = cola.then(() => unidadReplica(fn));
  cola = r.catch(() => undefined);
  return r;
}

let cola: Promise<unknown> = Promise.resolve();
let captura: Sentencia[] | null = null;
let versionLocal = -1; // -1: hay que (re)cargar la copia
const remoto = URL_REMOTA ? new ClienteLibsql(URL_REMOTA, tokenBaseRemota()) : null;

const comoErrorBaseDatos = (e: unknown, que: string) => (e instanceof ErrorLibsql ? new ErrorBaseDatos(`${que}: ${e.message}`) : e);

async function unidadReplica<T>(fn: () => T | Promise<T>): Promise<T> {
  for (let intento = 1; ; intento++) {
    try {
      await sincronizar();
    } catch (e) {
      versionLocal = -1;
      throw comoErrorBaseDatos(e, 'No se puede leer la base de datos');
    }
    captura = [];
    db.exec('SAVEPOINT unidad');
    let resultado: T | undefined;
    let error: unknown;
    let fallo = false;
    try {
      resultado = await fn();
    } catch (e) {
      error = e;
      fallo = true;
    }
    const cambios = captura;
    captura = null;
    if (cambios.length === 0) {
      db.exec('RELEASE unidad');
      if (fallo) throw error;
      return resultado as T;
    }
    let confirmado: boolean;
    try {
      confirmado = await confirmar(cambios, true);
    } catch (e) {
      deshacer();
      throw comoErrorBaseDatos(e, 'No se ha podido guardar');
    }
    if (confirmado) {
      db.exec('RELEASE unidad');
      versionLocal++;
      if (fallo) throw error;
      return resultado as T;
    }
    deshacer(); // otra instancia ha escrito entretanto: se recarga y se repite
    if (intento >= 4) throw new ErrorBaseDatos('No se ha podido guardar: hay demasiados cambios a la vez. Vuelve a intentarlo.');
  }
}

function deshacer() {
  db.exec('ROLLBACK TO unidad');
  db.exec('RELEASE unidad');
  versionLocal = -1;
  avisar();
}

// Truco para que un paso del lote falle si la versión no es la esperada: abs() del menor entero
// desborda. Si falla, los pasos siguientes no se ejecutan y la transacción se deshace.
const COMPROBAR_VERSION = 'SELECT CASE WHEN (SELECT version FROM _replica WHERE id = 1) = ? THEN 1 ELSE abs(-9223372036854775808) END';

// Manda los cambios en una transacción. false si la versión remota ya no es la de la copia.
async function confirmar(cambios: Sentencia[], clavesAjenas: boolean): Promise<boolean> {
  const pasos: Paso[] = [
    { sentencia: { sql: 'BEGIN IMMEDIATE' } },
    { sentencia: { sql: COMPROBAR_VERSION, args: [BigInt(versionLocal)] } },
    ...cambios.map((s) => ({ sentencia: s })),
    { sentencia: { sql: 'UPDATE _replica SET version = version + 1 WHERE id = 1' } },
    { sentencia: { sql: 'COMMIT' } },
  ];
  pasos.forEach((p, i) => i > 0 && (p.condicion = { type: 'ok', step: i - 1 }));
  const commit = pasos.length - 1;
  pasos.push({ condicion: { type: 'not', cond: { type: 'ok', step: commit } }, sentencia: { sql: 'ROLLBACK' } });
  const r = await remoto!.lote(pasos, [{ sql: `PRAGMA foreign_keys = ${clavesAjenas ? 'ON' : 'OFF'}` }]);
  if (r.resultados[commit]) return true;
  if (r.errores[0] && /locked|busy/i.test(r.errores[0].message)) return false; // otra escritura en curso
  if (r.errores[1] && /overflow/i.test(r.errores[1].message)) return false; // conflicto de versión
  const i = r.errores.findIndex((e) => e);
  const donde = i >= 2 && i < commit ? ` (en: ${cambios[i - 2].sql.slice(0, 120)})` : '';
  throw new ErrorLibsql(`${r.errores[i]?.message ?? 'la transacción no se ha completado'}${donde}`);
}

async function sincronizar(): Promise<void> {
  if (versionLocal >= 0) {
    const [r] = await remoto!.ejecutar([{ sql: 'SELECT version FROM _replica WHERE id = 1' }]);
    if (Number(filas(r)[0]?.version) === versionLocal) return;
  }
  for (let intento = 1; ; intento++) {
    if (await cargar()) break;
    if (intento >= 4) throw new ErrorBaseDatos('No se ha podido cargar la base de datos: cambia continuamente.');
  }
  // Tras cada carga (p. ej. después de subir una copia antigua): esquema y migraciones al día.
  await revisarEsquema();
}

// Copia completa de la base remota a una base nueva en memoria. Devuelve false si ha cambiado
// mientras se leía (se vuelve a intentar).
async function cargar(): Promise<boolean> {
  const [, , rv, rm] = await remoto!.ejecutar([
    { sql: 'CREATE TABLE IF NOT EXISTS _replica (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)' },
    { sql: 'INSERT OR IGNORE INTO _replica (id, version) VALUES (1, 0)' },
    { sql: 'SELECT version FROM _replica WHERE id = 1' },
    { sql: "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND tbl_name <> '_replica' ORDER BY rowid" },
  ]);
  const version = Number(filas(rv)[0].version);
  const objetos = filas(rm) as { type: string; name: string; sql: string }[];

  const nueva = new DatabaseSync(':memory:');
  nueva.exec('PRAGMA foreign_keys = OFF');
  const tablas = objetos.filter((o) => o.type === 'table');
  for (const t of tablas) nueva.exec(t.sql);
  // Columnas de cada tabla, con el rowid explícito salvo si ya es la clave entera: así coincide con
  // la base remota y los siguientes INSERT reciben los mismos id en las dos.
  const sinRowid = (t: { sql: string }) => /WITHOUT\s+ROWID\s*;?\s*$/i.test(t.sql);
  const columnas = tablas.map((t) => {
    const info = nueva.prepare(`PRAGMA table_info("${t.name}")`).all() as { name: string; type: string; pk: number }[];
    const pks = info.filter((c) => c.pk > 0);
    const conRowid = !(pks.length === 1 && pks[0].type.toUpperCase() === 'INTEGER') && !sinRowid(t);
    return [...(conRowid ? ['rowid'] : []), ...info.map((c) => c.name)];
  });
  const conSecuencia = Boolean(nueva.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get());
  const q = (c: string) => (c === 'rowid' ? 'rowid' : `"${c.replace(/"/g, '""')}"`);
  const volcados: Sentencia[] = tablas.map((t, i) => ({
    sql: `SELECT json_group_array(json_array(${columnas[i].map(q).join(', ')})) AS j FROM (SELECT ${columnas[i].map(q).join(', ')} FROM "${t.name}"${sinRowid(t) ? '' : ' ORDER BY rowid'})`,
  }));
  if (conSecuencia) volcados.push({ sql: 'SELECT json_group_array(json_array(name, seq)) AS j FROM sqlite_sequence' });

  const res = await remoto!.ejecutar([{ sql: 'BEGIN' }, { sql: 'SELECT version FROM _replica WHERE id = 1' }, ...volcados, { sql: 'COMMIT' }]);
  if (Number(filas(res[1])[0].version) !== version) return false;

  // Los enteros llegan como números JSON: se leen como bigint para que se guarden como INTEGER (y
  // no como REAL), igual que en la base remota.
  const leer = (j: string) =>
    JSON.parse(j, (_k: string, v: unknown, ctx?: { source?: string }) => (typeof v === 'number' && ctx?.source && /^-?\d+$/.test(ctx.source) ? BigInt(ctx.source) : v)) as SQLInputValue[][];
  nueva.exec('BEGIN');
  tablas.forEach((t, i) => {
    const cols = columnas[i];
    const ins = nueva.prepare(`INSERT INTO "${t.name}" (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
    for (const fila of leer(String(filas(res[2 + i])[0].j))) ins.run(...fila);
  });
  if (conSecuencia) {
    nueva.exec('DELETE FROM sqlite_sequence');
    const ins = nueva.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)');
    for (const fila of leer(String(filas(res[2 + tablas.length])[0].j))) ins.run(...fila);
  }
  nueva.exec('COMMIT');
  for (const o of objetos) if (o.type !== 'table') nueva.exec(o.sql);
  nueva.exec('PRAGMA foreign_keys = ON');

  db = vigilar(nueva);
  versionLocal = version;
  avisar();
  return true;
}

// Tras cada carga: aplica schema.sql y las migraciones sobre la copia y, si cambian algo
// (base nueva o esquema nuevo), manda esos cambios a la base remota.
async function revisarEsquema(): Promise<void> {
  for (let intento = 1; ; intento++) {
    const foto = () => JSON.stringify(db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all()) + (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    const antes = foto();
    captura = [];
    db.exec('SAVEPOINT unidad');
    try {
      const esquema = esquemaSql();
      db.exec(esquema);
      migrar(db, esquema);
    } catch (e) {
      captura = null;
      deshacer();
      throw e;
    }
    const cambios = captura;
    captura = null;
    if (foto() === antes) {
      db.exec('RELEASE unidad');
      return;
    }
    if (await confirmar(cambios, false)) {
      db.exec('RELEASE unidad');
      versionLocal++;
      return;
    }
    deshacer();
    if (intento >= 4 || !(await cargar())) throw new ErrorBaseDatos('No se ha podido preparar la base de datos.');
  }
}

// ── Captura de escrituras en modo réplica ────────────────────────────────────────────────────

const NO_ESCRIBE = /^(savepoint|release|rollback|begin|commit|end|pragma|vacuum|select|explain|analyze)\b/i;
const ESCRIBE = /^(insert|update|delete|replace|create|drop|alter)\b/i;
const sinComentarios = (sql: string) => sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').trim();
const esEscritura = (sql: string) => {
  const s = sinComentarios(sql);
  return ESCRIBE.test(s) || (/^with\b/i.test(s) && /\b(insert|update|delete|replace)\b/i.test(s));
};

function capturar(sql: string, args: Valor[]) {
  if (!captura) throw new Error('Escritura en la base de datos fuera de una petición (usa enUnidad)');
  captura.push({ sql, args });
}

function vigilar(d: DatabaseSync): DatabaseSync {
  const exec = d.exec.bind(d);
  const prepare = d.prepare.bind(d) as (sql: string) => StatementSync;
  d.exec = (sql: string) => {
    const escrituras = partirSql(sql).filter((s) => !NO_ESCRIBE.test(sinComentarios(s)));
    exec(sql);
    for (const s of escrituras) capturar(s, []);
  };
  d.prepare = ((sql: string) => {
    const st = prepare(sql);
    if (!esEscritura(sql)) return st;
    for (const m of ['run', 'get', 'all'] as const) {
      const original = (st[m] as (...a: unknown[]) => unknown).bind(st);
      (st as unknown as Record<string, unknown>)[m] = (...args: unknown[]) => {
        if (args.length && args[0] !== null && typeof args[0] === 'object' && !(args[0] instanceof Uint8Array)) throw new Error('Parámetros con nombre no admitidos en modo réplica');
        const r = original(...args);
        capturar(sql, args as Valor[]);
        return r;
      };
    }
    return st;
  }) as DatabaseSync['prepare'];
  return d;
}

if (URL_REMOTA) db = vigilar(db);

// Parte un texto SQL en sentencias (respeta comillas, comentarios y los BEGIN…END de los triggers).
export function partirSql(sql: string): string[] {
  const out: string[] = [];
  let actual = '';
  let i = 0;
  let profundidad = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const cierre = c === '[' ? ']' : c;
      let j = i + 1;
      while (j < sql.length && !(sql[j] === cierre && sql[j + 1] !== cierre)) j += sql[j] === cierre ? 2 : 1;
      actual += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      const j = sql.indexOf('\n', i);
      i = j === -1 ? sql.length : j;
    } else if (c === '/' && sql[i + 1] === '*') {
      const j = sql.indexOf('*/', i + 2);
      i = j === -1 ? sql.length : j + 2;
    } else if (/[A-Za-z_]/.test(c) && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? ' ')) {
      const palabra = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))![0];
      if (/^begin$/i.test(palabra) && /\bcreate\s+(temp\s+|temporary\s+)?trigger\b/i.test(actual)) profundidad++;
      else if (/^end$/i.test(palabra) && profundidad > 0) profundidad--;
      actual += palabra;
      i += palabra.length;
    } else if (c === ';' && profundidad === 0) {
      if (actual.trim()) out.push(actual.trim());
      actual = '';
      i++;
    } else {
      actual += c;
      i++;
    }
  }
  if (actual.trim()) out.push(actual.trim());
  return out;
}
