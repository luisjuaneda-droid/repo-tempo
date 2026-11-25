// Registro del % de avance real de una línea (entregables). El del Manager nace validado; el del
// Lead queda pendiente de validar (pero ya cuenta). Si quien lo registra puso el último avance de esa
// línea esta misma semana y sigue siendo corregible, se corrige ese en lugar de añadir otro (para
// arreglar un error): el del Lead mientras esté pendiente de validar; el del Manager, siempre.

import { all, auditar, get, run, tx } from '../db.ts';
import { esManager, proyectosVisibles, puedeAvance, veEquipo } from '../auth.ts';
import { peticionInvalida, type Usuario } from '../http.ts';
import { cargarLineas, type Linea } from './proyectos.ts';
import { hoyMadrid, lunesDe, type Fecha } from '../domain/fechas.ts';

export type AvancePropio = { id: number; pct: number; fecha: string; nota: string; estado: string };

// Último avance de la línea si lo puso esta persona esta semana y aún se puede corregir. Un avance
// del Lead ya validado (o corregido) por un Manager no se toca: cambiarlo crea uno nuevo.
export function avanceCorregible(personaId: number, lineaId: number, manager: boolean): AvancePropio | null {
  const ultimo = get<AvancePropio & { autor_id: number }>(
    "SELECT id, pct, fecha, nota, estado, autor_id FROM avances WHERE linea_id = ? AND estado <> 'rechazado' ORDER BY fecha DESC, id DESC LIMIT 1",
    lineaId,
  );
  if (!ultimo || ultimo.autor_id !== personaId || ultimo.fecha < lunesDe(hoyMadrid())) return null;
  return manager || ultimo.estado === 'pendiente' ? ultimo : null;
}

export function registrarAvance(u: Usuario, linea: { id: number; nombre: string; proyecto_id: number }, pct: number, nota: string, fecha: Fecha = hoyMadrid()): { id: number; corregido: boolean } {
  const manager = esManager(u);
  const estado = manager ? 'validado' : 'pendiente';
  return tx(() => {
    const previo = avanceCorregible(u.id, linea.id, manager);
    if (previo) {
      run(
        `UPDATE avances SET pct = ?, nota = ?, fecha = ?, estado = ?, pct_original = NULL, validador_id = ?, validado_ts = ${manager ? "datetime('now')" : 'NULL'}, motivo_validacion = '' WHERE id = ?`,
        pct, nota, fecha, estado, manager ? u.id : null, previo.id,
      );
      auditar({ autorId: u.id, entidad: 'avance', entidadId: previo.id, proyectoId: linea.proyecto_id, accion: 'corregir', antes: { pct: previo.pct, estado: previo.estado }, despues: { linea: linea.nombre, pct, estado }, motivo: nota });
      return { id: previo.id, corregido: true };
    }
    const id = run(
      `INSERT INTO avances (linea_id, fecha, pct, nota, autor_id, estado, validador_id, validado_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ${manager ? "datetime('now')" : 'NULL'})`,
      linea.id, fecha, pct, nota, u.id, estado, manager ? u.id : null,
    );
    auditar({ autorId: u.id, entidad: 'avance', entidadId: id, proyectoId: linea.proyecto_id, accion: manager ? 'actualizar' : 'enviar para validar', despues: { linea: linea.nombre, pct }, motivo: nota });
    return { id, corregido: false };
  });
}

// Líneas en las que la persona registra avance: entregables activos de proyectos en curso que puede
// actualizar (el Lead, los de su ámbito con avance semanal; el Manager, todos).
export function lineasDeAvance(u: Usuario): Linea[] {
  return cargarLineas({ proyectos: proyectosVisibles(u) })
    .filter((l) => l.modalidad === 'entregable' && l.activo && l.proyecto.estado === 'en_curso' && !l.proyecto.transversal)
    .filter((l) => puedeAvance(u, l.proyecto_id));
}

// Líneas con avance semanal a las que les falta el % de esta semana (para la bolita del menú).
export function avancesQueFaltan(u: Usuario): number {
  if (!veEquipo(u)) return 0;
  const lunes = lunesDe(hoyMadrid());
  return lineasDeAvance(u).filter((l) => l.proyecto.avance_semanal && (!l.avance || l.avance.fecha < lunes)).length;
}

// Decisión del Manager sobre un avance pendiente de un Lead: validarlo tal cual o ajustarlo (queda
// validado con el % del Manager, se guarda el original y el Lead lo ve como aviso, sin tener que hacer
// nada). «rechazar» se mantiene para datos antiguos, pero las pantallas ya no lo ofrecen.
export function decidirAvance(
  u: Usuario,
  avanceId: number,
  accion: 'validar' | 'corregir' | 'rechazar',
  opts: { pct?: number | null; motivo?: string } = {},
): string {
  const a = get<{ id: number; pct: number; estado: string; proyecto_id: number }>(
    'SELECT a.id, a.pct, a.estado, l.proyecto_id FROM avances a JOIN lineas l ON l.id = a.linea_id WHERE a.id = ?',
    avanceId,
  );
  if (!a) throw peticionInvalida('Avance no válido');
  if (a.estado !== 'pendiente') throw peticionInvalida('Ese avance ya está validado o rechazado');
  const motivo = (opts.motivo ?? '').trim();
  return tx(() => {
    if (accion === 'rechazar') {
      if (!motivo) throw peticionInvalida('Indica el motivo del rechazo');
      run("UPDATE avances SET estado = 'rechazado', validador_id = ?, validado_ts = datetime('now'), motivo_validacion = ? WHERE id = ?", u.id, motivo, a.id);
      auditar({ autorId: u.id, entidad: 'avance', entidadId: a.id, proyectoId: a.proyecto_id, accion: 'rechazar', antes: { pct: a.pct }, motivo });
      return `Avance de ${a.pct} % rechazado: deja de contar y el Lead tendrá que volver a introducirlo.`;
    }
    if (accion === 'corregir') {
      const v = opts.pct ?? null;
      if (v === null || v < 0 || v > 100) throw peticionInvalida('El avance debe estar entre 0 y 100');
      run("UPDATE avances SET estado = 'validado', pct_original = pct, pct = ?, validador_id = ?, validado_ts = datetime('now'), motivo_validacion = ? WHERE id = ?", v, u.id, motivo, a.id);
      auditar({ autorId: u.id, entidad: 'avance', entidadId: a.id, proyectoId: a.proyecto_id, accion: 'ajustar y validar', antes: { pct: a.pct }, despues: { pct: v }, motivo });
      return `Avance ajustado de ${a.pct} % a ${v} % y validado. El Lead lo verá en sus avisos.`;
    }
    run("UPDATE avances SET estado = 'validado', validador_id = ?, validado_ts = datetime('now'), motivo_validacion = ? WHERE id = ?", u.id, motivo, a.id);
    auditar({ autorId: u.id, entidad: 'avance', entidadId: a.id, proyectoId: a.proyecto_id, accion: 'validar', despues: { pct: a.pct }, motivo });
    return `Avance de ${a.pct} % validado.`;
  });
}

// Responsable de avance por defecto: el Lead con perfil PO del squad del proyecto (si está en varios
// squads, el del primero que tenga un único PO). Solo para proyectos sin responsable; sin PO, se
// quedan sin asignar (lo ponen los Leads de sus squads). Devuelve las asignaciones hechas.
export function asignarResponsablesAvancePorDefecto(autorId: number | null): { proyecto: string; responsable: string }[] {
  const hoy = hoyMadrid();
  const hechas: { proyecto: string; responsable: string }[] = [];
  const proyectos = all<{ id: number; nombre: string }>(
    "SELECT id, nombre FROM proyectos WHERE transversal = 0 AND responsable_avance_id IS NULL AND estado NOT IN ('cerrado', 'cancelado') ORDER BY id",
  );
  for (const p of proyectos) {
    const squads = all<{ squad_id: number }>('SELECT squad_id FROM proyecto_squads WHERE proyecto_id = ? ORDER BY squad_id', p.id);
    for (const { squad_id } of squads) {
      const pos = all<{ id: number; nombre: string }>(
        `SELECT DISTINCT pe.id, pe.nombre FROM persona_squads ps JOIN personas pe ON pe.id = ps.persona_id JOIN catalogo c ON c.id = pe.perfil_id
         WHERE ps.squad_id = ? AND pe.rol = 'lead' AND c.nombre = 'PO' AND ps.desde <= ?2 AND (ps.hasta IS NULL OR ps.hasta >= ?2)
           AND (pe.baja IS NULL OR pe.baja >= ?2)`,
        squad_id,
        hoy,
      );
      if (pos.length !== 1) continue;
      run('UPDATE proyectos SET responsable_avance_id = ? WHERE id = ?', pos[0].id, p.id);
      auditar({ autorId, entidad: 'proyecto', entidadId: p.id, proyectoId: p.id, accion: 'responsable de avance', despues: { responsable_avance_id: pos[0].id, nombre: pos[0].nombre }, motivo: 'Por defecto: el PO de su squad' });
      hechas.push({ proyecto: p.nombre, responsable: pos[0].nombre });
      break;
    }
  }
  return hechas;
}
