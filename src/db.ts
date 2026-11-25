import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RUTA_DB = process.env.TEMPO_DB ?? join(raiz, 'data', 'tempo.db');

export type Param = SQLInputValue;

export function abrir(ruta = RUTA_DB): DatabaseSync {
  if (ruta !== ':memory:') mkdirSync(dirname(ruta), { recursive: true });
  const db = new DatabaseSync(ruta);
  db.exec('PRAGMA journal_mode = WAL');
  const esquema = readFileSync(join(raiz, 'src', 'schema.sql'), 'utf8');
  db.exec(esquema);
  migrar(db, esquema);
  return db;
}

// Cambios de esquema que CREATE TABLE IF NOT EXISTS no aplica a una base existente. SQLite no
// permite cambiar un CHECK: la tabla se rehace con la definición actual y se copian los datos.
// marcador: texto que solo tiene la definición nueva. Ej.: ['ausencias', "'justificada'"].
const REHACER: [tabla: string, marcador: string][] = [];

// Columnas nuevas que se pueden añadir sin rehacer la tabla: [tabla, columna, definición].
const AÑADIR: [tabla: string, columna: string, definicion: string][] = [];

function migrar(db: DatabaseSync, esquema: string): void {
  for (const [tabla, marcador] of REHACER) {
    const actual = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tabla) as { sql: string } | undefined)?.sql ?? '';
    if (actual.includes(marcador)) continue;
    const crear = esquema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${tabla} \\([\\s\\S]*?\\n\\);`))![0].replace(`IF NOT EXISTS ${tabla}`, `${tabla}_nueva`);
    // Solo se copian las columnas que existen en las dos versiones de la tabla.
    const nombresDe = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    const viejas = nombresDe(tabla);
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(crear);
      const columnas = nombresDe(`${tabla}_nueva`).filter((c) => viejas.includes(c)).map((c) => `"${c}"`).join(', ');
      db.exec(`INSERT INTO ${tabla}_nueva (${columnas}) SELECT ${columnas} FROM ${tabla}`);
      db.exec(`DROP TABLE ${tabla}`);
      db.exec(`ALTER TABLE ${tabla}_nueva RENAME TO ${tabla}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  for (const [tabla, columna, definicion] of AÑADIR) {
    const columnas = (db.prepare(`PRAGMA table_info(${tabla})`).all() as { name: string }[]).map((c) => c.name);
    if (!columnas.includes(columna)) db.exec(`ALTER TABLE ${tabla} ADD COLUMN ${columna} ${definicion}`);
  }
}

export let db = abrir();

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

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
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
