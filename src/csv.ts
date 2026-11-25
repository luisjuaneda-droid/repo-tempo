// CSV para Excel en español: separador ";", coma decimal y BOM UTF-8.

export type Celda = string | number | null | undefined;

const NUM = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 4, useGrouping: false });

function celda(v: Celda): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? (Number.isFinite(v) ? NUM.format(v) : '') : v;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// meta: líneas de cabecera con los filtros, la unidad y la fecha de corte.
export function aCsv(filas: Celda[][], meta: [string, Celda][] = []): string {
  const lineas = [...meta.map(([k, v]) => [k, v]), ...(meta.length ? [[]] : []), ...filas];
  return '﻿' + lineas.map((f) => f.map(celda).join(';')).join('\r\n') + '\r\n';
}
