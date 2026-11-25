// Fechas de calendario como texto "YYYY-MM-DD" (zona Europe/Madrid). Se calculan en UTC
// para que el día de la semana no dependa de la zona horaria del equipo.

export type Fecha = string;

export function aDate(f: Fecha): Date {
  const [y, m, d] = f.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function deDate(d: Date): Fecha {
  return d.toISOString().slice(0, 10);
}

export function esFechaValida(f: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) return false;
  return deDate(aDate(f)) === f;
}

export function sumarDias(f: Fecha, n: number): Fecha {
  const d = aDate(f);
  d.setUTCDate(d.getUTCDate() + n);
  return deDate(d);
}

// 0 = lunes … 6 = domingo
export function diaSemana(f: Fecha): number {
  return (aDate(f).getUTCDay() + 6) % 7;
}

export function lunesDe(f: Fecha): Fecha {
  return sumarDias(f, -diaSemana(f));
}

export function rangoFechas(desde: Fecha, hasta: Fecha): Fecha[] {
  const out: Fecha[] = [];
  for (let f = desde; f <= hasta; f = sumarDias(f, 1)) out.push(f);
  return out;
}

// Hora actual en Madrid como "HH:MM".
export function horaMadrid(ahora = new Date()): string {
  return new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ahora);
}

// El % de avance semanal se pide antes del jueves a las 12:00 (Madrid) de cada semana.
export function avanceSemanalVencido(hoy: Fecha, hora: string): boolean {
  const jueves = sumarDias(lunesDe(hoy), 3);
  return hoy > jueves || (hoy === jueves && hora >= '12:00');
}

export function hoyMadrid(): Fecha {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
}

// ¿La fecha está dentro de [desde, hasta]? hasta null = sin fin.
export function vigente(f: Fecha, desde: Fecha, hasta: Fecha | null): boolean {
  return f >= desde && (hasta === null || f <= hasta);
}

const DIAS = ['lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'];
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

export function formatFecha(f: Fecha): string {
  const [y, m, d] = f.split('-');
  return `${d}/${m}/${y}`;
}

export function formatDiaCorto(f: Fecha): string {
  const [, m, d] = f.split('-').map(Number);
  return `${DIAS[diaSemana(f)]} ${d} ${MESES[m - 1]}`;
}
