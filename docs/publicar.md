# Publicar Tempo (Vercel + Turso)

Tempo se publica en **Vercel** (la web) con la base de datos en **Turso** (SQLite en la nube, en la
UE). Vercel no tiene disco: cada instancia trabaja con una copia en memoria de la base de Turso y
le manda los cambios en una transacción al final de cada petición (detalles en `src/db.ts`).

Hace falta una vez: una cuenta de GitHub (ya la tienes), una de Turso y una de Vercel. Las dos
últimas se pueden abrir con la cuenta de GitHub y tienen plan gratuito.

> **Ojo con los planes**: el plan gratuito de Vercel (Hobby) es para uso personal y no comercial.
> Si Tempo lo usa un equipo de una empresa, lo que corresponde es el plan Pro. Comprueba también
> que tu empresa permite tener nombres y horas de personas en un servicio externo.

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

## 3. La web en Vercel

1. Sube `repo-tempo` a un repositorio privado de GitHub (si no lo está ya).
2. Entra en <https://vercel.com> (con GitHub) → **Add New… › Project** → importa `repo-tempo`.
   - **Project Name**: uno neutro, sin el nombre de la empresa (sale en la dirección pública,
     `https://<nombre>.vercel.app`).
   - **Framework Preset**: *Other*. El resto lo lee de `vercel.json`.
   - **Environment Variables**: `TEMPO_DB_URL` y `TEMPO_DB_TOKEN` (los mismos del `.env`).
3. **Deploy**. Al acabar, copia la dirección (`https://<nombre>.vercel.app`) y añádela como
   variable `TEMPO_URL` (Settings › Environment Variables) y en tu `.env`. Luego
   **Deployments › … › Redeploy** para que la use.
4. La función corre en Dublín (`dub1`), junto a la base. Si tu base está en otra región, añade la
   variable `TEMPO_REGION` con la región de Vercel más cercana (p. ej. `fra1` para Fráncfort,
   `cdg1` para París) y vuelve a desplegar.

Cada `git push` a la rama principal vuelve a desplegar solo.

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
