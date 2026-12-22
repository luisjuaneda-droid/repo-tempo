// Enrutador mínimo sobre node:http: rutas con parámetros, formularios, cookies y estáticos.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import type { Raw } from './html.ts';
import { enUnidad, ErrorBaseDatos } from './db.ts';

export type Usuario = {
  id: number;
  nombre: string;
  usuario: string;
  rol: 'manager' | 'lead' | 'normal';
  admin?: number; // 1: Administración (solo Managers)
};

export type Ctx = {
  req: IncomingMessage;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  form: URLSearchParams;
  ficheros: Map<string, { nombre: string; contenido: Buffer }>;
  cookies: Record<string, string>;
  user: Usuario | null;
};

export type Respuesta = {
  status: number;
  headers: Record<string, string | string[]>;
  body: string | Buffer;
};

export class HttpError extends Error {
  status: number;
  constructor(status: number, mensaje: string) {
    super(mensaje);
    this.status = status;
  }
}

export const prohibido = (msg = 'No tienes permiso para esta acción') => new HttpError(403, msg);
export const noEncontrado = (msg = 'No encontrado') => new HttpError(404, msg);
export const peticionInvalida = (msg: string) => new HttpError(400, msg);

type Handler = (ctx: Ctx) => Respuesta | Promise<Respuesta>;
type Ruta = { metodo: string; patron: RegExp; claves: string[]; handler: Handler; publica: boolean };

const rutas: Ruta[] = [];

function registrar(metodo: string, path: string, handler: Handler, publica: boolean) {
  const claves: string[] = [];
  const patron = new RegExp(
    '^' + path.replace(/:(\w+)/g, (_, k) => (claves.push(k), '([^/]+)')) + '/?$',
  );
  rutas.push({ metodo, patron, claves, handler, publica });
}

export const get = (path: string, h: Handler, publica = false) => registrar('GET', path, h, publica);
export const post = (path: string, h: Handler, publica = false) => registrar('POST', path, h, publica);

export function htmlResp(body: Raw | string, status = 200, headers: Record<string, string | string[]> = {}): Respuesta {
  return {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
    body: typeof body === 'string' ? body : body.s,
  };
}

export function redirigir(location: string, headers: Record<string, string | string[]> = {}): Respuesta {
  return { status: 303, headers: { location, ...headers }, body: '' };
}

// Destino de vuelta dentro de Tempo. Rechaza cualquier valor que el navegador pueda leer como otra
// web: //fuera, /\fuera (la barra invertida cuenta como barra) o una URL absoluta.
export function destinoInterno(v: string | null | undefined, porDefecto = '/'): string {
  if (!v) return porDefecto;
  const limpio = v.trim();
  if (!limpio.startsWith('/') || limpio.startsWith('//') || limpio.includes('\\') || /[\u0000-\u001f\u007f]/.test(limpio)) return porDefecto;
  try {
    const base = 'https://tempo.invalid';
    const u = new URL(limpio, base);
    if (u.origin !== base) return porDefecto;
    return u.pathname + u.search + u.hash;
  } catch {
    return porDefecto;
  }
}

// Lo que se enseña si falla la base: el detalle (SQL, respuesta remota) queda en el registro.
export function mensajeBaseDatos(e: unknown): string {
  if (!(e instanceof ErrorBaseDatos)) return 'Error interno';
  const m = e.message;
  if (m.startsWith('No se ha podido guardar: hay demasiados cambios')) return m;
  if (m.startsWith('No se ha podido cargar la base de datos: cambia continuamente.')) return m;
  if (m === 'No se ha podido preparar la base de datos.') return m;
  if (m.startsWith('No se puede leer la base de datos')) return 'No se puede leer la base de datos';
  if (m.startsWith('No se ha podido guardar')) return 'No se ha podido guardar';
  return 'Error interno';
}

// Añade un aviso (?ok= o ?error=) a una URL de vuelta.
export function conAviso(location: string, tipo: 'ok' | 'error' | 'aviso', texto: string): string {
  const u = new URL(location, 'http://x');
  u.searchParams.set(tipo, texto);
  return u.pathname + u.search + u.hash;
}

export function descarga(nombre: string, tipo: string, body: string | Buffer): Respuesta {
  return {
    status: 200,
    headers: {
      'content-type': tipo,
      'content-disposition': `attachment; filename="${encodeURIComponent(nombre)}"`,
      'cache-control': 'no-store', // datos personales: que no se guarden en cachés intermedias
    },
    body,
  };
}

function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const parte of (h ?? '').split(';')) {
    const i = parte.indexOf('=');
    if (i > 0) out[parte.slice(0, i).trim()] = decodeURIComponent(parte.slice(i + 1).trim());
  }
  return out;
}

async function leerCuerpo(req: IncomingMessage): Promise<Buffer> {
  const trozos: Buffer[] = [];
  let total = 0;
  for await (const t of req) {
    total += t.length;
    if (total > 20 * 1024 * 1024) throw peticionInvalida('El fichero es demasiado grande');
    trozos.push(t as Buffer);
  }
  return Buffer.concat(trozos);
}

// multipart/form-data sencillo: campos de texto y ficheros.
function parseMultipart(cuerpo: Buffer, boundary: string, ctx: Ctx) {
  const sep = Buffer.from('--' + boundary);
  let pos = cuerpo.indexOf(sep);
  while (pos !== -1) {
    const inicio = pos + sep.length + 2;
    const fin = cuerpo.indexOf(sep, inicio);
    if (fin === -1) break;
    const parte = cuerpo.subarray(inicio, fin - 2);
    const corte = parte.indexOf('\r\n\r\n');
    if (corte > 0) {
      const cab = parte.subarray(0, corte).toString('utf8');
      const datos = parte.subarray(corte + 4);
      const nombre = /name="([^"]*)"/.exec(cab)?.[1];
      const fichero = /filename="([^"]*)"/.exec(cab)?.[1];
      if (nombre && fichero !== undefined) {
        if (fichero) ctx.ficheros.set(nombre, { nombre: fichero, contenido: Buffer.from(datos) });
      } else if (nombre) ctx.form.append(nombre, datos.toString('utf8'));
    }
    pos = fin;
  }
}

const TIPOS: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

export type OpcionesApp = {
  dirPublico: string;
  usuarioDeSesion: (token: string | undefined) => Usuario | null;
  paginaError: (ctx: Ctx, status: number, mensaje: string) => Respuesta;
  acceso?: { usuario: string; clave: string }; // usuario y contraseña de entrada (HTTP Basic) al abrirla en la red
};

export function crearServidor(opts: OpcionesApp) {
  return createServer(crearManejador(opts));
}

// El manejador de peticiones, sin servidor: lo usan crearServidor (en local) y Vercel.
export function crearManejador(opts: OpcionesApp) {
  const esperado = opts.acceso ? Buffer.from(`Basic ${Buffer.from(`${opts.acceso.usuario}:${opts.acceso.clave}`).toString('base64')}`) : null;
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (esperado) {
      const dado = Buffer.from(req.headers.authorization ?? '');
      if (dado.length !== esperado.length || !timingSafeEqual(dado, esperado)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Tempo", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Hace falta usuario y contraseña');
        return;
      }
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    // HEAD usa las mismas rutas que GET: el hosting comprueba así si hay página en /.
    const metodo = req.method === 'HEAD' ? 'GET' : req.method;
    const ctx: Ctx = {
      req,
      url,
      params: {},
      query: url.searchParams,
      form: new URLSearchParams(),
      ficheros: new Map(),
      cookies: parseCookies(req.headers.cookie),
      user: null,
    };
    let resp: Respuesta;
    if (metodo === 'GET' && (url.pathname === '/og.jpg' || url.pathname.startsWith('/static/'))) {
      const rutaEstatica = url.pathname === '/og.jpg' ? '/static/og.jpg' : url.pathname;
      resp = await estatico(opts.dirPublico, rutaEstatica).catch(() => ({ status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: 'No encontrado' }));
    } else {
      // El cuerpo se lee antes de la unidad: así la unidad se puede repetir si hay un conflicto.
      if (req.method === 'POST') {
        try {
          const tipo = req.headers['content-type'] ?? '';
          const cuerpo = await leerCuerpo(req);
          const b = /boundary=(.+)$/.exec(tipo)?.[1];
          if (tipo.startsWith('multipart/form-data') && b) parseMultipart(cuerpo, b, ctx);
          else ctx.form = new URLSearchParams(cuerpo.toString('utf8'));
        } catch (e) {
          res.writeHead(e instanceof HttpError ? e.status : 400, { ...SEGURIDAD, 'content-type': 'text/plain; charset=utf-8' });
          res.end(e instanceof Error ? e.message : 'Petición no válida');
          return;
        }
      }
      try {
        resp = await enUnidad(() => atender(ctx, opts));
      } catch (e) {
        // Sin base de datos no se puede pintar la página de error normal.
        console.error(e);
        const texto = mensajeBaseDatos(e);
        resp = { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5' }, body: `${texto}\n\nVuelve a intentarlo en unos segundos.` };
      }
    }
    res.writeHead(resp.status, { ...SEGURIDAD, ...resp.headers });
    res.end(req.method === 'HEAD' ? undefined : resp.body);
  };
}

async function estatico(dirPublico: string, pathname: string): Promise<Respuesta> {
  const nombre = pathname.slice('/static/'.length);
  if (!nombre || nombre.includes('..') || nombre.includes('/') || nombre.includes('\\')) throw noEncontrado();
  const embebido = (globalThis as { __TEMPO_PUBLICO?: Record<string, { tipo: string; base64: string }> }).__TEMPO_PUBLICO?.[nombre];
  if (embebido) {
    return {
      status: 200,
      headers: { 'content-type': embebido.tipo, 'cache-control': 'no-cache' },
      body: Buffer.from(embebido.base64, 'base64'),
    };
  }
  const ruta = normalize(join(dirPublico, nombre));
  if (!ruta.startsWith(dirPublico)) throw noEncontrado();
  const contenido = await readFile(ruta);
  return {
    status: 200,
    headers: { 'content-type': TIPOS[extname(ruta)] ?? 'application/octet-stream', 'cache-control': 'no-cache' },
    body: contenido,
  };
}

// Una petición dentro de su unidad de base de datos (ver db.ts).
async function atender(ctx: Ctx, opts: OpcionesApp): Promise<Respuesta> {
  const { req, url } = ctx;
  try {
    ctx.user = opts.usuarioDeSesion(ctx.cookies.sesion);
    const metodo = req.method === 'HEAD' ? 'GET' : req.method;
    const ruta = rutas.find((r) => r.metodo === metodo && r.patron.test(url.pathname));
    if (!ruta) throw noEncontrado('Página no encontrada');
    const m = ruta.patron.exec(url.pathname)!;
    ruta.claves.forEach((k, i) => (ctx.params[k] = decodeURIComponent(m[i + 1])));
    if (!ruta.publica && !ctx.user) return redirigir('/login?volver=' + encodeURIComponent(url.pathname + url.search));
    return await ruta.handler(ctx);
  } catch (e) {
    if (e instanceof ErrorBaseDatos) throw e;
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    // Los HttpError llevan un mensaje pensado para la persona; el resto, uno genérico.
    const mensaje = e instanceof HttpError ? e.message : 'Error interno';
    return opts.paginaError(ctx, status, mensaje);
  }
}

// Cabeceras de seguridad de todas las respuestas: solo se cargan recursos de la propia aplicación,
// no se puede incrustar en otra web y el navegador no adivina tipos de contenido.
const SEGURIDAD: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'x-robots-tag': 'noindex, nofollow', // que no aparezca en buscadores
};
