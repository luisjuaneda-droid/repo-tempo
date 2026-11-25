// Jornada efectiva, objetivo diario y cumplimiento (RF32–RF36).

import { diaSemana, vigente, type Fecha } from './fechas.ts';

// Un periodo sin fechas es la jornada ordinaria; uno con fechas ("07-16" a "09-15",
// ambos incluidos) tiene prioridad dentro de su intervalo, como una jornada intensiva de verano.
export type PeriodoJornada = {
  desdeMesDia: string | null;
  hastaMesDia: string | null;
  horasMh: number[]; // 7 valores, de lunes a domingo
};

export type PlantillaJornada = { periodos: PeriodoJornada[] };

function enIntervaloMesDia(mmdd: string, desde: string, hasta: string): boolean {
  return desde <= hasta ? mmdd >= desde && mmdd <= hasta : mmdd >= desde || mmdd <= hasta;
}

export function horasJornada(plantilla: PlantillaJornada, fecha: Fecha): number | null {
  const mmdd = fecha.slice(5);
  const estacional = plantilla.periodos.find(
    (p) => p.desdeMesDia && p.hastaMesDia && enIntervaloMesDia(mmdd, p.desdeMesDia, p.hastaMesDia),
  );
  const periodo = estacional ?? plantilla.periodos.find((p) => !p.desdeMesDia);
  return periodo ? periodo.horasMh[diaSemana(fecha)] : null;
}

export type CalendarioAnual = { revisado: boolean; festivos: Set<Fecha> };

export type TipoAusencia = 'vacaciones' | 'ausencia_legal' | 'justificada';
// mh null = día completo
export type Ausencia = { tipo: TipoAusencia; mh: number | null };

export type EntradaDia = {
  fecha: Fecha;
  alta: Fecha;
  baja: Fecha | null;
  plantilla: PlantillaJornada | null;
  calendario: CalendarioAnual | null; // el del año de la fecha
  ausencias: Ausencia[];
  imputadoMh: number; // horas trabajadas de la persona ese día, sumando todos sus proyectos
};

export type EstadoDia = 'pendiente' | 'completo' | 'exento' | 'exceso' | 'sin_configurar';

export type Dia = {
  fecha: Fecha;
  estado: EstadoDia;
  motivoExento: 'fuera_de_alta' | 'no_laborable' | 'festivo' | 'ausencia' | 'no_imputa' | null;
  baseMh: number | null;
  ausenciaMh: number;
  objetivoMh: number | null;
  imputadoMh: number;
  pendienteMh: number;
  excesoMh: number;
  avisos: string[];
};

export function calcularDia(e: EntradaDia): Dia {
  const dia: Dia = {
    fecha: e.fecha,
    estado: 'exento',
    motivoExento: null,
    baseMh: 0,
    ausenciaMh: 0,
    objetivoMh: 0,
    imputadoMh: e.imputadoMh,
    pendienteMh: 0,
    excesoMh: 0,
    avisos: [],
  };

  if (!vigente(e.fecha, e.alta, e.baja)) {
    dia.motivoExento = 'fuera_de_alta';
    if (e.imputadoMh > 0) dia.avisos.push('Horas imputadas fuera del periodo de alta');
    return dia;
  }

  const horas = e.plantilla ? horasJornada(e.plantilla, e.fecha) : null;
  if (horas === null || !e.calendario || !e.calendario.revisado) {
    dia.estado = 'sin_configurar';
    dia.baseMh = null;
    dia.objetivoMh = null;
    if (horas === null) dia.avisos.push('Falta la jornada de la persona para esta fecha');
    if (!e.calendario) dia.avisos.push('Falta el calendario laboral de este año');
    else if (!e.calendario.revisado) dia.avisos.push('El calendario laboral de este año está sin revisar');
    return dia;
  }

  const festivo = e.calendario.festivos.has(e.fecha);
  const base = festivo ? 0 : horas;
  dia.baseMh = base;

  // Las ausencias solo descuentan dentro de la base: un festivo con vacaciones no se descuenta dos veces.
  const ausenciaPedida = e.ausencias.reduce((s, a) => s + (a.mh === null ? base : a.mh), 0);
  dia.ausenciaMh = Math.min(base, ausenciaPedida);
  const objetivo = Math.max(0, base - dia.ausenciaMh);
  dia.objetivoMh = objetivo;

  if (objetivo === 0) {
    dia.estado = 'exento';
    dia.motivoExento = festivo ? 'festivo' : base === 0 ? 'no_laborable' : 'ausencia';
    if (e.imputadoMh > 0) dia.avisos.push('Horas trabajadas en un día sin horas exigibles: revisar');
    dia.excesoMh = e.imputadoMh;
    return dia;
  }

  dia.pendienteMh = Math.max(0, objetivo - e.imputadoMh);
  dia.excesoMh = Math.max(0, e.imputadoMh - objetivo);
  dia.estado = dia.pendienteMh > 0 ? 'pendiente' : dia.excesoMh > 0 ? 'exceso' : 'completo';
  if (dia.ausenciaMh > 0 && e.imputadoMh + dia.ausenciaMh > base) {
    dia.avisos.push('La ausencia coincide con horas imputadas: revisar');
  }
  return dia;
}

export type ResumenPeriodo = {
  objetivoMh: number;
  imputadoMh: number;
  ausenciaMh: number;
  pendienteMh: number;
  excesoMh: number;
  diasPendientes: number;
  diasSinConfigurar: number;
};

// Los excesos de un día no compensan los déficits de otro (RF36).
export function resumirDias(dias: Dia[]): ResumenPeriodo {
  const r: ResumenPeriodo = {
    objetivoMh: 0,
    imputadoMh: 0,
    ausenciaMh: 0,
    pendienteMh: 0,
    excesoMh: 0,
    diasPendientes: 0,
    diasSinConfigurar: 0,
  };
  for (const d of dias) {
    r.objetivoMh += d.objetivoMh ?? 0;
    r.imputadoMh += d.imputadoMh;
    r.ausenciaMh += d.ausenciaMh;
    r.pendienteMh += d.pendienteMh;
    r.excesoMh += d.excesoMh;
    if (d.estado === 'pendiente') r.diasPendientes++;
    if (d.estado === 'sin_configurar') r.diasSinConfigurar++;
  }
  return r;
}
