// Construye la versión para Vercel (Build Output API, https://vercel.com/docs/build-output-api):
//   .vercel/output/static/static/…           los ficheros de public/, servidos por la CDN en /static/
//   .vercel/output/functions/index.func/     la aplicación: src/ ya en JavaScript (sin tipos), public/
//   .vercel/output/config.json               todo lo que no es un fichero estático va a la función
// Lo ejecuta Vercel al desplegar (vercel.json: npm run build:vercel). Sin dependencias.

import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
const salida = join(raiz, '.vercel', 'output');
const funcion = join(salida, 'functions', 'index.func');
const REGION = process.env.TEMPO_REGION ?? 'dub1'; // Dublín, junto a la base de datos (Turso en Irlanda)

rmSync(salida, { recursive: true, force: true });
mkdirSync(funcion, { recursive: true });

// src/**/*.ts → .js sin tipos; las importaciones relativas «./x.ts» pasan a «./x.js».
const conJs = (codigo: string) => codigo.replace(/((?:from|import)\s*\(?\s*)(['"])(\.{1,2}\/[^'"]+?)\.ts\2/g, '$1$2$3.js$2');
let n = 0;
function copiar(origen: string, destino: string) {
  for (const nombre of readdirSync(origen)) {
    const de = join(origen, nombre);
    if (statSync(de).isDirectory()) {
      copiar(de, join(destino, nombre));
      continue;
    }
    mkdirSync(destino, { recursive: true });
    if (nombre.endsWith('.ts')) {
      const js = conJs(stripTypeScriptTypes(readFileSync(de, 'utf8'), { mode: 'strip' }));
      writeFileSync(join(destino, nombre.replace(/\.ts$/, '.js')), js);
      n++;
    } else cpSync(de, join(destino, nombre));
  }
}
copiar(join(raiz, 'src'), join(funcion, 'src'));
cpSync(join(raiz, 'public'), join(funcion, 'public'), { recursive: true });
cpSync(join(raiz, 'public'), join(salida, 'static', 'static'), { recursive: true });
writeFileSync(join(salida, 'static', 'robots.txt'), 'User-agent: *\nDisallow: /\n');

writeFileSync(join(funcion, 'index.mjs'), "export { default } from './src/vercel.js';\n");
writeFileSync(join(funcion, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
writeFileSync(
  join(funcion, '.vc-config.json'),
  JSON.stringify({ runtime: 'nodejs24.x', handler: 'index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false, maxDuration: 30, regions: [REGION] }, null, 2) + '\n',
);

const cabeceras = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'x-robots-tag': 'noindex, nofollow',
};
writeFileSync(
  join(salida, 'config.json'),
  JSON.stringify(
    {
      version: 3,
      routes: [
        { src: '^/static/(.*)$', headers: { ...cabeceras, 'cache-control': 'public, max-age=0, must-revalidate' }, continue: true },
        { src: '^/robots\\.txt$', headers: cabeceras, continue: true },
        { handle: 'filesystem' },
        { src: '^/(.*)$', dest: '/index' },
      ],
    },
    null,
    2,
  ) + '\n',
);

console.log(`Versión para Vercel en ${relative(raiz, salida)}: ${n} módulos, región ${REGION}.`);
