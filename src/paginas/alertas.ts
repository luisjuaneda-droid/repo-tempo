// Página de avisos (RF24, RF37). El cálculo está en servicios/avisos.ts.

import { get as ruta, htmlResp } from '../http.ts';
import { html, chip } from '../html.ts';
import { pagina } from '../vistas/layout.ts';
import { calcularAvisos } from '../servicios/avisos.ts';

ruta('/alertas', (ctx) => {
  const avisos = calcularAvisos(ctx.user!);
  const orden = { mal: 0, aviso: 1, info: 2 } as const;
  avisos.sort((a, b) => orden[a.tono] - orden[b.tono]);
  const cuerpo = html`<h1>Avisos</h1>
    <p class="sub">Se calculan en el momento según los umbrales de Configuración. El envío por correo queda para una fase posterior.</p>
    ${avisos.length
      ? html`<div class="tabla-envoltura"><table><thead><tr><th>Tipo</th><th>Aviso</th><th>Por qué</th></tr></thead><tbody>
          ${avisos.map((a) => html`<tr><td>${chip(a.tipo, a.tono)}</td><td><a href="${a.enlace}">${a.texto}</a></td><td class="peq muted">${a.causa}</td></tr>`)}
        </tbody></table></div>`
      : html`<div class="aviso aviso-ok">Todo al día: no hay avisos.</div>`}`;
  return htmlResp(pagina(ctx, 'Avisos', cuerpo, { activo: 'alertas' }));
});
