// Entrada: usuario (nombre.apellido) y contraseña. Con TEMPO_DEMO=1, además «Entrar en modo demo»
// (elegir la persona sin contraseña). «¿Has olvidado tu contraseña?» avisa a los Admins, que generan
// un enlace de un solo uso para crearla de nuevo (no se envían correos desde la aplicación).

import { all, get } from '../db.ts';
import { get as ruta, post, htmlResp, redirigir, conAviso, destinoInterno, noEncontrado, type Ctx } from '../http.ts';
import { crearSesion, cerrarSesion, NOMBRE_ROL } from '../auth.ts';
import { html, opciones, raw, type Raw } from '../html.ts';
import { pagina } from '../vistas/layout.ts';
import { cambiarClave, comprobarLogin, enlaceValido, ipDePeticion, LONGITUD_MINIMA, modoDemo, solicitarClave, usarEnlace } from '../servicios/acceso.ts';

type Fila = { id: number; nombre: string; rol: 'manager' | 'lead' | 'normal'; admin: number; cross: number; oficina: string | null };

const destinoSeguro = (v: string | null | undefined) => destinoInterno(v);
// Con HTTPS (la versión publicada, detrás de su proxy) la cookie solo viaja cifrada.
const seguro = (ctx: Ctx) => (ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
const cookieSesion = (ctx: Ctx, token: string) => `sesion=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${seguro(ctx)}`;

// Tarjeta centrada para las pantallas de entrada y contraseña.
function tarjetaAcceso(ctx: Ctx, titulo: string, cuerpo: Raw): Raw {
  return pagina(ctx, titulo, html`<div class="acceso"><div class="tarjeta acceso-tarjeta">${cuerpo}</div></div>`);
}

const campoClave = (nombre: string, etiqueta: string, autocompletar: string) =>
  html`<div><label for="${nombre}">${etiqueta}</label><input type="password" id="${nombre}" name="${nombre}" required autocomplete="${autocompletar}" ${nombre === 'clave' ? '' : raw(`minlength="${LONGITUD_MINIMA}"`)}></div>`;

function paginaLogin(ctx: Ctx) {
  const volver = destinoSeguro(ctx.query.get('volver'));
  const usuario = ctx.query.get('usuario') ?? '';
  return htmlResp(
    tarjetaAcceso(
      ctx,
      'Entrar',
      html`<h1>Entrar</h1>
          <p class="sub">Registro de horas</p>
          <form method="post" action="/login" class="campos-apilados">
            <input type="hidden" name="volver" value="${volver}">
            <div><label for="usuario">Usuario</label><input type="text" id="usuario" name="usuario" required autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="nombre.apellido" value="${usuario}" ${usuario ? '' : raw('autofocus')}></div>
            <div><label for="clave">Contraseña</label><input type="password" id="clave" name="clave" required autocomplete="current-password" ${usuario ? raw('autofocus') : ''}></div>
            <button class="boton">Entrar</button>
          </form>
          <p class="peq"><a href="/clave/olvidada${usuario ? `?usuario=${encodeURIComponent(usuario)}` : ''}">¿Has olvidado tu contraseña?</a></p>
          ${modoDemo() ? html`<p class="acceso-demo peq"><a href="/login/demo?volver=${encodeURIComponent(volver)}">Entrar en modo demo</a> <span class="muted">· eligiendo la persona, sin contraseña</span></p>` : ''}`,
    ),
  );
}

ruta('/login', (ctx) => paginaLogin(ctx), true);

// Modo demo: se elige con qué persona entrar para ver la aplicación con su tipo de usuario.
ruta(
  '/login/demo',
  (ctx) => {
    if (!modoDemo()) throw noEncontrado('El modo demo está desactivado');
    const personas = all<Fila>(
      `SELECT p.id, p.nombre, p.rol, p.admin,
         (SELECT COUNT(*) FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id WHERE ps.persona_id = p.id AND s.es_cross = 1 AND ps.hasta IS NULL) AS cross,
         (SELECT o.nombre FROM persona_oficinas po JOIN oficinas o ON o.id = po.oficina_id
          WHERE po.persona_id = p.id ORDER BY po.desde DESC LIMIT 1) AS oficina
       FROM personas p ORDER BY p.nombre`,
    );
    const volver = destinoSeguro(ctx.query.get('volver'));
    const boton = (p: Fila) => html`
      <button class="usuario-btn" name="persona_id" value="${p.id}">
        <span class="nombre">${p.nombre}</span>
        <span class="detalle">${NOMBRE_ROL[p.rol]}${p.cross && p.rol === 'lead' ? ' cross' : ''}${p.admin && p.rol === 'manager' ? ' · Admin' : ''} · ${p.oficina ?? ''}</span>
      </button>`;
    const grupo = (titulo: string, ps: Fila[]) =>
      ps.length ? html`<h3>${titulo}</h3><div class="grupo-usuarios">${ps.map(boton)}</div>` : '';
    const normales = personas.filter((p) => p.rol === 'normal');
    return htmlResp(
      pagina(
        ctx,
        'Modo demo',
        html`<div class="login">
          <p class="peq"><a href="/login">← Entrar con usuario y contraseña</a></p>
          <h1>Modo demo</h1>
          <p class="sub">Datos ficticios para probar Tempo: horas, vacaciones, ausencias, proyectos y avance.</p>
          <p class="sub">Sin contraseña: elige con qué persona quieres entrar para ver la aplicación con su tipo de usuario.</p>
          <form method="post" action="/login">
            <input type="hidden" name="volver" value="${volver}">
            ${grupo('Manager', personas.filter((p) => p.rol === 'manager'))}
            ${grupo('Lead', personas.filter((p) => p.rol === 'lead'))}
            ${grupo('Equipo (algunos)', normales.slice(0, 8))}
          </form>
          <form method="post" action="/login" class="tarjeta">
            <input type="hidden" name="volver" value="${volver}">
            <label for="persona">Cualquier otra persona</label>
            <div class="fila">
              <div style="flex:1"><select id="persona" name="persona_id">${opciones(
                personas.map((p) => ({ valor: p.id, texto: `${p.nombre} · ${NOMBRE_ROL[p.rol]}` })),
                null,
              )}</select></div>
              <button class="boton">Entrar</button>
            </div>
          </form>
        </div>`,
      ),
    );
  },
  true,
);

// Entrar: con usuario y contraseña o, en modo demo, con la persona elegida.
post(
  '/login',
  (ctx) => {
    const volver = destinoSeguro(ctx.form.get('volver'));
    let personaId: number;
    if (ctx.form.has('usuario')) {
      const usuario = (ctx.form.get('usuario') ?? '').trim().toLowerCase();
      const r = comprobarLogin(usuario, ctx.form.get('clave') ?? '', ipDePeticion(ctx.req));
      if (!r.ok) return redirigir(conAviso(`/login?usuario=${encodeURIComponent(usuario)}&volver=${encodeURIComponent(volver)}`, 'error', r.motivo));
      personaId = r.personaId;
    } else {
      if (!modoDemo()) return redirigir(conAviso('/login', 'error', 'Entra con tu usuario y contraseña'));
      personaId = Number(ctx.form.get('persona_id'));
      if (!get("SELECT id FROM personas WHERE id = ? AND (baja IS NULL OR baja >= date('now'))", personaId)) return redirigir('/login/demo');
    }
    return redirigir(volver, { 'set-cookie': cookieSesion(ctx, crearSesion(personaId)) });
  },
  true,
);

post(
  '/logout',
  (ctx) => {
    cerrarSesion(ctx.cookies.sesion);
    return redirigir('/login', { 'set-cookie': `sesion=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${seguro(ctx)}` });
  },
  true,
);

// ── «¿Has olvidado tu contraseña?» ─────────────────────────────────────────

ruta(
  '/clave/olvidada',
  (ctx) =>
    htmlResp(
      tarjetaAcceso(
        ctx,
        'Contraseña olvidada',
        html`<h1>¿Has olvidado tu contraseña?</h1>
          <p class="sub">Escribe tu usuario. Un Admin recibirá el aviso y te pasará un enlace para crear una nueva.</p>
          <form method="post" action="/clave/olvidada" class="campos-apilados">
            <div><label for="usuario">Usuario</label><input type="text" id="usuario" name="usuario" required autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="nombre.apellido" value="${ctx.query.get('usuario') ?? ''}" autofocus></div>
            <button class="boton">Pedir un enlace</button>
          </form>
          <p class="peq"><a href="/login">← Volver a entrar</a></p>`,
      ),
    ),
  true,
);

post(
  '/clave/olvidada',
  (ctx) => {
    solicitarClave(ctx.form.get('usuario') ?? '');
    // Siempre la misma respuesta, exista o no el usuario.
    return redirigir(conAviso('/login', 'ok', 'Si el usuario existe, un Admin ya tiene el aviso y te pasará un enlace para crear una contraseña nueva.'));
  },
  true,
);

// ── Crear o cambiar la contraseña con un enlace de un solo uso ─────────────

function formularioEnlace(ctx: Ctx, token: string, error = ''): Raw {
  const e = enlaceValido(token);
  if (!e) {
    return tarjetaAcceso(
      ctx,
      'Enlace no válido',
      html`<h1>Enlace no válido</h1><p>El enlace ya se ha usado, ha caducado o no es correcto. Pide otro a un Admin.</p><p class="peq"><a href="/login">← Volver a entrar</a></p>`,
    );
  }
  return tarjetaAcceso(
    ctx,
    'Crear contraseña',
    html`<h1>Crea tu contraseña</h1>
      <p class="sub">${e.nombre} · usuario <strong>${e.usuario}</strong></p>
      ${error ? html`<div class="aviso aviso-error" role="alert">${error}</div>` : ''}
      <form method="post" action="/clave/${token}" class="campos-apilados">
        <input type="text" name="usuario" value="${e.usuario}" autocomplete="username" hidden>
        ${campoClave('nueva', `Contraseña nueva (mínimo ${LONGITUD_MINIMA} caracteres)`, 'new-password')}
        ${campoClave('repetida', 'Repite la contraseña', 'new-password')}
        <button class="boton">Guardar contraseña</button>
      </form>
      <p class="peq muted">El enlace sirve una sola vez. Al guardar se cierran las sesiones abiertas con tu usuario.</p>`,
  );
}

ruta('/clave/:token', (ctx) => htmlResp(formularioEnlace(ctx, ctx.params.token)), true);

post(
  '/clave/:token',
  (ctx) => {
    const r = usarEnlace(ctx.params.token, ctx.form.get('nueva') ?? '', ctx.form.get('repetida') ?? '');
    if (!r.ok) return htmlResp(formularioEnlace(ctx, ctx.params.token, r.motivo), 400);
    return redirigir(conAviso(`/login?usuario=${encodeURIComponent(r.usuario)}`, 'ok', 'Contraseña guardada: ya puedes entrar'));
  },
  true,
);

// ── Cambiar la propia contraseña ───────────────────────────────────────────

ruta('/mi-clave', (ctx) => {
  const tiene = !!get<{ clave_hash: string | null }>('SELECT clave_hash FROM personas WHERE id = ?', ctx.user!.id)?.clave_hash;
  return htmlResp(
    pagina(
      ctx,
      'Mi contraseña',
      html`<h1>Mi contraseña</h1>
        <form method="post" action="/mi-clave" class="tarjeta campos-apilados" style="max-width:420px">
          <input type="text" name="usuario" value="${ctx.user!.usuario}" autocomplete="username" hidden>
          ${tiene ? campoClave('actual', 'Contraseña actual', 'current-password') : html`<p class="muted peq">Aún no tienes contraseña: crea una para poder entrar con tu usuario.</p>`}
          ${campoClave('nueva', `Contraseña nueva (mínimo ${LONGITUD_MINIMA} caracteres)`, 'new-password')}
          ${campoClave('repetida', 'Repite la contraseña', 'new-password')}
          <button class="boton">Guardar</button>
        </form>`,
    ),
  );
});

post('/mi-clave', (ctx) => {
  const error = cambiarClave(ctx.user!.id, ctx.form.get('actual') ?? '', ctx.form.get('nueva') ?? '', ctx.form.get('repetida') ?? '', ctx.cookies.sesion ?? '');
  return redirigir(conAviso('/mi-clave', error ? 'error' : 'ok', error ?? 'Contraseña guardada'));
});

// La dirección de Tempo tiene que responder con una página: sin sesión, la de entrar.
ruta('/', (ctx) => (ctx.user ? redirigir('/mis-horas') : paginaLogin(ctx)), true);

// Preferencia de tema visual (claro, oscuro o el del sistema), guardada en una cookie.
ruta(
  '/tema',
  (ctx) => {
    const valor = ctx.query.get('valor');
    const tema = valor === 'claro' || valor === 'oscuro' ? valor : 'sistema';
    const volver = ctx.query.get('volver') ?? '/';
    return redirigir(destinoSeguro(volver), {
      'set-cookie': `tema=${tema}; SameSite=Lax; Path=/; Max-Age=31536000`,
    });
  },
  true,
);
