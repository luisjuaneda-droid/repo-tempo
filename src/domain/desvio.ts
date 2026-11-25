// Desvío: horas que el Manager suma o resta al consumo real (consumido) para que lo que se presenta
// al cliente cuadre con el avance. Actual MD = consumido + desvío; Remaining = contratados − Actual.
// En entregables, ETC = contratados × (1 − avance) y la propuesta de desvío es la que iguala
// Remaining y ETC (equivale a Actual = contratados × avance). En bolsas no hay ETC ni propuesta:
// el desvío solo se añade a mano. Con avance 0 % tampoco hay propuesta. El desvío no cambia lo
// consumido.

import { mdDesdeMh, mhDesdeMd } from './horas.ts';
import type { Modalidad } from './avance.ts';

export type EntradaDesvio = {
  modalidad: Modalidad;
  horasPorMd: number;
  realMh: number; // imputado + ajustes de trabajo realizado
  desvioMh: number; // desvíos aprobados, con signo
  mdContratados: number | null;
  avanceValidadoPct: number | null; // solo entregables
  toleranciaMd: number;
};

export type Desvio = {
  realMd: number;
  desvioMd: number;
  actualMh: number;
  actualMd: number;
  etcMd: number | null;
  remainingMd: number | null;
  diferenciaMd: number | null; // remaining − etc
  propuestaMh: number | null; // desvío que iguala remaining y etc, redondeado a horas enteras
};

export function calcularDesvio(e: EntradaDesvio): Desvio {
  const actualMh = e.realMh + e.desvioMh;
  const actualMd = mdDesdeMh(actualMh, e.horasPorMd);
  const remainingMd = e.mdContratados !== null ? e.mdContratados - actualMd : null;
  let etcMd: number | null = null;
  let diferenciaMd: number | null = null;
  let propuestaMh: number | null = null;
  if (e.modalidad === 'entregable' && e.mdContratados !== null && e.avanceValidadoPct !== null) {
    etcMd = e.mdContratados * (1 - e.avanceValidadoPct / 100);
    diferenciaMd = remainingMd! - etcMd;
    // Con avance 0 % la propuesta quitaría todo lo trabajado: no se propone (el Manager puede añadirlo a mano).
    if (e.avanceValidadoPct > 0 && Math.abs(diferenciaMd) > e.toleranciaMd + 1e-9) {
      const objetivoMh = mhDesdeMd((e.mdContratados * e.avanceValidadoPct) / 100, e.horasPorMd);
      const p = Math.round((objetivoMh - actualMh) / 1000) * 1000;
      propuestaMh = p === 0 ? null : p;
    }
  }
  return {
    realMd: mdDesdeMh(e.realMh, e.horasPorMd),
    desvioMd: mdDesdeMh(e.desvioMh, e.horasPorMd),
    actualMh,
    actualMd,
    etcMd,
    remainingMd,
    diferenciaMd,
    propuestaMh,
  };
}
