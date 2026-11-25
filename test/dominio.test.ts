// Pruebas del dominio: duraciones, jornadas, seguimiento y desvío.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  horasAMh,
  mdDesdeMh,
  parseDuracion,
  formatHorasMinutos,
  repartir,
} from '../src/domain/horas.ts';
import { calcularDia, resumirDias, type PlantillaJornada, type CalendarioAnual } from '../src/domain/jornada.ts';
import { calcularSeguimiento, type EntradaSeguimiento } from '../src/domain/avance.ts';
import { calcularDesvio, type EntradaDesvio } from '../src/domain/desvio.ts';

const h = horasAMh;
const cerca = (a: number | null, b: number, msg?: string) =>
  assert.ok(a !== null && Math.abs(a - b) < 1e-9, msg ?? `${a} ≠ ${b}`);

test('duraciones: horas decimales y horas-minutos', () => {
  assert.equal(parseDuracion('4,2'), 4200);
  assert.equal(parseDuracion('4.2'), 4200);
  assert.equal(parseDuracion('4:12'), 4200);
  assert.equal(parseDuracion('4h12m'), 4200);
  assert.equal(parseDuracion('4 h 12 min'), 4200);
  assert.equal(parseDuracion('45m'), 750);
  assert.equal(parseDuracion('abc'), null);
  assert.equal(parseDuracion('4:75'), null);
  assert.equal(formatHorasMinutos(4200), '4 h 12 min');
});

test('84 horas equivalen a 10 MD con H = 8,4', () => {
  cerca(mdDesdeMh(h(84), 8.4), 10);
  assert.throws(() => mdDesdeMh(h(84), 0));
});

test('conciliación de totales con ajustes y repartos', () => {
  assert.equal(h(44) + h(10), h(54));
  assert.equal(h(434.2) - h(140), h(294.2));
  const partes = repartir(h(1032.5), [{ porcentaje: 30 }, { porcentaje: 70 }]);
  assert.deepEqual(partes, [h(309.75), h(722.75)]);
  assert.equal(partes[0] + partes[1], h(1032.5));
  // Un reparto en tres terceras partes sigue cuadrando el total exacto.
  const tercios = repartir(h(10), [{ porcentaje: 100 / 3 }, { porcentaje: 100 / 3 }, { porcentaje: 100 / 3 }]);
  assert.equal(tercios.reduce((s, x) => s + x, 0), h(10));
  assert.throws(() => repartir(h(10), [{ porcentaje: 30 }, { porcentaje: 60 }]));
});

// ── Control diario ──────────────────────────────────────────────────────────

const INTENSIVA: PlantillaJornada = {
  periodos: [
    { desdeMesDia: null, hastaMesDia: null, horasMh: [9, 9, 9, 9, 6, 0, 0].map(h) },
    { desdeMesDia: '07-16', hastaMesDia: '09-15', horasMh: [6, 6, 6, 6, 6, 0, 0].map(h) },
  ],
};
const OCHO_H: PlantillaJornada = {
  periodos: [{ desdeMesDia: null, hastaMesDia: null, horasMh: [8, 8, 8, 8, 8, 0, 0].map(h) }],
};
const cal = (...festivos: string[]): CalendarioAnual => ({ revisado: true, festivos: new Set(festivos) });

const dia = (fecha: string, imputado: number, extra: Partial<Parameters<typeof calcularDia>[0]> = {}) =>
  calcularDia({
    fecha,
    alta: '2020-01-01',
    baja: null,
    plantilla: INTENSIVA,
    calendario: cal(),
    ausencias: [],
    imputadoMh: h(imputado),
    ...extra,
  });

test('lunes ordinario con 8 h: objetivo 9 h, falta 1 h', () => {
  const d = dia('2026-10-05', 8);
  assert.equal(d.objetivoMh, h(9));
  assert.equal(d.pendienteMh, h(1));
  assert.equal(d.estado, 'pendiente');
});

test('viernes ordinario: 6 h', () => {
  assert.equal(dia('2026-10-09', 6).estado, 'completo');
});

test('intensiva: 16 de julio y 15 de septiembre incluidos', () => {
  assert.equal(dia('2026-07-16', 0).objetivoMh, h(6)); // jueves
  assert.equal(dia('2026-09-15', 0).objetivoMh, h(6)); // martes
  assert.equal(dia('2026-07-15', 0).objetivoMh, h(9)); // miércoles, antes de la intensiva
  assert.equal(dia('2026-09-16', 0).objetivoMh, h(9)); // vuelve la ordinaria
});

test('jornada constante de 8 h durante la intensiva de otra plantilla: sigue en 8 h', () => {
  assert.equal(dia('2026-08-04', 0, { plantilla: OCHO_H }).objetivoMh, h(8));
});

test('vacaciones completas o festivo: no se exigen horas', () => {
  const vac = dia('2026-10-05', 0, { ausencias: [{ tipo: 'vacaciones', mh: null }] });
  assert.equal(vac.objetivoMh, 0);
  assert.equal(vac.estado, 'exento');
  const fest = dia('2026-10-12', 0, { calendario: cal('2026-10-12') });
  assert.equal(fest.estado, 'exento');
  assert.equal(fest.motivoExento, 'festivo');
});

test('9 h con 3 h de ausencia legal y 6 h trabajadas: día completo', () => {
  const d = dia('2026-10-05', 6, { ausencias: [{ tipo: 'ausencia_legal', mh: h(3) }] });
  assert.equal(d.estado, 'completo');
  assert.equal(d.ausenciaMh, h(3));
  assert.equal(d.imputadoMh, h(6));
});

test('festivo coincidente con vacaciones: objetivo cero sin doble descuento', () => {
  const d = dia('2026-10-12', 0, { calendario: cal('2026-10-12'), ausencias: [{ tipo: 'vacaciones', mh: null }] });
  assert.equal(d.objetivoMh, 0);
  assert.equal(d.ausenciaMh, 0);
});

test('dos días de 9 h con 10 h y 8 h: el exceso no compensa el déficit', () => {
  const r = resumirDias([dia('2026-10-05', 10), dia('2026-10-06', 8)]);
  assert.equal(r.excesoMh, h(1));
  assert.equal(r.pendienteMh, h(1));
  assert.equal(r.diasPendientes, 1);
});

test('fin de semana, fuera de alta y calendario sin revisar', () => {
  assert.equal(dia('2026-10-10', 0).motivoExento, 'no_laborable');
  assert.equal(dia('2026-10-05', 0, { alta: '2026-11-01' }).motivoExento, 'fuera_de_alta');
  const sinRevisar = dia('2026-10-05', 0, { calendario: { revisado: false, festivos: new Set() } });
  assert.equal(sinRevisar.estado, 'sin_configurar');
  assert.equal(dia('2026-10-05', 9, { plantilla: null }).estado, 'sin_configurar');
});

// ── Seguimiento: Planned, consumido, % consumido, % done y avisos ───────────

const linea = (e: Partial<EntradaSeguimiento>): EntradaSeguimiento => ({
  modalidad: 'bolsa',
  horasPorMd: 8.4,
  everhourMh: 0,
  plannedMd: 50,
  avancePct: null,
  umbrales: { consumoBolsaPct: 80, sobreconsumoPct: 10 },
  ...e,
});

test('bolsa de 50 MD con 252 h: 30 MD consumidos, 60 %, sin avisos', () => {
  const s = calcularSeguimiento(linea({ everhourMh: h(252) }));
  cerca(s.everhourMd, 30);
  cerca(s.consumoPct, 60);
  assert.equal(s.avancePct, null);
  assert.deepEqual(s.avisos, []);
});

test('bolsa al 85 %: aviso de consumo; por encima de lo contratado: aviso de exceso', () => {
  assert.ok(calcularSeguimiento(linea({ everhourMh: h(357) })).avisos.some((a) => a.includes('Bolsa consumida al 85 %')));
  const exceso = calcularSeguimiento(linea({ everhourMh: h(462) })); // 55 MD de 50
  cerca(exceso.consumoPct, 110);
  assert.ok(exceso.avisos.some((a) => a.includes('por encima de lo contratado') && a.includes('5 MD')));
});

test('entregable de 50 MD, 30 MD consumidos y 40 % done: consume 10 MD más de lo que justifica el avance', () => {
  const s = calcularSeguimiento(linea({ modalidad: 'entregable', everhourMh: h(252), avancePct: 40 }));
  assert.equal(s.avancePct, 40);
  cerca(s.sobreconsumoMd, 10); // 30 − 50 × 0,4
  assert.ok(s.avisos.some((a) => a.includes('más de lo que justifica el avance')));
  // Por debajo del umbral (10 % de 50 = 5 MD), sin aviso.
  assert.deepEqual(calcularSeguimiento(linea({ modalidad: 'entregable', everhourMh: h(210), avancePct: 45 })).avisos, []); // 25 − 22,5 = 2,5
});

test('situaciones especiales sin errores de división', () => {
  const sinAvance = calcularSeguimiento(linea({ modalidad: 'entregable', everhourMh: h(10) }));
  assert.equal(sinAvance.sobreconsumoMd, null);
  assert.ok(sinAvance.avisos.includes('Falta el % de avance'));
  const sinPlanned = calcularSeguimiento(linea({ plannedMd: null, everhourMh: h(10) }));
  assert.equal(sinPlanned.consumoPct, null);
  assert.ok(sinPlanned.avisos.includes('Sin MD contratados'));
  assert.equal(calcularSeguimiento(linea({ plannedMd: 0, everhourMh: h(10) })).consumoPct, null);
  // El trabajo transversal no tiene avisos.
  assert.deepEqual(calcularSeguimiento(linea({ plannedMd: null, sinAvisos: true })).avisos, []);
});

// ── Desvío ──────────────────────────────────────────────────────────────────

const desvioBase: EntradaDesvio = { modalidad: 'entregable', horasPorMd: 8, realMh: horasAMh(40 * 8), desvioMh: 0, mdContratados: 100, avanceValidadoPct: 30, toleranciaMd: 0 };

test('entregable de 100 MD al 30 % con 40 MD consumidos: se propone un desvío de −10 MD', () => {
  const d = calcularDesvio(desvioBase);
  assert.equal(d.etcMd, 70);
  assert.equal(d.remainingMd, 60);
  assert.equal(d.diferenciaMd, -10);
  assert.equal(d.propuestaMh, horasAMh(-80));
  // Aprobado, cuadra: Actual 30 MD, Remaining = ETC y ya no hay propuesta.
  const tras = calcularDesvio({ ...desvioBase, desvioMh: horasAMh(-80) });
  assert.deepEqual([tras.actualMd, tras.remainingMd, tras.propuestaMh], [30, 70, null]);
});

test('con 25 MD consumidos el desvío propuesto es positivo; dentro de la tolerancia no se propone', () => {
  assert.equal(calcularDesvio({ ...desvioBase, realMh: horasAMh(25 * 8) }).propuestaMh, horasAMh(40));
  assert.equal(calcularDesvio({ ...desvioBase, realMh: horasAMh(31 * 8), toleranciaMd: 2 }).propuestaMh, null);
  assert.equal(calcularDesvio({ ...desvioBase, realMh: horasAMh(33 * 8), toleranciaMd: 2 }).propuestaMh, horasAMh(-24));
});

test('en bolsas, sin avance validado o con avance 0 % no hay propuesta', () => {
  const bolsa = calcularDesvio({ ...desvioBase, modalidad: 'bolsa', desvioMh: horasAMh(5 * 8) });
  assert.deepEqual([bolsa.etcMd, bolsa.propuestaMh, bolsa.actualMd, bolsa.remainingMd], [null, null, 45, 55]);
  assert.equal(calcularDesvio({ ...desvioBase, avanceValidadoPct: null }).propuestaMh, null);
  assert.equal(calcularDesvio({ ...desvioBase, avanceValidadoPct: 0 }).propuestaMh, null);
});
