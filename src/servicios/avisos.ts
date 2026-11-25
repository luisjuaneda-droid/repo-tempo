// Avisos dentro de la aplicación (RF24, RF37). Se calculan al consultarlos, explican su causa
// y solo incluyen lo que la persona tiene permiso para ver. Los usa la página de avisos y el
// contador del menú.

import { all, config } from '../db.ts';
import type { Usuario } from '../http.ts';
import { equipoVisible, proyectosVisibles, puede, veEquipo } from '../auth.ts';
import { html, md, pct, horas, fecha, type Raw } from '../html.ts';
import { hoyMadrid, horaMadrid, sumarDias, lunesDe, formatFecha, avanceSemanalVencido } from '../domain/fechas.ts';
import { diasPersona } from './cumplimiento.ts';
import { cargarLineas } from './proyectos.ts';
import { lineasDeAvance } from './avances.ts';
import { solicitudesPendientes } from './acceso.ts';

export type Aviso = { tono: 'mal' | 'aviso' | 'info'; tipo: string; texto: Raw | string; causa: string; enlace: string };

export function calcularAvisos(u: Usuario): Aviso[] {
  const avisos: Aviso[] = [];
  const hoy = hoyMadrid();
  const plazo = Number(config('plazo_imputacion_dias') ?? 2);
  const limite = sumarDias(hoy, -plazo);

  // Horas pendientes propias, pasado el plazo de imputación. No se avisa de días futuros,
  // festivos, vacaciones ni ausencias que cubran toda la jornada (son días exentos).
  const propios = diasPersona(u.id, sumarDias(hoy, -60), limite).filter((d) => d.estado === 'pendiente');
  for (const d of propios.slice(-10).reverse()) {
    avisos.push({
      tono: 'mal',
      tipo: 'Horas pendientes',
      texto: html`Te faltan ${horas(d.pendienteMh)} h el ${formatFecha(d.fecha)}`,
      causa: `Objetivo ${horas(d.objetivoMh)} h según tu jornada y calendario; imputadas ${horas(d.imputadoMh)} h. Plazo de imputación: ${plazo} días.`,
      enlace: `/mis-horas?semana=${lunesDe(d.fecha)}`,
    });
  }
  const sinConfig = diasPersona(u.id, sumarDias(hoy, -14), hoy).filter((d) => d.estado === 'sin_configurar');
  if (sinConfig.length) {
    avisos.push({ tono: 'aviso', tipo: 'Configuración', texto: `${sinConfig.length} días recientes sin configuración laboral`, causa: sinConfig[0].avisos.join(' · '), enlace: '/mi-calendario' });
  }

  // Avance semanal: hay que actualizar el % antes del jueves a las 12:00. A cada Lead solo le avisan
  // los que él puede poner (los suyos como responsable de avance o, sin responsable, los de su squad);
  // al Manager, todos. Es la misma cuenta que la bolita de «Avance semanal» del menú.
  if (veEquipo(u)) {
    const lunes = lunesDe(hoy);
    const vencido = avanceSemanalVencido(hoy, horaMadrid());
    const semanales = lineasDeAvance(u).filter((l) => l.proyecto.avance_semanal && (!l.avance || l.avance.fecha < lunes));
    const nombreDe = (l: (typeof semanales)[number]) => `${l.proyecto.nombre}${l.nombre !== 'General' ? ` · ${l.nombre}` : ''}`;
    // Hasta tres, uno por entregable; si son más, uno solo con el número (la lista está en «Avance semanal»).
    if (semanales.length > 3) {
      avisos.push({
        tono: vencido ? 'mal' : 'aviso',
        tipo: 'Avance semanal',
        texto: `Faltan ${semanales.length} avances de esta semana${vencido ? ': fuera de plazo' : ', antes del jueves a las 12:00'}`,
        causa: `${semanales.slice(0, 5).map(nombreDe).join(', ')}${semanales.length > 5 ? '…' : ''}`,
        enlace: '/avance',
      });
    } else {
      for (const l of semanales) {
        avisos.push({
          tono: vencido ? 'mal' : 'aviso',
          tipo: 'Avance semanal',
          texto: html`${nombreDe(l)}: ${vencido ? 'fuera de plazo, falta el % de avance de esta semana' : 'actualiza el % de avance antes del jueves a las 12:00'}`,
          causa: `Proyecto con avance semanal. Último avance: ${l.avance ? `${formatFecha(l.avance.fecha)} (${l.avance.pct} %)` : 'ninguno'}.`,
          enlace: '/avance',
        });
      }
    }
  }

  // Avances introducidos por Leads pendientes de validar: los ve cualquier Manager, primero los
  // de los squads que tiene asignados.
  if (puede(u, 'gestion')) {
    const pendientesValidar = all<{ proyecto_id: number; codigo: string; proyecto: string; linea: string; pct: number; fecha: string; autor: string; squads: string | null; mio: number }>(
      `SELECT p.id AS proyecto_id, p.codigo, p.nombre AS proyecto, l.nombre AS linea, a.pct, a.fecha, au.nombre AS autor,
         (SELECT GROUP_CONCAT(s.nombre, ', ') FROM proyecto_squads pq JOIN squads s ON s.id = pq.squad_id WHERE pq.proyecto_id = p.id) AS squads,
         EXISTS (SELECT 1 FROM proyecto_squads pq JOIN squads s ON s.id = pq.squad_id WHERE pq.proyecto_id = p.id AND s.manager_id = ?) AS mio
       FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id LEFT JOIN personas au ON au.id = a.autor_id
       WHERE a.estado = 'pendiente' ORDER BY mio DESC, a.fecha`,
      u.id,
    );
    for (const v of pendientesValidar) {
      avisos.push({
        tono: v.mio ? 'aviso' : 'info',
        tipo: 'Validar avance',
        texto: html`${v.proyecto}${v.linea !== 'General' ? ` · ${v.linea}` : ''}: ${pct(v.pct, 0)} de ${v.autor} pendiente de validar${v.mio ? ' (tu squad)' : ''}`,
        causa: `Introducido el ${formatFecha(v.fecha)}. Squad: ${v.squads ?? '—'}. Ya cuenta en los indicadores; si lo rechazas, deja de contar. Puedes decidirlo en «Avance semanal».`,
        enlace: '/avance',
      });
    }
  }

  // Avances del Lead que un Manager ajustó en las dos últimas semanas: solo para que lo vea.
  if (veEquipo(u) && !puede(u, 'gestion')) {
    const ajustados = all<{ codigo: string; proyecto: string; linea: string; multi: number; pct: number; original: number; validador: string | null; motivo: string; cuando: string }>(
      `SELECT p.codigo, p.nombre AS proyecto, l.nombre AS linea, (SELECT COUNT(*) FROM lineas l2 WHERE l2.proyecto_id = p.id) AS multi,
         a.pct, a.pct_original AS original, v.nombre AS validador, a.motivo_validacion AS motivo, a.validado_ts AS cuando
       FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id LEFT JOIN personas v ON v.id = a.validador_id
       WHERE a.autor_id = ? AND a.estado = 'validado' AND a.pct_original IS NOT NULL AND a.validado_ts >= datetime('now', '-14 days')
       ORDER BY a.validado_ts DESC`,
      u.id,
    );
    for (const x of ajustados) {
      avisos.push({
        tono: 'info',
        tipo: 'Avance ajustado',
        texto: `Tu ${x.original} % en ${x.proyecto}${x.multi > 1 ? ` · ${x.linea}` : ''} se ajustó a ${x.pct} %${x.validador ? ` (${x.validador})` : ''}`,
        causa: `${x.motivo ? `Comentario: ${x.motivo}. ` : ''}Ya está validado: no tienes que hacer nada.`,
        enlace: '/avance',
      });
    }
  }

  // Avances del Lead rechazados (y sin uno nuevo después): hay que volver a introducirlos.
  if (veEquipo(u) && !puede(u, 'gestion')) {
    const rechazados = all<{ proyecto_id: number; codigo: string; proyecto: string; linea: string; pct: number; motivo: string; validador: string | null }>(
      `SELECT p.id AS proyecto_id, p.codigo, p.nombre AS proyecto, l.nombre AS linea, a.pct, a.motivo_validacion AS motivo, v.nombre AS validador
       FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id LEFT JOIN personas v ON v.id = a.validador_id
       WHERE a.estado = 'rechazado' AND a.autor_id = ?
         AND NOT EXISTS (SELECT 1 FROM avances b WHERE b.linea_id = a.linea_id AND (b.fecha > a.fecha OR (b.fecha = a.fecha AND b.id > a.id)))`,
      u.id,
    );
    for (const r of rechazados) {
      avisos.push({
        tono: 'mal',
        tipo: 'Avance rechazado',
        texto: `${r.proyecto}${r.linea !== 'General' ? ` · ${r.linea}` : ''}: tu ${r.pct} % fue rechazado; vuelve a introducirlo`,
        causa: `Rechazado por ${r.validador ?? 'un Manager'}${r.motivo ? `: ${r.motivo}` : ''}.`,
        enlace: `/proyectos/${r.proyecto_id}?tab=avance`,
      });
    }
  }

  if (puede(u, 'gestion')) {
    const diasAvance = Number(config('alerta_avance_dias') ?? 30);
    const lineas = cargarLineas({ proyectos: proyectosVisibles(u) }).filter((l) => !l.proyecto.transversal && l.proyecto.estado === 'en_curso');
    for (const l of lineas) {
      const nombre = `${l.proyecto.nombre}${lineas.filter((x) => x.proyecto_id === l.proyecto_id).length > 1 ? ` · ${l.nombre}` : ''}`;
      const enlace = `/proyectos/${l.proyecto_id}`;
      // Avisos de consumo de la línea (los mismos que salen en la lista de proyectos). La falta de
      // avance va aparte, con su plazo.
      for (const a of l.seg.avisos.filter((a) => a !== 'Falta el % de avance')) {
        avisos.push({
          tono: a.startsWith('Consumido por encima') ? 'mal' : 'aviso',
          tipo: 'Consumo',
          texto: `${nombre}: ${a}`,
          causa: `Planned ${md(l.seg.plannedMd)} MD · Consumido ${md(l.seg.everhourMd)} MD${l.seg.avancePct !== null ? ` · ${pct(l.seg.avancePct, 0)} done` : ''}.`,
          enlace,
        });
      }
      if (l.modalidad === 'entregable' && (!l.avance || l.avance.fecha < sumarDias(hoy, -diasAvance))) {
        avisos.push({
          tono: 'info',
          tipo: 'Avance desactualizado',
          texto: html`${nombre}: ${l.avance ? html`último avance del ${fecha(l.avance.fecha)}` : 'sin avance registrado'}`,
          causa: `Se pide actualizar el avance real al menos cada ${diasAvance} días.`,
          enlace: `${enlace}?tab=avance`,
        });
      }
    }
  }

  const equipo = veEquipo(u) ? equipoVisible(u) : [];
  if (equipo.length) {
    const conPendientes = all<{ id: number; nombre: string }>(`SELECT id, nombre FROM personas WHERE id IN (${equipo.map(() => '?').join(',')})`, ...equipo)
      .map((p) => ({ p, n: diasPersona(p.id, sumarDias(hoy, -14), limite).filter((d) => d.estado === 'pendiente').length }))
      .filter((x) => x.n > 0);
    if (conPendientes.length) {
      avisos.push({
        tono: 'aviso',
        tipo: 'Equipo',
        texto: `${conPendientes.length} personas de tu equipo tienen días pendientes en las dos últimas semanas`,
        causa: conPendientes.slice(0, 6).map((x) => `${x.p.nombre} (${x.n})`).join(', ') + (conPendientes.length > 6 ? '…' : ''),
        enlace: `/equipo?periodo=personalizado&desde=${sumarDias(hoy, -14)}&hasta=${sumarDias(hoy, -1)}&pendientes=1`,
      });
    }
  }

  // Correcciones de semanas pasadas hechas por personas del equipo (últimos 14 días).
  if (equipo.length) {
    const correcciones = all<{ ts: string; nombre: string; persona_id: number; despues: string; motivo: string }>(
      `SELECT a.ts, p.nombre, p.id AS persona_id, a.despues, a.motivo FROM auditoria a JOIN personas p ON p.id = a.autor_id
       WHERE a.accion = 'correccion_semana_pasada' AND a.ts >= ? AND a.autor_id IN (${equipo.map(() => '?').join(',')}) ORDER BY a.id DESC`,
      sumarDias(hoy, -14),
      ...equipo,
    );
    for (const c of correcciones) {
      const { semana, cambios } = JSON.parse(c.despues) as { semana: string; cambios: number };
      avisos.push({
        tono: 'info',
        tipo: 'Corrección de horas',
        texto: `${c.nombre} corrigió la semana del ${formatFecha(semana)} (${cambios} ${cambios === 1 ? 'cambio' : 'cambios'})`,
        causa: `El ${c.ts.slice(0, 16)} · Motivo: ${c.motivo || '—'}`,
        enlace: `/mis-horas?persona=${c.persona_id}&semana=${semana}`,
      });
    }
  }

  // Contraseñas olvidadas: los Admins generan el enlace desde la ficha de la persona.
  if (puede(u, 'admin')) {
    for (const x of solicitudesPendientes()) {
      avisos.push({
        tono: 'aviso',
        tipo: 'Contraseña',
        texto: `${x.nombre} ha pedido una contraseña nueva`,
        causa: `Desde «¿Has olvidado tu contraseña?» el ${x.creado.slice(0, 16)} (UTC). Genera su enlace y pásaselo por Teams.`,
        enlace: `/config/personas/${x.persona_id}#acceso`,
      });
    }
  }

  return avisos;
}

// Número de avisos y el tono del más grave (para la bolita del menú).
export function resumenAvisos(u: Usuario): { n: number; grave: boolean } {
  const avisos = calcularAvisos(u);
  return { n: avisos.length, grave: avisos.some((a) => a.tono === 'mal') };
}
