// Primer Admin de una instalación nueva (la versión real empieza vacía y sin modo demo):
//   npm run crear-admin -- "Nombre Apellido" [usuario]
// Crea a la persona como Manager y Admin y muestra un enlace de un solo uso para que ponga su
// contraseña. Si el usuario ya existe, solo genera un enlace nuevo (sirve para recuperar el acceso).

import { auditar, enUnidad, get, modoReplica, run, tx } from './db.ts';
import { hoyMadrid } from './domain/fechas.ts';
import { generarEnlace, usuarioPropuesto, usuarioValido } from './servicios/acceso.ts';

const [nombre, usuarioDado] = process.argv.slice(2);
if (!nombre) {
  console.error('Uso: npm run crear-admin -- "Nombre Apellido" [usuario]');
  process.exit(1);
}
const usuario = (usuarioDado ?? usuarioPropuesto(nombre)).toLowerCase();
if (!usuarioValido(usuario)) {
  console.error(`«${usuario}» no es un usuario válido: minúsculas, sin tildes ni espacios, del tipo nombre.apellido`);
  process.exit(1);
}

// En la versión publicada (TEMPO_DB_URL en .env) se escribe directamente en la base remota.
const { existente, token, expira } = await enUnidad(() => {
  const existente = get<{ id: number; rol: string; admin: number }>('SELECT id, rol, admin FROM personas WHERE usuario = ?', usuario);
  if (existente && !(existente.rol === 'manager' && existente.admin)) {
    console.error(`${usuario} ya existe y no es Manager con Admin: dale permisos desde la aplicación.`);
    process.exit(1);
  }
  const id =
    existente?.id ??
    tx(() => {
      const nuevo = run("INSERT INTO personas (nombre, usuario, alta, rol, imputa, admin) VALUES (?, ?, ?, 'manager', 0, 1)", nombre, usuario, hoyMadrid());
      auditar({ autorId: null, entidad: 'persona', entidadId: nuevo, accion: 'crear', despues: { nombre, usuario, rol: 'manager', admin: 1 }, motivo: 'Primer Admin (línea de comandos)' });
      return nuevo;
    });
  const { token, expira } = generarEnlace(id, id);
  return { existente, token, expira };
});
if (modoReplica() && !process.env.TEMPO_URL) console.warn('Aviso: falta TEMPO_URL en .env; el enlace saldrá con localhost. Cambia el principio por la dirección pública.');
const base = (process.env.TEMPO_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, '');
console.log(`${existente ? 'Ya existía' : 'Creado'}: ${nombre} (usuario ${usuario}), Manager y Admin.`);
console.log(`Enlace para poner la contraseña (un solo uso, caduca el ${expira.slice(0, 16)} UTC):`);
console.log(`${base}/clave/${token}`);
