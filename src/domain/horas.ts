// Las duraciones se guardan como enteros en milihoras (mh): 1 h = 1000 mh.
// Así 4,2 h, 309,75 h o 1.155,14 h son exactas y los repartos cuadran al céntimo de minuto.

export const MH_POR_HORA = 1000;

export function horasAMh(horas: number): number {
  return Math.round(horas * MH_POR_HORA);
}

export function mhAHoras(mh: number): number {
  return mh / MH_POR_HORA;
}

// Acepta "4,2", "4.2", "4:12", "4h12m", "4 h 12 min", "4h", "45m" o "45 min".
// Devuelve milihoras, o null si el texto no es una duración válida.
export function parseDuracion(texto: string): number | null {
  const t = texto.trim().toLowerCase().replace(/\s+/g, '');
  if (t === '') return null;
  let m = /^(-?)(\d+)[:h](\d{1,2})(m|min)?$/.exec(t);
  if (m) {
    const minutos = Number(m[3]);
    if (minutos >= 60) return null;
    const mh = Number(m[2]) * MH_POR_HORA + Math.round((minutos * MH_POR_HORA) / 60);
    return m[1] ? -mh : mh;
  }
  m = /^(-?\d+)h$/.exec(t);
  if (m) return Number(m[1]) * MH_POR_HORA;
  m = /^(-?\d+)(m|min)$/.exec(t);
  if (m) return Math.round((Number(m[1]) * MH_POR_HORA) / 60);
  m = /^-?\d+([.,]\d+)?$/.exec(t);
  if (m) return horasAMh(Number(t.replace(',', '.')));
  return null;
}

const fmtHoras = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2, useGrouping: 'always' });

// 4200 → "4,2"
export function formatHoras(mh: number): string {
  return fmtHoras.format(mhAHoras(mh));
}

// 4200 → "4 h 12 min"
export function formatHorasMinutos(mh: number): string {
  const signo = mh < 0 ? '−' : '';
  const totalMin = Math.round((Math.abs(mh) * 60) / MH_POR_HORA);
  const h = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (h === 0) return `${signo}${min} min`;
  return min === 0 ? `${signo}${h} h` : `${signo}${h} h ${min} min`;
}

export function mdDesdeMh(mh: number, horasPorMd: number): number {
  if (!(horasPorMd > 0)) throw new Error('La equivalencia MD debe ser mayor que cero');
  return mhAHoras(mh) / horasPorMd;
}

export function mhDesdeMd(md: number, horasPorMd: number): number {
  if (!(horasPorMd > 0)) throw new Error('La equivalencia MD debe ser mayor que cero');
  return horasAMh(md * horasPorMd);
}

export type Parte = { porcentaje: number } | { mh: number };

// Reparte un total entre varias partes por porcentaje o por cantidad, conservando
// exactamente el total (el resto por redondeo va a las partes con mayor decimal).
export function repartir(totalMh: number, partes: Parte[]): number[] {
  if (partes.length === 0) throw new Error('El reparto necesita al menos una parte');
  if (partes.every((p) => 'mh' in p)) {
    const suma = partes.reduce((s, p) => s + (p as { mh: number }).mh, 0);
    if (suma !== totalMh) throw new Error('Las cantidades del reparto no suman el total');
    return partes.map((p) => (p as { mh: number }).mh);
  }
  if (!partes.every((p) => 'porcentaje' in p)) {
    throw new Error('El reparto no puede mezclar porcentajes y cantidades');
  }
  const pcts = partes.map((p) => (p as { porcentaje: number }).porcentaje);
  const sumaPct = pcts.reduce((s, p) => s + p, 0);
  if (Math.abs(sumaPct - 100) > 1e-9) throw new Error('Los porcentajes del reparto deben sumar 100');
  const exactos = pcts.map((p) => (totalMh * p) / 100);
  const enteros = exactos.map((x) => Math.trunc(x));
  let resto = totalMh - enteros.reduce((s, x) => s + x, 0);
  const orden = exactos
    .map((x, i) => ({ i, frac: Math.abs(x - Math.trunc(x)) }))
    .sort((a, b) => b.frac - a.frac);
  const paso = Math.sign(resto);
  for (let k = 0; resto !== 0; k = (k + 1) % orden.length) {
    enteros[orden[k].i] += paso;
    resto -= paso;
  }
  return enteros;
}
