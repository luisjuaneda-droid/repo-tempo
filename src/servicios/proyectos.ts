// Carga de líneas de trabajo con su seguimiento: Planned, consumido (en el código, «everhour»: horas
// imputadas y ajustes), % done, desvío, Actual, ETC y Remaining.

import { all, auditar, config, get, run } from '../db.ts';
import { peticionInvalida } from '../http.ts';
import { calcularDesvio, type Desvio } from '../domain/desvio.ts';
import { calcularSeguimiento, type Modalidad, type Seguimiento } from '../domain/avance.ts';
import type { Fecha } from '../domain/fechas.ts';

export type Proyecto = {
  id: number;
  codigo: string; // identificador (PRJ-…), la clave para cruzar la exportación
  nombre: string;
  descripcion: string;
  cliente: string;
  responsable_id: number | null;
  responsable: string | null;
  responsable_avance_id: number | null; // quien pone el % de avance; null = los Leads de sus squads
  responsable_avance: string | null;
  estado: EstadoProyecto;
  inicio: string | null;
  fin: string | null;
  horas_por_md: number;
  transversal: number;
  avance_semanal: number;
};

export type EstadoProyecto = 'planificacion' | 'listo' | 'en_curso' | 'en_pausa' | 'cerrado' | 'cancelado';

export const ESTADOS: { valor: EstadoProyecto; texto: string }[] = [
  { valor: 'planificacion', texto: 'Planificación' },
  { valor: 'listo', texto: 'Listo para iniciar' },
  { valor: 'en_curso', texto: 'En curso' },
  { valor: 'en_pausa', texto: 'En pausa' },
  { valor: 'cerrado', texto: 'Cerrado' },
  { valor: 'cancelado', texto: 'Cancelado' },
];
export const textoEstado = (e: string) => ESTADOS.find((x) => x.valor === e)?.texto ?? e;

// Identificador interno del siguiente proyecto (PRJ-001, PRJ-002…): lo genera la herramienta.
export function siguienteCodigo(): string {
  const usados = new Set(all<{ codigo: string }>("SELECT codigo FROM proyectos WHERE codigo LIKE 'PRJ-%'").map((r) => r.codigo));
  let n = usados.size + 1;
  while (usados.has(`PRJ-${String(n).padStart(3, '0')}`)) n++;
  return `PRJ-${String(n).padStart(3, '0')}`;
}

export const textoModalidad = (m: string) => (m === 'bolsa' ? 'Bolsa de MD' : 'Entregable');

export type VersionEsfuerzo = {
  id: number;
  linea_id: number;
  numero: number;
  tipo: 'inicial' | 'ampliacion' | 'reestimacion';
  fecha: string;
  autor: string | null;
  motivo: string;
  md_contratados: number | null;
  estimacion_interna_md: number | null;
};

export type Linea = {
  id: number;
  proyecto_id: number;
  nombre: string;
  modalidad: Modalidad;
  activo: number;
  proyecto: Proyecto;
  inicial: VersionEsfuerzo | null;
  vigente: VersionEsfuerzo | null;
  imputadoMh: number;
  ajustesMh: number;
  avance: { pct: number; fecha: string; nota: string; estado: 'pendiente' | 'validado' } | null;
  desvioMh: number; // desvíos aprobados
  avanceValidado: { id: number; pct: number; fecha: string } | null;
  desvio: Desvio; // consumido, desvío, Actual, ETC y Remaining
  propuestaPendiente: boolean; // hay propuesta de desvío del último avance validado sin decidir
  seg: Seguimiento; // Planned, consumido, % consumo, % done y avisos
};

export const SQL_PROYECTO = `
  SELECT p.*, r.nombre AS responsable, ra.nombre AS responsable_avance
  FROM proyectos p LEFT JOIN personas r ON r.id = p.responsable_id LEFT JOIN personas ra ON ra.id = p.responsable_avance_id`;

export function cargarProyecto(id: number): Proyecto | undefined {
  return get<Proyecto>(`${SQL_PROYECTO} WHERE p.id = ?`, id);
}

export function versionesEsfuerzo(lineaIds?: number[]): VersionEsfuerzo[] {
  const filtro = lineaIds ? `WHERE v.linea_id IN (${lineaIds.map(() => '?').join(',') || 'NULL'})` : '';
  return all<VersionEsfuerzo>(
    `SELECT v.*, a.nombre AS autor FROM esfuerzo_versiones v LEFT JOIN personas a ON a.id = v.autor_id
     ${filtro} ORDER BY v.linea_id, v.numero`,
    ...(lineaIds ?? []),
  );
}


// hasta: consumo acumulado hasta esa fecha (incluida). Por defecto, todo.
export function cargarLineas(opts: { proyectos: Set<number> | 'todos'; proyectoId?: number; hasta?: Fecha; incluirInactivas?: boolean }): Linea[] {
  const hasta = opts.hasta ?? '9999-12-31';
  const proyectos = new Map(all<Proyecto>(SQL_PROYECTO).map((p) => [p.id, p]));
  let lineas = all<{ id: number; proyecto_id: number; nombre: string; modalidad: Modalidad; activo: number }>(
    'SELECT id, proyecto_id, nombre, modalidad, activo FROM lineas ORDER BY proyecto_id, orden, id',
  );
  lineas = lineas.filter(
    (l) =>
      (opts.proyectos === 'todos' || opts.proyectos.has(l.proyecto_id)) &&
      (opts.proyectoId === undefined || l.proyecto_id === opts.proyectoId) &&
      (opts.incluirInactivas || l.activo),
  );
  const ids = new Set(lineas.map((l) => l.id));

  const versiones = new Map<number, VersionEsfuerzo[]>();
  for (const v of versionesEsfuerzo()) {
    if (!ids.has(v.linea_id) || v.fecha > hasta) continue;
    if (!versiones.has(v.linea_id)) versiones.set(v.linea_id, []);
    versiones.get(v.linea_id)!.push(v);
  }
  const suma = (sql: string) =>
    new Map(all<{ linea_id: number; mh: number }>(sql, hasta).map((r) => [r.linea_id, r.mh]));
  const imputado = suma('SELECT linea_id, SUM(mh) AS mh FROM imputaciones WHERE fecha <= ? GROUP BY linea_id');
  const ajustes = suma('SELECT linea_id, SUM(mh) AS mh FROM ajustes WHERE fecha <= ? GROUP BY linea_id');
  const ultimo = <T>(tabla: string, campos: string, filtro = '') =>
    new Map(
      all<T & { linea_id: number }>(
        `SELECT linea_id, ${campos} FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY linea_id ORDER BY fecha DESC, id DESC) AS n
           FROM ${tabla} WHERE fecha <= ? ${filtro}) WHERE n = 1`,
        hasta,
      ).map((r) => [r.linea_id, r]),
    );
  // Un avance rechazado por el Manager no cuenta; uno pendiente de validar, sí.
  const avances = ultimo<{ pct: number; fecha: string; nota: string; estado: 'pendiente' | 'validado' }>('avances', 'pct, fecha, nota, estado', "AND estado <> 'rechazado'");
  // El desvío se calcula solo con avances validados por un Manager.
  const validados = ultimo<{ id: number; pct: number; fecha: string }>('avances', 'id, pct, fecha', "AND estado = 'validado'");
  const desvios = suma('SELECT linea_id, SUM(mh) AS mh FROM desvios WHERE fecha <= ? GROUP BY linea_id');
  const decididos = new Set(all<{ avance_id: number }>('SELECT DISTINCT avance_id FROM desvios WHERE avance_id IS NOT NULL').map((r) => r.avance_id));
  const toleranciaMd = Number(config('tolerancia_desvio_md') ?? 0) || 0;
  const umbrales = { consumoBolsaPct: Number(config('alerta_consumo_pct') ?? 80) || 80, sobreconsumoPct: Number(config('alerta_desvio_pct') ?? 10) || 10 };

  return lineas.map((l) => {
    const proyecto = proyectos.get(l.proyecto_id)!;
    const vs = versiones.get(l.id) ?? [];
    const vigente = vs.at(-1) ?? null;
    const av = avances.get(l.id);
    const avance = av ? { pct: av.pct, fecha: av.fecha, nota: av.nota, estado: av.estado } : null;
    const entrada = {
      imputadoMh: imputado.get(l.id) ?? 0,
      ajustesMh: ajustes.get(l.id) ?? 0,
      mdContratados: vigente?.md_contratados ?? null,
    };
    const va = validados.get(l.id);
    const avanceValidado = va ? { id: va.id, pct: va.pct, fecha: va.fecha } : null;
    const desvioMh = desvios.get(l.id) ?? 0;
    const desvio = calcularDesvio({
      modalidad: l.modalidad,
      horasPorMd: proyecto.horas_por_md,
      realMh: entrada.imputadoMh + entrada.ajustesMh,
      desvioMh,
      mdContratados: entrada.mdContratados,
      avanceValidadoPct: avanceValidado?.pct ?? null,
      toleranciaMd,
    });
    return {
      ...l,
      proyecto,
      desvioMh,
      avanceValidado,
      desvio,
      propuestaPendiente: desvio.propuestaMh !== null && !!avanceValidado && !decididos.has(avanceValidado.id) && !!l.activo,
      inicial: vs[0] ?? null,
      vigente,
      imputadoMh: entrada.imputadoMh,
      ajustesMh: entrada.ajustesMh,
      avance,
      // El trabajo transversal (reuniones, gestión interna) no tiene presupuesto: sus avisos serían ruido.
      seg: calcularSeguimiento({
        modalidad: l.modalidad,
        horasPorMd: proyecto.horas_por_md,
        everhourMh: entrada.imputadoMh + entrada.ajustesMh,
        plannedMd: entrada.mdContratados,
        avancePct: avance?.pct ?? null,
        umbrales,
        sinAvisos: !!proyecto.transversal,
      }),
    };
  });
}

// Totales de un proyecto (o de cualquier grupo de líneas) en MD. Los MD de cada línea van en la H de su
// proyecto; Remaining y ETC solo suman las líneas que los tienen.
export type Totales = {
  plannedMd: number | null; // null si ninguna línea tiene MD contratados
  everhourMd: number;
  desvioMd: number;
  actualMd: number;
  remainingMd: number | null;
  etcMd: number | null;
  consumoPct: number | null; // consumido / Planned de las líneas con Planned
  avancePct: number | null; // % done de los entregables, ponderado por su Planned
  lineasSinPlanned: number;
};

export function totalizar(ls: Linea[]): Totales {
  const conPlanned = ls.filter((l) => l.seg.plannedMd !== null);
  const suma = (xs: Linea[], f: (l: Linea) => number) => xs.reduce((s, l) => s + f(l), 0);
  const planned = conPlanned.length ? suma(conPlanned, (l) => l.seg.plannedMd!) : null;
  const conEtc = ls.filter((l) => l.desvio.etcMd !== null);
  const entregables = ls.filter((l) => l.modalidad === 'entregable' && l.seg.avancePct !== null && l.seg.plannedMd);
  const pesos = suma(entregables, (l) => l.seg.plannedMd!);
  return {
    plannedMd: planned,
    everhourMd: suma(ls, (l) => l.seg.everhourMd),
    desvioMd: suma(ls, (l) => l.desvio.desvioMd),
    actualMd: suma(ls, (l) => l.desvio.actualMd),
    remainingMd: conPlanned.length ? suma(conPlanned, (l) => l.desvio.remainingMd ?? 0) : null,
    etcMd: conEtc.length ? suma(conEtc, (l) => l.desvio.etcMd!) : null,
    consumoPct: planned ? (suma(conPlanned, (l) => l.seg.everhourMd) / planned) * 100 : null,
    avancePct: pesos > 0 ? suma(entregables, (l) => l.seg.avancePct! * l.seg.plannedMd!) / pesos : null,
    lineasSinPlanned: ls.length - conPlanned.length,
  };
}

export type ResumenProyecto = {
  proyecto: Proyecto;
  lineas: Linea[];
  total: Totales;
  avisos: string[];
};

export function resumirProyectos(lineas: Linea[]): ResumenProyecto[] {
  const grupos = new Map<number, Linea[]>();
  for (const l of lineas) {
    if (!grupos.has(l.proyecto_id)) grupos.set(l.proyecto_id, []);
    grupos.get(l.proyecto_id)!.push(l);
  }
  return [...grupos.values()].map((ls) => ({
    proyecto: ls[0].proyecto,
    lineas: ls,
    total: totalizar(ls),
    avisos: [...new Set(ls.flatMap((l) => l.seg.avisos.map((a) => (ls.length > 1 ? `${l.nombre}: ${a}` : a))))],
  }));
}
