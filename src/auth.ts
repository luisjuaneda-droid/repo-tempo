// Sesiones y permisos. Toda comprobación se hace en el servidor.
//
// Tipos de usuario (rol interno → etiqueta):
// - normal → «Equipo»: imputa sus horas y registra sus vacaciones y ausencias.
// - lead → «Lead»: además ve las horas de su squad y sus proyectos (con los registros por persona),
//   y pone el % de avance de los proyectos de los que es responsable de avance (o, si el proyecto
//   no tiene responsable, de los de su squad). Un Lead de un squad cross ve todos los proyectos.
// - manager → «Manager»: proyectos, squads, avance y desvío.
// - Admin (marca aparte, solo Managers): personas y sus accesos, catálogos, jornadas, calendarios y
//   configuración.

import { randomBytes } from 'node:crypto';
import { all, get, run } from './db.ts';
import { prohibido, type Usuario } from './http.ts';
import { hoyMadrid } from './domain/fechas.ts';

export function crearSesion(personaId: number): string {
  const token = randomBytes(24).toString('hex');
  run("DELETE FROM sesiones WHERE creado <= datetime('now', '-30 days')"); // caducadas (como la cookie)
  run('INSERT INTO sesiones (token, persona_id) VALUES (?, ?)', token, personaId);
  return token;
}

export function cerrarSesion(token: string | undefined): void {
  if (token) run('DELETE FROM sesiones WHERE token = ?', token);
}

export function usuarioDeSesion(token: string | undefined): Usuario | null {
  if (!token) return null;
  return (
    get<Usuario>(
      `SELECT p.id, p.nombre, p.usuario, p.rol, p.admin
       FROM sesiones s JOIN personas p ON p.id = s.persona_id
       WHERE s.token = ? AND s.creado > datetime('now', '-30 days') AND (p.baja IS NULL OR p.baja >= ?)`,
      token,
      hoyMadrid(),
    ) ?? null
  );
}

// gestion: crear y gestionar proyectos (presupuestos en MD, ajustes, avance, desvío, asignaciones) y
// squads: el Manager. admin: personas y sus accesos, catálogos, jornadas, calendarios y
// configuración: solo los Managers marcados como Admin.
export type Permiso = 'gestion' | 'admin';

export function puede(u: Usuario | null, p: Permiso): boolean {
  if (u?.rol !== 'manager') return false;
  return p === 'admin' ? !!u.admin : true;
}

export const esAdmin = (u: Usuario | null) => puede(u, 'admin');

export function exigir(u: Usuario | null, p: Permiso): asserts u is Usuario {
  if (!puede(u, p)) throw prohibido();
}

export const esManager = (u: Usuario | null) => u?.rol === 'manager';
export const esLead = (u: Usuario | null) => u?.rol === 'lead';

// Lead o Manager: ven horas de equipo y proyectos, con los registros por persona.
export function veEquipo(u: Usuario | null): boolean {
  return esManager(u) || esLead(u);
}

// La cartera y las fichas de proyecto: Leads y Managers. El Equipo no.
export function exigirVerProyectos(u: Usuario | null): asserts u is Usuario {
  if (!veEquipo(u)) throw prohibido('Los proyectos los consultan los Leads y los Managers');
}

export type SquadPersona = { id: number; nombre: string; es_cross: number };

// Squads a los que pertenece una persona en una fecha (por defecto, hoy).
export function squadsDe(personaId: number, fecha = hoyMadrid()): SquadPersona[] {
  return all<SquadPersona>(
    `SELECT s.id, s.nombre, s.es_cross FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id
     WHERE ps.persona_id = ? AND ps.desde <= ? AND (ps.hasta IS NULL OR ps.hasta >= ?) AND s.activo = 1 ORDER BY s.nombre`,
    personaId,
    fecha,
    fecha,
  );
}

// Lead cross: Lead que pertenece a un squad cross; su ámbito son todos los squads y proyectos.
export function esLeadCross(u: Usuario | null): boolean {
  return !!u && esLead(u) && squadsDe(u.id).some((s) => s.es_cross === 1);
}

// "Mis proyectos": asignados, los de sus squads vigentes y el trabajo transversal.
export function proyectosPropios(u: Usuario): Set<number> {
  const hoy = hoyMadrid();
  const filas = all<{ id: number }>(
    `SELECT proyecto_id AS id FROM asignaciones WHERE persona_id = ?1
     UNION SELECT id FROM proyectos WHERE transversal = 1 OR responsable_avance_id = ?1
     UNION SELECT pq.proyecto_id FROM proyecto_squads pq JOIN persona_squads ps ON ps.squad_id = pq.squad_id
       JOIN squads s ON s.id = ps.squad_id
       WHERE ps.persona_id = ?1 AND s.activo = 1 AND ps.desde <= ?2 AND (ps.hasta IS NULL OR ps.hasta >= ?2)`,
    u.id,
    hoy,
  );
  return new Set(filas.map((f) => f.id));
}

// Proyectos autorizados: el Manager y el Lead cross ven todos; el resto, "sus proyectos".
export function proyectosVisibles(u: Usuario): Set<number> | 'todos' {
  if (esManager(u) || esLeadCross(u)) return 'todos';
  return proyectosPropios(u);
}

export function veProyecto(u: Usuario, proyectoId: number): boolean {
  const v = proyectosVisibles(u);
  return v === 'todos' || v.has(proyectoId);
}

// gestion = acciones de gestión del proyecto, que solo hace el Manager.
export function exigirProyecto(u: Usuario, proyectoId: number, gestion = false): void {
  exigirVerProyectos(u);
  if (!veProyecto(u, proyectoId)) throw prohibido('No tienes acceso a este proyecto');
  if (gestion) exigir(u, 'gestion');
}

// ¿Puede actualizar el % de avance de este proyecto? El Manager, en cualquiera. El Lead, en los que
// piden avance semanal: si el proyecto tiene responsable de avance, solo ese Lead; si no, los Leads
// de sus squads o asignados (también el cross, aunque vea todo, solo en los suyos).
export function puedeAvance(u: Usuario, proyectoId: number): boolean {
  if (esManager(u)) return true;
  if (!esLead(u)) return false;
  const p = get<{ avance_semanal: number; responsable_avance_id: number | null }>('SELECT avance_semanal, responsable_avance_id FROM proyectos WHERE id = ?', proyectoId);
  if (!p?.avance_semanal) return false;
  if (p.responsable_avance_id !== null) return p.responsable_avance_id === u.id;
  return proyectosPropios(u).has(proyectoId) && veProyecto(u, proyectoId);
}

// Personas cuyas horas y cumplimiento puede revisar: el Manager, todas; el Lead, los miembros
// de sus squads (el Lead cross, todas); el Normal, nadie.
export function equipoVisible(u: Usuario): number[] {
  if (esManager(u) || esLeadCross(u)) return all<{ id: number }>('SELECT id FROM personas ORDER BY nombre').map((p) => p.id);
  if (!esLead(u)) return [];
  const hoy = hoyMadrid();
  return all<{ id: number }>(
    `SELECT DISTINCT otro.persona_id AS id FROM persona_squads mio JOIN persona_squads otro ON otro.squad_id = mio.squad_id
     WHERE mio.persona_id = ?1 AND mio.desde <= ?2 AND (mio.hasta IS NULL OR mio.hasta >= ?2)
       AND otro.desde <= ?2 AND (otro.hasta IS NULL OR otro.hasta >= ?2) AND otro.persona_id <> ?1`,
    u.id,
    hoy,
  ).map((p) => p.id);
}

// Leads de los squads de una persona (a quién avisar de una corrección de horas).
export function leadsDe(personaId: number): { id: number; nombre: string }[] {
  const hoy = hoyMadrid();
  return all<{ id: number; nombre: string }>(
    `SELECT DISTINCT p.id, p.nombre FROM persona_squads mio JOIN persona_squads otro ON otro.squad_id = mio.squad_id
     JOIN personas p ON p.id = otro.persona_id
     WHERE mio.persona_id = ?1 AND p.rol = 'lead' AND p.id <> ?1
       AND mio.desde <= ?2 AND (mio.hasta IS NULL OR mio.hasta >= ?2) AND otro.desde <= ?2 AND (otro.hasta IS NULL OR otro.hasta >= ?2)
     ORDER BY p.nombre`,
    personaId,
    hoy,
  );
}

export const NOMBRE_ROL: Record<Usuario['rol'], string> = {
  manager: 'Manager',
  lead: 'Lead',
  normal: 'Equipo',
};
