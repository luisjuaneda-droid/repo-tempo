// Acceso con usuario (nombre.apellido) y contraseña, sin servicios de pago ni envío de correos:
// - Nadie se da de alta solo: un Admin crea a la persona y le genera un enlace de un solo uso que
//   caduca para que ponga su contraseña; se lo pasa por Teams o en persona. Igual para cambiarla.
// - Las contraseñas se guardan cifradas con scrypt (node:crypto), con sal propia.
// - Tras 5 intentos fallidos seguidos, el usuario queda bloqueado 15 minutos.
// - Tras 20 intentos fallidos desde la misma dirección de red, esa dirección queda bloqueada 15 minutos.
// - «¿Has olvidado tu contraseña?» deja un aviso a los Admins.
// - El modo demo (elegir la persona sin contraseña) solo existe si se arranca con TEMPO_DEMO=1.

import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { all, auditar, enUnidad, get, run, tx } from '../db.ts';

export const LONGITUD_MINIMA = 10;
const HORAS_ENLACE = 72;
const MAX_FALLOS = 5;
const MAX_FALLOS_IP = 20;
const BLOQUEO_MS = 15 * 60 * 1000;
const publicado = Boolean(process.env.CURSOR_APP_ID) || Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production';

const b64 = (b: Buffer) => b.toString('base64url');

export function cifrarClave(clave: string): string {
  const sal = randomBytes(16);
  return `scrypt$${b64(sal)}$${b64(scryptSync(clave, sal, 64))}`;
}

function claveCorrecta(clave: string, guardada: string): boolean {
  const [alg, sal, hash] = guardada.split('$');
  if (alg !== 'scrypt' || !sal || !hash) return false;
  const esperado = Buffer.from(hash, 'base64url');
  const dado = scryptSync(clave, Buffer.from(sal, 'base64url'), esperado.length);
  return timingSafeEqual(dado, esperado);
}

// Para que un usuario que no existe tarde lo mismo que uno que sí.
const CLAVE_FALSA = cifrarClave(randomBytes(12).toString('hex'));

// Validación de una contraseña nueva. Devuelve el motivo si no vale.
export function problemaClave(clave: string, repetida: string, usuario: string): string | null {
  if (clave !== repetida) return 'Las dos contraseñas no coinciden';
  if (clave.length < LONGITUD_MINIMA) return `La contraseña debe tener al menos ${LONGITUD_MINIMA} caracteres`;
  const c = clave.toLowerCase();
  if (c.includes(usuario.toLowerCase()) || usuario.split(/[._-]/).some((parte) => parte.length >= 3 && c.includes(parte))) return 'La contraseña no puede contener tu usuario ni tu nombre';
  return null;
}

// Usuario propuesto a partir del nombre: la primera palabra y la siguiente que no sea una partícula
// («Ana de la Fuente» → ana.fuente). Es solo una propuesta: el Admin la puede cambiar.
const PARTICULAS = new Set(['de', 'del', 'la', 'las', 'los', 'y']);
export function usuarioPropuesto(nombre: string): string {
  const partes = nombre
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const apellido = partes.slice(1).find((x) => !PARTICULAS.has(x));
  return apellido ? `${partes[0]}.${apellido}` : partes[0] ?? '';
}

export const usuarioValido = (u: string) => /^[a-z0-9][a-z0-9._-]{1,39}$/.test(u);

// ── Entrar ─────────────────────────────────────────────────────────────────

const fallosDe = (usuario: string) => get<{ n: number; hasta: number }>('SELECT n, hasta FROM intentos_entrada WHERE usuario = ?', usuario);
const fallosIpDe = (ip: string) => get<{ n: number; hasta: number }>('SELECT n, hasta FROM intentos_entrada_ip WHERE ip = ?', ip);
const olvidarFallo = (usuario: string) => run('DELETE FROM intentos_entrada WHERE usuario = ?', usuario);
const bloqueado = (f: { n: number; hasta: number } | undefined, max: number) => Boolean(f && f.n >= max && Date.now() < f.hasta);

const normalizarIp = (ip: string) => ip.replace(/^::ffff:/i, '').trim().slice(0, 80) || 'desconocida';

// Dirección de quien entra. En la versión publicada el hosting pone la IP real al final de
// X-Forwarded-For; en local se usa la de la conexión, para que no se pueda falsear la cabecera.
export function ipDePeticion(req: IncomingMessage): string {
  if (publicado) {
    const xf = req.headers['x-forwarded-for'];
    const lista = (Array.isArray(xf) ? xf.join(',') : (xf ?? ''))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (lista.length) return normalizarIp(lista[lista.length - 1]!);
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return normalizarIp(real);
  }
  return normalizarIp(req.socket.remoteAddress ?? 'desconocida');
}

function anotarFalloIp(ip: string, fi: { n: number; hasta: number } | undefined): void {
  const ahora = Date.now();
  const ni = fi && ahora < fi.hasta ? fi.n + 1 : 1;
  run('DELETE FROM intentos_entrada_ip WHERE hasta < ?', ahora);
  run('INSERT INTO intentos_entrada_ip (ip, n, hasta) VALUES (?, ?, ?) ON CONFLICT(ip) DO UPDATE SET n = excluded.n, hasta = excluded.hasta', ip, ni, ahora + BLOQUEO_MS);
}

export type ResultadoLogin = { ok: true; personaId: number } | { ok: false; motivo: string };

export function comprobarLogin(usuarioDado: string, clave: string, ipDada = ''): ResultadoLogin {
  const usuario = usuarioDado.trim().toLowerCase();
  const ip = normalizarIp(ipDada);
  const generico = { ok: false as const, motivo: 'Usuario o contraseña incorrectos' };
  const demasiados = { ok: false as const, motivo: 'Demasiados intentos fallidos: vuelve a probar dentro de 15 minutos' };
  if (!usuario || !clave || usuario.length > 60) return generico;
  const f = fallosDe(usuario);
  const fi = fallosIpDe(ip);
  if (bloqueado(fi, MAX_FALLOS_IP)) return demasiados;
  if (bloqueado(f, MAX_FALLOS)) {
    anotarFalloIp(ip, fi);
    return demasiados;
  }
  const p = get<{ id: number; clave_hash: string | null }>("SELECT id, clave_hash FROM personas WHERE usuario = ? AND (baja IS NULL OR baja >= date('now'))", usuario);
  const correcta = claveCorrecta(clave, p?.clave_hash ?? CLAVE_FALSA) && !!p?.clave_hash;
  if (!correcta) {
    const ahora = Date.now();
    const n = f && ahora < f.hasta ? f.n + 1 : 1;
    run('DELETE FROM intentos_entrada WHERE hasta < ?', ahora);
    run('INSERT INTO intentos_entrada (usuario, n, hasta) VALUES (?, ?, ?) ON CONFLICT(usuario) DO UPDATE SET n = excluded.n, hasta = excluded.hasta', usuario, n, ahora + BLOQUEO_MS);
    anotarFalloIp(ip, fi);
    return generico;
  }
  if (f) olvidarFallo(usuario);
  return { ok: true, personaId: p!.id };
}

// Solo para tests: olvida los intentos fallidos.
export const olvidarFallos = () =>
  enUnidad(() => {
    run('DELETE FROM intentos_entrada');
    run('DELETE FROM intentos_entrada_ip');
  });

// ── Enlaces para crear o cambiar la contraseña ─────────────────────────────

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

// Genera un enlace nuevo (anula los anteriores sin usar) y marca atendidas sus solicitudes.
export function generarEnlace(personaId: number, autorId: number): { token: string; expira: string } {
  const token = randomBytes(32).toString('base64url');
  const expira = new Date(Date.now() + HORAS_ENLACE * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
  tx(() => {
    run("UPDATE enlaces_clave SET usado = datetime('now') WHERE persona_id = ? AND usado IS NULL", personaId);
    const id = run('INSERT INTO enlaces_clave (persona_id, token_hash, expira, autor_id) VALUES (?, ?, ?, ?)', personaId, hashToken(token), expira, autorId);
    run("UPDATE solicitudes_clave SET atendida = datetime('now') WHERE persona_id = ? AND atendida IS NULL", personaId);
    auditar({ autorId, entidad: 'acceso', entidadId: id, accion: 'enlace de contraseña', despues: { persona_id: personaId, expira } });
  });
  return { token, expira };
}

export function enlaceValido(token: string): { id: number; persona_id: number; nombre: string; usuario: string } | undefined {
  return get(
    `SELECT e.id, e.persona_id, p.nombre, p.usuario FROM enlaces_clave e JOIN personas p ON p.id = e.persona_id
     WHERE e.token_hash = ? AND e.usado IS NULL AND e.expira > datetime('now') AND (p.baja IS NULL OR p.baja >= date('now'))`,
    hashToken(token),
  );
}

// Guarda la contraseña nueva con un enlace válido; cierra las sesiones abiertas de esa persona.
export function usarEnlace(token: string, clave: string, repetida: string): { ok: true; usuario: string } | { ok: false; motivo: string } {
  const e = enlaceValido(token);
  if (!e) return { ok: false, motivo: 'El enlace no es válido, ya se ha usado o ha caducado. Pide otro a un Admin.' };
  const problema = problemaClave(clave, repetida, e.usuario);
  if (problema) return { ok: false, motivo: problema };
  tx(() => {
    run('UPDATE personas SET clave_hash = ? WHERE id = ?', cifrarClave(clave), e.persona_id);
    run("UPDATE enlaces_clave SET usado = datetime('now') WHERE id = ?", e.id);
    run('DELETE FROM sesiones WHERE persona_id = ?', e.persona_id);
    auditar({ autorId: e.persona_id, entidad: 'acceso', entidadId: e.persona_id, accion: 'contraseña guardada', motivo: 'Con enlace de un solo uso' });
  });
  olvidarFallo(e.usuario);
  return { ok: true, usuario: e.usuario };
}

// Cambio de la propia contraseña, sabiendo la actual.
// Cierra las demás sesiones de la persona (deja la de quien la cambia).
export function cambiarClave(personaId: number, actual: string, nueva: string, repetida: string, sesionActual = ''): string | null {
  const p = get<{ usuario: string; clave_hash: string | null }>('SELECT usuario, clave_hash FROM personas WHERE id = ?', personaId);
  if (!p) return 'Persona no encontrada';
  if (p.clave_hash && !claveCorrecta(actual, p.clave_hash)) return 'La contraseña actual no es correcta';
  const problema = problemaClave(nueva, repetida, p.usuario);
  if (problema) return problema;
  tx(() => {
    run('UPDATE personas SET clave_hash = ? WHERE id = ?', cifrarClave(nueva), personaId);
    run('DELETE FROM sesiones WHERE persona_id = ? AND token <> ?', personaId, sesionActual);
    auditar({ autorId: personaId, entidad: 'acceso', entidadId: personaId, accion: 'contraseña cambiada' });
  });
  return null;
}

// ── «¿Has olvidado tu contraseña?» ─────────────────────────────────────────

// Si el usuario existe, deja una solicitud para los Admins (una pendiente por persona). La respuesta
// a quien la pide es siempre la misma, exista o no el usuario.
export function solicitarClave(usuarioDado: string): void {
  const p = get<{ id: number }>("SELECT id FROM personas WHERE usuario = ? AND (baja IS NULL OR baja >= date('now'))", usuarioDado.trim().toLowerCase());
  if (!p || get('SELECT 1 FROM solicitudes_clave WHERE persona_id = ? AND atendida IS NULL', p.id)) return;
  tx(() => {
    const id = run('INSERT INTO solicitudes_clave (persona_id) VALUES (?)', p.id);
    auditar({ autorId: null, entidad: 'acceso', entidadId: id, accion: 'solicitud de contraseña', despues: { persona_id: p.id } });
  });
}

export function solicitudesPendientes(): { persona_id: number; nombre: string; creado: string }[] {
  return all(
    `SELECT s.persona_id, p.nombre, s.creado FROM solicitudes_clave s JOIN personas p ON p.id = s.persona_id
     WHERE s.atendida IS NULL ORDER BY s.creado`,
  );
}

// ── Estado y modo demo ─────────────────────────────────────────────────────

export type EstadoAcceso = 'activo' | 'enlace' | 'sin_clave';

export function estadosAcceso(): Map<number, EstadoAcceso> {
  return new Map(
    all<{ id: number; estado: EstadoAcceso }>(
      `SELECT p.id, CASE WHEN p.clave_hash IS NOT NULL THEN 'activo'
         WHEN EXISTS (SELECT 1 FROM enlaces_clave e WHERE e.persona_id = p.id AND e.usado IS NULL AND e.expira > datetime('now')) THEN 'enlace'
         ELSE 'sin_clave' END AS estado FROM personas p`,
    ).map((r) => [r.id, r.estado]),
  );
}

export const TEXTO_ACCESO: Record<EstadoAcceso, string> = { activo: 'Con contraseña', enlace: 'Enlace enviado', sin_clave: 'Sin contraseña' };

// Entrar eligiendo la persona, sin contraseña: solo para probar con datos ficticios. Nunca se activa
// desde la aplicación, para que no se pueda encender por error en la versión publicada.
export const modoDemo = () => process.env.TEMPO_DEMO === '1';
