import { html, raw, type Raw } from '../html.ts';
import { NOMBRE_ROL, puede, veEquipo, esLeadCross, esManager } from '../auth.ts';
import type { Ctx } from '../http.ts';
import { preferencia } from '../servicios/preferencias.ts';
import { resumenAvisos } from '../servicios/avisos.ts';
import { avancesQueFaltan } from '../servicios/avances.ts';
import { pasosTutorial } from '../servicios/tutorial.ts';
import { modoDemo } from '../servicios/acceso.ts';
import { avanceSemanalVencido, horaMadrid, hoyMadrid } from '../domain/fechas.ts';

type Bolita = { n: number; grave: boolean } | null;
// Bolita con el número de avisos: roja si alguno es grave.
const bolita = (b: Bolita) =>
  b && b.n ? html`<span class="bolita ${b.grave ? 'grave' : ''}" title="${b.n} ${b.n === 1 ? 'aviso' : 'avisos'}">${b.n > 99 ? '99+' : b.n}</span>` : '';

type Opciones = { activo?: string; ancho?: boolean };

export const NOMBRE_APP = 'Tempo';

// Páginas sin menú: la entrada y las de crear contraseña.
const sinMenu = (ruta: string) => ruta === '/' || ruta === '/login' || ruta.startsWith('/login/') || ruta.startsWith('/clave/');

// Marca neutra: un reloj dibujado y el nombre, sin logotipos de terceros.
function marca(): Raw {
  return html`<a class="marca" href="/mis-horas"><svg class="marca-logo" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><span>${NOMBRE_APP}</span></a>`;
}

// Menú según el rol: el Equipo solo tiene sus horas y su calendario; el Lead, además, su equipo,
// sus proyectos y el avance; el Manager, también los squads; el Admin, además, la configuración.
function nav(ctx: Ctx, activo: string | undefined, avances: Bolita): Raw {
  const u = ctx.user!;
  const enlaces: [string, string, string][] = [['horas', '/mis-horas', 'Mis horas'], ['calendario', '/mi-calendario', 'Mi calendario']];
  if (veEquipo(u)) enlaces.push(['equipo', '/equipo', 'Equipo'], ['proyectos', '/proyectos', 'Proyectos'], ['avance', '/avance', 'Avance semanal']);
  if (esManager(u)) enlaces.push(['squads', '/squads', 'Squads']);
  if (puede(u, 'admin')) enlaces.push(['config', '/config', 'Configuración']);
  return html`<nav class="nav" aria-label="Menú">${enlaces.map(
    ([k, href, texto]) => html`<a href="${href}" class="${k === activo ? 'activo' : ''}" ${k === activo ? raw('aria-current="page"') : ''}>${texto}${k === 'avance' ? bolita(avances) : ''}</a>`,
  )}</nav>`;
}

// Menú lateral, plegable; la preferencia se guarda para cada persona.
function lateral(ctx: Ctx, activo: string | undefined, plegado: boolean): Raw {
  const volver = ctx.url.pathname + ctx.url.search;
  // Avances de esta semana que faltan (Leads y Managers); en rojo pasado el plazo del jueves.
  const faltan = veEquipo(ctx.user) ? avancesQueFaltan(ctx.user!) : 0;
  const avances = faltan ? { n: faltan, grave: avanceSemanalVencido(hoyMadrid(), horaMadrid()) } : null;
  return html`<aside class="lateral">
    <form method="post" action="/preferencias/menu" class="plegar"><input type="hidden" name="volver" value="${volver}">
      <button class="enlace" title="${plegado ? 'Desplegar el menú' : 'Plegar el menú para tener más espacio'}" aria-label="${plegado ? 'Desplegar el menú' : 'Plegar el menú'}">${plegado ? '»' : '« Plegar'}</button></form>
    ${nav(ctx, activo, avances)}
    <a class="lateral-tutorial" href="/tutorial/empezar" title="Recorrido paso a paso por lo que vas a usar">▶ Tutorial</a>
  </aside>`;
}

// Tutorial: tarjeta del paso actual (la cookie «tutorial» guarda el número) y, la primera vez,
// una invitación a hacerlo.
function tutorial(ctx: Ctx): Raw | string {
  const u = ctx.user;
  if (!u) return '';
  const actual = ctx.url.pathname + ctx.url.search;
  const volver = encodeURIComponent(ctx.url.pathname);
  if (ctx.cookies.tutorial === undefined || ctx.cookies.tutorial === '') {
    if (ctx.cookies.tutorial_visto) return '';
    return html`<div class="tutorial-invitacion" role="note">¿Es tu primera vez? Haz el <strong>tutorial</strong>: en un par de minutos te enseña lo que vas a usar.
      <a class="boton peq" href="/tutorial/empezar">Empezar</a> <a class="enlace" href="/tutorial/salir?volver=${volver}">Ahora no</a></div>`;
  }
  const pasos = pasosTutorial(u);
  const i = Math.max(0, Math.min(pasos.length - 1, Number(ctx.cookies.tutorial) || 0));
  const p = pasos[i];
  const aqui = actual === p.ruta || ctx.url.pathname === p.ruta;
  return html`<aside class="tutorial" role="dialog" aria-label="Tutorial" ${aqui ? raw(`data-selector="${p.selector.replace(/"/g, '&quot;')}"`) : ''}>
    <div class="tutorial-cab"><span>Tutorial · paso ${i + 1} de ${pasos.length}</span><a class="enlace" href="/tutorial/salir?volver=${volver}" title="Salir del tutorial">✕</a></div>
    <h3>${p.titulo}</h3>
    <p>${p.texto}</p>
    ${aqui ? '' : html`<p class="peq muted">Este paso está en otra pantalla. <a href="/tutorial/paso?n=${i}">Ir a este paso</a></p>`}
    <div class="fila">${i > 0 ? html`<a class="boton sec peq" href="/tutorial/paso?n=${i - 1}">← Anterior</a>` : ''}
      ${i < pasos.length - 1 ? html`<a class="boton peq" href="/tutorial/paso?n=${i + 1}">Siguiente →</a>` : html`<a class="boton peq" href="/tutorial/salir?volver=${volver}">Terminar</a>`}</div>
  </aside>`;
}

// Apartado de la ayuda que corresponde a cada página (para el enlace de la cabecera).
function anclaAyuda(ruta: string): string {
  const pares: [string, string][] = [
    ['/mis-horas', 'mis-horas'],
    ['/mi-calendario', 'mi-calendario'],
    ['/equipo', 'equipo'],
    ['/alertas', 'avisos'],
    ['/avance', 'avance-semanal'],
    ['/proyectos/', 'ficha-proyecto'],
    ['/proyectos', 'proyectos'],
    ['/squads', 'squads'],
    ['/config', 'configuracion'],
  ];
  return pares.find(([p]) => ruta.startsWith(p))?.[1] ?? 'inicio';
}

export type Tema = 'claro' | 'oscuro' | 'sistema';

export function temaDe(ctx: Ctx): Tema {
  const t = ctx.cookies.tema;
  return t === 'claro' || t === 'oscuro' ? t : 'sistema';
}

function selectorTema(ctx: Ctx): Raw {
  const actual = temaDe(ctx);
  const q = new URLSearchParams(ctx.url.search);
  for (const k of ['ok', 'error', 'aviso']) q.delete(k);
  const volver = encodeURIComponent(ctx.url.pathname + (q.size ? `?${q}` : ''));
  const op = (valor: Tema, texto: string, titulo: string) =>
    html`<a href="/tema?valor=${valor}&volver=${volver}" class="${actual === valor ? 'activo' : ''}" title="${titulo}">${texto}</a>`;
  return html`<span class="tema" role="group" aria-label="Tema">${op('claro', '☀', 'Tema claro')}${op('oscuro', '☾', 'Tema oscuro')}${op('sistema', 'Auto', 'Según el sistema')}</span>`;
}

export function pagina(ctx: Ctx, titulo: string, cuerpo: Raw, o: Opciones = {}): Raw {
  const u = ctx.user;
  const tema = temaDe(ctx);
  const ok = ctx.query.get('ok');
  const error = ctx.query.get('error');
  const aviso = ctx.query.get('aviso');
  const conLateral = !!(u && !sinMenu(ctx.url.pathname));
  const plegado = conLateral && preferencia(u!.id, 'menu_plegado') === '1';
  const conAvisos = conLateral;
  const avisos = conAvisos ? resumenAvisos(u!) : null;
  return html`<!doctype html>
<html lang="es" ${tema === 'sistema' ? '' : raw(`data-theme="${tema === 'oscuro' ? 'dark' : 'light'}"`)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${titulo} · ${NOMBRE_APP}</title>
<meta property="og:title" content="${NOMBRE_APP}">
<meta property="og:image" content="/og.jpg">
<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/static/favicon.svg">
<link rel="stylesheet" href="/static/estilos.css">
<script src="/static/app.js" defer></script>
</head>
<body>
<header class="cabecera">
  ${marca()}
  <span class="hueco"></span>
  ${conAvisos ? html`<a class="campana ${o.activo === 'alertas' ? 'activo' : ''}" href="/alertas" title="Avisos" aria-label="Avisos${avisos?.n ? ` (${avisos.n})` : ''}">🔔${bolita(avisos)}</a>` : ''}
  ${u ? html`<a class="enlace-ayuda" href="/ayuda#${anclaAyuda(ctx.url.pathname)}" title="Ayuda de esta pantalla">? Ayuda</a>` : ''}
  ${selectorTema(ctx)}
  ${u
    ? html`<div class="usuario">
        <span class="usuario-nombre">${u.nombre}</span>
        <span class="chip chip-rol">${NOMBRE_ROL[u.rol]}${esLeadCross(u) ? ' cross' : ''}</span>${puede(u, 'admin') ? html` <span class="chip chip-rol" title="Administración: personas, accesos, calendarios y configuración">Admin</span>` : ''}
        <a class="enlace" href="/mi-clave" title="Cambiar tu contraseña">Contraseña</a>
        <form method="post" action="/logout"><button class="enlace" type="submit">Salir</button></form>
      </div>`
    : ''}
</header>
${modoDemo() ? html`<div class="banda-demo">Modo demo: se entra eligiendo la persona, sin contraseña</div>` : ''}
<div class="app ${conLateral ? 'con-lateral' : ''} ${plegado ? 'plegado' : ''}">
${conLateral ? lateral(ctx, o.activo, plegado) : ''}
<main class="${o.ancho ? 'ancho' : ''}">
  ${ok ? html`<div class="aviso aviso-ok" role="status">${ok}</div>` : ''}
  ${error ? html`<div class="aviso aviso-error" role="alert">${error}</div>` : ''}
  ${aviso ? html`<div class="aviso aviso-aviso" role="status">${aviso}</div>` : ''}
  ${conLateral ? tutorial(ctx) : ''}
  ${cuerpo}
</main>
</div>
</body>
</html>`;
}

export function paginaError(ctx: Ctx, status: number, mensaje: string): Raw {
  const titulo = status === 403 ? 'Sin permiso' : status === 404 ? 'No encontrado' : status === 400 ? 'Datos no válidos' : 'Error';
  return pagina(
    ctx,
    titulo,
    html`<h1>${titulo}</h1><p>${mensaje}</p><p><a href="/mis-horas">Volver al inicio</a></p>`,
  );
}

export function tabs(items: [string, string, boolean][]): Raw {
  return html`<div class="tabs">${items.map(([href, texto, act]) => html`<a href="${href}" class="${act ? 'activo' : ''}">${texto}</a>`)}</div>`;
}

export function barra(pctValor: number | null, opts: { umbral?: number } = {}): Raw {
  if (pctValor === null || !Number.isFinite(pctValor)) return raw('');
  const ancho = Math.max(0, Math.min(100, pctValor));
  const tono = pctValor > 100 ? 'mal' : pctValor >= (opts.umbral ?? 85) ? 'aviso' : 'ok';
  return html`<span class="barra"><span class="barra-relleno barra-${tono}" style="width:${ancho.toFixed(1)}%"></span></span>`;
}
