// Entrada del hosting: Grok Build / Vercel detectan un server.js en la raíz y ejecutan
// la aplicación, en vez de servir solo los ficheros de public/.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = dirname(fileURLToPath(import.meta.url));
const compilado = join(raiz, 'dist', 'src', 'server.js');
if (!existsSync(compilado)) {
  console.error('Falta dist/src/server.js: ejecuta npm run build');
  process.exit(1);
}
await import(compilado);
