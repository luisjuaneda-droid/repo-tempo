import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { crearApp } from './app.ts';
import { enUnidad } from './db.ts';
import { estaVacia, sembrar } from './seed.ts';
import { modoDemo } from './servicios/acceso.ts';

// Por defecto solo se escucha en este equipo. Para probarla desde otros de la misma red:
// TEMPO_HOST=0.0.0.0 con TEMPO_USUARIO y TEMPO_CLAVE. Sin usuario y contraseña de entrada
// solo arranca si se pide expresamente con TEMPO_SIN_CLAVE=1 (por ejemplo, una demo con datos ficticios).
// En Grok Build (CURSOR_APP_ID) el hosting asigna el puerto y HTTPS; Tempo sigue pidiendo su usuario y contraseña.
const publicado = Boolean(process.env.CURSOR_APP_ID) || process.env.NODE_ENV === 'production';
if (publicado && process.env.TEMPO_DEMO === '1') {
  console.error('TEMPO_DEMO no se puede usar en la versión publicada');
  process.exit(1);
}
const host = process.env.TEMPO_HOST ?? (publicado ? '0.0.0.0' : '127.0.0.1');
const acceso = process.env.TEMPO_USUARIO && process.env.TEMPO_CLAVE ? { usuario: process.env.TEMPO_USUARIO, clave: process.env.TEMPO_CLAVE } : undefined;
if (!publicado && !['127.0.0.1', 'localhost', '::1'].includes(host) && !acceso) {
  if (process.env.TEMPO_SIN_CLAVE !== '1') {
    console.error('Para abrirla en la red hace falta TEMPO_USUARIO y TEMPO_CLAVE (o TEMPO_SIN_CLAVE=1 para abrirla sin ellos)');
    process.exit(1);
  }
  console.warn('Atención: abierta en la red sin usuario ni contraseña de entrada. Cualquiera de la red puede entrar.');
}

// El hosting puede invocar este manejador sin tener el resto de ficheros en disco.
export default crearApp(acceso);

export async function iniciar(puerto: number) {
  // Los datos ficticios solo se cargan en modo demo; la versión real empieza vacía (ver README).
  await enUnidad(() => {
    if (estaVacia() && modoDemo()) {
      console.log('Base de datos vacía: cargando datos de demostración…');
      sembrar();
    }
  });
  const manejador = crearApp(acceso);
  const servidor = createServer(manejador).listen(puerto, host);
  // Los navegadores pueden resolver "localhost" a la dirección IPv6: se escucha también ahí,
  // solo en local. Si el equipo no tiene IPv6 (o el puerto ya está cogido), se ignora.
  servidor.on('listening', () => {
    const real = (servidor.address() as { port: number }).port;
    const v6 = createServer(manejador).listen(real, '::1').on('error', () => {});
    servidor.on('close', () => v6.close());
  });
  return servidor;
}

// En local, arranca si se lanza este fichero o server.js. En Vercel y en Grok Build el hosting
// invoca el manejador exportado: no hay que abrir otro puerto.
const lanzado = process.argv[1] ?? '';
const enHosting = Boolean(process.env.CURSOR_APP_ID) || Boolean(process.env.VERCEL);
const arrancar = !enHosting && (lanzado === fileURLToPath(import.meta.url) || lanzado.endsWith('/server.js') || lanzado.endsWith('/server.ts'));
if (arrancar) {
  const puerto = Number(process.env.PORT ?? 3000);
  (await iniciar(puerto))
    .on('listening', () => console.log(`Tempo en http://localhost:${puerto}`))
    .on('error', (e: NodeJS.ErrnoException) => {
      console.error(e.code === 'EADDRINUSE' ? `El puerto ${puerto} está ocupado. Prueba con: PORT=4000 npm start` : e);
      process.exit(1);
    });
}
