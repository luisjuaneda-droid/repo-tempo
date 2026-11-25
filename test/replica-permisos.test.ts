// Las mismas pruebas de extremo a extremo de permisos.test.ts, pero en modo réplica (como en
// Vercel), contra el servidor libSQL de mentira: todos los flujos deben funcionar igual.

import { after } from 'node:test';
import { arrancarFalso } from './hrana-falso.ts';

const falso = await arrancarFalso();
process.env.TEMPO_DB_URL = falso.url;
after(() => falso.cerrar());

await import('./permisos.test.ts');
