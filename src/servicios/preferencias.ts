// Preferencias de cada persona (columnas visibles de las tablas, menú plegado), guardadas en el
// servidor para que la acompañen en cualquier navegador.

import { auditar, get, run, tx } from '../db.ts';
import { puede } from '../auth.ts';
import type { Usuario } from '../http.ts';

export function preferencia(personaId: number, clave: string): string | undefined {
  return get<{ valor: string }>('SELECT valor FROM preferencias WHERE persona_id = ? AND clave = ?', personaId, clave)?.valor;
}

// valor null borra la preferencia (vuelve al valor por defecto).
export function guardarPreferencia(personaId: number, clave: string, valor: string | null): void {
  tx(() => {
    const antes = preferencia(personaId, clave) ?? null;
    if (valor === null) run('DELETE FROM preferencias WHERE persona_id = ? AND clave = ?', personaId, clave);
    else run('INSERT INTO preferencias (persona_id, clave, valor) VALUES (?, ?, ?) ON CONFLICT (persona_id, clave) DO UPDATE SET valor = excluded.valor', personaId, clave, valor);
    auditar({ autorId: personaId, entidad: 'preferencia', entidadId: personaId, accion: valor === null ? 'restablecer' : 'guardar', antes, despues: { clave, valor } });
  });
}

// ── Columnas configurables ──────────────────────────────────────────────────

export type Columna = {
  clave: string;
  titulo: string;
  fija?: boolean; // siempre visible
  oculta?: boolean; // oculta por defecto
  ocultaSiGestion?: boolean; // oculta por defecto para los Managers (ven otra equivalente, p. ej. Actual en vez de Consumido)
  gestion?: boolean; // solo Manager (p. ej. el desvío, que forma parte del seguimiento para el cliente)
};

// Tablas con columnas configurables: ruta de la página y columnas posibles.
const TABLAS = new Map<string, { ruta: string; columnas: Columna[] }>();

export function registrarTabla(tabla: string, ruta: string, columnas: Columna[]): void {
  TABLAS.set(tabla, { ruta, columnas });
}

export function tablaRegistrada(tabla: string) {
  return TABLAS.get(tabla);
}

// Columnas que la persona puede ver: las de gestión solo si tiene permiso. Nunca se envían
// columnas sin permiso, aunque estén en sus preferencias.
export function columnasPermitidas<C extends Columna>(u: Usuario, columnas: C[]): C[] {
  return columnas.filter((c) => !c.gestion || puede(u, 'gestion'));
}

export function columnasVisibles<C extends Columna>(u: Usuario, tabla: string, columnas: C[]): C[] {
  const permitidas = columnasPermitidas(u, columnas);
  const guardado = preferencia(u.id, `columnas:${tabla}`);
  let elegidas: Set<string> | null = null;
  try {
    elegidas = guardado ? new Set(JSON.parse(guardado) as string[]) : null;
  } catch {
    elegidas = null;
  }
  if (!elegidas) return permitidas.filter((c) => c.fija || !(c.oculta || (c.ocultaSiGestion && puede(u, 'gestion'))));
  // Las fijas van primero; el resto, en el orden en que la persona las dejó.
  const orden = [...elegidas];
  return [
    ...permitidas.filter((c) => c.fija),
    ...permitidas.filter((c) => !c.fija && elegidas!.has(c.clave)).sort((a, b) => orden.indexOf(a.clave) - orden.indexOf(b.clave)),
  ];
}

// ── Orden de las filas ──────────────────────────────────────────────────────

// defecto: el orden propio de la tabla; manual: el que la persona fijó moviendo filas;
// o por una columna, ascendente o descendente.
export type OrdenFilas = { modo: 'defecto' } | { modo: 'manual' } | { modo: 'columna'; clave: string; dir: 'asc' | 'desc' };

export function ordenFilas(u: Usuario, tabla: string, claves: string[], q: URLSearchParams): OrdenFilas {
  const leer = (o: Partial<{ modo: string; clave: string; dir: string }>): OrdenFilas | null => {
    if (o.modo === 'defecto' || o.modo === 'manual') return { modo: o.modo };
    if (o.modo === 'columna' && o.clave && claves.includes(o.clave)) return { modo: 'columna', clave: o.clave, dir: o.dir === 'desc' ? 'desc' : 'asc' };
    return null;
  };
  // Un cambio de orden llega por la URL y se recuerda para la próxima vez.
  const pedido = q.get('orden');
  if (pedido) {
    const o = leer(pedido === 'defecto' || pedido === 'manual' ? { modo: pedido } : { modo: 'columna', clave: pedido, dir: q.get('dir') ?? 'asc' });
    if (o) {
      if (JSON.stringify(o) !== preferencia(u.id, `orden:${tabla}`)) guardarPreferencia(u.id, `orden:${tabla}`, o.modo === 'defecto' ? null : JSON.stringify(o));
      return o;
    }
  }
  try {
    return leer(JSON.parse(preferencia(u.id, `orden:${tabla}`) ?? '{}')) ?? { modo: 'defecto' };
  } catch {
    return { modo: 'defecto' };
  }
}

// Orden manual: ids en el orden que la persona dejó; los que no estén van al final en su orden.
export function ordenManual(personaId: number, tabla: string): number[] {
  try {
    return (JSON.parse(preferencia(personaId, `filas:${tabla}`) ?? '[]') as unknown[]).map(Number).filter((x) => x > 0);
  } catch {
    return [];
  }
}

export function aplicarOrdenManual<T>(personaId: number, tabla: string, filas: T[], id: (f: T) => number): T[] {
  const orden = ordenManual(personaId, tabla);
  const pos = new Map(orden.map((x, i) => [x, i]));
  return filas
    .map((f, i) => ({ f, i }))
    .sort((a, b) => (pos.get(id(a.f)) ?? orden.length + a.i) - (pos.get(id(b.f)) ?? orden.length + b.i))
    .map((x) => x.f);
}

// Compara valores para ordenar por columna: vacíos siempre al final.
export function comparar(a: number | string | null, b: number | string | null, dir: 'asc' | 'desc'): number {
  const vacio = (x: unknown) => x === null || x === '' || (typeof x === 'number' && Number.isNaN(x));
  if (vacio(a) || vacio(b)) return vacio(a) === vacio(b) ? 0 : vacio(a) ? 1 : -1;
  const r = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'es', { numeric: true });
  return dir === 'asc' ? r : -r;
}
