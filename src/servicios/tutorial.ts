// Modo tutorial: recorrido paso a paso por las pantallas, según el tipo de usuario. Cada paso
// señala una parte de la pantalla (selector CSS) y la explica. El paso actual va en una cookie
// del navegador (como el tema): no es un dato de negocio.

import { esAdmin, esLeadCross, esManager, veEquipo } from '../auth.ts';
import { get } from '../db.ts';
import type { Usuario } from '../http.ts';

export type Paso = { ruta: string; selector: string; titulo: string; texto: string };

export function pasosTutorial(u: Usuario): Paso[] {
  const imputa = get<{ imputa: number }>('SELECT imputa FROM personas WHERE id = ?', u.id)?.imputa !== 0;
  const lead = veEquipo(u);
  const manager = esManager(u);
  const pasos: Paso[] = [];
  if (imputa) {
    pasos.push(
      { ruta: '/mis-horas', selector: '.kpis', titulo: 'Tu semana de un vistazo', texto: 'Aquí ves el objetivo de horas de la semana (según tu jornada, el calendario de tu oficina y tus ausencias), lo que llevas imputado y lo que te falta. Si tienes dedicación a varios clientes, verás también cuánto te queda de cada uno.' },
      { ruta: '/mis-horas', selector: '.tarjeta.anadir', titulo: 'Añade una fila', texto: 'Elige el proyecto (y, si quieres, fase y actividad) y pulsa «+ Añadir fila». También puedes repetir las filas de la semana anterior o usar tus combinaciones frecuentes con un clic.' },
      { ruta: '/mis-horas', selector: '#hoja', titulo: 'Escribe tus horas', texto: 'Una casilla por día: escribe 4,5 o 4:30. Cada día admite como máximo su objetivo (no hay horas extra): si te pasas, el total se pone en rojo. Festivos, fines de semana y vacaciones no admiten horas.' },
      { ruta: '/mis-horas', selector: '#guardar-horas', titulo: 'Guarda', texto: 'Pulsa «Guardar horas». Si algo no es válido no se guarda nada y te dice qué corregir. Si sales con horas sin guardar, el navegador te avisa.' },
      { ruta: '/mis-horas', selector: '.semana-nav', titulo: 'Otras semanas', texto: 'Muévete entre semanas con las flechas. Las semanas pasadas se ven en solo lectura: para corregirlas, «Editar semana», con un motivo (lo ve el Lead de tu squad).' },
    );
  }
  pasos.push(
    { ruta: '/mi-calendario', selector: '.registrar-ausencia', titulo: 'Vacaciones y ausencias', texto: 'Regístralas aquí: tipo, desde, hasta y, si es parcial, las horas. Los fines de semana y festivos se saltan solos. Ese tiempo ya no se te exige.' },
    { ruta: '/mi-calendario', selector: '.mes', titulo: 'Tu mes', texto: 'Cada día con su color: verde completo, borde rojo si faltan horas, amarillo vacaciones, violeta festivo. Pulsa un día para ir a su semana en Mis horas.' },
    { ruta: '/alertas', selector: 'a.campana', titulo: 'Avisos', texto: 'Lo que tienes pendiente (por ejemplo, días sin imputar pasado el plazo). La campana 🔔 de arriba dice cuántos avisos tienes: roja si alguno es urgente.' },
  );
  if (lead) {
    pasos.push(
      { ruta: '/avance', selector: 'form[action="/avance"]', titulo: 'Avance semanal', texto: manager
          ? 'Todos los entregables en una tabla. Pon el % de los que falten y, en los avances de los Leads, pulsa ✓ Validar o ✎ Ajustar. Si bajas un % ya guardado, se te pedirá confirmación.'
          : `Cada semana, antes del jueves a las 12:00, pon aquí el % de avance de los proyectos de los que eres responsable de avance (o, si no tienen, los de ${esLeadCross(u) ? 'tu squad' : 'tus squads'}), todos de golpe, y pulsa «Guardar avances». Si te equivocas, cámbialo mientras siga pendiente de validar.` },
      { ruta: '/equipo', selector: '.tabla-envoltura', titulo: 'Horas del equipo', texto: 'Día a día, quién tiene horas pendientes. Pulsa una celda para ver su hoja de horas o su nombre para ver su calendario.' },
      { ruta: '/proyectos', selector: '.tabla-envoltura', titulo: 'Proyectos', texto: manager
          ? 'Todos los proyectos con Planned, Actual, Remaining, % done y desvío. Elige columnas, ordena pulsando la cabecera o mueve filas a mano; crea proyectos con «Nuevo proyecto».'
          : 'Tus proyectos con Planned, lo consumido y % done. Pulsa uno para ver su ficha, con sus horas y los registros por persona.' },
    );
  }
  if (manager) {
    pasos.push({ ruta: '/squads', selector: '.rejilla', titulo: 'Squads', texto: 'Cada squad con sus miembros y sus proyectos: entra en uno para ver sus horas y gestionar quién está y qué proyectos lleva.' });
    if (esAdmin(u)) pasos.push({ ruta: '/config/personas', selector: '.tabs', titulo: 'Configuración', texto: 'Como Admin: personas (usuario, tipo de usuario, acceso, si imputa horas, dedicación por cliente, squads), catálogos, jornadas, calendarios y la exportación de datos.' });
  }
  pasos.push({ ruta: '/ayuda', selector: '.enlace-ayuda', titulo: 'La ayuda', texto: 'En cada pantalla, «? Ayuda» te lleva a su explicación, solo con lo que aplica a tu tipo de usuario. Puedes repetir este tutorial cuando quieras desde el menú.' });
  return pasos;
}
