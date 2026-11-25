// Dedicación de cada persona a cada cliente por periodos: en % o en horas fijas por semana. Las horas
// fijas se descuentan primero; los % se aplican a lo que queda de su jornada. Sirve para limitar las
// horas que puede imputar cada semana en proyectos de cada cliente.

import { all, get } from '../db.ts';
import { lunesDe, sumarDias, type Fecha } from '../domain/fechas.ts';
import { diasPersona } from './cumplimiento.ts';

export type Dedicacion = { id: number; cliente_id: number; cliente: string; pct: number | null; horas_semana: number | null; desde: string; hasta: string | null };

export function dedicacionesDe(personaId: number): Dedicacion[] {
  return all<Dedicacion>(
    `SELECT pc.id, pc.cliente_id, c.nombre AS cliente, pc.pct, pc.horas_semana, pc.desde, pc.hasta FROM persona_clientes pc
     JOIN catalogo c ON c.id = pc.cliente_id WHERE pc.persona_id = ? ORDER BY pc.desde, c.nombre`,
    personaId,
  );
}

const vigenteEn = (d: { desde: string; hasta: string | null }, f: Fecha) => d.desde <= f && (d.hasta === null || d.hasta >= f);
export const textoDedicacion = (d: Pick<Dedicacion, 'pct' | 'horas_semana'>) =>
  d.horas_semana !== null ? `${String(d.horas_semana).replace('.', ',')} h/semana` : `${d.pct} %`;

// Dedicaciones vigentes en una fecha: el % debería sumar 100 (las horas fijas van aparte).
export function dedicacionEn(personaId: number, fecha: Fecha): { porCliente: Dedicacion[]; total: number; horasFijas: number } {
  const porCliente = dedicacionesDe(personaId).filter((d) => vigenteEn(d, fecha));
  return {
    porCliente,
    total: porCliente.reduce((s, d) => s + (d.pct ?? 0), 0),
    horasFijas: porCliente.reduce((s, d) => s + (d.horas_semana ?? 0), 0),
  };
}

// Reparte las horas de unos días (de una misma semana) entre los clientes: primero las horas fijas
// semanales (prorrateadas por los días en que está vigente cada una y sin pasar del objetivo de la
// semana), repartidas entre los días según su objetivo; lo que queda de cada día, por los %.
// Devuelve, por día, las milihoras de cada cliente (por id). Sin dedicaciones, mapa vacío.
export function repartoSemana(dias: { fecha: Fecha; mh: number }[], deds: Dedicacion[]): Map<Fecha, Map<number, number>> {
  const out = new Map<Fecha, Map<number, number>>();
  if (!deds.length) return out;
  const semana = dias.reduce((s, d) => s + d.mh, 0);
  const fijos = deds
    .filter((d) => d.horas_semana !== null)
    .map((d) => ({ d, mh: semana ? (d.horas_semana! * 1000 * dias.filter((x) => vigenteEn(d, x.fecha)).reduce((s, x) => s + x.mh, 0)) / semana : 0 }))
    .filter((x) => x.mh > 0);
  const totalFijo = Math.min(semana, fijos.reduce((s, x) => s + x.mh, 0));
  const factorFijo = semana ? totalFijo / semana : 0;
  const sumaFijos = fijos.reduce((s, x) => s + x.mh, 0);
  for (const dia of dias) {
    const m = new Map<number, number>();
    const fijoDia = dia.mh * factorFijo;
    for (const f of fijos) if (vigenteEn(f.d, dia.fecha)) m.set(f.d.cliente_id, (m.get(f.d.cliente_id) ?? 0) + (fijoDia * f.mh) / sumaFijos);
    const resto = dia.mh - fijoDia;
    for (const d of deds) if (d.pct !== null && vigenteEn(d, dia.fecha)) m.set(d.cliente_id, (m.get(d.cliente_id) ?? 0) + (resto * d.pct) / 100);
    out.set(dia.fecha, m);
  }
  return out;
}

// Agrupa unos días por semana (lunes) para repartirlos con repartoSemana.
export function porSemanas<T extends { fecha: Fecha }>(dias: T[]): T[][] {
  const g = new Map<string, T[]>();
  for (const d of dias) g.set(lunesDe(d.fecha), [...(g.get(lunesDe(d.fecha)) ?? []), d]);
  return [...g.values()];
}

export type LimiteCliente = { cliente: string; pct: number | null; horasSemana: number | null; maxMh: number; imputadoMh: number };

// Límite de la semana por cliente y lo imputado en proyectos de ese cliente. Sin dedicaciones
// configuradas no hay límite (lista vacía). El trabajo transversal (sin cliente) no cuenta para ninguno.
export function limitesSemana(personaId: number, lunes: Fecha): LimiteCliente[] {
  const deds = dedicacionesDe(personaId);
  if (!deds.length) return [];
  const domingo = sumarDias(lunes, 6);
  const dias = diasPersona(personaId, lunes, domingo).map((d) => ({ fecha: d.fecha, mh: d.objetivoMh ?? 0 }));
  const reparto = repartoSemana(dias, deds);
  const limites = new Map<string, LimiteCliente>();
  const vigentes = deds.filter((d) => d.desde <= domingo && (d.hasta === null || d.hasta >= lunes));
  for (const d of vigentes) limites.set(d.cliente, { cliente: d.cliente, pct: d.pct, horasSemana: d.horas_semana, maxMh: 0, imputadoMh: 0 });
  for (const m of reparto.values()) {
    for (const [clienteId, mh] of m) {
      const d = vigentes.find((x) => x.cliente_id === clienteId);
      if (d) limites.get(d.cliente)!.maxMh += mh;
    }
  }
  for (const l of limites.values()) l.maxMh = Math.round(l.maxMh);
  for (const r of all<{ cliente: string; mh: number }>(
    `SELECT p.cliente, SUM(i.mh) AS mh FROM imputaciones i JOIN lineas l ON l.id = i.linea_id JOIN proyectos p ON p.id = l.proyecto_id
     WHERE i.persona_id = ? AND i.fecha BETWEEN ? AND ? AND p.transversal = 0 AND p.cliente <> '' GROUP BY p.cliente`,
    personaId,
    lunes,
    domingo,
  )) {
    const l = limites.get(r.cliente) ?? { cliente: r.cliente, pct: 0, horasSemana: null, maxMh: 0, imputadoMh: 0 };
    l.imputadoMh = r.mh;
    limites.set(r.cliente, l);
  }
  return [...limites.values()].sort((a, b) => b.maxMh - a.maxMh || a.cliente.localeCompare(b.cliente));
}

// Personas sin dedicación configurada (o cuyo % no suma 100) en una fecha: para calidad de datos.
export function dedicacionIncompleta(fecha: Fecha): { id: number; nombre: string; total: number }[] {
  return all<{ id: number; nombre: string }>("SELECT id, nombre FROM personas WHERE (baja IS NULL OR baja >= ?) ORDER BY nombre", fecha)
    .map((p) => ({ ...p, total: dedicacionEn(p.id, fecha).total }))
    .filter((p) => Math.abs(p.total - 100) > 0.01);
}

export const clienteId = (nombre: string) => get<{ id: number }>("SELECT id FROM catalogo WHERE tipo = 'cliente' AND nombre = ?", nombre)?.id ?? null;
