// Bajar el % de avance de algo ya guardado pide confirmación a cualquiera que lo cambie. En el
// navegador lo pregunta un aviso al guardar (app.js); si llega sin confirmar, esta página lo pide.

import { html, pct } from '../html.ts';
import { htmlResp, type Ctx, type Respuesta } from '../http.ts';
import { pagina } from './layout.ts';

export type Bajada = { nombre: string; antes: number; despues: number };

export function confirmarBajadas(ctx: Ctx, bajadas: Bajada[]): Respuesta | null {
  if (!bajadas.length || ctx.form.get('confirmar_bajada') === '1') return null;
  const ocultos = [...ctx.form].map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`);
  // «No, volver»: a la pestaña Avance del proyecto o a Avance semanal, sin guardar nada.
  const proyecto = /^\/proyectos\/(\d+)/.exec(ctx.url.pathname)?.[1];
  const volver = proyecto ? `/proyectos/${proyecto}?tab=avance` : '/avance';
  return htmlResp(
    pagina(
      ctx,
      'Confirmar bajada de avance',
      html`<div class="tarjeta" style="max-width:720px">
        <h2 style="margin-top:0">Estás bajando el avance</h2>
        <p>Vas a reducir el % de avance que ya estaba guardado:</p>
        <ul>${bajadas.map((b) => html`<li><strong>${b.nombre}</strong>: de ${pct(b.antes, 0)} a ${pct(b.despues, 0)}</li>`)}</ul>
        <p>¿Seguro que quieres hacer el cambio?</p>
        <form method="post" action="${ctx.url.pathname}" class="fila">${ocultos}
          <input type="hidden" name="confirmar_bajada" value="1">
          <button class="boton">Sí, guardar</button>
          <a class="boton sec" href="${volver}">No, volver</a>
        </form>
      </div>`,
    ),
  );
}
