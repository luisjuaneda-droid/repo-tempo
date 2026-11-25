// Desglose de un proyecto por fase y perfil (p. ej. «UAT · FE»): MD estimados (estimación interna
// de la versión vigente de cada línea), MD consumidos (horas y ajustes) y su diferencia.

import { all } from '../db.ts';
import type { Linea } from './proyectos.ts';

export type FilaDesglose = { fase_id: number | null; perfil_id: number | null; estMh: number; conMh: number };

// Por proyecto, todas sus líneas juntas. Una sola consulta para todos los proyectos que se pidan.
export function desglosePorProyecto(lineas: Linea[]): Map<number, FilaDesglose[]> {
  const out = new Map<number, Map<string, FilaDesglose>>();
  if (!lineas.length) return new Map();
  const proyectoDe = new Map(lineas.map((l) => [l.id, l.proyecto_id]));
  const versionDe = new Map(lineas.filter((l) => l.vigente).map((l) => [l.vigente!.id, l.proyecto_id]));
  const sumar = (proyecto: number, fase: number | null, perfil: number | null, campo: 'estMh' | 'conMh', mh: number) => {
    if (!out.has(proyecto)) out.set(proyecto, new Map());
    const m = out.get(proyecto)!;
    const k = `${fase ?? 0}|${perfil ?? 0}`;
    if (!m.has(k)) m.set(k, { fase_id: fase, perfil_id: perfil, estMh: 0, conMh: 0 });
    m.get(k)![campo] += mh;
  };
  const ids = [...proyectoDe.keys()];
  const marcas = ids.map(() => '?').join(',');
  for (const tabla of ['imputaciones', 'ajustes']) {
    for (const r of all<{ linea_id: number; fase_id: number | null; perfil_id: number | null; mh: number }>(
      `SELECT linea_id, fase_id, perfil_id, SUM(mh) AS mh FROM ${tabla} WHERE linea_id IN (${marcas}) GROUP BY 1, 2, 3`,
      ...ids,
    )) sumar(proyectoDe.get(r.linea_id)!, r.fase_id, r.perfil_id, 'conMh', r.mh);
  }
  const versiones = [...versionDe.keys()];
  if (versiones.length) {
    for (const r of all<{ version_id: number; fase_id: number | null; perfil_id: number | null; mh: number }>(
      `SELECT version_id, fase_id, perfil_id, SUM(mh) AS mh FROM estimacion_detalle WHERE version_id IN (${versiones.map(() => '?').join(',')}) GROUP BY 1, 2, 3`,
      ...versiones,
    )) sumar(versionDe.get(r.version_id)!, r.fase_id, r.perfil_id, 'estMh', r.mh);
  }
  return new Map(
    [...out].map(([p, m]) => [
      p,
      [...m.values()].filter((f) => f.estMh || f.conMh).sort((a, b) => (a.fase_id ?? 1e9) - (b.fase_id ?? 1e9) || (a.perfil_id ?? 1e9) - (b.perfil_id ?? 1e9)),
    ]),
  );
}
