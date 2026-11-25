// Altas y cambios de proyectos: ficha, líneas, versiones, desglose, ajustes, traslados, repartos,
// avance y asignaciones. Todo queda en el historial.

import { randomBytes } from 'node:crypto';
import { all, auditar, config, get, run, tx } from '../db.ts';
import { get as ruta, post, htmlResp, redirigir, conAviso, peticionInvalida, noEncontrado, prohibido, type Ctx } from '../http.ts';
import { esManager, exigir, exigirProyecto, puede, puedeAvance, veProyecto } from '../auth.ts';
import { html, opciones, numInput, parseNumero, md, raw, horas as fmtHoras } from '../html.ts';
import { pagina } from '../vistas/layout.ts';
import { esFechaValida, hoyMadrid } from '../domain/fechas.ts';
import { horasAMh, mdDesdeMh, mhDesdeMd, parseDuracion, repartir } from '../domain/horas.ts';
import { decidirAvance, registrarAvance } from '../servicios/avances.ts';
import { confirmarBajadas } from '../vistas/bajada.ts';
import { leerRejilla, rejillaEstimacion, resolverRejilla, totalRejillaMd, type FilaLeida } from '../vistas/estimacion.ts';
import { clientes, esCliente, esLeadOManagerId, esManagerId, responsables, responsablesAvance } from '../servicios/catalogos.ts';
import { cargarLineas, cargarProyecto, ESTADOS, siguienteCodigo, textoModalidad, type Proyecto } from '../servicios/proyectos.ts';

function proyectoGestionable(ctx: Ctx): Proyecto {
  const id = Number(ctx.params.id);
  const p = cargarProyecto(id);
  if (!p) throw noEncontrado('Proyecto no encontrado');
  exigirProyecto(ctx.user!, id, true);
  return p;
}

// El desglose no puede superar la estimación interna; sin ella, la estimación es su suma.
function comprobarRejilla(filas: FilaLeida[], est: number | null, H: number): number {
  const total = totalRejillaMd(filas, H);
  if (est !== null && total > est + 0.001) throw peticionInvalida(`El desglose (${md(total)} MD) supera la estimación interna (${md(est)} MD)`);
  return est ?? Math.round(total * 100) / 100;
}

function lineaDe(p: Proyecto, lineaId: number) {
  const l = get<{ id: number; nombre: string; modalidad: string; activo: number }>(
    'SELECT id, nombre, modalidad, activo FROM lineas WHERE id = ? AND proyecto_id = ?',
    lineaId,
    p.id,
  );
  if (!l) throw peticionInvalida('Línea no válida');
  return l;
}

const texto = (ctx: Ctx, k: string) => (ctx.form.get(k) ?? '').trim();
const fechaForm = (ctx: Ctx, k = 'fecha') => {
  const f = texto(ctx, k);
  return esFechaValida(f) ? f : hoyMadrid();
};
const idOpcional = (ctx: Ctx, k: string) => Number(ctx.form.get(k)) || null;

function horasConSigno(t: string): number | null {
  const s = t.replace(/[−–]/g, '-').replace(/^\+/, '').trim();
  return parseDuracion(s);
}

const volver = (p: Proyecto, tab: string, tipo: 'ok' | 'error', msg: string) =>
  redirigir(conAviso(`/proyectos/${p.id}${tab ? `?tab=${tab}` : ''}`, tipo, msg));

// ── Ficha y líneas ──────────────────────────────────────────────────────────

function formulario(ctx: Ctx, p: Partial<Proyecto> | null, lineas: { id: number; nombre: string; modalidad: string; activo: number }[]) {
  const nuevo = !p?.id;
  const consumo = p?.id
    ? (get<{ mh: number }>('SELECT COALESCE(SUM(mh), 0) AS mh FROM imputaciones i JOIN lineas l ON l.id = i.linea_id WHERE l.proyecto_id = ?', p.id)?.mh ?? 0)
    : 0;
  const H = p?.horas_por_md ?? Number(config('horas_por_md') ?? 8.4);
  const squads = all<{ id: number; nombre: string }>('SELECT id, nombre FROM squads WHERE activo = 1 AND es_cross = 0 ORDER BY nombre');
  const vinculados = new Set(p?.id ? all<{ squad_id: number }>('SELECT squad_id FROM proyecto_squads WHERE proyecto_id = ?', p.id).map((r) => r.squad_id) : []);
  return html`
    <form method="post" class="tarjeta">
      <h3>Ficha</h3>
      <div class="campos">
        <div class="campo-ancho"><label>Nombre del proyecto</label><input type="text" name="nombre" required value="${p?.nombre ?? ''}"></div>
        <div><label>Cliente</label><select name="cliente">${opciones(clientes(p?.cliente), p?.cliente || null, 'Pendiente')}</select>
          <div class="ayuda">Lista cerrada: se mantiene en Configuración › Catálogos.</div></div>
        <div><label>Responsable</label><select name="responsable_id">${opciones(responsables(p?.responsable_id), p?.responsable_id ?? ctx.user!.id)}</select>
          <div class="ayuda">Solo un Manager.</div></div>
        <div><label>Estado</label><select name="estado">${opciones(ESTADOS, p?.estado ?? 'planificacion')}</select></div>
        <div><label>Inicio</label><input type="date" name="inicio" value="${p?.inicio ?? ''}"></div>
        <div><label>Fin</label><input type="date" name="fin" value="${p?.fin ?? ''}"></div>
        <div><label>Avance semanal</label><select name="avance_semanal">${opciones([{ valor: 0, texto: 'No' }, { valor: 1, texto: 'Sí: el Lead actualiza el % cada jueves' }], p?.avance_semanal ?? 0)}</select>
          <div class="ayuda">Solo afecta a las líneas de tipo entregable. Plazo: jueves a las 12:00.</div></div>
        <div><label>Responsable del avance</label><select name="responsable_avance_id">${opciones(responsablesAvance(p?.responsable_avance_id), p?.responsable_avance_id ?? null, 'Sin asignar: los Leads de sus squads')}</select>
          <div class="ayuda">Quien pone el % de avance cada semana y recibe el aviso (normalmente el PO). Los Managers pueden ponerlo siempre.</div></div>
        <div><label>Horas por MD (H)</label><input type="text" name="horas_por_md" value="${numInput(H)}" inputmode="decimal">
          <div class="ayuda">${nuevo ? 'Valor general por defecto; se guarda en el proyecto.' : 'Cambiarlo afecta a cómo se expresan en MD las horas ya consumidas.'}</div></div>
        <div class="campo-ancho"><label>Descripción</label><textarea name="descripcion">${p?.descripcion ?? ''}</textarea></div>
        ${nuevo
          ? html`<div><label>Línea de trabajo inicial</label><input type="text" name="linea" value="General" required>
                <div class="ayuda">Un proyecto puede dividirse en líneas (p. ej. iOS y Android), cada una con su modalidad, presupuesto y avance. Si no hace falta, deja «General»; se pueden añadir más después.</div></div>
              <div><label>Modalidad</label><select name="modalidad">${opciones([{ valor: 'entregable', texto: 'Entregable (alcance cerrado)' }, { valor: 'bolsa', texto: 'Bolsa de MD' }], 'entregable')}</select></div>
              <details class="campo-ancho" open><summary><strong>Estimación inicial (opcional)</strong></summary>
                <div class="campos" style="margin-top:8px">
                  <div><label>MD contratados</label><input type="text" name="md_contratados" inputmode="decimal" placeholder="Los contratados"></div>
                  <div><label>Estimación interna (MD)</label><input type="text" name="estimacion_interna_md" inputmode="decimal" placeholder="Suma del desglose">
                    <div class="ayuda">Vacía: la suma del desglose.</div></div>
                  <div class="campo-ancho"><label>Estimación por fase y perfil (MD)</label>${rejillaEstimacion(H, { personaId: ctx.user!.id, volver: '/proyectos/nuevo' })}
                    <div class="ayuda">Cuántos MD de cada perfil (FE, BE, PO, QA…) hacen falta en cada fase. Se guarda como la versión inicial del presupuesto de la línea; se puede completar o cambiar después en la pestaña Presupuesto.</div></div>
                </div></details>`
          : consumo
            ? html`<div class="campo-ancho"><label>Si cambias H, indica el motivo (se revisa el impacto)</label><input type="text" name="motivo_h" placeholder="Solo si cambias la equivalencia">
                <div class="ayuda">Hoy: ${fmtHoras(consumo)} h = ${md(mdDesdeMh(consumo, H))} MD. Las versiones de presupuesto y los cortes guardados conservan sus valores.</div></div>`
            : ''}
        <div class="campo-ancho"><label>Squads</label><div class="fila">${squads.map(
          (sq) => html`<label style="display:flex;gap:6px;align-items:center;margin:0;font-size:13px;color:var(--texto)"><input type="checkbox" name="squad" value="${sq.id}" ${vinculados.has(sq.id) ? raw('checked') : ''}> ${sq.nombre}</label>`,
        )}</div><div class="ayuda">Los miembros de estos squads verán el proyecto y podrán imputar en él.</div></div>
        ${!nuevo ? html`<div class="campo-ancho"><label>Motivo del cambio (si cierras, reabres o cancelas)</label><input type="text" name="motivo"></div>` : ''}
      </div>
      <p class="ayuda">El código del proyecto (PRJ-…) lo pone Tempo al crearlo: es el que se usa para cruzar la exportación.</p>
      <button class="boton">${nuevo ? 'Crear proyecto' : 'Guardar ficha'}</button>
    </form>
    ${!nuevo
      ? html`<div class="tarjeta"><h3>Líneas de trabajo</h3>
          <table><thead><tr><th>Nombre</th><th>Modalidad</th><th>Estado</th><th></th></tr></thead><tbody>
          ${lineas.map((l) => html`<tr><td colspan="4">
            <form method="post" action="/proyectos/${p!.id}/lineas/${l.id}" class="fila">
              <input type="text" name="nombre" value="${l.nombre}" style="max-width:220px">
              <select name="modalidad" style="max-width:200px">${opciones([{ valor: 'entregable', texto: 'Entregable' }, { valor: 'bolsa', texto: 'Bolsa de MD' }], l.modalidad)}</select>
              <select name="activo" style="max-width:140px">${opciones([{ valor: 1, texto: 'Activa' }, { valor: 0, texto: 'Inactiva' }], l.activo)}</select>
              <button class="boton sec peq">Guardar</button>
            </form></td></tr>`)}
          </tbody></table>
          <form method="post" action="/proyectos/${p!.id}/lineas" class="campos" style="margin-top:12px">
            <div><label>Nueva línea</label><input type="text" name="nombre" required placeholder="App, lote 2, ampliación…"></div>
            <div><label>Modalidad</label><select name="modalidad">${opciones([{ valor: 'entregable', texto: 'Entregable' }, { valor: 'bolsa', texto: 'Bolsa de MD' }], 'entregable')}</select></div>
            <div style="align-self:end"><button class="boton sec">Añadir línea</button></div>
          </form>
          <p class="ayuda">El total del proyecto suma sus líneas. Una línea inactiva conserva su histórico pero no admite nuevas horas.</p></div>`
      : ''}`;
}

// Sustituye los squads del proyecto por los marcados en el formulario.
function guardarSquads(proyectoId: number, ctx: Ctx) {
  const ids = ctx.form.getAll('squad').map(Number).filter((x) => x > 0);
  run('DELETE FROM proyecto_squads WHERE proyecto_id = ?', proyectoId);
  for (const id of ids) {
    if (get('SELECT 1 FROM squads WHERE id = ? AND es_cross = 0', id)) run('INSERT INTO proyecto_squads (proyecto_id, squad_id) VALUES (?, ?)', proyectoId, id);
  }
}

function leerFicha(ctx: Ctx) {
  const H = parseNumero(texto(ctx, 'horas_por_md'));
  if (H === null || !(H > 0)) throw peticionInvalida('La equivalencia MD debe ser mayor que cero');
  const estado = texto(ctx, 'estado');
  if (!ESTADOS.some((e) => e.valor === estado)) throw peticionInvalida('Estado no válido');
  const f = (k: string) => (esFechaValida(texto(ctx, k)) ? texto(ctx, k) : null);
  const datos = {
    nombre: texto(ctx, 'nombre'),
    descripcion: texto(ctx, 'descripcion'),
    cliente: texto(ctx, 'cliente'),
    responsable_id: idOpcional(ctx, 'responsable_id'),
    estado,
    inicio: f('inicio'),
    fin: f('fin'),
    horas_por_md: H,
    avance_semanal: texto(ctx, 'avance_semanal') === '1' ? 1 : 0,
    responsable_avance_id: idOpcional(ctx, 'responsable_avance_id'),
  };
  if (!datos.nombre) throw peticionInvalida('El nombre del proyecto es obligatorio');
  if (!esCliente(datos.cliente)) throw peticionInvalida('Elige un cliente de la lista (se mantiene en Configuración › Catálogos)');
  if (!esManagerId(datos.responsable_id)) throw peticionInvalida('El responsable del proyecto tiene que ser un Manager');
  if (datos.responsable_avance_id && !esLeadOManagerId(datos.responsable_avance_id)) throw peticionInvalida('El responsable del avance tiene que ser un Lead o un Manager');
  if (datos.inicio && datos.fin && datos.fin < datos.inicio) throw peticionInvalida('La fecha de fin es anterior al inicio');
  return datos;
}

ruta('/proyectos/nuevo', (ctx) => {
  exigir(ctx.user, 'gestion');
  return htmlResp(pagina(ctx, 'Nuevo proyecto', html`<p class="muted peq"><a href="/proyectos">Proyectos</a> ›</p><h1>Nuevo proyecto</h1>${formulario(ctx, null, [])}`, { activo: 'proyectos' }));
});

post('/proyectos/nuevo', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const d = leerFicha(ctx);
  const codigo = siguienteCodigo();
  const modalidad = texto(ctx, 'modalidad') === 'bolsa' ? 'bolsa' : 'entregable';
  const ini = estimacionInicial(ctx, d.horas_por_md);
  const id = tx(() => {
    const id = run(
      `INSERT INTO proyectos (codigo, nombre, descripcion, cliente, responsable_id, estado, inicio, fin, horas_por_md, avance_semanal, responsable_avance_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      codigo, d.nombre, d.descripcion, d.cliente, d.responsable_id, d.estado, d.inicio, d.fin, d.horas_por_md, d.avance_semanal, d.responsable_avance_id,
    );
    const lineaId = run('INSERT INTO lineas (proyecto_id, nombre, modalidad) VALUES (?, ?, ?)', id, texto(ctx, 'linea') || 'General', modalidad);
    // Estimación inicial (opcional): versión 1 del presupuesto con su desglose por fase y perfil.
    if (ini) {
      const v = run(
        "INSERT INTO esfuerzo_versiones (linea_id, numero, tipo, fecha, autor_id, motivo, md_contratados, estimacion_interna_md) VALUES (?, 1, 'inicial', ?, ?, 'Estimación inicial', ?, ?)",
        lineaId, hoyMadrid(), u.id, ini.mdC, ini.est,
      );
      for (const f of resolverRejilla(ini.rejilla, u.id)) run('INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh) VALUES (?, ?, ?, ?)', v, f.fase, f.perfil, f.mh);
      auditar({ autorId: u.id, entidad: 'version', entidadId: v, proyectoId: id, accion: 'inicial', despues: { linea: texto(ctx, 'linea') || 'General', numero: 1, md_contratados: ini.mdC, estimacion_interna_md: ini.est, desglose: ini.rejilla } });
    }
    if (d.responsable_id) {
      const perfil = get<{ perfil_id: number | null }>('SELECT perfil_id FROM personas WHERE id = ?', d.responsable_id)?.perfil_id ?? null;
      run('INSERT INTO asignaciones (persona_id, proyecto_id, perfil_id, desde) VALUES (?, ?, ?, ?)', d.responsable_id, id, perfil, d.inicio ?? hoyMadrid());
    }
    guardarSquads(id, ctx);
    auditar({ autorId: u.id, entidad: 'proyecto', entidadId: id, proyectoId: id, accion: 'crear', despues: { ...d, squads: ctx.form.getAll('squad') } });
    return id;
  });
  return redirigir(conAviso(`/proyectos/${id}?tab=presupuesto`, 'ok', ini ? 'Proyecto creado con su estimación inicial. Ya se puede imputar en cuanto asignes al equipo.' : 'Proyecto creado. Ya se puede imputar en cuanto asignes al equipo; añade aquí su presupuesto.'));
});

// Estimación inicial del formulario de alta: null si no se ha rellenado nada.
function estimacionInicial(ctx: Ctx, H: number): { mdC: number | null; est: number | null; rejilla: FilaLeida[] } | null {
  const mdC = parseNumero(texto(ctx, 'md_contratados'));
  let est = parseNumero(texto(ctx, 'estimacion_interna_md'));
  if ((mdC !== null && mdC < 0) || (est !== null && est < 0)) throw peticionInvalida('Los MD no pueden ser negativos');
  const rejilla = leerRejilla(ctx.form, H) ?? [];
  if (rejilla.length) est = comprobarRejilla(rejilla, est, H);
  if (mdC === null && est === null && !rejilla.length) return null;
  return { mdC, est, rejilla };
}

ruta('/proyectos/:id/editar', (ctx) => {
  const p = proyectoGestionable(ctx);
  const lineas = all<{ id: number; nombre: string; modalidad: string; activo: number }>('SELECT id, nombre, modalidad, activo FROM lineas WHERE proyecto_id = ? ORDER BY orden, id', p.id);
  return htmlResp(
    pagina(ctx, `Editar ${p.nombre}`, html`<p class="muted peq"><a href="/proyectos">Proyectos</a> › <a href="/proyectos/${p.id}">${p.nombre}</a> ›</p>
      <h1>Editar ficha</h1>${formulario(ctx, p, lineas)}`, { activo: 'proyectos' }),
  );
});

post('/proyectos/:id/editar', (ctx) => {
  const u = ctx.user!;
  const p = proyectoGestionable(ctx);
  const d = leerFicha(ctx);
  const motivo = texto(ctx, 'motivo');
  const motivoH = texto(ctx, 'motivo_h');

  if (d.horas_por_md !== p.horas_por_md) {
    const hayConsumo = get('SELECT 1 FROM imputaciones i JOIN lineas l ON l.id = i.linea_id WHERE l.proyecto_id = ? LIMIT 1', p.id);
    if (hayConsumo && !motivoH) throw peticionInvalida('Cambiar H en un proyecto con horas exige indicar el motivo tras revisar el impacto');
  }
  const cambiaEstado = d.estado !== p.estado;
  if (cambiaEstado && (['cerrado', 'cancelado'].includes(d.estado) || ['cerrado', 'cancelado'].includes(p.estado)) && !motivo) {
    throw peticionInvalida('Indica el motivo para cerrar, cancelar o reabrir el proyecto');
  }
  tx(() => {
    run(
      `UPDATE proyectos SET nombre = ?, descripcion = ?, cliente = ?, responsable_id = ?, estado = ?, inicio = ?, fin = ?,
         horas_por_md = ?, avance_semanal = ?, responsable_avance_id = ? WHERE id = ?`,
      d.nombre, d.descripcion, d.cliente, d.responsable_id, d.estado, d.inicio, d.fin, d.horas_por_md, d.avance_semanal, d.responsable_avance_id, p.id,
    );
    guardarSquads(p.id, ctx);
    const antes = Object.fromEntries(Object.keys(d).map((k) => [k, p[k as keyof Proyecto]]));
    auditar({ autorId: u.id, entidad: 'proyecto', entidadId: p.id, proyectoId: p.id, accion: cambiaEstado ? `estado: ${d.estado}` : 'modificar', antes, despues: d, motivo: [motivo, motivoH].filter(Boolean).join(' · ') });
  });
  return volver(p, '', 'ok', 'Ficha guardada');
});

post('/proyectos/:id/lineas', (ctx) => {
  const p = proyectoGestionable(ctx);
  const nombre = texto(ctx, 'nombre');
  if (!nombre) throw peticionInvalida('Indica el nombre de la línea');
  if (get('SELECT id FROM lineas WHERE proyecto_id = ? AND nombre = ?', p.id, nombre)) throw peticionInvalida('Ya hay una línea con ese nombre');
  const modalidad = texto(ctx, 'modalidad') === 'bolsa' ? 'bolsa' : 'entregable';
  tx(() => {
    const orden = get<{ n: number }>('SELECT COALESCE(MAX(orden), 0) + 1 AS n FROM lineas WHERE proyecto_id = ?', p.id)!.n;
    const id = run('INSERT INTO lineas (proyecto_id, nombre, modalidad, orden) VALUES (?, ?, ?, ?)', p.id, nombre, modalidad, orden);
    auditar({ autorId: ctx.user!.id, entidad: 'linea', entidadId: id, proyectoId: p.id, accion: 'crear', despues: { nombre, modalidad } });
  });
  return redirigir(conAviso(`/proyectos/${p.id}/editar`, 'ok', 'Línea añadida'));
});

post('/proyectos/:id/lineas/:lid', (ctx) => {
  const p = proyectoGestionable(ctx);
  const l = lineaDe(p, Number(ctx.params.lid));
  const nombre = texto(ctx, 'nombre') || l.nombre;
  const modalidad = texto(ctx, 'modalidad') === 'bolsa' ? 'bolsa' : 'entregable';
  const activo = texto(ctx, 'activo') === '0' ? 0 : 1;
  tx(() => {
    run('UPDATE lineas SET nombre = ?, modalidad = ?, activo = ? WHERE id = ?', nombre, modalidad, activo, l.id);
    auditar({ autorId: ctx.user!.id, entidad: 'linea', entidadId: l.id, proyectoId: p.id, accion: 'modificar', antes: l, despues: { nombre, modalidad, activo } });
  });
  const aviso = modalidad !== l.modalidad ? ` Modalidad cambiada a ${textoModalidad(modalidad).toLowerCase()}: los cortes guardados conservan el método anterior.` : '';
  return redirigir(conAviso(`/proyectos/${p.id}/editar`, 'ok', `Línea guardada.${aviso}`));
});

// ── Presupuesto ─────────────────────────────────────────────────────────────

post('/proyectos/:id/versiones', (ctx) => {
  const u = ctx.user!;
  const p = proyectoGestionable(ctx);
  const l = lineaDe(p, Number(ctx.form.get('linea_id')));
  const previa = get<{ numero: number; md_contratados: number | null; estimacion_interna_md: number | null }>(
    'SELECT numero, md_contratados, estimacion_interna_md FROM esfuerzo_versiones WHERE linea_id = ? ORDER BY numero DESC LIMIT 1',
    l.id,
  );
  let tipo = texto(ctx, 'tipo');
  if (!previa) tipo = 'inicial';
  else if (tipo !== 'ampliacion' && tipo !== 'reestimacion') throw peticionInvalida('Tipo de versión no válido');
  let mdC = parseNumero(texto(ctx, 'md_contratados'));
  let est = parseNumero(texto(ctx, 'estimacion_interna_md'));
  if ((mdC !== null && mdC < 0) || (est !== null && est < 0)) throw peticionInvalida('Los MD no pueden ser negativos');
  // Una reestimación técnica no modifica los MD contratados.
  if (tipo === 'reestimacion') mdC = previa!.md_contratados;
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('Indica el motivo');
  // Estimación por fase y perfil del formulario; sin estimación interna, es su suma.
  const rejilla = leerRejilla(ctx.form, p.horas_por_md);
  if (rejilla?.length) est = comprobarRejilla(rejilla, est, p.horas_por_md);
  const numero = (previa?.numero ?? 0) + 1;
  const fecha = fechaForm(ctx);
  tx(() => {
    const id = run(
      `INSERT INTO esfuerzo_versiones (linea_id, numero, tipo, fecha, autor_id, motivo, md_contratados, estimacion_interna_md) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      l.id, numero, tipo, fecha, u.id, motivo, mdC, est,
    );
    if (rejilla) {
      for (const f of resolverRejilla(rejilla, u.id)) run('INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh) VALUES (?, ?, ?, ?)', id, f.fase, f.perfil, f.mh);
    } else if (previa) {
      // Sin rejilla en el formulario, la versión nueva parte del desglose de la anterior.
      run(
        `INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh)
         SELECT ?, d.fase_id, d.perfil_id, d.mh FROM estimacion_detalle d JOIN esfuerzo_versiones v ON v.id = d.version_id
         WHERE v.linea_id = ? AND v.numero = ?`,
        id, l.id, previa.numero,
      );
    }
    auditar({ autorId: u.id, entidad: 'version', entidadId: id, proyectoId: p.id, accion: tipo, antes: previa ?? undefined, despues: { linea: l.nombre, numero, md_contratados: mdC, estimacion_interna_md: est, desglose: rejilla ?? undefined }, motivo });
  });
  return volver(p, 'presupuesto', 'ok', previa ? `Versión ${numero} guardada.` : rejilla?.length ? 'Presupuesto inicial guardado con su estimación por fase y perfil.' : 'Presupuesto inicial guardado. Puedes desglosar la estimación por fase y perfil.');
});

post('/proyectos/:id/desglose', (ctx) => {
  const u = ctx.user!;
  const p = proyectoGestionable(ctx);
  const versionId = Number(ctx.form.get('version_id'));
  const v = get<{ id: number; linea_id: number; estimacion_interna_md: number | null }>(
    'SELECT v.id, v.linea_id, v.estimacion_interna_md FROM esfuerzo_versiones v JOIN lineas l ON l.id = v.linea_id WHERE v.id = ? AND l.proyecto_id = ?',
    versionId,
    p.id,
  );
  if (!v) throw peticionInvalida('Versión no válida');
  const filas = leerRejilla(ctx.form, p.horas_por_md) ?? [];
  comprobarRejilla(filas, v.estimacion_interna_md, p.horas_por_md);
  tx(() => {
    const antes = all('SELECT fase_id, perfil_id, mh FROM estimacion_detalle WHERE version_id = ?', v.id);
    run('DELETE FROM estimacion_detalle WHERE version_id = ?', v.id);
    for (const f of resolverRejilla(filas, u.id)) run('INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh) VALUES (?, ?, ?, ?)', v.id, f.fase, f.perfil, f.mh);
    auditar({ autorId: u.id, entidad: 'desglose', entidadId: v.id, proyectoId: p.id, accion: 'modificar', antes, despues: filas });
  });
  return volver(p, 'presupuesto', 'ok', 'Desglose guardado');
});

// ── Ajustes ─────────────────────────────────────────────────────────────────

post('/proyectos/:id/ajustes', (ctx) => {
  const u = ctx.user!;
  const p = proyectoGestionable(ctx);
  const l = lineaDe(p, Number(ctx.form.get('linea_id')));
  const mh = horasConSigno(texto(ctx, 'horas'));
  if (mh === null || mh === 0) throw peticionInvalida('Indica las horas con su signo, por ejemplo +10 o −8,5');
  const tipo = texto(ctx, 'tipo');
  if (!['correccion', 'sin_registro', 'saldo_inicial'].includes(tipo)) throw peticionInvalida('Tipo no válido');
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('Indica el motivo');
  tx(() => {
    const id = run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, fase_id, perfil_id, persona_id, origen, motivo, autor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      l.id, fechaForm(ctx), mh, tipo, idOpcional(ctx, 'fase_id'), idOpcional(ctx, 'perfil_id'), idOpcional(ctx, 'persona_id'), texto(ctx, 'origen'), motivo, u.id,
    );
    auditar({ autorId: u.id, entidad: 'ajuste', entidadId: id, proyectoId: p.id, accion: 'crear', despues: { linea: l.nombre, tipo, horas: mh / 1000 }, motivo });
  });
  return volver(p, 'horas', 'ok', 'Ajuste registrado');
});

post('/proyectos/:id/traslado', (ctx) => {
  const u = ctx.user!;
  const p = proyectoGestionable(ctx);
  const origen = lineaDe(p, Number(ctx.form.get('origen_id')));
  const destino = get<{ id: number; proyecto_id: number; nombre: string }>(
    `SELECT l.id, l.proyecto_id, l.nombre FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id
     WHERE l.id = ? AND l.activo = 1 AND p.estado NOT IN ('cerrado', 'cancelado')`,
    Number(ctx.form.get('destino_id')),
  );
  if (!destino || destino.id === origen.id) throw peticionInvalida('Destino no válido');
  if (!veProyecto(u, destino.proyecto_id)) throw prohibido('No tienes acceso al proyecto de destino');
  const mh = parseDuracion(texto(ctx, 'horas'));
  if (mh === null || mh <= 0) throw peticionInvalida('Indica las horas a trasladar');
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('Indica el motivo');
  const grupo = 'T-' + randomBytes(4).toString('hex');
  const fecha = fechaForm(ctx);
  tx(() => {
    run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, grupo, origen, motivo, autor_id) VALUES (?, ?, ?, 'traslado', ?, ?, ?, ?)`,
      origen.id, fecha, -mh, grupo, `Traslado a la línea ${destino.id}`, motivo, u.id,
    );
    run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, grupo, origen, motivo, autor_id) VALUES (?, ?, ?, 'traslado', ?, ?, ?, ?)`,
      destino.id, fecha, mh, grupo, `Traslado desde ${p.nombre} · ${origen.nombre}`, motivo, u.id,
    );
    auditar({ autorId: u.id, entidad: 'ajuste', entidadId: null, proyectoId: p.id, accion: 'traslado', despues: { grupo, desde: origen.id, hacia: destino.id, horas: mh / 1000 }, motivo });
    if (destino.proyecto_id !== p.id) {
      auditar({ autorId: u.id, entidad: 'ajuste', entidadId: null, proyectoId: destino.proyecto_id, accion: 'traslado recibido', despues: { grupo, desde: origen.id, horas: mh / 1000 }, motivo });
    }
  });
  return volver(p, 'horas', 'ok', `Trasladadas ${fmtHoras(mh)} h`);
});

post('/proyectos/:id/reparto', (ctx) => {
  const u = ctx.user!;
  const p = proyectoGestionable(ctx);
  const totalH = parseNumero(texto(ctx, 'horas'));
  if (totalH === null || totalH <= 0) throw peticionInvalida('Indica el total a repartir');
  const total = horasAMh(totalH);
  const partes: { linea: number; pct: number }[] = [];
  for (const [k, v] of ctx.form) {
    const m = /^pct_(\d+)$/.exec(k);
    if (!m || !v.trim()) continue;
    const n = parseNumero(v);
    if (n === null || n < 0) throw peticionInvalida('Porcentaje no válido');
    if (n > 0) partes.push({ linea: lineaDe(p, Number(m[1])).id, pct: n });
  }
  if (partes.length < 2) throw peticionInvalida('Reparte entre al menos dos líneas');
  let importes: number[];
  try {
    importes = repartir(total, partes.map((x) => ({ porcentaje: x.pct })));
  } catch (e) {
    throw peticionInvalida((e as Error).message);
  }
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('Indica el motivo');
  const grupo = 'R-' + randomBytes(4).toString('hex');
  tx(() => {
    partes.forEach((x, i) =>
      run(
        `INSERT INTO ajustes (linea_id, fecha, mh, tipo, grupo, origen, motivo, autor_id) VALUES (?, ?, ?, 'reparto', ?, ?, ?, ?)`,
        x.linea, fechaForm(ctx), importes[i], grupo, texto(ctx, 'origen'), `${motivo} (${x.pct} %)`, u.id,
      ),
    );
    auditar({ autorId: u.id, entidad: 'ajuste', entidadId: null, proyectoId: p.id, accion: 'reparto', despues: { grupo, total: total / 1000, partes: partes.map((x, i) => ({ ...x, horas: importes[i] / 1000 })) }, motivo });
  });
  return volver(p, 'horas', 'ok', `Repartidas ${fmtHoras(total)} h: ${importes.map((x) => fmtHoras(x)).join(' + ')} h`);
});

// ── Avance ───────────────────────────────────────────────────────────────────

post('/proyectos/:id/avance', (ctx) => {
  const u = ctx.user!;
  const p = cargarProyecto(Number(ctx.params.id));
  if (!p) throw noEncontrado('Proyecto no encontrado');
  // El Manager siempre; el Lead, en proyectos de su squad con avance semanal.
  if (!puedeAvance(u, p.id)) throw prohibido('Solo puedes actualizar el avance de los proyectos de tu squad con avance semanal');
  const l = lineaDe(p, Number(ctx.form.get('linea_id')));
  if (l.modalidad !== 'entregable') throw peticionInvalida('El avance real solo se registra en entregables');
  const v = parseNumero(texto(ctx, 'pct'));
  if (v === null || v < 0 || v > 100) throw peticionInvalida('El avance debe estar entre 0 y 100');
  const nota = texto(ctx, 'nota');
  if (!nota) throw peticionInvalida('Añade una nota explicativa');
  // Bajar un % ya guardado pide confirmación.
  const ultimo = get<{ pct: number }>("SELECT pct FROM avances WHERE linea_id = ? AND estado <> 'rechazado' ORDER BY fecha DESC, id DESC LIMIT 1", l.id);
  const confirmar = ultimo && v < ultimo.pct ? confirmarBajadas(ctx, [{ nombre: `${p.nombre}${l.nombre !== 'General' ? ` · ${l.nombre}` : ''}`, antes: ultimo.pct, despues: v }]) : null;
  if (confirmar) return confirmar;
  // El avance del Manager nace validado; el del Lead queda pendiente de validar (pero ya cuenta).
  // Si quien lo registra ya puso el último esta semana, se corrige ese.
  const manager = esManager(u);
  const { corregido } = registrarAvance(u, { id: l.id, nombre: l.nombre, proyecto_id: p.id }, v, nota, fechaForm(ctx));
  const hecho = corregido ? 'Avance corregido' : manager ? 'Avance actualizado' : 'Avance enviado';
  return volver(p, 'avance', 'ok', manager ? hecho : `${hecho}: ya cuenta, y queda pendiente de que un Manager lo valide.`);
});

// Validación de un avance introducido por un Lead: aprobar, corregir (guarda el valor original)
// o rechazar con motivo (deja de contar y el Lead debe volver a introducirlo). Cualquier Manager.
post('/proyectos/:id/avances/:aid/validar', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const p = proyectoGestionable(ctx);
  const a = get<{ id: number; pct: number; estado: string; linea: string }>(
    'SELECT a.id, a.pct, a.estado, l.nombre AS linea FROM avances a JOIN lineas l ON l.id = a.linea_id WHERE a.id = ? AND l.proyecto_id = ?',
    Number(ctx.params.aid),
    p.id,
  );
  if (!a) throw peticionInvalida('Avance no válido');
  if (a.estado !== 'pendiente') throw peticionInvalida('Ese avance ya está validado o rechazado');
  const accion = texto(ctx, 'accion');
  const nuevoPct = parseNumero(texto(ctx, 'pct'));
  if (accion === 'corregir' && nuevoPct !== null && nuevoPct < a.pct) {
    const confirmar = confirmarBajadas(ctx, [{ nombre: `${p.nombre}${a.linea !== 'General' ? ` · ${a.linea}` : ''}`, antes: a.pct, despues: nuevoPct }]);
    if (confirmar) return confirmar;
  }
  const mensaje = decidirAvance(u, a.id, accion === 'rechazar' || accion === 'corregir' ? accion : 'validar', { pct: parseNumero(texto(ctx, 'pct')), motivo: texto(ctx, 'motivo') });
  return volver(p, 'avance', 'ok', mensaje);
});

// ── Desvío ──────────────────────────────────────────────────────────────────

// MD con signo («-10», «−10,5», «+3»).
const mdConSigno = (t: string) => parseNumero(t.replace('−', '-').replace(/^\+/, ''));

// Desvío manual del Manager, también en bolsas (por ejemplo, para dejar margen de horas).
// Desvío de una línea: manual, o decidiendo la propuesta calculada con su último avance validado
// (aplicarla, con la cifra que se quiera, o descartarla). Una propuesta decidida ya no se vuelve a proponer.
post('/proyectos/:id/desvio', (ctx) => {
  const u = ctx.user!;
  const p = proyectoGestionable(ctx);
  const l = lineaDe(p, Number(ctx.form.get('linea_id')));
  const avanceId = Number(ctx.form.get('avance_id')) || null;
  if (avanceId) {
    const linea = cargarLineas({ proyectos: 'todos', proyectoId: p.id }).find((x) => x.id === l.id);
    if (!linea?.propuestaPendiente || linea.avanceValidado?.id !== avanceId) throw peticionInvalida('Esa propuesta ya no está vigente: recarga la página');
    const propuesto = linea.desvio.propuestaMh!;
    const descartar = texto(ctx, 'accion') === 'descartar';
    const mdElegidos = descartar ? 0 : mdConSigno(texto(ctx, 'md'));
    if (mdElegidos === null) throw peticionInvalida('Indica los MD de desvío, con signo');
    const mh = descartar ? 0 : mhDesdeMd(mdElegidos, p.horas_por_md);
    const motivo = texto(ctx, 'motivo') || (descartar ? 'Propuesta descartada' : mh === propuesto ? 'Propuesta aplicada' : 'Propuesta ajustada');
    tx(() => {
      const id = run(
        'INSERT INTO desvios (linea_id, fecha, mh, tipo, avance_id, propuesto_mh, motivo, autor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        l.id, fechaForm(ctx), mh, descartar ? 'descartada' : 'propuesta', avanceId, propuesto, motivo, u.id,
      );
      auditar({ autorId: u.id, entidad: 'desvio', entidadId: id, proyectoId: p.id, accion: descartar ? 'descartar propuesta' : 'aplicar propuesta', despues: { linea: l.nombre, mh, propuesto_mh: propuesto }, motivo });
    });
    return volver(p, 'avance', 'ok', descartar ? 'Propuesta descartada' : `Desvío de ${md(mdElegidos)} MD aplicado`);
  }
  const v = mdConSigno(texto(ctx, 'md'));
  if (v === null || v === 0) throw peticionInvalida('Indica los MD de desvío, con signo');
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('El motivo es obligatorio');
  const mh = mhDesdeMd(v, p.horas_por_md);
  tx(() => {
    const id = run('INSERT INTO desvios (linea_id, fecha, mh, tipo, motivo, autor_id) VALUES (?, ?, ?, ?, ?, ?)', l.id, fechaForm(ctx), mh, 'manual', motivo, u.id);
    auditar({ autorId: u.id, entidad: 'desvio', entidadId: id, proyectoId: p.id, accion: 'añadir', despues: { linea: l.nombre, mh }, motivo });
  });
  return volver(p, 'avance', 'ok', `Desvío de ${md(v)} MD añadido`);
});

// ── Equipo ──────────────────────────────────────────────────────────────────

post('/proyectos/:id/asignaciones', (ctx) => {
  const u = ctx.user!;
  const p = proyectoGestionable(ctx);
  const persona = get<{ id: number; nombre: string; perfil_id: number | null }>('SELECT id, nombre, perfil_id FROM personas WHERE id = ?', Number(ctx.form.get('persona_id')));
  if (!persona) throw peticionInvalida('Persona no válida');
  const perfil = persona.perfil_id;
  const desde = fechaForm(ctx, 'desde');
  const hasta = esFechaValida(texto(ctx, 'hasta')) ? texto(ctx, 'hasta') : null;
  if (hasta && hasta < desde) throw peticionInvalida('La fecha de fin es anterior al inicio');
  tx(() => {
    const id = run('INSERT INTO asignaciones (persona_id, proyecto_id, perfil_id, desde, hasta) VALUES (?, ?, ?, ?, ?)', persona.id, p.id, perfil, desde, hasta);
    auditar({ autorId: u.id, entidad: 'asignacion', entidadId: id, proyectoId: p.id, accion: 'crear', despues: { persona: persona.nombre, perfil, desde, hasta } });
  });
  return volver(p, 'equipo', 'ok', `Asignación creada para ${persona.nombre}`);
});

post('/proyectos/:id/asignaciones/:aid/fin', (ctx) => {
  const u = ctx.user!;
  const p = proyectoGestionable(ctx);
  const a = get<{ id: number; desde: string; hasta: string | null }>('SELECT id, desde, hasta FROM asignaciones WHERE id = ? AND proyecto_id = ?', Number(ctx.params.aid), p.id);
  if (!a) throw peticionInvalida('Asignación no válida');
  const hasta = fechaForm(ctx, 'hasta');
  if (hasta < a.desde) throw peticionInvalida('La fecha de fin es anterior al inicio');
  tx(() => {
    run('UPDATE asignaciones SET hasta = ? WHERE id = ?', hasta, a.id);
    auditar({ autorId: u.id, entidad: 'asignacion', entidadId: a.id, proyectoId: p.id, accion: 'finalizar', antes: a, despues: { hasta } });
  });
  return volver(p, 'equipo', 'ok', 'Asignación finalizada');
});


