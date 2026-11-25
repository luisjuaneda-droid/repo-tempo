import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crearServidor, htmlResp } from './http.ts';
import { usuarioDeSesion } from './auth.ts';
import { paginaError } from './vistas/layout.ts';
import { estaVacia, sembrar } from './seed.ts';
import { modoDemo } from './servicios/acceso.ts';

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

const publico = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

// Por defecto solo se escucha en este equipo. Para probarla desde otros de la misma red:
// TEMPO_HOST=0.0.0.0 con TEMPO_USUARIO y TEMPO_CLAVE. Sin usuario y contraseña de entrada
// solo arranca si se pide expresamente con TEMPO_SIN_CLAVE=1 (por ejemplo, una demo con datos ficticios).
const host = process.env.TEMPO_HOST ?? '127.0.0.1';
const acceso = process.env.TEMPO_USUARIO && process.env.TEMPO_CLAVE ? { usuario: process.env.TEMPO_USUARIO, clave: process.env.TEMPO_CLAVE } : undefined;
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !acceso) {
  if (process.env.TEMPO_SIN_CLAVE !== '1') {
    console.error('Para abrirla en la red hace falta TEMPO_USUARIO y TEMPO_CLAVE (o TEMPO_SIN_CLAVE=1 para abrirla sin ellos)');
    process.exit(1);
  }
  console.warn('Atención: abierta en la red sin usuario ni contraseña de entrada. Cualquiera de la red puede entrar.');
}

export function iniciar(puerto: number) {
  // Los datos ficticios solo se cargan en modo demo; la versión real empieza vacía (ver README).
  if (estaVacia() && modoDemo()) {
    console.log('Base de datos vacía: cargando datos de demostración…');
    sembrar();
  }
  const crear = () =>
    crearServidor({
      dirPublico: publico,
      usuarioDeSesion,
      paginaError: (ctx, status, mensaje) => htmlResp(paginaError(ctx, status, mensaje), status),
      acceso,
    });
  const servidor = crear().listen(puerto, host);
  // Los navegadores pueden resolver "localhost" a la dirección IPv6: se escucha también ahí,
  // solo en local. Si el equipo no tiene IPv6 (o el puerto ya está cogido), se ignora.
  servidor.on('listening', () => {
    const real = (servidor.address() as { port: number }).port;
    const v6 = crear().listen(real, '::1').on('error', () => {});
    servidor.on('close', () => v6.close());
  });
  return servidor;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const puerto = Number(process.env.PORT ?? 3000);
  iniciar(puerto)
    .on('listening', () => console.log(`Tempo en http://localhost:${puerto}`))
    .on('error', (e: NodeJS.ErrnoException) => {
      console.error(e.code === 'EADDRINUSE' ? `El puerto ${puerto} está ocupado. Prueba con: PORT=4000 npm start` : e);
      process.exit(1);
    });
}
