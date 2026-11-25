// La aplicación (pantallas y opciones), sin servidor: la usan src/server.ts (en local) y
// src/vercel.ts (en Vercel).

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crearManejador, htmlResp, type OpcionesApp } from './http.ts';
import { usuarioDeSesion } from './auth.ts';
import { paginaError } from './vistas/layout.ts';

import './paginas/sesion.ts';
import './paginas/mis-horas.ts';
import './paginas/mi-calendario.ts';
import './paginas/proyectos.ts';
import './paginas/proyecto.ts';
import './paginas/equipo.ts';
import './paginas/squads.ts';
import './paginas/alertas.ts';
import './paginas/config.ts';
import './paginas/ayuda.ts';
import './paginas/preferencias.ts';
import './paginas/avance.ts';
import './paginas/tutorial.ts';

export const DIR_PUBLICO = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function opcionesApp(acceso?: OpcionesApp['acceso']): OpcionesApp {
  return {
    dirPublico: DIR_PUBLICO,
    usuarioDeSesion,
    paginaError: (ctx, status, mensaje) => htmlResp(paginaError(ctx, status, mensaje), status),
    acceso,
  };
}

export const crearApp = (acceso?: OpcionesApp['acceso']) => crearManejador(opcionesApp(acceso));
