// Objetivo diario y cumplimiento de cada persona, a partir de su alta, jornada,
// oficina (calendario), ausencias e imputaciones.

import { all, get, alCambiarDatos } from '../db.ts';
import { rangoFechas, vigente, type Fecha } from '../domain/fechas.ts';
import {
  calcularDia,
  type Ausencia,
  type CalendarioAnual,
  type Dia,
  type PlantillaJornada,
} from '../domain/jornada.ts';

type Vig = { desde: string; hasta: string | null };

const cachePlantillas = new Map<number, PlantillaJornada>();

alCambiarDatos(() => invalidarCaches());

export function invalidarCaches(): void {
  cachePlantillas.clear();
}

export function plantilla(jornadaId: number): PlantillaJornada {
  let p = cachePlantillas.get(jornadaId);
  if (!p) {
    const periodos = all<{ desde_mmdd: string | null; hasta_mmdd: string | null; horas_mh: string }>(
      'SELECT desde_mmdd, hasta_mmdd, horas_mh FROM jornada_periodos WHERE jornada_id = ?',
      jornadaId,
    );
    p = {
      periodos: periodos.map((r) => ({
        desdeMesDia: r.desde_mmdd,
        hastaMesDia: r.hasta_mmdd,
        horasMh: JSON.parse(r.horas_mh) as number[],
      })),
    };
    cachePlantillas.set(jornadaId, p);
  }
  return p;
}

function calendario(oficinaId: number, anio: number, cache: Map<string, CalendarioAnual | null>) {
  const k = `${oficinaId}-${anio}`;
  if (!cache.has(k)) {
    const c = get<{ id: number; revisado: number }>(
      'SELECT id, revisado FROM calendarios WHERE oficina_id = ? AND anio = ?',
      oficinaId,
      anio,
    );
    cache.set(
      k,
      c
        ? {
            revisado: c.revisado === 1,
            festivos: new Set(
              all<{ fecha: string }>('SELECT fecha FROM festivos WHERE calendario_id = ?', c.id).map((f) => f.fecha),
            ),
          }
        : null,
    );
  }
  return cache.get(k)!;
}

export type DiaPersona = Dia & { festivoNombre: string | null; ausencias: (Ausencia & { id: number })[] };

export function diasPersona(personaId: number, desde: Fecha, hasta: Fecha): DiaPersona[] {
  const p = get<{ alta: string; baja: string | null; imputa: number }>('SELECT alta, baja, imputa FROM personas WHERE id = ?', personaId);
  if (!p) return [];
  const oficinas = all<Vig & { oficina_id: number }>(
    'SELECT oficina_id, desde, hasta FROM persona_oficinas WHERE persona_id = ?',
    personaId,
  );
  const jornadas = all<Vig & { jornada_id: number }>(
    'SELECT jornada_id, desde, hasta FROM persona_jornadas WHERE persona_id = ?',
    personaId,
  );
  const ausencias = all<{ id: number; fecha: string; tipo: Ausencia['tipo']; mh: number | null }>(
    'SELECT id, fecha, tipo, mh FROM ausencias WHERE persona_id = ? AND fecha BETWEEN ? AND ?',
    personaId,
    desde,
    hasta,
  );
  const imputado = new Map(
    all<{ fecha: string; mh: number }>(
      'SELECT fecha, SUM(mh) AS mh FROM imputaciones WHERE persona_id = ? AND fecha BETWEEN ? AND ? GROUP BY fecha',
      personaId,
      desde,
      hasta,
    ).map((r) => [r.fecha, r.mh]),
  );
  const nombresFestivos = new Map(
    all<{ fecha: string; nombre: string; oficina_id: number }>(
      `SELECT f.fecha, f.nombre, c.oficina_id FROM festivos f JOIN calendarios c ON c.id = f.calendario_id
       WHERE f.fecha BETWEEN ? AND ?`,
      desde,
      hasta,
    ).map((f) => [`${f.oficina_id}|${f.fecha}`, f.nombre]),
  );

  const cacheCal = new Map<string, CalendarioAnual | null>();
  return rangoFechas(desde, hasta).map((fecha) => {
    const of = oficinas.find((o) => vigente(fecha, o.desde, o.hasta));
    const jo = jornadas.find((j) => vigente(fecha, j.desde, j.hasta));
    const aus = ausencias.filter((a) => a.fecha === fecha);
    const cal = of ? calendario(of.oficina_id, Number(fecha.slice(0, 4)), cacheCal) : null;
    const dia = calcularDia({
      fecha,
      alta: p.alta,
      baja: p.baja,
      plantilla: jo ? plantilla(jo.jornada_id) : null,
      calendario: cal,
      ausencias: aus,
      imputadoMh: imputado.get(fecha) ?? 0,
    });
    if (!of) dia.avisos.push('Falta la oficina de la persona');
    // Quien no imputa horas no tiene objetivo; se conservan base y ausencias (para la capacidad de la exportación).
    if (!p.imputa && dia.motivoExento !== 'fuera_de_alta' && dia.estado !== 'sin_configurar') {
      Object.assign(dia, { estado: 'exento', motivoExento: dia.baseMh ? 'no_imputa' : dia.motivoExento, objetivoMh: 0, pendienteMh: 0, excesoMh: 0 });
    }
    return {
      ...dia,
      festivoNombre: of && cal?.festivos.has(fecha) ? (nombresFestivos.get(`${of.oficina_id}|${fecha}`) ?? 'Festivo') : null,
      ausencias: aus,
    };
  });
}

export const TEXTO_ESTADO: Record<Dia['estado'], string> = {
  pendiente: 'Pendiente',
  completo: 'Completo',
  exento: 'Exento',
  exceso: 'Exceso',
  sin_configurar: 'Sin configurar',
};

export const TONO_ESTADO: Record<Dia['estado'], 'ok' | 'aviso' | 'mal' | 'neutro' | 'info'> = {
  pendiente: 'mal',
  completo: 'ok',
  exento: 'neutro',
  exceso: 'info',
  sin_configurar: 'aviso',
};


