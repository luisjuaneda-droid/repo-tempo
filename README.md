# Tempo

Registro de horas, vacaciones y ausencias, con el seguimiento en horas y MD de los proyectos y el
avance semanal. Es la parte que se publica: **no guarda importes, tarifas, costes, la empresa de cada
persona ni emails**. La parte económica vive fuera y se nutre solo de la [exportación](docs/exportacion.md).

## Arrancar

Node 24, sin dependencias de ejecución (`node:http`, `node:sqlite` y TypeScript sin compilar).

```sh
npm install          # solo herramientas de desarrollo (TypeScript)
npm run dev          # modo demo, con datos ficticios: http://localhost:3000
npm test             # dominio, permisos de extremo a extremo y vigilancia de datos sensibles
npx tsc --noEmit
```

En modo demo se entra eligiendo la persona, sin contraseña. Ese modo **solo existe** si se arranca con
`TEMPO_DEMO=1` (lo hacen `npm run dev`, `npm run seed` y `npm test`): no se puede activar desde la
aplicación.

### Con datos reales

```sh
npm start                                         # base vacía, sin modo demo
npm run crear-admin -- "Nombre Apellido"          # primer Admin: imprime su enlace de un solo uso
```

| Variable | Para qué |
|---|---|
| `TEMPO_DB` | ruta de la base de datos (por defecto `data/tempo.db`, fuera de git) |
| `PORT` | puerto (3000) |
| `TEMPO_HOST` | `0.0.0.0` para abrirla en la red; entonces exige `TEMPO_USUARIO` y `TEMPO_CLAVE` (o `TEMPO_SIN_CLAVE=1`) |
| `TEMPO_URL` | dirección pública, para que los enlaces de contraseña no dependan de la cabecera `Host` |
| `TEMPO_DEMO` | `1` = modo demo con datos ficticios. Nunca en la versión publicada |

## Acceso

- Cada persona entra con su **usuario** (`nombre.apellido`) y su contraseña (mínimo 10 caracteres,
  sin el usuario ni el nombre; cifrada con scrypt; bloqueo de 15 minutos tras 5 fallos).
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

- `src/server.ts` arranque; `src/http.ts` enrutador y cabeceras de seguridad; `src/auth.ts` permisos.
- `src/paginas/` pantallas; `src/servicios/` lógica con base de datos; `src/domain/` cálculos puros.
- `src/schema.sql` esquema; `src/seed.ts` datos de demostración (todos inventados).
- `src/servicios/exportacion.ts` y `src/xlsx.ts`: la exportación a Excel (ver `docs/exportacion.md`).
- `test/sin-datos-sensibles.test.ts`: falla si entra en Tempo algo económico, una empresa, un email o
  la marca de alguien.

## Pendiente

- Publicarla en Vercel: Vercel no tiene disco, así que hace falta una base de datos en la nube (en la
  UE) en lugar del fichero SQLite, y adaptar las consultas.
- La parte económica local que lee la exportación.
