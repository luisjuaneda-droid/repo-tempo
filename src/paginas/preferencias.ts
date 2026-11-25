// Preferencias personales: columnas visibles de las tablas, menú lateral plegado y orientación de la
// tabla de estimación por fase y perfil.

import { post, redirigir, conAviso, peticionInvalida } from '../http.ts';
import { guardarPreferencia, ordenManual, preferencia, tablaRegistrada } from '../servicios/preferencias.ts';
import { PREF_ORIENTACION } from '../vistas/estimacion.ts';

const rutaSegura = (v: string | null | undefined, porDefecto: string) => (v && v.startsWith('/') && !v.startsWith('//') ? v : porDefecto);

post('/preferencias/columnas', (ctx) => {
  const u = ctx.user!;
  const tabla = ctx.form.get('tabla') ?? '';
  const t = tablaRegistrada(tabla);
  if (!t) throw peticionInvalida('Tabla no válida');
  const volver = rutaSegura(ctx.form.get('volver'), t.ruta);
  if (ctx.form.get('accion') === 'restablecer') {
    guardarPreferencia(u.id, `columnas:${tabla}`, null);
    return redirigir(conAviso(volver, 'ok', 'Columnas restablecidas'));
  }
  const validas = new Set(t.columnas.filter((c) => !c.fija).map((c) => c.clave));
  const elegidas = ctx.form.getAll('col').filter((c) => validas.has(c));
  guardarPreferencia(u.id, `columnas:${tabla}`, JSON.stringify(elegidas));
  return redirigir(conAviso(volver, 'ok', 'Columnas guardadas'));
});

post('/preferencias/menu', (ctx) => {
  const u = ctx.user!;
  const plegado = preferencia(u.id, 'menu_plegado') === '1';
  guardarPreferencia(u.id, 'menu_plegado', plegado ? null : '1');
  return redirigir(rutaSegura(ctx.form.get('volver'), '/'));
});

// Tabla de estimación: fases en filas (por defecto) o perfiles en filas. Sin valor, la cambia.
post('/preferencias/estimacion', (ctx) => {
  const u = ctx.user!;
  const pedida = ctx.form.get('orientacion');
  const actual = preferencia(u.id, PREF_ORIENTACION) === 'perfiles' ? 'perfiles' : 'fases';
  const nueva = pedida === 'fases' || pedida === 'perfiles' ? pedida : actual === 'fases' ? 'perfiles' : 'fases';
  guardarPreferencia(u.id, PREF_ORIENTACION, nueva === 'fases' ? null : nueva);
  return redirigir(rutaSegura(ctx.form.get('volver'), '/proyectos'));
});

// Orden manual de las filas: la lista completa (al arrastrar) o mover una fila arriba o abajo.
post('/preferencias/filas', (ctx) => {
  const u = ctx.user!;
  const tabla = ctx.form.get('tabla') ?? '';
  const t = tablaRegistrada(tabla);
  if (!t) throw peticionInvalida('Tabla no válida');
  const volver = rutaSegura(ctx.form.get('volver'), t.ruta);
  // ids: el orden visible actual de la tabla (lo envía la página).
  let ids = [...new Set(ctx.form.getAll('id').map(Number).filter((x) => x > 0))];
  // mover: «id:arriba» o «id:abajo» (botones ↑ ↓ de cada fila).
  const [moverTexto, dir] = (ctx.form.get('mover') ?? '').split(':');
  const mover = Number(moverTexto);
  if (mover && (dir === 'arriba' || dir === 'abajo')) {
    const i = ids.indexOf(mover);
    const j = dir === 'arriba' ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < ids.length) [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  // Conserva al final los que la persona ya había ordenado y no están en esta vista (p. ej. filtrados).
  ids = [...ids, ...ordenManual(u.id, tabla).filter((x) => !ids.includes(x))];
  guardarPreferencia(u.id, `filas:${tabla}`, JSON.stringify(ids));
  guardarPreferencia(u.id, `orden:${tabla}`, JSON.stringify({ modo: 'manual' }));
  return redirigir(volver);
});
