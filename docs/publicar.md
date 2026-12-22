# Publicar Tempo (Grok Build + Turso)

Tempo se publica en **Grok Build** (la web) con la base de datos en **Turso** (SQLite en la nube, en la
UE). El hosting no guarda el disco: cada instancia trabaja con una copia en memoria de la base de Turso y
le manda los cambios en una transacción al final de cada petición (detalles en `src/db.ts`).

La app se publica **pública**: quien tenga el enlace abre Tempo y entra con su usuario y contraseña.
No pide cuenta de Grok.

Hace falta una vez: una cuenta de GitHub (ya la tienes) y una de Turso (se puede abrir con GitHub;
tiene plan gratuito). Comprueba que tu empresa permite tener nombres y horas de personas en un
servicio externo.

## 1. Base de datos en Turso

1. Entra en <https://turso.tech> y crea una cuenta (con GitHub).
2. **Create Database** → nombre `tempo` → región en la **UE**: Irlanda (`aws-eu-west-1`) si está;
   si no, otra de la UE (Fráncfort, París…). Si eliges otra, cambia la región de Vercel (paso 3).
3. En la base: copia su **URL** (`libsql://tempo-<tu-organizacion>.<region>.turso.io`).
4. **Create Token** (o *Generate token*) con permiso de **lectura y escritura** y sin caducidad
   (o la más larga). Copia el token: solo se enseña una vez.
5. En el Mac, en la carpeta `repo-tempo`: copia `.env.ejemplo` como `.env` y rellena `TEMPO_DB_URL`
   y `TEMPO_DB_TOKEN`. El fichero `.env` no se sube a git.
6. Comprueba que funciona:

   ```sh
   npm run comprobar-db
   ```

   Tiene que acabar en «Todo correcto».

## 2. Datos reales (opcional; si no, Tempo empieza vacío)

Los datos de la aplicación antigua se pasan **en el PC del trabajo**, que es donde está esa base, y
lo que sale de ahí ya no tiene nada económico:

1. En el PC del trabajo, en `repo-eyverhour` (actualizado con `git pull`):

   ```sh
   npm run exportar-a-tempo -- data/eyverhour.db data/tempo-migrado.db
   ```

   Enseña qué copia, qué descarta (oportunidades, todo lo económico, empresas, emails, contraseñas,
   historial) y los nombres que se van a publicar. **Si alguna jornada u otro nombre lleva el nombre
   de una empresa**, repítelo cambiándolo, por ejemplo:
   `npm run exportar-a-tempo -- data/eyverhour.db data/tempo-migrado.db --sobrescribir --cambiar="EY=Interna"`
2. Pasa `data/tempo-migrado.db` al Mac (solo ese fichero).
3. En el Mac, en `repo-tempo`:

   ```sh
   npm run subir-db -- ruta/tempo-migrado.db             # enseña qué va a sustituir
   npm run subir-db -- ruta/tempo-migrado.db --confirmar # lo sube
   ```

   `subir-db` no sube nada si el fichero tiene tablas o columnas que no son de Tempo.

## 3. La web en Grok Build

1. En Grok Build, publica `repo-tempo` como app. Elige visibilidad **pública**.
2. En los secretos de la app, pon `TEMPO_DB_URL` y `TEMPO_DB_TOKEN` (los mismos del `.env`). Si esos nombres ya tienen un valor que no puedes cambiar, usa `TEMPO_TURSO_URL` y `TEMPO_TURSO_TOKEN`.
3. Cuando esté en línea, pon también `TEMPO_URL` con la dirección pública, para que los enlaces
   de contraseña no dependan de otra cabecera.

Sin `TEMPO_DB_URL` ni `TEMPO_TURSO_URL` la versión publicada no arranca: en Grok Build no hay disco para la base.

## 4. El primer Admin

En el Mac, en `repo-tempo` (con el `.env` relleno):

```sh
npm run crear-admin -- "Nombre Apellido"
```

Si esa persona ya está en los datos reales y es Manager con Admin, solo genera su enlace. Abre el
enlace, pon tu contraseña y entra. Desde **Configuración › Personas** genera los enlaces del resto
(«Enlaces para quien no tiene contraseña») y pásaselos por Teams.

Si en algún momento ningún Admin puede entrar, `npm run crear-admin` vuelve a dar un enlace.

## Copias de seguridad

- **Configuración › General › Descargar copia**: un fichero `.db` con todo. Guárdalo en un sitio
  seguro: tiene los nombres y las horas de todos.
- Para restaurarla: `npm run subir-db -- tempo-AAAA-MM-DD.db --confirmar`.
- Turso guarda además su propio historial (según el plan) para volver a un momento anterior.

## Desarrollar en local

Nada de esto cambia el trabajo en local: `npm run dev` usa un fichero en `data/` con datos de
demostración, y `npm test` prueba también el modo réplica contra un servidor libSQL de mentira
(`test/hrana-falso.ts`). Si quieres ver la versión publicada desde tu equipo, `npm start` con el
`.env` relleno usa la base de Turso.
