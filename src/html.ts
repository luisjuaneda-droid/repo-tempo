// Plantillas HTML con escape automático y formatos en español.

import { formatHoras } from './domain/horas.ts';
import { formatFecha } from './domain/fechas.ts';

export class Raw {
  s: string;
  constructor(s: string) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}

export const raw = (s: string) => new Raw(s);

export function esc(v: unknown): string {
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function valor(v: unknown): string {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(valor).join('');
  return esc(v);
}

export function html(strings: TemplateStringsArray, ...vals: unknown[]): Raw {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += valor(vals[i]) + strings[i + 1];
  return new Raw(out);
}

// ── Formatos ─────────────────────────────────────────────────────────────────

// useGrouping 'always': en español Intl no agrupa los números de cuatro cifras por defecto.
const nf = (dec: number) =>
  new Intl.NumberFormat('es-ES', { minimumFractionDigits: 0, maximumFractionDigits: dec, useGrouping: 'always' });
const NF1 = nf(1);
const NF2 = nf(2);
const EUR = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0, useGrouping: 'always' });
const EUR2 = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2, useGrouping: 'always' });

// Evita mostrar "-0" cuando un valor negativo muy pequeño se redondea a cero.
const sinMenosCero = (n: number, dec: number) => (Math.abs(n) < 0.5 / 10 ** dec ? 0 : n);

const VACIO = raw('<span class="vacio" title="Sin dato">—</span>');

export function num(n: number | null | undefined, dec = 1): Raw | string {
  if (n === null || n === undefined || !Number.isFinite(n)) return VACIO;
  return (dec === 1 ? NF1 : dec === 2 ? NF2 : nf(dec)).format(sinMenosCero(n, dec));
}

export const md = (n: number | null | undefined) => num(n, 1);

export function horas(mh: number | null | undefined): Raw | string {
  return mh === null || mh === undefined ? VACIO : formatHoras(mh);
}

export function eur(n: number | null | undefined, centimos = false): Raw | string {
  if (n === null || n === undefined || !Number.isFinite(n)) return VACIO;
  return (centimos ? EUR2 : EUR).format(sinMenosCero(n, centimos ? 2 : 0));
}

export function pct(n: number | null | undefined, dec = 1): Raw | string {
  if (n === null || n === undefined || !Number.isFinite(n)) return VACIO;
  return `${nf(dec).format(sinMenosCero(n, dec))} %`;
}

export function fecha(f: string | null | undefined): Raw | string {
  return f ? formatFecha(f) : VACIO;
}

// Número para un <input>: coma decimal, sin separador de miles.
export function numInput(n: number | null | undefined, dec = 2): string {
  if (n === null || n === undefined) return '';
  return new Intl.NumberFormat('es-ES', { maximumFractionDigits: dec, useGrouping: false }).format(n);
}

export function parseNumero(t: string | null | undefined): number | null {
  if (t === null || t === undefined) return null;
  const s = t.trim().replace(/\s/g, '').replace(/€/g, '');
  if (s === '') return null;
  // "1.234,5" → 1234.5 ; "1234.5" → 1234.5
  const norm = s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s;
  const n = Number(norm);
  return Number.isFinite(n) ? n : null;
}

export function opciones<T extends string | number>(
  items: { valor: T; texto: string }[],
  seleccionado: T | null | undefined,
  vacio?: string,
): Raw {
  return html`${vacio !== undefined ? html`<option value="">${vacio}</option>` : ''}${items.map(
    (i) => html`<option value="${i.valor}" ${String(i.valor) === String(seleccionado ?? '') ? raw('selected') : ''}>${i.texto}</option>`,
  )}`;
}

export function chip(texto: string, tono: 'ok' | 'aviso' | 'mal' | 'neutro' | 'info' = 'neutro', title?: string): Raw {
  return html`<span class="chip chip-${tono}" ${title ? html`title="${title}"` : ''}>${texto}</span>`;
}
