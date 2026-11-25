// Punto de entrada en Vercel (ver scripts/vercel-build.ts). Requiere TEMPO_DB_URL y
// TEMPO_DB_TOKEN: la base de datos vive en libSQL/Turso y aquí se trabaja con una réplica en
// memoria (ver src/db.ts). Nunca hay modo demo.

if (process.env.TEMPO_DEMO === '1') throw new Error('TEMPO_DEMO no se puede usar en la versión publicada');

const { crearApp } = await import('./app.ts');

export default crearApp();
