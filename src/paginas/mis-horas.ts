// Registro semanal de horas (RF07–RF09) con el objetivo diario de la persona (RF35–RF37).

import { all, auditar, get, run, tx } from '../db.ts';
import { get as ruta, post, htmlResp, redirigir, conAviso, prohibido, peticionInvalida, type Ctx } from '../http.ts';
import { equipoVisible, leadsDe } from '../auth.ts';
import { html, horas, raw, opciones, chip } from '../html.ts';
import { pagina } from '../vistas/layout.ts';
import { esFechaValida, formatDiaCorto, hoyMadrid, lunesDe, rangoFechas, sumarDias, diaSemana, formatFecha } from '../domain/fechas.ts';
import { formatHoras, parseDuracion } from '../domain/horas.ts';
import { resumirDias } from '../domain/jornada.ts';
import { diasPersona, TEXTO_ESTADO, TONO_ESTADO } from '../servicios/cumplimiento.ts';
import { limitesSemana } from '../servicios/dedicacion.ts';
import { catalogo, lineasImputables, nombreLinea, nombres } from '../servicios/catalogos.ts';

type Clave = { linea: number; fase: number | null; actividad: number | null; perfil: number | null };

// Filas de ausencia en la hoja: no son proyectos, se guardan en «ausencias» (como en Mi calendario).
const TIPOS_AUSENCIA = [
  { tipo: 'vacaciones', texto: 'Vacaciones' },
  { tipo: 'ausencia_legal', texto: 'Ausencia legal' },
  { tipo: 'justificada', texto: 'Ausencia justificada' },
] as const;

const claveTexto = (c: Clave) => `${c.linea}.${c.fase ?? 0}.${c.actividad ?? 0}.${c.perfil ?? 0}`;
function parseClave(t: string): Clave | null {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(t);
  if (!m) return null;
  const n = (s: string) => (Number(s) === 0 ? null : Number(s));
  return { linea: Number(m[1]), fase: n(m[2]), actividad: n(m[3]), perfil: n(m[4]) };
}

type Imp = { id: number; fecha: string; linea_id: number; fase_id: number | null; actividad_id: number | null; perfil_id: number | null; mh: number; nota: string };

function personaObjetivo(ctx: Ctx): { id: number; nombre: string; propia: boolean } {
  const u = ctx.user!;
  const pedido = Number(ctx.query.get('persona') ?? ctx.form.get('persona') ?? u.id);
  if (pedido !== u.id && !equipoVisible(u).includes(pedido)) throw prohibido('Solo puedes ver las horas de tu equipo');
  const p = get<{ id: number; nombre: string }>('SELECT id, nombre FROM personas WHERE id = ?', pedido);
  if (!p) throw peticionInvalida('Persona no encontrada');
  return { ...p, propia: p.id === u.id };
}

function lunesPedido(t: string | null): string {
  return lunesDe(t && esFechaValida(t) ? t : hoyMadrid());
}

ruta('/mis-horas', (ctx) => {
  const persona = personaObjetivo(ctx);
  // El formulario "Añadir fila" llega con linea/fase/actividad/perfil: se convierte en una fila más.
  // Vacaciones y ausencia legal se añaden como una fila más (no son proyectos: se guardan como ausencias).
  if (TIPOS_AUSENCIA.some((t) => ctx.query.get('linea') === `aus.${t.tipo}`)) {
    const p = new URLSearchParams(ctx.query);
    const fila = p.get('linea')!;
    for (const k of ['linea', 'fase', 'actividad', 'perfil']) p.delete(k);
    p.append('fila', fila);
    return redirigir('/mis-horas?' + p.toString());
  }
  if (ctx.query.get('linea')) {
    const p = new URLSearchParams(ctx.query);
    const linea = Number(p.get('linea'));
    // El perfil es nominal: siempre el configurado en la ficha de la persona.
    const perfil = get<{ perfil_id: number | null }>('SELECT perfil_id FROM personas WHERE id = ?', persona.id)?.perfil_id ?? null;
    const clave: Clave = {
      linea,
      fase: Number(p.get('fase')) || null,
      actividad: Number(p.get('actividad')) || null,
      perfil,
    };
    for (const k of ['linea', 'fase', 'actividad', 'perfil']) p.delete(k);
    p.append('fila', claveTexto(clave));
    return redirigir('/mis-horas?' + p.toString());
  }
  const lunes = lunesPedido(ctx.query.get('semana'));
  const domingo = sumarDias(lunes, 6);
  const fechas = rangoFechas(lunes, domingo);
  const hoy = hoyMadrid();
  const dias = diasPersona(persona.id, lunes, domingo);
  const nom = nombres();

  const imps = all<Imp>(
    'SELECT id, fecha, linea_id, fase_id, actividad_id, perfil_id, mh, nota FROM imputaciones WHERE persona_id = ? AND fecha BETWEEN ? AND ? ORDER BY id',
    persona.id,
    lunes,
    domingo,
  );

  // Filas: combinaciones con horas esta semana, las añadidas y, si se pide, las de la semana anterior.
  const filas = new Map<string, { clave: Clave; celdas: Map<string, number>; nota: string }>();
  const anadir = (c: Clave) => {
    const k = claveTexto(c);
    if (!filas.has(k)) filas.set(k, { clave: c, celdas: new Map(), nota: '' });
    return filas.get(k)!;
  };
  for (const i of imps) {
    const f = anadir({ linea: i.linea_id, fase: i.fase_id, actividad: i.actividad_id, perfil: i.perfil_id });
    f.celdas.set(i.fecha, (f.celdas.get(i.fecha) ?? 0) + i.mh);
    if (i.nota && !f.nota) f.nota = i.nota;
  }
  for (const t of ctx.query.getAll('fila')) {
    const c = parseClave(t);
    if (c) anadir(c);
  }
  if (ctx.query.get('repetir')) {
    for (const r of all<{ linea_id: number; fase_id: number | null; actividad_id: number | null; perfil_id: number | null }>(
      `SELECT DISTINCT linea_id, fase_id, actividad_id, perfil_id FROM imputaciones
       WHERE persona_id = ? AND fecha BETWEEN ? AND ?`,
      persona.id,
      sumarDias(lunes, -7),
      sumarDias(lunes, -1),
    )) anadir({ linea: r.linea_id, fase: r.fase_id, actividad: r.actividad_id, perfil: r.perfil_id });
  }

  const imputables = lineasImputables(persona.id, lunes, domingo);
  const imputablesPorId = new Map(imputables.map((l) => [l.linea_id, l]));
  const infoLineas = new Map(
    all<{ id: number; linea: string; codigo: string; proyecto: string; estado: string; multi: number }>(
      `SELECT l.id, l.nombre AS linea, p.codigo, p.nombre AS proyecto, p.estado,
         (SELECT COUNT(*) FROM lineas l2 WHERE l2.proyecto_id = p.id) AS multi
       FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id`,
    ).map((l) => [l.id, l]),
  );
  // Solo se imputa en la semana en curso (y siguientes): las anteriores quedan bloqueadas.
  // Las semanas anteriores se pueden corregir, pero solo tras pulsar «Editar semana» y
  // confirmar que se avisará al Lead del squad.
  const semanaPasada = lunes < lunesDe(hoy);
  const corrigiendo = semanaPasada && persona.propia && ctx.query.get('editar') === '1';
  const editable = persona.propia && (!semanaPasada || corrigiendo);
  const leads = leadsDe(persona.id).map((l) => l.nombre);
  const responsable = leads.length ? leads.join(' y ') : null;
  const maximo = new Map(dias.map((d) => [d.fecha, d.objetivoMh ?? 0]));
  // Lo que cabe en el día entre horas y ausencias: su jornada (sin festivos).
  const jornadaDia = new Map(dias.map((d) => [d.fecha, d.estado === 'sin_configurar' ? 0 : (d.baseMh ?? 0)]));
  // Filas de ausencia: las que hay esta semana y las añadidas.
  const filasAusencia = TIPOS_AUSENCIA.filter(
    (t) => dias.some((d) => d.ausencias.some((a) => a.tipo === t.tipo)) || ctx.query.getAll('fila').includes(`aus.${t.tipo}`),
  );

  const filasOrden = [...filas.values()].sort((a, b) =>
    nombreLinea(infoLineas.get(a.clave.linea)!).localeCompare(nombreLinea(infoLineas.get(b.clave.linea)!)),
  );

  const totalDia = (f: string) => dias.find((d) => d.fecha === f)!.imputadoMh;
  const qs = (extra: Record<string, string>) => {
    const p = new URLSearchParams();
    if (!persona.propia) p.set('persona', String(persona.id));
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
    return '/mis-horas?' + p.toString();
  };
  const filasActuales = [...filas.keys()];
  const urlConFilas = (extra: string[]) => {
    const p = new URLSearchParams();
    if (!persona.propia) p.set('persona', String(persona.id));
    p.set('semana', lunes);
    if (corrigiendo) p.set('editar', '1');
    for (const f of [...filasActuales, ...extra]) p.append('fila', f);
    return '/mis-horas?' + p.toString();
  };

  const semanaResumen = dias.reduce(
    (s, d) => ({ obj: s.obj + (d.objetivoMh ?? 0), imp: s.imp + d.imputadoMh, pend: s.pend + d.pendienteMh }),
    { obj: 0, imp: 0, pend: 0 },
  );

  const recientes = diasPersona(persona.id, sumarDias(hoy, -45), sumarDias(hoy, -1)).filter(
    (d) => d.estado === 'pendiente' || d.estado === 'sin_configurar',
  );

  const cabeceraDias = fechas.map((f) => {
    const d = dias.find((x) => x.fecha === f)!;
    const finde = diaSemana(f) >= 5;
    return html`<th class="dia ${finde ? 'fin-semana' : ''} ${f === hoy ? 'hoy' : ''}">${formatDiaCorto(f)}</th>`;
  });
  const filaObjetivo = fechas.map((f) => {
    const d = dias.find((x) => x.fecha === f)!;
    const finde = diaSemana(f) >= 5;
    const futuro = f > hoy;
    const texto =
      d.estado === 'sin_configurar'
        ? chip('Sin config.', 'aviso', d.avisos.join(' · '))
        : d.objetivoMh === 0
          ? html`<span title="${d.festivoNombre ?? (d.ausencias.length ? 'Ausencia' : '')}">${d.festivoNombre ? 'Festivo' : d.ausencias.length ? 'Ausencia' : '—'}</span>`
          : html`Obj. ${horas(d.objetivoMh)}${d.ausenciaMh ? html` <span title="Ausencia computada">(−${horas(d.ausenciaMh)})</span>` : ''}`;
    return html`<td class="${finde ? 'fin-semana' : ''}">${texto}${!futuro && d.estado !== 'exento' && d.estado !== 'sin_configurar' ? html`<br>${chip(TEXTO_ESTADO[d.estado], TONO_ESTADO[d.estado])}` : ''}</td>`;
  });

  const cuerpoFilas = filasOrden.map((fila, i) => {
    const info = infoLineas.get(fila.clave.linea)!;
    const imputable = imputablesPorId.has(fila.clave.linea);
    const det = [fila.clave.fase, fila.clave.actividad].map((id) => (id ? nom.get(id) : null));
    const totalFila = [...fila.celdas.values()].reduce((s, x) => s + x, 0);
    // Fila añadida en esta visita y sin horas guardadas: se pierde si se sale sin guardar.
    return html`<tr ${fila.celdas.size === 0 && editable ? raw('data-nueva="1"') : ''}>
      <td class="linea-desc">
        <input type="hidden" name="k_${i}" value="${claveTexto(fila.clave)}">
        <div class="proy">${nombreLinea(info)}</div>
        <div class="det">${det[0] ?? 'Sin fase'} · ${det[1] ?? 'Sin actividad'}
          ${!imputable ? chip(info.estado === 'cerrado' || info.estado === 'cancelado' ? 'Proyecto cerrado' : 'Sin asignación', 'aviso') : ''}</div>
        ${editable ? html`<input type="text" name="nota_${i}" value="${fila.nota}" placeholder="Nota (opcional)" class="peq" style="margin-top:4px;padding:2px 6px;font-size:12px">` : fila.nota ? html`<div class="det">${fila.nota}</div>` : ''}
      </td>
      ${fechas.map((f) => {
        const mh = fila.celdas.get(f);
        // Un día sin horas exigibles (fin de semana, festivo, vacaciones, sin configurar) no admite horas nuevas.
        const bloqueado = !editable || (!imputable && !mh) || (!maximo.get(f) && !mh);
        return html`<td class="celda ${diaSemana(f) >= 5 ? 'fin-semana' : ''}">
          <input class="h" type="text" inputmode="decimal" name="h_${i}_${f}" value="${mh ? formatHoras(mh) : ''}"
            data-fecha="${f}" data-orig="${mh ? formatHoras(mh) : ''}" ${bloqueado ? raw('disabled') : ''} aria-label="${nombreLinea(info)} ${formatFecha(f)}">
        </td>`;
      })}
      <td class="n total-fila">${horas(totalFila)}</td>
    </tr>`;
  });

  const formAnadir = editable
    ? html`<form method="get" action="/mis-horas" class="barra-fila" id="form-fila">
          <input type="hidden" name="semana" value="${lunes}">
          ${corrigiendo ? html`<input type="hidden" name="editar" value="1">` : ''}
          ${filasActuales.map((f) => html`<input type="hidden" name="fila" value="${f}">`)}
          <div class="proyecto"><label>Proyecto</label>
            <select name="linea" required>${opciones(
              [
                ...imputables.map((l) => ({ valor: String(l.linea_id), texto: nombreLinea(l) })),
                ...TIPOS_AUSENCIA.filter((t) => !filasAusencia.includes(t)).map((t) => ({ valor: `aus.${t.tipo}`, texto: `${t.texto} (ausencia)` })),
              ],
              null,
              'Elige proyecto…',
            )}</select></div>
          <div><label>Fase</label><select name="fase">${opciones(catalogo('fase').map((c) => ({ valor: c.id, texto: c.nombre })), null, 'Sin fase')}</select></div>
          <div><label>Actividad</label><select name="actividad">${opciones(catalogo('actividad').map((c) => ({ valor: c.id, texto: c.nombre })), catalogo('actividad')[0]?.id)}</select></div>
          <div><button class="boton">+ Añadir fila</button></div>
        </form>`
    : '';

  // Las combinaciones frecuentes de las últimas semanas se ofrecen con un clic.
  const frecuentes = editable
    ? all<{ linea_id: number; fase_id: number | null; actividad_id: number | null; perfil_id: number | null; n: number }>(
        `SELECT linea_id, fase_id, actividad_id, perfil_id, COUNT(*) AS n FROM imputaciones
         WHERE persona_id = ? AND fecha BETWEEN ? AND ? GROUP BY 1, 2, 3, 4 ORDER BY n DESC LIMIT 8`,
        persona.id,
        sumarDias(lunes, -28),
        sumarDias(lunes, -1),
      )
        .map((r) => ({ clave: { linea: r.linea_id, fase: r.fase_id, actividad: r.actividad_id, perfil: r.perfil_id } }))
        .filter((r) => !filas.has(claveTexto(r.clave)) && imputablesPorId.has(r.clave.linea))
    : [];

  // Dedicación por cliente: máximo de la semana en proyectos de cada cliente.
  const limites = limitesSemana(persona.id, lunes);
  const noImputa = get<{ imputa: number }>('SELECT imputa FROM personas WHERE id = ?', persona.id)?.imputa === 0;
  const cuerpo = html`
    <div class="entre">
      <div>
        <h1>${persona.propia ? 'Mis horas' : `Horas de ${persona.nombre}`}</h1>
        <p class="sub">Semana del ${formatFecha(lunes)} al ${formatFecha(domingo)}. Escribe horas decimales (4,5) u horas y minutos (4:30).</p>
      </div>
      <div class="semana-nav">
        <a class="boton sec" href="${qs({ semana: sumarDias(lunes, -7) })}">← Anterior</a>
        <a class="boton sec" href="${qs({})}">Esta semana</a>
        <a class="boton sec" href="${qs({ semana: sumarDias(lunes, 7) })}">Siguiente →</a>
      </div>
    </div>

    ${noImputa ? html`<div class="aviso aviso-ok">${persona.propia ? 'No imputas horas' : `${persona.nombre} no imputa horas`}: no se exigen horas ni hay avisos de horas pendientes.</div>` : ''}
    <div class="kpis">
      <div class="kpi"><div class="kpi-etq">Objetivo de la semana</div><div class="kpi-val">${horas(semanaResumen.obj)} h</div></div>
      <div class="kpi"><div class="kpi-etq">Imputado</div><div class="kpi-val">${horas(semanaResumen.imp)} h</div></div>
      <div class="kpi ${semanaResumen.pend > 0 ? 'mal' : 'ok'}"><div class="kpi-etq">Te faltan</div><div class="kpi-val">${horas(semanaResumen.pend)} h</div>
        <div class="kpi-nota">Cada día admite como máximo su objetivo</div></div>
      ${recientes.length
        ? html`<div class="kpi aviso"><div class="kpi-etq">Días pendientes (45 días)</div><div class="kpi-val">${recientes.length}</div>
            <div class="kpi-nota">${recientes.slice(0, 4).map((d, i) => html`${i ? ', ' : ''}<a href="${qs({ semana: lunesDe(d.fecha) })}">${formatDiaCorto(d.fecha)}</a>`)}${recientes.length > 4 ? '…' : ''}</div></div>`
        : ''}
      ${limites.map((l) => {
        const queda = l.maxMh - l.imputadoMh;
        return html`<div class="kpi ${queda < 0 ? 'mal' : ''}"><div class="kpi-etq">${l.cliente} · ${l.horasSemana !== null ? `${String(l.horasSemana).replace('.', ',')} h/semana` : `${l.pct ?? 0} %`} de dedicación</div><div class="kpi-val">${horas(l.imputadoMh)} / ${horas(l.maxMh)} h</div>
          <div class="kpi-nota">${queda >= 0 ? html`Te quedan ${horas(queda)} h esta semana` : html`Te pasas ${horas(-queda)} h`}</div></div>`;
      })}
    </div>

    ${semanaPasada && persona.propia && !corrigiendo
      ? html`<div class="aviso aviso-info">
          <strong>Semana pasada.</strong> Para corregirla pulsa «Editar semana».
          <form method="get" action="/mis-horas" class="fila" style="margin-top:8px">
            <input type="hidden" name="semana" value="${lunes}"><input type="hidden" name="editar" value="1">
            <label style="display:flex;gap:6px;align-items:center;margin:0;font-size:13px;color:inherit">
              <input type="checkbox" required> Avisaré a ${responsable ? html`${leads.length > 1 ? 'los Leads de mi squad' : 'el Lead de mi squad'}, <strong>${responsable}</strong>,` : 'el Lead de mi squad'} de los cambios que voy a hacer
            </label>
            <button class="boton sec">Editar semana</button>
          </form></div>`
      : ''}
    ${corrigiendo
      ? html`<div class="aviso aviso-aviso"><strong>Estás corrigiendo una semana pasada.</strong>
          Recuerda avisar a ${responsable ? html`<strong>${responsable}</strong>` : 'el Lead de tu squad'} de estos cambios. Indica el motivo al guardar; quedará en el historial y los Leads de tu squad lo verán en sus avisos.
          <a href="/mis-horas?semana=${lunes}">Cancelar</a></div>`
      : ''}
    ${editable
      ? html`<div class="tarjeta anadir">
          ${formAnadir}
          <div class="acciones">
            <a class="boton sec peq mantiene-filas" href="${urlConFilas([]) + '&repetir=1'}">↺ Repetir filas de la semana anterior</a>
            ${frecuentes.length
              ? html`<span class="muted peq">Frecuentes:</span>${frecuentes.map((f) => {
                  const info = infoLineas.get(f.clave.linea)!;
                  const act = f.clave.actividad ? nom.get(f.clave.actividad) : '';
                  const fase = f.clave.fase ? nom.get(f.clave.fase) : '';
                  return html`<a class="boton sec peq mantiene-filas" href="${urlConFilas([claveTexto(f.clave)])}">+ ${info.proyecto}${info.multi > 1 ? ` ${info.linea}` : ''} · ${[fase, act].filter(Boolean).join(' · ')}</a>`;
                })}`
              : ''}
          </div>
        </div>`
      : ''}
    <form method="post" action="/mis-horas" id="hoja">
      <input type="hidden" name="semana" value="${lunes}">
      <input type="hidden" name="n" value="${filasOrden.length}">
      ${filasAusencia.map((t) => html`<input type="hidden" name="aus" value="${t.tipo}">`)}
      ${corrigiendo ? html`<input type="hidden" name="correccion" value="1">` : ''}
      <div class="tabla-envoltura">
        <table class="hoja">
          <thead>
            <tr><th>Proyecto · fase · actividad</th>${cabeceraDias}<th class="n">Total</th></tr>
            <tr class="fila-objetivo"><td></td>${filaObjetivo}<td></td></tr>
          </thead>
          <tbody>
            ${filasOrden.length ? cuerpoFilas : html`<tr><td colspan="9" class="muted">No hay horas esta semana. ${editable ? 'Añade una fila arriba o repite las de la semana anterior.' : ''}</td></tr>`}
            ${filasAusencia.map((t) => {
              const horasDe = (f: string) => {
                const d = dias.find((x) => x.fecha === f)!;
                const a = d.ausencias.find((x) => x.tipo === t.tipo);
                return a ? (a.mh ?? d.baseMh ?? 0) : 0;
              };
              const total = fechas.reduce((x, f) => x + horasDe(f), 0);
              return html`<tr class="fila-ausencia" ${total === 0 && editable ? raw('data-nueva="1"') : ''}>
                <td class="linea-desc"><div class="proy">${t.texto}</div><div class="det">No es trabajo: reduce las horas exigibles del día</div></td>
                ${fechas.map((f) => {
                  const mh = horasDe(f);
                  const bloqueado = !editable || (!jornadaDia.get(f) && !mh);
                  return html`<td class="celda ${diaSemana(f) >= 5 ? 'fin-semana' : ''}">
                    <input class="h" type="text" inputmode="decimal" name="aus_${t.tipo}_${f}" value="${mh ? formatHoras(mh) : ''}"
                      data-fecha="${f}" data-orig="${mh ? formatHoras(mh) : ''}" ${bloqueado ? raw('disabled') : ''} aria-label="${t.texto} ${formatFecha(f)}" title="Vacío: sin ${t.texto.toLowerCase()} · ${formatHoras(jornadaDia.get(f) ?? 0)} h: día completo">
                  </td>`;
                })}
                <td class="n total-fila">${horas(total)}</td></tr>`;
            })}
          </tbody>
          <tfoot>
            <tr><td>Total del día</td>${fechas.map((f) => html`<td class="c total-dia" data-fecha="${f}" data-max="${(jornadaDia.get(f) ?? 0) / 1000}">${horas(totalDia(f))}</td>`)}<td class="n">${horas(semanaResumen.imp)}</td></tr>
          </tfoot>
        </table>
      </div>
      ${editable && (filasOrden.length || filasAusencia.length)
        ? html`<div class="acciones">
            <button class="boton" id="guardar-horas">Guardar horas</button>
            <span class="aviso-exceso chip chip-mal" hidden></span>
            <input type="text" name="motivo" ${corrigiendo ? raw('required') : ''} placeholder="${corrigiendo ? 'Motivo de la corrección (obligatorio)' : 'Motivo si corriges horas ya guardadas (opcional)'}" style="max-width:380px">
          </div>`
        : ''}
    </form>

    ${!editable && !persona.propia ? html`<p class="muted">Vista de solo lectura: cada persona registra sus propias horas.</p>` : ''}
  `;
  return htmlResp(pagina(ctx, persona.propia ? 'Mis horas' : 'Horas', cuerpo, { activo: persona.propia ? 'horas' : 'equipo', ancho: true }));
});

post('/mis-horas', (ctx) => {
  const u = ctx.user!;
  const lunes = lunesPedido(ctx.form.get('semana'));
  const fechas = rangoFechas(lunes, sumarDias(lunes, 6));
  const volver = `/mis-horas?semana=${lunes}`;
  const n = Number(ctx.form.get('n') ?? 0);
  const motivo = (ctx.form.get('motivo') ?? '').trim();
  const pasada = lunes < lunesDe(hoyMadrid());
  if (pasada && ctx.form.get('correccion') !== '1') {
    return redirigir(conAviso(volver, 'error', 'Para corregir una semana anterior pulsa «Editar semana» y avisa al Lead de tu squad'));
  }
  if (pasada && !motivo) return redirigir(conAviso(`${volver}&editar=1`, 'error', 'Indica el motivo de la corrección'));
  const imputables = new Set(lineasImputables(u.id, lunes, sumarDias(lunes, 6)).map((l) => l.linea_id));
  const estadoProyecto = (lineaId: number) =>
    get<{ estado: string }>('SELECT p.estado FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id WHERE l.id = ?', lineaId)?.estado;

  let cambios = 0;
  const errores: string[] = [];
  // Todo o nada: si algo no es válido no se guarda ningún cambio de la semana.
  const DESHACER = new Error('deshacer');
  try {
  tx(() => {
    // Ausencias escritas en la hoja: vacío o 0 la quita; la jornada entera es «día completo».
    const diasAntes = new Map(diasPersona(u.id, lunes, sumarDias(lunes, 6)).map((d) => [d.fecha, d]));
    for (const tipo of ctx.form.getAll('aus').filter((t) => TIPOS_AUSENCIA.some((x) => x.tipo === t))) {
      const texto = TIPOS_AUSENCIA.find((x) => x.tipo === tipo)!.texto;
      for (const fecha of fechas) {
        const valor = ctx.form.get(`aus_${tipo}_${fecha}`);
        if (valor === null) continue; // celda deshabilitada
        const nuevo = valor.trim() === '' ? 0 : parseDuracion(valor);
        if (nuevo === null || nuevo < 0) {
          errores.push(`"${valor}" no es una duración válida (${texto}, ${formatFecha(fecha)})`);
          continue;
        }
        const d = diasAntes.get(fecha)!;
        const base = d.estado === 'sin_configurar' ? 0 : (d.baseMh ?? 0);
        const previa = get<{ id: number; mh: number | null }>('SELECT id, mh FROM ausencias WHERE persona_id = ? AND fecha = ? AND tipo = ?', u.id, fecha, tipo);
        const actual = previa ? (previa.mh ?? base) : 0;
        if (nuevo === actual) continue;
        if (nuevo === 0) {
          run('DELETE FROM ausencias WHERE id = ?', previa!.id);
          auditar({ autorId: u.id, entidad: 'ausencia', entidadId: previa!.id, accion: 'eliminar', antes: { fecha, tipo, mh: previa!.mh }, motivo: 'Desde Mis horas' });
        } else if (!base) {
          errores.push(`${formatDiaCorto(fecha)} no es laborable: no admite ${texto.toLowerCase()}`);
          continue;
        } else if (nuevo > base) {
          errores.push(`${formatDiaCorto(fecha)}: ${texto.toLowerCase()} de ${formatHoras(nuevo)} h y la jornada es de ${formatHoras(base)} h`);
          continue;
        } else {
          const mh = nuevo === base ? null : nuevo; // la jornada entera es día completo
          if (previa) run('UPDATE ausencias SET mh = ? WHERE id = ?', mh, previa.id);
          else run('INSERT INTO ausencias (persona_id, fecha, tipo, mh) VALUES (?, ?, ?, ?)', u.id, fecha, tipo, mh);
          auditar({ autorId: u.id, entidad: 'ausencia', entidadId: previa?.id ?? null, accion: previa ? 'modificar' : 'crear', antes: previa ?? undefined, despues: { fecha, tipo, mh }, motivo: 'Desde Mis horas' });
        }
        cambios++;
      }
    }
    for (let i = 0; i < n; i++) {
      const clave = parseClave(ctx.form.get(`k_${i}`) ?? '');
      if (!clave) continue;
      const nota = (ctx.form.get(`nota_${i}`) ?? '').trim();
      for (const fecha of fechas) {
        const texto = ctx.form.get(`h_${i}_${fecha}`);
        if (texto === null) continue; // celda deshabilitada
        const nuevo = texto.trim() === '' ? 0 : parseDuracion(texto);
        if (nuevo === null || nuevo < 0) {
          errores.push(`"${texto}" no es una duración válida (${formatFecha(fecha)})`);
          continue;
        }
        const existentes = all<Imp>(
          `SELECT id, mh, nota FROM imputaciones WHERE persona_id = ? AND fecha = ? AND linea_id = ?
           AND fase_id IS ? AND actividad_id IS ? AND perfil_id IS ?`,
          u.id, fecha, clave.linea, clave.fase, clave.actividad, clave.perfil,
        );
        const actual = existentes.reduce((s, e) => s + e.mh, 0);
        if (nuevo === actual) {
          if (nuevo > 0 && existentes.some((e) => e.nota !== nota)) {
            run(
              `UPDATE imputaciones SET nota = ?, actualizado = datetime('now') WHERE id IN (${existentes.map(() => '?').join(',')})`,
              nota,
              ...existentes.map((e) => e.id),
            );
          }
          continue;
        }
        const estado = estadoProyecto(clave.linea);
        if (estado === 'cerrado' || estado === 'cancelado') {
          errores.push('El proyecto está cerrado: hace falta reabrirlo para imputar');
          continue;
        }
        if (nuevo > actual && !imputables.has(clave.linea)) {
          errores.push('No tienes asignación vigente en ese proyecto');
          continue;
        }
        for (const e of existentes) run('DELETE FROM imputaciones WHERE id = ?', e.id);
        let nuevoId: number | null = null;
        if (nuevo > 0) {
          nuevoId = run(
            `INSERT INTO imputaciones (persona_id, fecha, linea_id, fase_id, actividad_id, perfil_id, mh, nota)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            u.id, fecha, clave.linea, clave.fase, clave.actividad, clave.perfil, nuevo, nota,
          );
        }
        auditar({
          autorId: u.id,
          entidad: 'imputacion',
          entidadId: nuevoId ?? existentes[0]?.id ?? null,
          accion: actual === 0 ? 'crear' : nuevo === 0 ? 'eliminar' : 'corregir',
          antes: actual ? { fecha, linea_id: clave.linea, mh: actual } : undefined,
          despues: nuevo ? { fecha, linea_id: clave.linea, mh: nuevo } : undefined,
          motivo: actual || pasada ? motivo : '',
        });
        cambios++;
      }
    }
    // Nunca más horas que el objetivo del día: sin horas extra ni horas en días exentos.
    for (const d of diasPersona(u.id, lunes, sumarDias(lunes, 6))) {
      const max = d.objetivoMh ?? 0;
      if (d.imputadoMh > max) {
        errores.push(
          max === 0
            ? `${formatDiaCorto(d.fecha)} no admite horas (${d.motivoExento === 'no_imputa' ? 'no imputas horas' : d.estado === 'sin_configurar' ? 'sin jornada o calendario' : d.festivoNombre ? 'festivo' : d.ausencias.length ? 'ausencia' : 'día no laborable'})`
            : `${formatDiaCorto(d.fecha)} quedaría con ${formatHoras(d.imputadoMh)} h y el máximo es ${formatHoras(max)} h`,
        );
      }
    }
    // Dedicación por cliente: en la semana, como mucho lo que le corresponde (horas fijas o objetivo × %).
    for (const l of limitesSemana(u.id, lunes)) {
      if (l.imputadoMh > l.maxMh) {
        errores.push(
          l.pct || l.horasSemana
            ? `En ${l.cliente} tienes ${l.horasSemana !== null ? `${String(l.horasSemana).replace('.', ',')} h por semana` : `un ${l.pct} %`} de dedicación: como mucho ${formatHoras(l.maxMh)} h esta semana y quedarían ${formatHoras(l.imputadoMh)} h`
            : `No tienes dedicación a ${l.cliente}: no puedes imputar en sus proyectos`,
        );
      }
    }
    if (errores.length) throw DESHACER;
    // Resumen de la corrección: es lo que ven los Leads del squad en sus avisos.
    if (pasada && cambios) {
      auditar({ autorId: u.id, entidad: 'semana', entidadId: u.id, accion: 'correccion_semana_pasada', despues: { semana: lunes, cambios }, motivo });
    }
  });
  } catch (e) {
    if (e !== DESHACER) throw e;
    return redirigir(conAviso(volver, 'error', `No se ha guardado nada. ${[...new Set(errores)].join('. ')}.`));
  }

  if (!cambios) return redirigir(conAviso(volver, 'ok', 'No había cambios.'));
  if (pasada) return redirigir(conAviso(volver, 'aviso', `Corrección guardada (${cambios} ${cambios === 1 ? 'cambio' : 'cambios'}). Acuérdate de avisar al Lead de tu squad.`));
  const semana = resumirDias(diasPersona(u.id, lunes, sumarDias(lunes, 6)));
  const guardado = `Horas guardadas (${cambios} ${cambios === 1 ? 'cambio' : 'cambios'}).`;
  if (semana.pendienteMh > 0) {
    return redirigir(conAviso(volver, 'aviso', `${guardado} Te faltan ${formatHoras(semana.pendienteMh)} h para completar las ${formatHoras(semana.objetivoMh)} h de la semana.`));
  }
  return redirigir(conAviso(volver, 'ok', `${guardado} Semana completa.`));
});

export function enlaceSemana(personaId: number | null, fecha: string): string {
  return `/mis-horas?semana=${lunesDe(fecha)}${personaId ? `&persona=${personaId}` : ''}`;
}
