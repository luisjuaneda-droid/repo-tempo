// Seguimiento de una línea de trabajo con un solo lenguaje: Planned (MD contratados), consumido (lo
// consumido: horas imputadas más ajustes), % done (avance real de los entregables) y avisos. El desvío,
// Actual = consumido + desvío, ETC y Remaining = Planned − Actual se calculan en desvio.ts.

import { mdDesdeMh } from './horas.ts';

export type Modalidad = 'bolsa' | 'entregable';

export type Umbrales = {
  consumoBolsaPct: number; // aviso cuando una bolsa llega a este % consumido
  sobreconsumoPct: number; // aviso cuando un entregable consume más de lo que justifica su avance (% de Planned)
};

export type EntradaSeguimiento = {
  modalidad: Modalidad;
  horasPorMd: number;
  everhourMh: number; // imputado + ajustes de trabajo realizado
  plannedMd: number | null;
  avancePct: number | null; // último % done (solo entregables)
  umbrales: Umbrales;
  sinAvisos?: boolean; // trabajo transversal
};

export type Seguimiento = {
  plannedMd: number | null;
  everhourMh: number;
  everhourMd: number;
  consumoPct: number | null; // consumido / Planned
  avancePct: number | null;
  // Entregables: consumido − Planned × % done. Positivo = se consume más de lo que justifica el avance.
  sobreconsumoMd: number | null;
  avisos: string[];
};

const fmt = (n: number) => (Math.round(n * 10) / 10).toString().replace('.', ',');

export function calcularSeguimiento(e: EntradaSeguimiento): Seguimiento {
  const everhourMd = mdDesdeMh(e.everhourMh, e.horasPorMd);
  const planned = e.plannedMd;
  const consumoPct = planned ? (everhourMd / planned) * 100 : null;
  const avancePct = e.modalidad === 'entregable' ? e.avancePct : null;
  const sobreconsumoMd = e.modalidad === 'entregable' && planned !== null && avancePct !== null ? everhourMd - (planned * avancePct) / 100 : null;

  const avisos: string[] = [];
  if (!e.sinAvisos) {
    if (planned === null) avisos.push('Sin MD contratados');
    if (e.modalidad === 'entregable' && avancePct === null) avisos.push('Falta el % de avance');
    if (planned !== null && everhourMd > planned) avisos.push(`Consumido por encima de lo contratado: ${fmt(everhourMd - planned)} MD de más`);
    else if (e.modalidad === 'bolsa' && consumoPct !== null && consumoPct >= e.umbrales.consumoBolsaPct) avisos.push(`Bolsa consumida al ${Math.round(consumoPct)} %`);
    else if (sobreconsumoMd !== null && planned && sobreconsumoMd > (planned * e.umbrales.sobreconsumoPct) / 100) {
      avisos.push(`Consume ${fmt(sobreconsumoMd)} MD más de lo que justifica el avance`);
    }
  }
  return { plannedMd: planned, everhourMh: e.everhourMh, everhourMd, consumoPct, avancePct, sobreconsumoMd, avisos };
}
