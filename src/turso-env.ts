// URL y token de la base Turso. En local y en Vercel: TEMPO_DB_URL y TEMPO_DB_TOKEN.
// En Grok Build, si esos nombres ya guardan un valor que no se puede cambiar desde el chat,
// se usan TEMPO_TURSO_URL y TEMPO_TURSO_TOKEN.
export const urlBaseRemota = () => process.env.TEMPO_DB_URL || process.env.TEMPO_TURSO_URL;
export const tokenBaseRemota = () => process.env.TEMPO_DB_TOKEN || process.env.TEMPO_TURSO_TOKEN;
