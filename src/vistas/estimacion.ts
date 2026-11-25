// Tabla de la estimación por fase y perfil (FE, BE, PO, QA…) en MD. Se usa al crear el proyecto,
// al crear o revisar una versión del presupuesto y para corregir el desglose de la vigente.
// Los campos se llaman d_<fase>_<perfil> (siempre la fase primero, se vea como se vea la tabla).
// Una fase o perfil nuevo lleva la clave n<i> y su nombre en nf_n<i> / np_n<i>: se crea en el
// catálogo al guardar. En el navegador (app.js) se pueden añadir o quitar fases y perfiles y girar
// la tabla (fases o perfiles en columnas); sin JavaScript se ve y se rellena tal cual.

import { all, auditar, get, run } from '../db.ts';
import { html, md, numInput, parseNumero, type Raw } from '../html.ts';
import { peticionInvalida } from '../http.ts';
import { horasAMh, mdDesdeMh } from '../domain/horas.ts';
import { catalogo, type ItemCatalogo } from '../servicios/catalogos.ts';
import { preferencia } from '../servicios/preferencias.ts';

export type FilaDesglose = { fase: number; perfil: number; mh: number };
type Clave = number | string; // id del catálogo o nombre de uno nuevo
export type FilaLeida = { fase: Clave; perfil: Clave; mh: number };

// Orientación de cada persona: 'fases' = una fila por fase (perfiles en columnas); 'perfiles' = al revés.
export const PREF_ORIENTACION = 'estimacion_orientacion';
export const orientacionDe = (personaId: number) => (preferencia(personaId, PREF_ORIENTACION) === 'perfiles' ? 'perfiles' : 'fases');

// det: mh por "fase|perfil". Se muestran las fases y perfiles con algún valor; si no hay ninguno,
// todos los activos del catálogo.
export function rejillaEstimacion(
  H: number,
  // pie: texto tras el total; volver: página a la que vuelve «Girar» sin JavaScript (la tabla va siempre
// dentro de un formulario: el botón lo envía a las preferencias con formaction).
  opts: { det?: Map<string, number>; editable?: boolean; pie?: string; personaId: number; volver: string },
): Raw {
  const det = opts.det ?? new Map<string, number>();
  const editable = opts.editable ?? true;
  const orientacion = orientacionDe(opts.personaId);
  const usados = (tipo: 'fase' | 'perfil', i: 0 | 1) => {
    const todos = catalogo(tipo, false);
    const conValor = new Set([...det.keys()].filter((k) => det.get(k)).map((k) => Number(k.split('|')[i])));
    return conValor.size ? todos.filter((x) => conValor.has(x.id)) : todos.filter((x) => x.activo);
  };
  const fases = usados('fase', 0);
  const perfiles = usados('perfil', 1);
  const valores = Object.fromEntries([...det].filter(([, mh]) => mh).map(([k, mh]) => [k, Math.round(mdDesdeMh(mh, H) * 100) / 100]));
  const lista = (xs: ItemCatalogo[]) => JSON.stringify(xs.map((x) => ({ k: String(x.id), n: x.nombre })));
  // Sin JavaScript: la tabla en la orientación de la persona.
  const [filas, cols] = orientacion === 'fases' ? [fases, perfiles] : [perfiles, fases];
  const clave = (f: ItemCatalogo, c: ItemCatalogo) => (orientacion === 'fases' ? `${f.id}|${c.id}` : `${c.id}|${f.id}`);
  const total = (ks: string[]) => ks.reduce((s, k) => s + (det.get(k) ?? 0), 0);
  const celdaTotal = (mh: number) => html`<td class="n">${mh ? md(mdDesdeMh(mh, H)) : ''}</td>`;
  return html`<div class="rejilla-est" data-rejilla-estimacion data-editable="${editable ? '1' : ''}" data-orientacion="${orientacion}"
      data-fases="${lista(fases)}" data-perfiles="${lista(perfiles)}" data-cat-fases="${lista(catalogo('fase'))}" data-cat-perfiles="${lista(catalogo('perfil'))}"
      data-valores="${JSON.stringify(valores)}" data-pie="${opts.pie ?? ''}">
    <div class="tabla-envoltura"><table class="rejilla-estimacion">
      <thead><tr><th>${orientacion === 'fases' ? 'Fase \\ Perfil' : 'Perfil \\ Fase'}</th>${cols.map((c) => html`<th class="n">${c.nombre}</th>`)}<th class="n">Total</th></tr></thead>
      <tbody>${filas.map((f) => html`<tr><td>${f.nombre}</td>${cols.map((c) => {
        const v = det.get(clave(f, c));
        const [fa, pe] = orientacion === 'fases' ? [f, c] : [c, f];
        return html`<td class="n">${editable
          ? html`<input type="text" style="width:64px;text-align:right" name="d_${fa.id}_${pe.id}" value="${v ? numInput(mdDesdeMh(v, H), 2) : ''}" inputmode="decimal" aria-label="${fa.nombre} · ${pe.nombre} (MD)">`
          : v ? md(mdDesdeMh(v, H)) : ''}</td>`;
      })}${celdaTotal(total(cols.map((c) => clave(f, c))))}</tr>`)}</tbody>
      <tfoot><tr><td>Total</td>${cols.map((c) => celdaTotal(total(filas.map((f) => clave(f, c)))))}
        <td class="n"><strong>${md(mdDesdeMh([...det.values()].reduce((s, x) => s + x, 0), H))}</strong>${opts.pie ?? ''}</td></tr></tfoot>
    </table></div>
    <div class="fila rejilla-controles" hidden></div>
    <button class="boton sec peq rejilla-sin-js" formaction="/preferencias/estimacion" formnovalidate name="volver" value="${opts.volver}">⟲ Girar</button>
  </div>`;
}

// Lee la tabla del formulario (MD → milihoras). null si no viene ningún campo d_.
export function leerRejilla(form: URLSearchParams, H: number): FilaLeida[] | null {
  let hay = false;
  const filas: FilaLeida[] = [];
  const claveDe = (k: string, prefijo: 'nf' | 'np'): Clave => {
    if (/^\d+$/.test(k)) return Number(k);
    const nombre = (form.get(`${prefijo}_${k}`) ?? '').trim().replace(/\s+/g, ' ');
    if (!nombre) throw peticionInvalida(`Falta el nombre de ${prefijo === 'nf' ? 'la fase' : 'el perfil'} nuevo`);
    if (nombre.length > 40) throw peticionInvalida(`«${nombre.slice(0, 40)}…» es demasiado largo`);
    return nombre;
  };
  for (const [k, val] of form) {
    const m = /^d_(\d+|n\d+)_(\d+|n\d+)$/.exec(k);
    if (!m) continue;
    hay = true;
    if (!val.trim()) continue;
    const n = parseNumero(val);
    if (n === null || n < 0) throw peticionInvalida(`"${val}" no es un número válido`);
    if (n > 0) filas.push({ fase: claveDe(m[1], 'nf'), perfil: claveDe(m[2], 'np'), mh: horasAMh(n * H) });
  }
  return hay ? filas : null;
}

export const totalRejillaMd = (filas: { mh: number }[], H: number) => mdDesdeMh(filas.reduce((s, f) => s + f.mh, 0), H);

// Pasa las claves a ids del catálogo: las fases o perfiles nuevos se crean (o se reutiliza uno con
// el mismo nombre). Llamar dentro de la transacción que guarda el desglose.
export function resolverRejilla(filas: FilaLeida[], autorId: number): FilaDesglose[] {
  const id = (tipo: 'fase' | 'perfil', c: Clave): number => {
    if (typeof c === 'number') {
      if (!get('SELECT 1 FROM catalogo WHERE id = ? AND tipo = ?', c, tipo)) throw peticionInvalida(`${tipo === 'fase' ? 'Fase' : 'Perfil'} no válido`);
      return c;
    }
    const existente = get<{ id: number; activo: number }>('SELECT id, activo FROM catalogo WHERE tipo = ? AND lower(nombre) = lower(?)', tipo, c);
    if (existente) {
      if (!existente.activo) run('UPDATE catalogo SET activo = 1 WHERE id = ?', existente.id);
      return existente.id;
    }
    const orden = (all<{ o: number }>('SELECT COALESCE(MAX(orden), 0) AS o FROM catalogo WHERE tipo = ?', tipo)[0]?.o ?? 0) + 1;
    const nuevo = run('INSERT INTO catalogo (tipo, nombre, orden) VALUES (?, ?, ?)', tipo, c, orden);
    auditar({ autorId, entidad: 'catalogo', entidadId: nuevo, accion: 'crear', despues: { tipo, nombre: c }, motivo: 'Añadido desde la estimación por fase y perfil' });
    return nuevo;
  };
  // Si la misma celda llega dos veces (p. ej. un perfil nuevo que ya existía), se suman.
  const suma = new Map<string, FilaDesglose>();
  for (const f of filas) {
    const x = { fase: id('fase', f.fase), perfil: id('perfil', f.perfil), mh: f.mh };
    const k = `${x.fase}|${x.perfil}`;
    const prev = suma.get(k);
    if (prev) prev.mh += x.mh;
    else suma.set(k, x);
  }
  return [...suma.values()];
}
