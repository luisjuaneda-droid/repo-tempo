// Ayuda de Tempo según el tipo de usuario de quien la consulta.
// REGLA: cualquier cambio de funcionalidad, permisos, cálculos o pantallas debe reflejarse aquí
// en el mismo cambio (ver CLAUDE.md).

import { get as ruta, htmlResp, type Usuario } from '../http.ts';
import { esAdmin, esLeadCross, esManager, veEquipo, NOMBRE_ROL } from '../auth.ts';
import { html, type Raw } from '../html.ts';
import { pagina } from '../vistas/layout.ts';
import { config, get } from '../db.ts';
import { LONGITUD_MINIMA } from '../servicios/acceso.ts';

// todos: Equipo, Lead y Manager · equipo: Lead y Manager · manager: solo Manager · admin: Managers con Administración.
type Para = 'todos' | 'equipo' | 'manager' | 'admin';

// Lo que necesita saber cada texto de quien lo lee: solo se muestra lo que aplica a su tipo de usuario.
type Vista = { u: Usuario; lead: boolean; manager: boolean; admin: boolean; cross: boolean; imputa: boolean };
type Seccion = { id: string; titulo: string; para: Para; cuerpo: (v: Vista) => Raw };
const si = (cond: boolean, x: Raw | string) => (cond ? x : '');

function aplica(u: Usuario, para: Para): boolean {
  return para === 'todos' || (para === 'equipo' ? veEquipo(u) : para === 'admin' ? esAdmin(u) : esManager(u));
}

const par = (n: string | undefined, def: number) => Number(n ?? def).toLocaleString('es-ES');

const SECCIONES: Seccion[] = [
  {
    id: 'inicio',
    titulo: 'Cómo está organizada la aplicación',
    para: 'todos',
    cuerpo: (v) => html`
      <p>Tempo sirve para registrar horas, vacaciones y ausencias${v.lead ? ', y para seguir las horas y el avance de los proyectos' : ''}. Todo lo que necesitas está en el menú de la izquierda:</p>
      <ul>
        ${si(v.imputa, html`<li><strong>Mis horas</strong>: tu hoja semanal de horas.</li>`)}
        <li><strong>Mi calendario</strong>: tus vacaciones y ausencias, y cómo va cada día del mes.</li>
        ${si(v.lead, html`<li><strong>Equipo</strong>, <strong>Proyectos</strong> y <strong>Avance semanal</strong>: las horas de ${v.manager || v.cross ? 'todas las personas' : 'tu squad'}, ${v.manager || v.cross ? 'todos los proyectos' : 'tus proyectos'} y el % de avance de cada semana.</li>`)}
        ${si(v.manager, html`<li><strong>Squads</strong>: los equipos, sus miembros y sus proyectos.</li>`)}
        ${si(v.admin, html`<li><strong>Configuración</strong>: personas y sus accesos, catálogos, jornadas, calendarios, parámetros y la exportación de datos.</li>`)}
      </ul>
      <p>Tempo no guarda importes, tarifas, costes ni la empresa de cada persona: solo lo necesario para registrar horas.</p>
      <p>¿Es tu primera vez? Pulsa <strong>«Tutorial»</strong> en el menú: te lleva paso a paso por lo que vas a usar.</p>
      <p>Con «« Plegar» recoges el menú para que el contenido ocupe todo el ancho, y con «»» lo vuelves a desplegar; la aplicación lo recuerda para ti. En el móvil, el menú aparece como una barra bajo la cabecera. El selector ☀ / ☾ / Auto cambia entre tema claro, oscuro o el del sistema.</p>
      <h4>Tu tipo de usuario: ${NOMBRE_ROL[v.u.rol]}${v.cross ? ' cross' : ''}${v.admin ? ' · Admin' : ''}</h4>
      <p>${v.manager
        ? html`Ves todos los proyectos y gestionas proyectos, squads, el avance y su validación y el desvío.${v.admin ? html` Como <strong>Admin</strong>, además das de alta a las personas y gestionas sus accesos (contraseñas), quién es Admin, catálogos, jornadas, calendarios, la configuración general y la exportación.` : ' Las personas y sus accesos, los catálogos, calendarios y la configuración los gestiona un Admin.'}`
        : v.lead
          ? html`Además de tus horas, ves las horas de las personas de ${v.cross ? 'todos los squads' : 'tu squad'} y ${v.cross ? 'todos los proyectos' : 'tus proyectos'} con el detalle por persona, y actualizas cada semana el % de avance de los proyectos que lo piden y de los que eres <strong>responsable de avance</strong> (o, si un proyecto no tiene responsable, los de tu squad)${v.cross ? '; aunque veas todos los proyectos, el avance solo lo pones en esos' : ''}.`
          : 'Imputas tus horas y registras tus vacaciones y ausencias. Tus avisos están en la campana de arriba.'}</p>`,
  },
  {
    id: 'acceso',
    titulo: 'Entrar y tu contraseña',
    para: 'todos',
    cuerpo: (v) => html`
      <ul>
        <li><strong>Entrar</strong>: al abrir la dirección de Tempo, si aún no has entrado, ves la pantalla de acceso. Entras con tu <strong>usuario</strong> (del tipo <code>nombre.apellido</code>, en minúsculas y sin tildes) y tu contraseña. Tras 5 intentos fallidos seguidos, el usuario queda bloqueado 15 minutos. Tras 20 intentos fallidos desde la misma conexión, esa conexión queda bloqueada 15 minutos.</li>
        <li><strong>El alta</strong>: nadie se da de alta solo. Un Admin te da de alta y te pasa por Teams un enlace para crear tu contraseña, de al menos ${LONGITUD_MINIMA} caracteres y que no contenga tu usuario ni tu nombre. El enlace sirve una sola vez y caduca en 72 horas.</li>
        <li><strong>¿Has olvidado tu contraseña?</strong>: pulsa ese enlace en la pantalla de entrada y escribe tu usuario. A los Admins les llega un aviso y te pasan un enlace nuevo. La aplicación no envía correos.</li>
        <li><strong>Cambiarla</strong>: en «Contraseña», arriba a la derecha, con tu contraseña actual. «Salir» cierra tu sesión.</li>
        <li><strong>Tu sesión</strong> dura 30 días en ese navegador; después vuelve a pedirte la contraseña. Al cambiar tu contraseña se cierran tus sesiones en otros navegadores.</li>
        <li>Si alguna vez ves <strong>«No se puede leer la base de datos»</strong> o «No se ha podido guardar», espera unos segundos y vuelve a intentarlo: no se ha guardado nada a medias.</li>
        ${si(v.admin, html`<li><strong>Como Admin</strong>: en Configuración › Personas, la ficha de cada persona tiene la tarjeta «Acceso» para generar su enlace (para el alta o para resetear la contraseña). Pásaselo solo a esa persona, por un canal en el que sepas que es ella: quien tenga el enlace puede poner la contraseña. Al usarlo se cierran sus sesiones abiertas. Para quitarle el acceso a alguien, pon su fecha de baja.</li>`)}
      </ul>`,
  },
  {
    id: 'mis-horas',
    titulo: 'Mis horas',
    para: 'todos',
    cuerpo: (v) => html`
      <p>Hoja semanal: una fila por cada combinación de proyecto, fase y actividad, y una casilla por día. Escribe horas decimales (<code>4,5</code>) u horas y minutos (<code>4:30</code>, <code>4h30m</code>). La nota de cada fila es opcional.</p>
      <h4>Cuántas horas puedes imputar</h4>
      <ul>
        <li>Cada día tiene un <strong>objetivo</strong> según tu jornada (la plantilla que te asigna el Admin, p. ej. una intensiva en verano), el calendario de tu oficina y tus ausencias.</li>
        <li><strong>Nunca se puede imputar más que el objetivo del día</strong>: no hay horas extra. Fines de semana, festivos y días de vacaciones no admiten horas.</li>
        <li>Si te pasas, el total del día se pone en rojo y no se puede guardar. Si algo no es válido, no se guarda nada de la semana.</li>
        <li>Al guardar, si la semana no está completa, te dice cuántas horas te faltan.</li>
        <li><strong>Dedicación por cliente</strong>: cada persona puede tener una dedicación a cada cliente, en % (p. ej. 50 % a un cliente y 50 % a otro) o en horas fijas por semana; las horas fijas se descuentan primero y los % se reparten el resto. Cada semana solo puedes imputar en proyectos de un cliente hasta lo que te corresponde; dentro de la semana repartes como quieras. Arriba ves, por cliente, lo imputado, el máximo y lo que te queda. Si te pasas, no se guarda nada. El trabajo transversal interno no cuenta para ningún cliente.</li>
        ${si(!v.imputa, html`<li><strong>No imputas horas</strong>: no tienes horas exigibles ni avisos de horas pendientes.</li>`)}
        ${si(v.manager, html`<li><strong>Quien no imputa horas</strong> (p. ej. los SM o Managers sin proyecto, marcado en su ficha) no tiene horas exigibles ni avisos de horas pendientes, y no puede imputar.</li>`)}
      </ul>
      <h4>Vacaciones y ausencias</h4>
      <p>También se registran aquí, como una fila más: salen solas si la semana tiene alguna, y si no, elige «Vacaciones (ausencia)», «Ausencia legal (ausencia)» o «Ausencia justificada (ausencia)» en el selector de proyecto y pulsa «+ Añadir fila». Escribe las horas de cada día: la jornada entera es un día completo, menos es parcial, y vacío la quita. No son horas trabajadas ni consumen presupuesto: reducen las horas exigibles del día. Las horas trabajadas más la ausencia no pueden pasar de la jornada del día. Es lo mismo que registrarlas en Mi calendario.</p>
      <h4>Añadir filas</h4>
      <p>En la barra de encima de la hoja eliges proyecto, fase y actividad y pulsas «+ Añadir fila». También puedes repetir las filas de la semana anterior o añadir con un clic tus combinaciones frecuentes. Al añadir una fila la página se recarga: si has escrito horas sin guardar, el navegador te avisará. También te avisa si sales de Mis horas con horas escritas o filas añadidas sin guardar.</p>
      <p>Aparecen los proyectos en los que puedes imputar: los que tienes asignados, los de tus squads (puedes estar en varios) y el trabajo transversal (reuniones cross, gestión interna y formación). Los proyectos cerrados no admiten horas.</p>
      <p>El <strong>perfil</strong> no se elige: es el de tu ficha y se guarda en cada registro.</p>
      <h4>Semanas pasadas</h4>
      <p>Se ven en solo lectura. Para corregirlas, pulsa «Editar semana» después de marcar que avisarás al Lead de tu squad de los cambios. El motivo es obligatorio, queda en el historial y los Leads de tu squad lo ven en sus avisos.</p>
      <p class="muted">Consejo: con las flechas ↑ ↓ te mueves entre filas del mismo día.</p>`,
  },
  {
    id: 'mi-calendario',
    titulo: 'Mi calendario: vacaciones y ausencias',
    para: 'todos',
    cuerpo: () => html`
      <p>Arriba está el formulario para <strong>registrar vacaciones o una ausencia</strong>. Debajo ves las horas que te faltan este mes, y por separado las horas (y días) de vacaciones y de ausencias que has registrado en él.</p>
      <p>Vista del mes, con el nombre del mes en grande y flechas para ir al anterior o al siguiente. Cada día muestra las horas imputadas sobre su objetivo y se colorea según su tipo, como explica la leyenda de encima: imputado completo (verde), faltan horas (borde rojo), vacaciones (amarillo), ausencia legal (azul grisáceo), ausencia justificada (rosa), festivo (violeta, con su nombre), fin de semana (gris rayado), días por venir y días sin configurar (ámbar: falta tu jornada, tu oficina o el calendario del año). Hoy se marca con un contorno. Pulsa un día para ir a su semana en Mis horas.</p>
      <h4>Tipos de ausencia</h4>
      <ul>
        <li>Hay tres: <strong>vacaciones</strong>, <strong>ausencia legal</strong> (un permiso, p. ej. una gestión o una mudanza) y <strong>ausencia justificada</strong> (cualquier otra, p. ej. una baja). Los tres funcionan igual: reducen las horas exigibles y no son horas trabajadas.</li>
        <li><strong>Tempo no guarda el motivo</strong> de ninguna ausencia ni notas: solo el tipo, las fechas y las horas. No hace falta ningún dato médico.</li>
        <li>Se registran directamente, sin aprobación (ya se aprueban fuera). Indica tipo y fechas; para una ausencia parcial, las horas.</li>
        <li><strong>Fechas</strong>: pulsa el campo y, en el calendario que se abre, el primer día y luego el último; el tramo queda marcado y el campo dice cuántos días laborables son. Los fines de semana y festivos (subrayados) del intervalo se omiten. Para un solo día, pulsa dos veces el mismo.</li>
        <li>No se pueden registrar en un día que ya tiene horas que superarían su nuevo objetivo: quita antes esas horas.</li>
        <li>Al final de la página está la lista de las del mes; «Quitar» borra una.</li>
      </ul>
      <p>Los meses no se cierran: las semanas pasadas se corrigen desde Mis horas con «Editar semana», con motivo y aviso al Lead.</p>`,
  },
  {
    id: 'avisos',
    titulo: 'Avisos',
    para: 'todos',
    cuerpo: (v) => html`
      <p>Se calculan al abrir la página, explican su causa y solo muestran lo que puedes ver. Se abren con la <strong>campana 🔔</strong> de arriba, que muestra una bolita con cuántos avisos tienes: roja si alguno es urgente (por ejemplo, horas pendientes fuera de plazo) y amarilla si no. Cuando hay muchos del mismo tipo (por ejemplo, avances que faltan esta semana), salen en uno solo con el número y un enlace a la lista.</p>
      <ul>
        ${si(v.imputa, html`<li>Días con horas pendientes una vez pasado el plazo de imputación (${par(config('plazo_imputacion_dias'), 2)} días).</li>`)}
        <li>Días sin configuración laboral (falta tu jornada, tu oficina o el calendario del año).</li>
        ${si(v.lead, html`<li>Proyectos con avance semanal ${v.manager ? '' : 'de los que puedes poner el % '}a los que les falta el de esta semana (en ámbar antes del jueves a las 12:00, en rojo después); personas de ${v.manager ? 'los squads' : 'tu squad'} con días pendientes; y correcciones de semanas pasadas.</li>`)}
        ${si(v.lead && !v.manager, html`<li>Durante dos semanas y solo como información, tus avances que un Manager ha ajustado (con el % que pusiste, el nuevo y el comentario). No tienes que hacer nada.</li>`)}
        ${si(v.manager, html`<li>Avances de Leads pendientes de validar (primero los de sus squads); proyectos en curso que han consumido por encima de los MD contratados, bolsas por encima del ${par(config('alerta_consumo_pct'), 80)} % y entregables que consumen más de lo que justifica su % done (más del ${par(config('alerta_desvio_pct'), 10)} % de su Planned); y avance sin actualizar en más de ${par(config('alerta_avance_dias'), 30)} días.</li>`)}
        ${si(v.admin, html`<li>Personas que han pedido una contraseña nueva.</li>`)}
      </ul>
      ${si(v.admin, html`<p class="muted">Los umbrales se cambian en Configuración › General.</p>`)}`,
  },
  {
    id: 'equipo',
    titulo: 'Equipo: horas del squad',
    para: 'equipo',
    cuerpo: (v) => html`
      <p>Ves día a día a ${v.manager || v.cross ? 'todas las personas' : 'las personas de tus squads'}. Elige el periodo con las pestañas (esta semana, semana anterior, este mes, mes anterior, últimas 4 semanas o personalizado) y filtra por oficina o solo incidencias.</p>
      <ul>
        <li>Colores: verde completo, rojo pendiente, ámbar sin configurar. «A» es ausencia o vacaciones y «F» festivo. Hoy y los días futuros se muestran sin color y no cuentan como pendientes.</li>
        <li>Pulsa una celda para ver la hoja de horas de esa persona en solo lectura, y su nombre para ver su calendario.</li>
        <li>Se exporta a CSV con el detalle por día.</li>
      </ul>`,
  },
  {
    id: 'proyectos',
    titulo: 'Proyectos: la cartera',
    para: 'equipo',
    cuerpo: (v) => html`
      <p>Lista de los proyectos que puedes ver, con el lenguaje de seguimiento de toda la app: <strong>Planned</strong> (MD contratados), ${v.manager ? html`<strong>Actual</strong>, <strong>Remaining</strong>, <strong>% done</strong> y el <strong>desvío</strong>` : html`<strong>Consumido</strong> (horas imputadas y ajustes), <strong>% consumido</strong> y <strong>% done</strong>`}. Los proyectos con varias líneas (por ejemplo, Web y App) indican cuántas tienen y salen plegados: se despliegan con ▸. Debajo del nombre salen los avisos de consumo del proyecto.</p>
      <ul>
        <li>Ves ${v.manager || v.cross ? 'todos los proyectos' : 'tus proyectos: los asignados, los de tus squads y el trabajo transversal'}.</li>
        <li><strong>Filtros</strong>: a la vista, buscar (nombre, código o cliente), estado (por defecto, los activos: sin cerrados ni cancelados) y squad. El resto (modalidad, cliente, responsable y fechas) está en «Más filtros».</li>
        <li><strong>Columnas</strong>: elige qué columnas ver y en qué orden: arrástralas en la lista o usa ↑ ↓. El nombre del proyecto se ve siempre, a la izquierda. Puedes añadir responsable, modalidad${v.manager ? ', consumido, % consumido y ETC' : ''}, y las mismas cifras <strong>en horas</strong> además de en MD (Planned h, Consumido h${v.manager ? ', Actual h, Remaining h, ETC h y Desvío h' : ''}; horas = MD × H del proyecto). Se guarda para ti y «Restablecer» vuelve a las de por defecto.</li>
        <li><strong>Desplegar</strong>: con ▸ junto al nombre ves las líneas del proyecto (si tiene varias) y su desglose por fase y perfil (p. ej. «UAT · FE»): estimado y consumido en MD y en horas, lo que queda y la diferencia (consumido − estimado; en rojo si se ha pasado). «Desplegar todos» y «Plegar todos» lo hacen con toda la lista.</li>
        <li><strong>Ordenar</strong>: pulsa la cabecera de una columna para ordenar por ella; otra vez, al revés (▲ ▼). Con «Manual» puedes mover cada proyecto arrastrándolo o con ↑ ↓. «Por nombre» vuelve al orden alfabético. El orden que elijas se recuerda para ti.</li>
        <li>Exportar CSV descarga lo que estás viendo, con los filtros y la unidad.</li>
        ${si(v.manager, html`<li>Crea proyectos con «Nuevo proyecto». Arriba ves los totales: Planned, Actual y Remaining.</li>`)}
      </ul>`,
  },
  {
    id: 'calculos',
    titulo: 'Cómo se calculan los indicadores',
    para: 'equipo',
    cuerpo: (v) => html`
      <ul>
        <li><strong>MD</strong> (jornada de proyecto) = horas ÷ H, donde H son las horas por MD del proyecto (${par(config('horas_por_md'), 8.4)} por defecto). No tiene que ver con tu jornada diaria.</li>
        <li><strong>Planned</strong> = MD contratados de la versión vigente del presupuesto.</li>
        <li><strong>Consumido</strong> = horas imputadas + ajustes de trabajo ya realizado, en MD. <strong>% consumido</strong> = Consumido ÷ Planned (en una bolsa es su avance y puede pasar del 100 %).</li>
        <li><strong>% done</strong> (solo entregables) = el avance real que indica el Lead o el Manager.</li>
        ${si(v.manager, html`<li><strong>Actual</strong> = Consumido + desvío; <strong>Remaining</strong> = Planned − Actual; <strong>ETC</strong> = Planned × (1 − % done validado). Ver «Desvío: Actual, ETC y Remaining».</li>`)}
        <li><strong>Avisos</strong>: consumido por encima de los MD contratados, bolsa casi agotada y entregable que consume más de lo que justifica su % done (Consumido − Planned × % done).</li>
        <li>Los porcentajes de la cartera se calculan con los totales, no como media de porcentajes.</li>
      </ul>`,
  },
  {
    id: 'ficha-proyecto',
    titulo: 'La ficha de un proyecto',
    para: 'equipo',
    cuerpo: (v) => html`
      <ul>
        <li><strong>Resumen</strong>: datos del proyecto (con su código) y el seguimiento de cada línea: Planned, Consumido y % consumido, % done${v.manager ? ', desvío, Actual, ETC y Remaining' : ''}, con sus avisos.</li>
        <li><strong>Presupuesto</strong>: versiones del presupuesto de esfuerzo en MD. La inicial; una <em>ampliación comercial</em> cambia los MD contratados; una <em>reestimación técnica</em> cambia la estimación interna sin tocarlos. Incluye la estimación por fase y perfil.</li>
        <li><strong>Horas</strong>: horas imputadas, ajustes y consumido de cada línea, y el consumo por fase y perfil frente a la estimación, en MD y en horas. En secciones que se despliegan: por actividad y por mes, los registros (cada imputación con su persona, con filtros y exportación a CSV)${v.manager ? ', por persona, y los ajustes, traslados y repartos' : ''}. Las horas sin fase ni perfil aparecen como no clasificadas.</li>
        <li><strong>Avance</strong>: el % done de cada entregable, su historial con el estado de validación${v.manager ? ' y el desvío (añadir uno manual e historial)' : ''}.</li>
        ${si(v.manager, html`<li>Al final de la ficha, los enlaces a <strong>Equipo</strong> (asignaciones) e <strong>Historial</strong> de cambios.</li>`)}
      </ul>
      <p>Ves el detalle por persona en «Horas › Registros». La etiqueta «Avance semanal» indica que el proyecto pide el % de avance cada semana.</p>`,
  },
  {
    id: 'avance-semanal',
    titulo: 'Avance semanal',
    para: 'equipo',
    cuerpo: (v) => html`
      <p>Los proyectos marcados con «Avance semanal» piden el <strong>% de avance real de sus entregables cada semana, antes del jueves a las 12:00</strong> (hora de Madrid).</p>
      <ul>
        <li><strong>Dónde</strong>: en «Avance semanal» del menú (también llegas con la campana de avisos). Una tabla con ${v.manager ? 'todos los entregables en curso' : 'los entregables en curso de los proyectos de los que eres responsable de avance (y, en los que no tienen responsable, los de tus squads)'}${v.cross ? '; aunque veas todos los proyectos, el avance solo lo pones en esos' : ''}, con los que faltan esta semana arriba. Escribe el nuevo % en los que quieras, con una nota opcional, y pulsa «Guardar avances» una sola vez. Solo se guardan las filas con un % nuevo. También se puede hacer desde la pestaña «Avance» de cada proyecto.</li>
        <li><strong>Si te equivocas</strong>: ${v.manager
          ? 'tu avance de esta semana aparece ya escrito en la tabla; cámbialo y guarda, y se corrige ese mismo avance en lugar de añadir otro.'
          : 'mientras tu avance de esta semana siga pendiente de validar, aparece ya escrito en la tabla; cámbialo y guarda, y se corrige ese mismo avance en lugar de añadir otro. Si un Manager ya lo ha validado, el cambio se registra como un avance nuevo, pendiente de validar.'}</li>
        ${si(v.manager, html`<li><strong>Validar</strong>: en la misma tabla ves todos los entregables, con los que faltan y los pendientes de validar arriba. Puedes añadir el avance de los que el Lead no ha puesto (queda validado) y decidir los pendientes de los Leads sin entrar en cada proyecto: <strong>✓ Validar</strong> lo valida al momento y <strong>✎ Ajustar</strong> pide el % correcto y un comentario opcional: queda validado con ese %, se guarda el original y el Lead recibe un aviso informativo. Si hay varios pendientes, «✓ Validar todos los pendientes» los valida tal cual.</li>`)}
        <li><strong>Bajar un avance</strong>: si pones un % menor que el último guardado de ese proyecto (desde aquí, desde la ficha del proyecto o al ajustar), se avisa de que estás reduciendo el avance, de cuánto a cuánto, y se pide confirmar antes de guardar.</li>
        <li><strong>Responsable de avance</strong>: cada proyecto tiene una persona que pone su % (normalmente el PO de su squad); solo a ella le llega el aviso. Se ve en la ficha del proyecto${v.manager ? ' y se cambia en «Editar ficha y líneas»' : ''}. Si un proyecto no tiene responsable, lo puede poner cualquier Lead de sus squads. Los Managers pueden ponerlo siempre.</li>
        <li>Debajo están tus avances de las últimas semanas, con su estado.</li>
        <li>Mientras falte el de la semana, junto a «Avance semanal» en el menú aparece una bolita con cuántos faltan (roja pasado el plazo) y sale en Avisos: en ámbar hasta el jueves a las 12:00 y en rojo, «fuera de plazo», después.</li>
        ${v.manager
          ? html`<li>El % que introduce un Lead queda «pendiente de validar», aunque cuenta en los indicadores desde ese momento; el tuyo queda validado directamente. Lo valida el Manager asignado al squad del proyecto (o cualquier otro Manager), aquí o desde el proyecto.</li>`
          : html`<li><strong>Validación</strong>: tu % queda «pendiente de validar», aunque cuenta en los indicadores desde ese momento. Un Manager lo valida o lo ajusta; si lo ajusta, lo verás en Avisos y en tu lista de avances, sin tener que hacer nada.</li>
            <li>Los presupuestos, ajustes y desvíos los cambia el Manager.</li>`}
      </ul>`,
  },
  {
    id: 'squads',
    titulo: 'Squads',
    para: 'manager',
    cuerpo: () => html`
      <p>Un squad es un equipo con sus proyectos. Una persona puede estar en varios squads a la vez y un proyecto puede estar vinculado a varios squads: los miembros de todos ellos lo ven e imputan en él. Solo los ven los Managers. La página del squad muestra, para el periodo que elijas:</p>
      <ul>
        <li>horas y MD de sus miembros, y qué parte cae en proyectos del squad;</li>
        <li>sus proyectos con Planned, Consumido, % consumido y % done, y el desvío, Actual y Remaining;</li>
        <li>en qué proyectos imputan sus miembros, marcando los de fuera del squad;</li>
        <li>sus miembros, con los otros squads en los que está cada uno («También en») y sus horas; los antiguos miembros, plegados al final.</li>
      </ul>
      <p>Cada squad tiene un <strong>Manager asignado</strong>, que valida los avances que introducen sus Leads.</p>
      <p><strong>Gestión</strong>, en la misma página del squad:</p>
      <ul>
        <li><strong>Añadir personas</strong>: despliega la lista, busca por nombre, marca varias y elige la fecha de entrada. Añadirla no la saca de otros squads.</li>
        <li><strong>Sacar personas</strong>: marca las casillas de la tabla de miembros, elige la fecha de salida (su último día en el squad) y pulsa «Sacar a los marcados». Su historial se conserva. Si sale el mismo día en que entró, se entiende que se añadió por error y se borra.</li>
        <li><strong>Vincular y desvincular proyectos</strong>: igual, con casillas. Al desvincular, los miembros dejan de verlo salvo que lo tengan asignado o por otro squad.</li>
        <li>Un squad cross no tiene proyectos vinculados: sus Leads ven todos.</li>
      </ul>`,
  },
  {
    id: 'desvio',
    titulo: 'Desvío: Actual, ETC y Remaining',
    para: 'manager',
    cuerpo: () => html`
      <p>Es lo que se presenta al cliente en el avance de los proyectos, y solo lo ven los Managers: en el resumen de la ficha del proyecto, en su pestaña «Avance» y en las columnas Desvío, Actual y Remaining de la cartera y de los squads.</p>
      <ul>
        <li><strong>Consumido</strong>: MD de las horas imputadas, más los ajustes de trabajo realizado.</li>
        <li><strong>Desvío</strong>: MD que el Manager suma o resta, con signo. Negativo = se ha trabajado más de lo que justifica el avance; positivo = menos, o margen que el Manager deja a propósito.</li>
        <li><strong>Actual MD</strong> = Consumido + desvío.</li>
        <li><strong>ETC</strong> (solo entregables) = Planned × (1 − % done validado). Se calcula solo, con el último avance validado por un Manager.</li>
        <li><strong>Remaining</strong> = Planned − Actual MD. Es lo que el equipo ve que queda.</li>
      </ul>
      <p>Cuando hay un avance validado de un entregable y el Remaining no cuadra con el ETC, la pestaña «Avance» del proyecto muestra la <strong>propuesta de desvío</strong>: la que los iguala. Por ejemplo, un entregable de 100 MD al 30 % con 40 MD consumidos: ETC 70, Remaining 60, se proponen −10 MD. Puedes <strong>aplicarla</strong> (con la cifra que quieras) o <strong>descartarla</strong>; una vez decidida no se vuelve a proponer hasta el siguiente avance validado. La tolerancia (Configuración › General) es la diferencia por debajo de la cual no se propone nada.</p>
      <p>Además, el <strong>desvío manual</strong>, en cualquier proyecto (también en bolsas), con motivo: por ejemplo, un desvío positivo en un proyecto que va holgado para compensar el negativo de otro.</p>
      <p>El desvío no cambia el consumido ni el % consumido. Todo queda en el historial del proyecto.</p>`,
  },
  {
    id: 'gestion-proyecto',
    titulo: 'Gestionar proyectos',
    para: 'manager',
    cuerpo: () => html`
      <ul>
        <li><strong>Nuevo proyecto y Editar ficha y líneas</strong>: nombre, cliente (de la lista cerrada de Configuración › Catálogos), responsable (solo un Manager), <strong>responsable del avance</strong> (quien pone el % cada semana, normalmente el PO; vacío = los Leads de sus squads), estado, squads, avance semanal, H por MD y líneas de trabajo con su modalidad (un proyecto puede dividirse en líneas, p. ej. iOS y Android, cada una con su presupuesto y avance; al crearlo se crea la primera, «General» por defecto). El <strong>código</strong> (PRJ-…) lo pone Tempo al crear el proyecto y no cambia: es la clave para cruzar la exportación. Al crearlo también puedes poner la <strong>estimación inicial</strong> (opcional): MD contratados, estimación interna y la tabla de MD por fase y perfil. Los estados son Planificación, Listo, En curso, En pausa, Cerrado o Cancelado. Cerrar, cancelar o reabrir pide motivo; un proyecto cerrado no admite horas. Cambiar H en un proyecto con horas también pide motivo.</li>
        <li><strong>Presupuesto</strong>: nuevas versiones (ampliación o reestimación), cada una con su estimación por fase y perfil: una tabla de fases (Definición, Desarrollo, SIT, UAT) por perfiles (PO, FE, BE, QA, iOS, Android…) con los MD que necesita cada perfil en cada fase. «+ Añadir fase» y «+ Añadir perfil» añaden una del catálogo o una nueva escribiendo su nombre, y la × junto a un nombre la quita. «⟲ Girar» cambia filas por columnas; se recuerda para ti. Si dejas vacía la estimación interna, es la suma de la tabla; si la indicas, la tabla no puede superarla. El desglose de la versión vigente también se puede corregir sin crear otra versión.</li>
        <li><strong>Horas › Ajustes, traslados y repartos</strong>: correcciones con signo, horas sin registro detallado y saldos iniciales; <em>traslados</em> a otra línea o proyecto (quitan del origen y suman en el destino); y <em>repartos</em> de un total entre líneas por porcentaje, que conservan el total exacto.</li>
        <li><strong>Avance</strong>: % done (el tuyo nace validado), validación de los avances de los Leads y <strong>desvío</strong> (ver «Desvío: Actual, ETC y Remaining»).</li>
        <li><strong>Equipo</strong> (enlace al final de la ficha): asignaciones con fechas. Dan acceso al proyecto; las personas de sus squads ya lo tienen sin asignarlas.</li>
        <li><strong>Historial</strong> (enlace al final de la ficha): quién cambió qué, cuándo y por qué.</li>
      </ul>`,
  },
  {
    id: 'configuracion',
    titulo: 'Configuración',
    para: 'admin',
    cuerpo: () => html`
      <ul>
        <li><strong>Personas</strong>: nombre, <strong>usuario</strong> (del tipo nombre.apellido; si lo dejas vacío al crearla se propone a partir del nombre), fechas de alta y baja, tipo de usuario (Equipo, Lead o Manager), si es <strong>Admin</strong> (solo Managers; nadie se lo quita a sí mismo) y perfil profesional. No se guarda la empresa ni el email de nadie. La columna <strong>Acceso</strong> dice si tiene contraseña, si tiene un enlace sin usar o si aún no tiene. En su ficha, «Acceso» genera el enlace para crear o cambiar la contraseña: se muestra una vez para copiarlo y pasárselo por Teams (sirve una sola vez y caduca en 72 horas). «Enlaces para quien no tiene contraseña» los genera de golpe para todos. Si alguien pide una contraseña nueva, sale arriba en Personas y en tus avisos. La <strong>oficina</strong> (que fija el calendario de festivos) y la <strong>jornada</strong> se asignan con fecha de inicio. Nadie puede cambiarse su propio tipo de usuario. Cada persona indica si <strong>imputa horas</strong> o no, y su <strong>dedicación por cliente</strong> (% o horas fijas por periodos): limita cuánto imputa cada semana en cada cliente. Los squads de cada persona también se gestionan desde su ficha.</li>
        <li><strong>Catálogos</strong>: clientes (la lista cerrada que se elige en cada proyecto; renombrar uno lo cambia en sus proyectos), perfiles, fases y actividades. La cifra junto a cada valor es cuántos registros de horas lo usan (en clientes, cuántos proyectos). Los valores no se borran, se desactivan.</li>
        <li><strong>Jornadas</strong>: horas por día de cada plantilla y periodos especiales como la intensiva. Cambiar una plantilla afecta a todas las fechas; para un cambio desde una fecha, asigna otra plantilla a la persona.</li>
        <li><strong>Calendarios</strong>: festivos por oficina y año. Un calendario sin revisar deja los días como «sin configurar».</li>
        <li><strong>General</strong>: H por defecto, plazo de imputación, umbrales de avisos, tolerancia del desvío (en MD) y copia de seguridad (descarga toda la base de datos en un fichero, con los nombres y las horas de todos: guárdalo en un sitio seguro).</li>
        <li><strong>Exportación</strong>: ver «Exportar los datos».</li>
      </ul>`,
  },
  {
    id: 'exportacion',
    titulo: 'Exportar los datos',
    para: 'admin',
    cuerpo: () => html`
      <p>En Configuración › Exportación se descarga un Excel con <strong>todo el histórico</strong> de Tempo, una hoja por tipo de dato: personas, proyectos, líneas (con su seguimiento a hoy), horas, ajustes, ausencias, avances, desvíos y la capacidad de cada persona por mes. Es el fichero con el que se nutre la parte económica, que no está en Tempo.</p>
      <ul>
        <li>Las claves para cruzarlo con otros ficheros son el <strong>usuario</strong> de cada persona y el <strong>código</strong> de cada proyecto: los nombres pueden cambiar.</li>
        <li>Cada descarga trae todo desde el principio, así que sustituye a la anterior.</li>
        <li>Horas en horas decimales; MD = horas ÷ H del proyecto; fechas AAAA-MM-DD.</li>
        <li>Solo lo descargan los Admins y cada descarga queda en el historial. Contiene datos personales (nombres, horas y ausencias): guárdalo solo donde corresponda.</li>
      </ul>`,
  },
];

ruta('/ayuda', (ctx) => {
  const u = ctx.user!;
  const v: Vista = { u, lead: veEquipo(u), manager: esManager(u), admin: esAdmin(u), cross: esLeadCross(u), imputa: get<{ imputa: number }>('SELECT imputa FROM personas WHERE id = ?', u.id)?.imputa !== 0 };
  const visibles = SECCIONES.filter((s) => aplica(u, s.para));
  const cuerpo = html`
    <h1>Ayuda</h1>
    <p class="sub">Lo que aplica a tu tipo de usuario: <strong>${NOMBRE_ROL[u.rol]}${v.cross ? ' cross' : ''}${v.admin ? ' · Admin' : ''}</strong>. <a href="/tutorial/empezar">Ver el tutorial</a></p>
    <div class="tarjeta"><ul style="margin:4px 0;padding-left:18px;columns:2 260px">${visibles.map((s) => html`<li><a href="#${s.id}">${s.titulo}</a></li>`)}</ul></div>
    ${visibles.map(
      (s) => html`<section class="tarjeta ayuda" id="${s.id}">
        <h2>${s.titulo}</h2>
        ${s.cuerpo(v)}
      </section>`,
    )}`;
  return htmlResp(pagina(ctx, 'Ayuda', cuerpo, { activo: 'ayuda' }));
});
