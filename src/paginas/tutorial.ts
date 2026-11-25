// Modo tutorial: empezar, moverse entre pasos y salir. El paso actual va en la cookie «tutorial».

import { get as ruta, redirigir } from '../http.ts';
import { pasosTutorial } from '../servicios/tutorial.ts';

const cookie = (nombre: string, valor: string, maxAge: number) => `${nombre}=${valor}; SameSite=Lax; Path=/; Max-Age=${maxAge}`;

function irA(n: number, ctx: Parameters<Parameters<typeof ruta>[1]>[0]) {
  const pasos = pasosTutorial(ctx.user!);
  const i = Math.max(0, Math.min(pasos.length - 1, n));
  return redirigir(pasos[i].ruta, { 'set-cookie': [cookie('tutorial', String(i), 86400), cookie('tutorial_visto', '1', 31536000)] });
}

ruta('/tutorial/empezar', (ctx) => irA(0, ctx));
ruta('/tutorial/paso', (ctx) => irA(Number(ctx.query.get('n')) || 0, ctx));

// Salir (o «Ahora no»): no vuelve a ofrecerse.
ruta('/tutorial/salir', (ctx) => {
  const volver = ctx.query.get('volver') ?? '/';
  return redirigir(volver.startsWith('/') && !volver.startsWith('//') ? volver : '/', {
    'set-cookie': [cookie('tutorial', '', 0), cookie('tutorial_visto', '1', 31536000)],
  });
});
