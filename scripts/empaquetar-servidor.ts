// Junta el servidor compilado, el esquema y los estáticos en un solo server.js.
// El hosting puede ejecutar solo ese fichero, sin el resto del árbol en disco.

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
const distSrc = join(raiz, 'dist', 'src');

const TIPOS: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function ficheros(dir: string): string[] {
  return readdirSync(dir).flatMap((nombre) => {
    const ruta = join(dir, nombre);
    return statSync(ruta).isDirectory() ? ficheros(ruta) : [ruta];
  });
}

const idDe = (ruta: string) => relative(distSrc, ruta).replace(/\\/g, '/');

function resolver(desde: string, pedido: string): string {
  const base = join(dirname(desde), pedido);
  return idDe(base);
}

type Importacion = { texto: string; pedido: string; nombres: { local: string; importado: string }[]; efecto: boolean };

function leerImportaciones(codigo: string, archivo: string): { codigo: string; imports: Importacion[]; externos: string[] } {
  const imports: Importacion[] = [];
  const externos: string[] = [];
  const sinImports = codigo.replace(/^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?|^import\s+['"]([^'"]+)['"];?/gm, (todo, clausula: string | undefined, desde: string | undefined, solo: string | undefined) => {
    const pedido = desde ?? solo ?? '';
    if (pedido.startsWith('node:')) {
      externos.push(todo.endsWith(';') ? todo : `${todo};`);
      return '';
    }
    if (!pedido.startsWith('.')) throw new Error(`Importación no admitida en ${archivo}: ${pedido}`);
    if (!clausula) {
      imports.push({ texto: todo, pedido, nombres: [], efecto: true });
      return '';
    }
    const dentro = clausula.replace(/^\{/, '').replace(/\}$/, '');
    const nombres = dentro
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const m = /^(\S+)\s+as\s+(\S+)$/.exec(p);
        return m ? { importado: m[1], local: m[2] } : { importado: p, local: p };
      });
    imports.push({ texto: todo, pedido, nombres, efecto: false });
    return '';
  });
  // El hosting analiza server.js y exige que cada import() relativo exista en disco.
  // Dentro del paquete esas cargas pasan por __cargar, igual que los import estáticos.
  const sinDinamicos = sinImports.replace(/\bimport\s*\(\s*(['"])(\.[^'"]+)\1\s*\)/g, (_todo, _q, pedido: string) => {
    if (!pedido.startsWith('.')) throw new Error(`Importación no admitida en ${archivo}: ${pedido}`);
    imports.push({ texto: pedido, pedido, nombres: [], efecto: true });
    return `__cargar(${JSON.stringify(pedido)})`;
  });
  return { codigo: sinDinamicos, imports, externos };
}

function pedidosDe(codigo: string): string[] {
  const pedidos: string[] = [];
  for (const m of codigo.matchAll(/^import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"];?|^import\s+['"]([^'"]+)['"];?/gm)) {
    const pedido = m[1] ?? m[2] ?? '';
    if (pedido.startsWith('.')) pedidos.push(pedido);
  }
  for (const m of codigo.matchAll(/\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)) pedidos.push(m[1]);
  return pedidos;
}

function alcanzables(entrada: string): string[] {
  const vistos = new Set<string>();
  const pila = [entrada];
  while (pila.length) {
    const ruta = pila.pop()!;
    if (vistos.has(ruta)) continue;
    vistos.add(ruta);
    const codigo = readFileSync(ruta, 'utf8');
    for (const pedido of pedidosDe(codigo)) pila.push(join(dirname(ruta), pedido));
  }
  return [...vistos].sort();
}

function transformarExports(codigo: string): { codigo: string; nombres: string[]; porDefecto: boolean } {
  const nombres: string[] = [];
  let porDefecto = false;
  let out = codigo;
  out = out.replace(/^export\s+default\s+/gm, () => {
    porDefecto = true;
    return 'const __default = ';
  });
  out = out.replace(/^export\s+(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm, (_t, clase: string, nombre: string) => {
    nombres.push(nombre);
    return `${clase} ${nombre}`;
  });
  out = out.replace(/^export\s+\{([^}]+)\};?/gm, (_t, lista: string) => {
    for (const parte of lista.split(',')) {
      const p = parte.trim();
      if (!p) continue;
      const m = /^(\S+)\s+as\s+(\S+)$/.exec(p);
      nombres.push(m ? m[2] : p);
    }
    return '';
  });
  return { codigo: out, nombres: [...new Set(nombres)], porDefecto };
}

const externos = new Set<string>();
const fabricas: string[] = [];

for (const ruta of alcanzables(join(distSrc, 'server.js'))) {
  const id = idDe(ruta);
  const leido = leerImportaciones(readFileSync(ruta, 'utf8'), id);
  for (const linea of leido.externos) externos.add(linea.replace(/\s+/g, ' '));
  const exp = transformarExports(leido.codigo);
  const cargas = leido.imports
    .filter((imp) => imp.texto !== imp.pedido)
    .map((imp) => {
      const destino = resolver(ruta, imp.pedido);
      if (imp.efecto) return `  await __cargar(${JSON.stringify(destino)});`;
      const binds = imp.nombres.map((n) => `  const ${n.local} = (await __cargar(${JSON.stringify(destino)}))[${JSON.stringify(n.importado)}];`).join('\n');
      return binds;
    })
    .join('\n');
  const codigoFabrica = exp.codigo.replace(/__cargar\((['"])(\.[^'"]+)\1\)/g, (_todo, _q, pedido: string) => `__cargar(${JSON.stringify(resolver(ruta, pedido))})`);
  const asigna = [
    ...exp.nombres.map((n) => `  Object.defineProperty(__exports, ${JSON.stringify(n)}, { enumerable: true, get: () => ${n} });`),
    exp.porDefecto ? '  Object.defineProperty(__exports, "default", { enumerable: true, get: () => __default });' : '',
  ]
    .filter(Boolean)
    .join('\n');
  fabricas.push(`fabricas[${JSON.stringify(id)}] = async function (__cargar, __exports) {\n${cargas}\n${codigoFabrica}\n${asigna}\n};`);
}

const esquema = readFileSync(join(raiz, 'src', 'schema.sql'), 'utf8');
const publico: Record<string, { tipo: string; base64: string }> = {};
for (const ruta of ficheros(join(raiz, 'public'))) {
  const nombre = relative(join(raiz, 'public'), ruta).replace(/\\/g, '/');
  if (nombre.includes('/')) continue;
  publico[nombre] = { tipo: TIPOS[extname(nombre)] ?? 'application/octet-stream', base64: readFileSync(ruta).toString('base64') };
}

const porModulo = new Map<string, Set<string>>();
for (const linea of externos) {
  const m = /^import\s+\{([^}]*)\}\s+from\s+['"](node:[^'"]+)['"];?$/.exec(linea);
  if (!m) throw new Error(`Importación de Node no admitida: ${linea}`);
  const nombres = porModulo.get(m[2]) ?? new Set<string>();
  for (const parte of m[1].split(',')) {
    const n = parte.trim();
    if (n) nombres.add(n);
  }
  porModulo.set(m[2], nombres);
}
const importsNode = [...porModulo.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([mod, nombres]) => `import { ${[...nombres].sort().join(', ')} } from '${mod}';`)
  .join('\n');

const salida = `// Generado por scripts/empaquetar-servidor.ts: un solo fichero para el hosting.
${importsNode}

globalThis.__TEMPO_ESQUEMA = ${JSON.stringify(esquema)};
globalThis.__TEMPO_PUBLICO = ${JSON.stringify(publico)};

const fabricas = {};
const cache = {};
async function __cargar(id) {
  if (cache[id]) return cache[id];
  const __exports = {};
  cache[id] = __exports;
  await fabricas[id](__cargar, __exports);
  return __exports;
}
${fabricas.join('\n')}

const servidor = await __cargar('server.js');
export default servidor.default;
`;

writeFileSync(join(raiz, 'server.js'), salida);
console.log('Paquete del hosting listo en server.js');
