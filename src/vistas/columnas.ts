// Selector de columnas visibles de una tabla y su orden (se guarda por persona), y la cabecera
// para ordenar las filas por columna.

import { html, raw, type Raw } from '../html.ts';
import type { Ctx } from '../http.ts';
import { columnasPermitidas, type Columna, type OrdenFilas } from '../servicios/preferencias.ts';

export function selectorColumnas(ctx: Ctx, tabla: string, columnas: Columna[], visibles: Columna[]): Raw {
  const ver = new Set(visibles.map((c) => c.clave));
  // Primero las visibles en su orden; después las ocultas.
  const elegibles = columnasPermitidas(ctx.user!, columnas).filter((c) => !c.fija);
  const lista = [...visibles.filter((c) => !c.fija), ...elegibles.filter((c) => !ver.has(c.clave))];
  return html`<details class="selector-columnas"><summary class="boton sec">Columnas</summary>
    <form method="post" action="/preferencias/columnas" class="tarjeta">
      <input type="hidden" name="tabla" value="${tabla}"><input type="hidden" name="volver" value="${ctx.url.pathname + ctx.url.search}">
      <p class="peq muted" style="margin-top:0">Marca las columnas que quieres ver y arrástralas (o usa ↑ ↓) para cambiar su orden. Se guarda para ti.</p>
      <div class="lista-columnas" data-ordenable>${lista.map(
        (c) => html`<div class="col-item" draggable="true"><span class="asa" aria-hidden="true">⠿</span>
          <label><input type="checkbox" name="col" value="${c.clave}" ${ver.has(c.clave) ? raw('checked') : ''}> ${c.titulo}</label>
          <span class="mover"><button type="button" class="enlace" data-mover="-1" aria-label="Subir ${c.titulo}">↑</button><button type="button" class="enlace" data-mover="1" aria-label="Bajar ${c.titulo}">↓</button></span></div>`,
      )}</div>
      <div class="fila" style="margin-top:10px"><button class="boton">Guardar</button><button class="boton sec" name="accion" value="restablecer">Restablecer</button></div>
    </form></details>`;
}

// Cabecera de una columna que ordena las filas al pulsarla (otra vez, al revés).
export function cabeceraOrdenable(ctx: Ctx, c: Columna & { th?: string; n?: boolean }, orden: OrdenFilas, clase: string): Raw {
  const activa = orden.modo === 'columna' && orden.clave === c.clave;
  const dir = activa && orden.dir === 'asc' ? 'desc' : 'asc';
  const q = new URLSearchParams(ctx.url.search);
  for (const k of ['ok', 'error', 'aviso']) q.delete(k);
  q.set('orden', c.clave);
  q.set('dir', dir);
  const flecha = activa ? (orden.dir === 'asc' ? ' ▲' : ' ▼') : '';
  return html`<th class="${clase}" title="${c.th ? `${c.th}. ` : ''}Pulsa para ordenar" ${activa ? raw(`aria-sort="${orden.dir === 'asc' ? 'ascending' : 'descending'}"`) : ''}><a class="ordenar ${activa ? 'activa' : ''}" href="?${q}">${c.titulo}${flecha}</a></th>`;
}
