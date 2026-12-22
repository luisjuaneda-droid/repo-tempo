# Tempo

Registro de horas, vacaciones y ausencias, con el seguimiento en horas y MD de los proyectos y el
avance semanal. Es la parte que se publica: **no guarda importes, tarifas, costes, la empresa de cada
persona ni emails**. La parte económica vive fuera y se nutre solo de la [exportación](docs/exportacion.md).

## Arrancar

Node 24, sin dependencias de ejecución (`node:http`, `node:sqlite` y TypeScript sin compilar). Los
comandos funcionan igual en macOS y en Windows.

```sh
npm install          # solo herramientas de desarrollo (TypeScript)
npm run dev          # modo demo, con datos ficticios: http://localhost:3000
npm test             # dominio, permisos de extremo a extremo (en local y en modo réplica) y vigilancia de datos sensibles
npx tsc --noEmit
```

En modo demo se entra eligiendo la persona, sin contraseña. Ese modo **solo existe** si se arranca con
`TEMPO_DEMO=1` (lo hacen `npm run dev`, `npm run seed` y `npm test`, con `demo.env`): no se puede
activar desde la aplicación, y la versión publicada no arranca si lo tiene.

### Con datos reales

```sh
npm run build && npm start                        # base vacía, sin modo demo
npm run crear-admin -- "Nombre Apellido"          # primer Admin: imprime su enlace de un solo uso
```

| Variable | Para qué |
|---|---|
| `TEMPO_DB` | ruta de la base de datos (por defecto `data/tempo.db`, fuera de git) |
| `TEMPO_DB_URL`, `TEMPO_DB_TOKEN` | base de datos remota (Turso): modo réplica, el de la versión publicada. En Grok Build también valen `TEMPO_TURSO_URL` y `TEMPO_TURSO_TOKEN` |
| `PORT` | puerto (3000) |
| `TEMPO_HOST` | `0.0.0.0` para abrirla en la red; entonces exige `TEMPO_USUARIO` y `TEMPO_CLAVE` (o `TEMPO_SIN_CLAVE=1`) |
| `TEMPO_URL` | dirección pública, para que los enlaces de contraseña no dependan de la cabecera `Host` |
| `TEMPO_DEMO` | `1` = modo demo con datos ficticios. Nunca en la versión publicada |

## Acceso

- Cada persona entra con su **usuario** (`nombre.apellido`) y su contraseña (mínimo 10 caracteres,
  sin el usuario ni el nombre; cifrada con scrypt; bloqueo de 15 minutos tras 5 fallos del usuario
  o tras 20 fallos desde la misma conexión).
- **Nadie se da de alta solo**: un Admin crea a la persona y le genera un enlace de un solo uso que
  caduca en 72 horas, y se lo pasa por Teams. Igual para resetear una contraseña. La aplicación no
  envía correos.
- Cabeceras de seguridad en todas las respuestas (CSP sin scripts en línea, sin incrustar en otras
  webs) y cookie de sesión `HttpOnly`, `SameSite=Lax` y `Secure` detrás de HTTPS.

## Roles

| | Equipo | Lead | Manager | Admin (Manager) |
|---|---|---|---|---|
| Mis horas, Mi calendario, avisos | ✓ | ✓ | ✓ | ✓ |
| Equipo (horas de su squad), Proyectos, Avance semanal | | ✓ | ✓ (todos) | ✓ |
| Gestionar proyectos, validar avances, desvío, Squads | | | ✓ | ✓ |
| Personas y accesos, catálogos, jornadas, calendarios, exportación | | | | ✓ |

## Estructura

- `src/server.ts` arranque en local; `src/vercel.ts` en Vercel; `src/app.ts` las pantallas;
  `src/http.ts` enrutador y cabeceras de seguridad; `src/auth.ts` permisos.
- `src/db.ts` base de datos (local o réplica); `src/libsql.ts` cliente de Turso por HTTP, sin dependencias.
- `src/paginas/` pantallas; `src/servicios/` lógica con base de datos; `src/domain/` cálculos puros.
- `src/schema.sql` esquema; `src/seed.ts` datos de demostración (todos inventados).
- `src/servicios/exportacion.ts` y `src/xlsx.ts`: la exportación a Excel (ver `docs/exportacion.md`).
- `test/sin-datos-sensibles.test.ts`: falla si entra en Tempo algo económico, una empresa, un email o
  la marca de alguien.

## Publicar

En Grok Build, con la base de datos en Turso: paso a paso en [docs/publicar.md](docs/publicar.md).
La app publicada es pública: cualquiera con el enlace ve la pantalla de entrada, y dentro se entra
con el usuario y la contraseña de Tempo. No hace falta cuenta de Grok.

| Comando | Para qué |
|---|---|
| `npm run comprobar-db` | comprueba la base publicada (lee `.env`; ver `.env.ejemplo`) |
| `npm run crear-admin -- "Nombre Apellido"` | primer Admin, o un enlace nuevo si nadie puede entrar |
| `npm run subir-db -- fichero.db --confirmar` | sube una base local (datos reales o una copia de seguridad) |
| `npm run build` | deja el servidor en JavaScript (`dist/` y `server.js`) para el hosting |
| `npm run build:vercel` | construye la versión para Vercel en `.vercel/output` |

**Modo réplica** (`src/db.ts`): con `TEMPO_DB_URL`, la base de verdad es la remota y cada instancia
trabaja con una copia en memoria. Cada petición comprueba antes que la copia está al día (una consulta
pequeña) y, si ha escrito algo, manda los cambios al final en una sola transacción, que solo se aplica
si nadie ha escrito entretanto (si no, recarga y repite la petición). Todas las lecturas son locales.
