// Deja la aplicación en JavaScript (dist/) para que el hosting la arranque con node,
// sin depender de que ese Node ejecute TypeScript. Los estáticos siguen en public/.

import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
const destino = join(raiz, 'dist');
const conJs = (codigo: string) => codigo.replace(/((?:from|import)\s*\(?\s*)(['"])(\.{1,2}\/[^'"]+?)\.ts\2/g, '$1$2$3.js$2');

rmSync(destino, { recursive: true, force: true });

function copiar(origen: string, hacia: string) {
  for (const nombre of readdirSync(origen)) {
    const de = join(origen, nombre);
    if (statSync(de).isDirectory()) {
      copiar(de, join(hacia, nombre));
      continue;
    }
    mkdirSync(hacia, { recursive: true });
    if (nombre.endsWith('.ts')) {
      const js = conJs(stripTypeScriptTypes(readFileSync(de, 'utf8'), { mode: 'strip' }));
      writeFileSync(join(hacia, nombre.replace(/\.ts$/, '.js')), js);
    } else cpSync(de, join(hacia, nombre));
  }
}

copiar(join(raiz, 'src'), join(destino, 'src'));
cpSync(join(raiz, 'public'), join(destino, 'public'), { recursive: true });
console.log('Servidor listo en dist/src/server.js');
await import('./empaquetar-servidor.ts');
