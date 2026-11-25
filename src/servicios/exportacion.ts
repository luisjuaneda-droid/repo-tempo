// Exportación para la parte económica, que vive fuera de Tempo: un .xlsx con una hoja por
// tipo de dato. Es el único punto de contacto entre las dos partes: lo que no está aquí no sale de
// Tempo. Siempre se exporta todo el histórico, para que quien lo importa pueda sustituir lo que
// tenía sin descuadres. Las claves para cruzar con otros ficheros son el usuario de cada persona y
// el código de cada proyecto. El formato está descrito en docs/exportacion.md: si cambia una
// columna, sube VERSION_EXPORTACION y actualiza ese documento.

import { all } from '../db.ts';
import { hoyMadrid, rangoFechas, type Fecha } from '../domain/fechas.ts';
import { mdDesdeMh } from '../domain/horas.ts';
import { libroXlsx, type Celda, type Hoja } from '../xlsx.ts';
import { cargarLineas, textoEstado } from './proyectos.ts';
import { diasPersona } from './cumplimiento.ts';

export const VERSION_EXPORTACION = 1;

const h = (mh: number | null | undefined) => (mh === null || mh === undefined ? null : Math.round(mh) / 1000);
const md2 = (x: number | null | undefined) => (x === null || x === undefined ? null : Math.round(x * 100) / 100);
const siNo = (b: unknown) => (b ? 'sí' : 'no');

export const COLUMNAS_EXPORTACION: Record<string, string[]> = {
  info: ['clave', 'valor'],
  personas: ['usuario', 'nombre', 'oficina', 'squads', 'rol', 'imputa', 'alta', 'baja'],
  proyectos: ['codigo', 'nombre', 'cliente', 'estado', 'inicio', 'fin', 'horas_por_md', 'transversal', 'squads', 'responsable'],
  lineas: ['proyecto', 'linea', 'modalidad', 'activa', 'planned_md', 'estimacion_interna_md', 'consumido_h', 'consumido_md', 'avance_pct', 'avance_fecha', 'desvio_md', 'actual_md', 'remaining_md'],
  horas: ['fecha', 'usuario', 'proyecto', 'linea', 'fase', 'actividad', 'perfil', 'horas'],
  ajustes: ['fecha', 'proyecto', 'linea', 'tipo', 'horas', 'usuario'],
  ausencias: ['fecha', 'usuario', 'tipo', 'horas', 'dia_completo'],
  avances: ['fecha', 'proyecto', 'linea', 'pct', 'estado', 'autor', 'validado_por'],
  desvios: ['fecha', 'proyecto', 'linea', 'md', 'tipo'],
  capacidad: ['usuario', 'mes', 'horas_jornada', 'horas_ausencia', 'horas_objetivo', 'horas_imputadas'],
};

// Meses entre dos fechas (AAAA-MM), ambos incluidos.
function meses(desde: Fecha, hasta: Fecha): string[] {
  const out: string[] = [];
  let [y, m] = desde.slice(0, 7).split('-').map(Number);
  const fin = hasta.slice(0, 7);
  for (;;) {
    const mes = `${y}-${String(m).padStart(2, '0')}`;
    out.push(mes);
    if (mes >= fin) return out;
    m++;
    if (m > 12) (m = 1), y++;
  }
}

export function hojasExportacion(): Hoja[] {
  const hoy = hoyMadrid();
  const hoja = (nombre: string, filas: Celda[][]): Hoja => ({ nombre, filas: [COLUMNAS_EXPORTACION[nombre], ...filas] });

  const personas = all<{ id: number; usuario: string; nombre: string; rol: string; imputa: number; alta: string; baja: string | null; oficina: string | null; squads: string | null }>(
    `SELECT p.id, p.usuario, p.nombre, p.rol, p.imputa, p.alta, p.baja,
       (SELECT o.nombre FROM persona_oficinas x JOIN oficinas o ON o.id = x.oficina_id WHERE x.persona_id = p.id AND x.desde <= ?1 AND (x.hasta IS NULL OR x.hasta >= ?1) LIMIT 1) AS oficina,
       (SELECT GROUP_CONCAT(s.nombre, '; ') FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id WHERE ps.persona_id = p.id AND ps.desde <= ?1 AND (ps.hasta IS NULL OR ps.hasta >= ?1)) AS squads
     FROM personas p ORDER BY p.usuario`,
    hoy,
  );
  const usuarioDe = new Map(personas.map((p) => [p.id, p.usuario]));
  const u = (id: number | null) => (id === null ? null : (usuarioDe.get(id) ?? null));

  const proyectos = all<{ id: number; codigo: string; nombre: string; cliente: string; estado: string; inicio: string | null; fin: string | null; horas_por_md: number; transversal: number; responsable_id: number | null; squads: string | null }>(
    `SELECT p.id, p.codigo, p.nombre, p.cliente, p.estado, p.inicio, p.fin, p.horas_por_md, p.transversal, p.responsable_id,
       (SELECT GROUP_CONCAT(s.nombre, '; ') FROM proyecto_squads pq JOIN squads s ON s.id = pq.squad_id WHERE pq.proyecto_id = p.id) AS squads
     FROM proyectos p ORDER BY p.codigo`,
  );

  const lineas = cargarLineas({ proyectos: 'todos', incluirInactivas: true });
  const nombreCat = new Map(all<{ id: number; nombre: string }>('SELECT id, nombre FROM catalogo').map((c) => [c.id, c.nombre]));
  const cat = (id: number | null) => (id === null ? null : (nombreCat.get(id) ?? null));

  const horas = all<{ fecha: string; persona_id: number; codigo: string; linea: string; fase_id: number | null; actividad_id: number | null; perfil_id: number | null; mh: number }>(
    `SELECT i.fecha, i.persona_id, p.codigo, l.nombre AS linea, i.fase_id, i.actividad_id, i.perfil_id, i.mh
     FROM imputaciones i JOIN lineas l ON l.id = i.linea_id JOIN proyectos p ON p.id = l.proyecto_id ORDER BY i.fecha, i.id`,
  );
  const ajustes = all<{ fecha: string; codigo: string; linea: string; tipo: string; mh: number; persona_id: number | null }>(
    `SELECT a.fecha, p.codigo, l.nombre AS linea, a.tipo, a.mh, a.persona_id
     FROM ajustes a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id ORDER BY a.fecha, a.id`,
  );
  const ausencias = all<{ fecha: string; persona_id: number; tipo: string; mh: number | null }>('SELECT fecha, persona_id, tipo, mh FROM ausencias ORDER BY fecha, persona_id');
  const avances = all<{ fecha: string; codigo: string; linea: string; pct: number; estado: string; autor_id: number | null; validador_id: number | null }>(
    `SELECT a.fecha, p.codigo, l.nombre AS linea, a.pct, a.estado, a.autor_id, a.validador_id
     FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id ORDER BY a.fecha, a.id`,
  );
  const desvios = all<{ fecha: string; codigo: string; linea: string; mh: number; tipo: string; H: number }>(
    `SELECT d.fecha, p.codigo, l.nombre AS linea, d.mh, d.tipo, p.horas_por_md AS H
     FROM desvios d JOIN lineas l ON l.id = d.linea_id JOIN proyectos p ON p.id = l.proyecto_id WHERE d.tipo <> 'descartada' ORDER BY d.fecha, d.id`,
  );

  // Capacidad: por persona y mes, desde su alta (o el primer dato) hasta este mes. Horas de su
  // jornada sin festivos, ausencias, objetivo (lo exigible) e imputado, para calcular la capacidad del equipo fuera de Tempo.
  const primerDato = [horas[0]?.fecha, ajustes[0]?.fecha, ausencias[0]?.fecha].filter(Boolean).sort()[0] ?? hoy;
  const capacidad: Celda[][] = [];
  for (const p of personas) {
    const desde = p.alta > primerDato ? p.alta : primerDato;
    if (desde > hoy) continue;
    const hasta = p.baja && p.baja < hoy ? p.baja : hoy;
    const dias = diasPersona(p.id, `${desde.slice(0, 7)}-01`, hasta);
    for (const mes of meses(desde, hasta)) {
      const delMes = dias.filter((d) => d.fecha.startsWith(mes));
      const suma = (f: (d: (typeof delMes)[number]) => number) => delMes.reduce((s, d) => s + f(d), 0);
      capacidad.push([p.usuario, mes, h(suma((d) => d.baseMh ?? 0)), h(suma((d) => d.ausenciaMh)), h(suma((d) => d.objetivoMh ?? 0)), h(suma((d) => d.imputadoMh))]);
    }
  }

  return [
    hoja('info', [
      ['formato', 'tempo-exportacion'],
      ['version', VERSION_EXPORTACION],
      ['generado', `${hoy} ${new Date().toISOString().slice(11, 16)} UTC`],
      ['desde', primerDato],
      ['hasta', hoy],
      ['dias', rangoFechas(primerDato, hoy).length],
      ['unidades', 'Horas en horas decimales; MD = horas ÷ horas_por_md del proyecto; fechas AAAA-MM-DD'],
      ['claves', 'personas.usuario y proyectos.codigo'],
    ]),
    hoja('personas', personas.map((p) => [p.usuario, p.nombre, p.oficina, p.squads, p.rol, siNo(p.imputa), p.alta, p.baja])),
    hoja('proyectos', proyectos.map((p) => [p.codigo, p.nombre, p.cliente, textoEstado(p.estado), p.inicio, p.fin, p.horas_por_md, siNo(p.transversal), p.squads, u(p.responsable_id)])),
    hoja('lineas', lineas.map((l) => [
      l.proyecto.codigo, l.nombre, l.modalidad, siNo(l.activo), md2(l.seg.plannedMd), md2(l.vigente?.estimacion_interna_md), h(l.seg.everhourMh), md2(l.seg.everhourMd),
      l.seg.avancePct, l.avance?.fecha ?? null, md2(l.desvio.desvioMd), md2(l.desvio.actualMd), md2(l.desvio.remainingMd),
    ])),
    hoja('horas', horas.map((r) => [r.fecha, u(r.persona_id), r.codigo, r.linea, cat(r.fase_id), cat(r.actividad_id), cat(r.perfil_id), h(r.mh)])),
    hoja('ajustes', ajustes.map((a) => [a.fecha, a.codigo, a.linea, a.tipo, h(a.mh), u(a.persona_id)])),
    hoja('ausencias', ausencias.map((a) => [a.fecha, u(a.persona_id), a.tipo, h(a.mh), siNo(a.mh === null)])),
    hoja('avances', avances.map((a) => [a.fecha, a.codigo, a.linea, a.pct, a.estado, u(a.autor_id), u(a.validador_id)])),
    hoja('desvios', desvios.map((d) => [d.fecha, d.codigo, d.linea, md2(mdDesdeMh(d.mh, d.H)), d.tipo])),
    hoja('capacidad', capacidad),
  ];
}

export const ficheroExportacion = (): Buffer => libroXlsx(hojasExportacion());
export const nombreExportacion = () => `tempo-exportacion-${hoyMadrid()}.xlsx`;
