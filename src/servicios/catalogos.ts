import { all } from '../db.ts';

export type ItemCatalogo = { id: number; tipo: 'perfil' | 'fase' | 'actividad'; nombre: string; activo: number; orden: number };

export function catalogo(tipo: ItemCatalogo['tipo'], soloActivos = true): ItemCatalogo[] {
  return all<ItemCatalogo>(
    `SELECT * FROM catalogo WHERE tipo = ? ${soloActivos ? 'AND activo = 1' : ''} ORDER BY orden, nombre`,
    tipo,
  );
}

// Nombres de todos los valores (también los desactivados, para el histórico).
export function nombres(): Map<number, string> {
  return new Map(all<{ id: number; nombre: string }>('SELECT id, nombre FROM catalogo').map((c) => [c.id, c.nombre]));
}

export type LineaImputable = {
  linea_id: number;
  linea: string;
  proyecto_id: number;
  codigo: string;
  proyecto: string;
  transversal: number;
  perfil_id: number | null;
  multi: number; // nº de líneas del proyecto
};

// Líneas en las que una persona puede imputar en un intervalo: proyectos asignados vigentes,
// los de sus squads y el trabajo transversal; nunca
// en proyectos cerrados o cancelados. El perfil es el de la persona (nominal).
export function lineasImputables(personaId: number, desde: string, hasta: string): LineaImputable[] {
  return all<LineaImputable>(
    `SELECT l.id AS linea_id, l.nombre AS linea, p.id AS proyecto_id, p.codigo, p.nombre AS proyecto, p.transversal,
       (SELECT perfil_id FROM personas WHERE id = ?1) AS perfil_id,
       (SELECT COUNT(*) FROM lineas l2 WHERE l2.proyecto_id = p.id AND l2.activo = 1) AS multi
     FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id
     WHERE l.activo = 1 AND p.estado NOT IN ('cerrado', 'cancelado')
       AND (p.transversal = 1
         OR EXISTS (SELECT 1 FROM asignaciones a WHERE a.persona_id = ?1 AND a.proyecto_id = p.id
           AND a.desde <= ?3 AND (a.hasta IS NULL OR a.hasta >= ?2))
         OR EXISTS (SELECT 1 FROM proyecto_squads pq JOIN persona_squads ps ON ps.squad_id = pq.squad_id
           JOIN squads s ON s.id = ps.squad_id
           WHERE pq.proyecto_id = p.id AND ps.persona_id = ?1 AND s.activo = 1
           AND ps.desde <= ?3 AND (ps.hasta IS NULL OR ps.hasta >= ?2)))
     ORDER BY p.transversal, p.nombre, l.orden`,
    personaId,
    desde,
    hasta,
  );
}

export const nombreLinea = (l: { proyecto: string; linea: string; multi?: number }) =>
  `${l.proyecto}${(l.multi ?? 2) > 1 ? ` · ${l.linea}` : ''}`;

// Clientes (lista cerrada en Configuración › Catálogos). Los proyectos guardan su nombre.
export function clientes(incluir?: string | null): { valor: string; texto: string }[] {
  const lista = all<{ nombre: string; activo: number }>("SELECT nombre, activo FROM catalogo WHERE tipo = 'cliente' ORDER BY orden, nombre");
  return lista
    .filter((c) => c.activo || c.nombre === incluir)
    .map((c) => ({ valor: c.nombre, texto: c.activo ? c.nombre : `${c.nombre} (inactivo)` }));
}

export const esCliente = (nombre: string) => !nombre || !!all("SELECT 1 FROM catalogo WHERE tipo = 'cliente' AND nombre = ?", nombre).length;

// Responsables de proyecto: solo Managers. Si el actual no lo es (datos antiguos), se muestra marcado.
export function responsables(actual?: number | null): { valor: number; texto: string }[] {
  const managers = all<{ id: number; nombre: string }>("SELECT id, nombre FROM personas WHERE rol = 'manager' AND (baja IS NULL OR baja >= date('now')) ORDER BY nombre");
  const otro = actual && !managers.some((m) => m.id === actual) ? all<{ id: number; nombre: string }>('SELECT id, nombre FROM personas WHERE id = ?', actual)[0] : null;
  return [...managers.map((m) => ({ valor: m.id, texto: m.nombre })), ...(otro ? [{ valor: otro.id, texto: `${otro.nombre} (no es Manager: elige otro)` }] : [])];
}

// Posibles responsables del avance de un proyecto: Leads y Managers en activo (normalmente el PO).
export function responsablesAvance(actual?: number | null): { valor: number; texto: string }[] {
  const ps = all<{ id: number; nombre: string; rol: string; perfil: string | null }>(
    `SELECT p.id, p.nombre, p.rol, c.nombre AS perfil FROM personas p LEFT JOIN catalogo c ON c.id = p.perfil_id
     WHERE (p.rol IN ('lead', 'manager') AND (p.baja IS NULL OR p.baja >= date('now'))) OR p.id = ? ORDER BY p.rol DESC, p.nombre`,
    actual ?? null,
  );
  return ps.map((p) => ({ valor: p.id, texto: `${p.nombre} · ${p.rol === 'manager' ? 'Manager' : 'Lead'}${p.perfil ? ` (${p.perfil})` : ''}` }));
}

export const esLeadOManagerId = (id: number | null) => !!id && !!all("SELECT 1 FROM personas WHERE id = ? AND rol IN ('lead', 'manager')", id).length;

export const esManagerId = (id: number | null) => !!id && !!all("SELECT 1 FROM personas WHERE id = ? AND rol = 'manager'", id).length;
