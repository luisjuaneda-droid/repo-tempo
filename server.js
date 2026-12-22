// Generado por scripts/empaquetar-servidor.ts: un solo fichero para el hosting.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

globalThis.__TEMPO_ESQUEMA = "-- Esquema de Tempo. Duraciones en milihoras (mh, 1 h = 1000), fechas como texto YYYY-MM-DD\n-- (Europe/Madrid). Vigencias: hasta NULL = sin fin.\n-- Tempo solo guarda lo necesario para registrar horas: ni importes, ni tarifas, ni empresa de cada\n-- persona. Una prueba (test/sin-datos-sensibles.test.ts) falla si aparece una columna de ese tipo.\n\nPRAGMA foreign_keys = ON;\n\nCREATE TABLE IF NOT EXISTS config (\n  clave TEXT PRIMARY KEY,\n  valor TEXT NOT NULL\n);\n\n-- ── Organización ─────────────────────────────────────────────────────────────\n\n-- La oficina de cada persona decide sus festivos.\nCREATE TABLE IF NOT EXISTS oficinas (\n  id INTEGER PRIMARY KEY,\n  nombre TEXT NOT NULL UNIQUE,\n  activo INTEGER NOT NULL DEFAULT 1\n);\n\nCREATE TABLE IF NOT EXISTS calendarios (\n  id INTEGER PRIMARY KEY,\n  oficina_id INTEGER NOT NULL REFERENCES oficinas(id),\n  anio INTEGER NOT NULL,\n  fuente TEXT NOT NULL DEFAULT '',\n  revisado INTEGER NOT NULL DEFAULT 0,\n  UNIQUE (oficina_id, anio)\n);\n\nCREATE TABLE IF NOT EXISTS festivos (\n  id INTEGER PRIMARY KEY,\n  calendario_id INTEGER NOT NULL REFERENCES calendarios(id) ON DELETE CASCADE,\n  fecha TEXT NOT NULL,\n  nombre TEXT NOT NULL,\n  ambito TEXT NOT NULL CHECK (ambito IN ('nacional', 'autonomico', 'local', 'empresa')),\n  UNIQUE (calendario_id, fecha)\n);\n\nCREATE TABLE IF NOT EXISTS jornadas (\n  id INTEGER PRIMARY KEY,\n  nombre TEXT NOT NULL UNIQUE,\n  activo INTEGER NOT NULL DEFAULT 1\n);\n\n-- Periodo sin fechas = ordinaria; con fechas (MM-DD) tiene prioridad dentro de su intervalo.\nCREATE TABLE IF NOT EXISTS jornada_periodos (\n  id INTEGER PRIMARY KEY,\n  jornada_id INTEGER NOT NULL REFERENCES jornadas(id) ON DELETE CASCADE,\n  nombre TEXT NOT NULL,\n  desde_mmdd TEXT,\n  hasta_mmdd TEXT,\n  horas_mh TEXT NOT NULL -- JSON con 7 valores, de lunes a domingo\n);\n\n-- ── Personas ─────────────────────────────────────────────────────────────────\n\nCREATE TABLE IF NOT EXISTS personas (\n  id INTEGER PRIMARY KEY,\n  nombre TEXT NOT NULL,\n  -- Usuario para entrar, del tipo nombre.apellido (minúsculas, sin tildes). No se guardan emails.\n  usuario TEXT NOT NULL UNIQUE CHECK (usuario GLOB '[a-z0-9]*' AND usuario NOT GLOB '*[^a-z0-9._-]*'),\n  alta TEXT NOT NULL,\n  baja TEXT,\n  rol TEXT NOT NULL CHECK (rol IN ('manager', 'lead', 'normal')),\n  perfil_id INTEGER REFERENCES catalogo(id), -- perfil habitual, para proponerlo\n  -- 0: no imputa horas (p. ej. SM o Managers sin proyecto): no se le exigen.\n  imputa INTEGER NOT NULL DEFAULT 1,\n  -- 1: Administración (personas, accesos, catálogos, jornadas, calendarios y configuración).\n  -- Solo para Managers.\n  admin INTEGER NOT NULL DEFAULT 0,\n  -- Contraseña cifrada con scrypt («scrypt$<sal>$<hash>», en base64url). NULL = aún sin contraseña.\n  clave_hash TEXT\n);\n\n-- Dedicación de cada persona a cada cliente, por periodos. Limita las horas que puede imputar cada\n-- semana en proyectos de ese cliente.\nCREATE TABLE IF NOT EXISTS persona_clientes (\n  id INTEGER PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  cliente_id INTEGER NOT NULL REFERENCES catalogo(id),\n  -- En % del tiempo o en horas fijas por semana, una de las dos. Las horas fijas se descuentan\n  -- primero; los % se aplican a lo que queda de su jornada.\n  pct REAL CHECK (pct IS NULL OR (pct > 0 AND pct <= 100)),\n  horas_semana REAL CHECK (horas_semana IS NULL OR horas_semana > 0),\n  desde TEXT NOT NULL,\n  hasta TEXT,\n  CHECK ((pct IS NULL) <> (horas_semana IS NULL))\n);\nCREATE INDEX IF NOT EXISTS persona_clientes_persona ON persona_clientes (persona_id);\n\nCREATE TABLE IF NOT EXISTS persona_oficinas (\n  id INTEGER PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  oficina_id INTEGER NOT NULL REFERENCES oficinas(id),\n  desde TEXT NOT NULL,\n  hasta TEXT\n);\n\nCREATE TABLE IF NOT EXISTS persona_jornadas (\n  id INTEGER PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  jornada_id INTEGER NOT NULL REFERENCES jornadas(id),\n  desde TEXT NOT NULL,\n  hasta TEXT\n);\n\n-- ── Catálogos ────────────────────────────────────────────────────────────────\n\nCREATE TABLE IF NOT EXISTS catalogo (\n  id INTEGER PRIMARY KEY,\n  tipo TEXT NOT NULL CHECK (tipo IN ('perfil', 'fase', 'actividad', 'cliente')), -- cliente: lista cerrada para los proyectos\n  nombre TEXT NOT NULL,\n  orden INTEGER NOT NULL DEFAULT 0,\n  activo INTEGER NOT NULL DEFAULT 1,\n  UNIQUE (tipo, nombre)\n);\n\n-- ── Proyectos ────────────────────────────────────────────────────────────────\n\nCREATE TABLE IF NOT EXISTS proyectos (\n  id INTEGER PRIMARY KEY,\n  codigo TEXT NOT NULL UNIQUE, -- identificador (PRJ-…): la clave para cruzar la exportación\n  nombre TEXT NOT NULL,\n  descripcion TEXT NOT NULL DEFAULT '',\n  cliente TEXT NOT NULL DEFAULT '',\n  responsable_id INTEGER REFERENCES personas(id),\n  -- Quien pone el % de avance cada semana (normalmente el PO). Sin él, cualquier Lead de sus squads.\n  responsable_avance_id INTEGER REFERENCES personas(id),\n  estado TEXT NOT NULL DEFAULT 'planificacion'\n    CHECK (estado IN ('planificacion', 'listo', 'en_curso', 'en_pausa', 'cerrado', 'cancelado')),\n  inicio TEXT,\n  fin TEXT,\n  horas_por_md REAL NOT NULL CHECK (horas_por_md > 0),\n  transversal INTEGER NOT NULL DEFAULT 0,\n  avance_semanal INTEGER NOT NULL DEFAULT 0, -- el Lead actualiza el % de avance cada semana\n  creado TEXT NOT NULL DEFAULT (datetime('now'))\n);\n\nCREATE TABLE IF NOT EXISTS lineas (\n  id INTEGER PRIMARY KEY,\n  proyecto_id INTEGER NOT NULL REFERENCES proyectos(id),\n  nombre TEXT NOT NULL,\n  modalidad TEXT NOT NULL CHECK (modalidad IN ('bolsa', 'entregable')),\n  orden INTEGER NOT NULL DEFAULT 0,\n  activo INTEGER NOT NULL DEFAULT 1,\n  UNIQUE (proyecto_id, nombre)\n);\n\n-- Acceso de una persona a un proyecto y perfil con el que participa.\nCREATE TABLE IF NOT EXISTS asignaciones (\n  id INTEGER PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  proyecto_id INTEGER NOT NULL REFERENCES proyectos(id),\n  perfil_id INTEGER REFERENCES catalogo(id),\n  desde TEXT NOT NULL,\n  hasta TEXT\n);\n\n-- Presupuesto de esfuerzo en MD (visible para todos los roles). Cada revisión es una versión nueva.\nCREATE TABLE IF NOT EXISTS esfuerzo_versiones (\n  id INTEGER PRIMARY KEY,\n  linea_id INTEGER NOT NULL REFERENCES lineas(id),\n  numero INTEGER NOT NULL,\n  tipo TEXT NOT NULL CHECK (tipo IN ('inicial', 'ampliacion', 'reestimacion')),\n  fecha TEXT NOT NULL,\n  autor_id INTEGER REFERENCES personas(id),\n  motivo TEXT NOT NULL DEFAULT '',\n  md_contratados REAL,\n  estimacion_interna_md REAL,\n  UNIQUE (linea_id, numero)\n);\n\nCREATE TABLE IF NOT EXISTS estimacion_detalle (\n  id INTEGER PRIMARY KEY,\n  version_id INTEGER NOT NULL REFERENCES esfuerzo_versiones(id) ON DELETE CASCADE,\n  fase_id INTEGER REFERENCES catalogo(id),\n  perfil_id INTEGER REFERENCES catalogo(id),\n  mh INTEGER NOT NULL\n);\n\n-- ── Horas ────────────────────────────────────────────────────────────────────\n\nCREATE TABLE IF NOT EXISTS imputaciones (\n  id INTEGER PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  fecha TEXT NOT NULL,\n  linea_id INTEGER NOT NULL REFERENCES lineas(id),\n  fase_id INTEGER REFERENCES catalogo(id),\n  actividad_id INTEGER REFERENCES catalogo(id),\n  perfil_id INTEGER REFERENCES catalogo(id),\n  mh INTEGER NOT NULL CHECK (mh > 0),\n  nota TEXT NOT NULL DEFAULT '',\n  actualizado TEXT NOT NULL DEFAULT (datetime('now'))\n);\nCREATE INDEX IF NOT EXISTS imputaciones_persona_fecha ON imputaciones (persona_id, fecha);\nCREATE INDEX IF NOT EXISTS imputaciones_linea ON imputaciones (linea_id, fecha);\n\n-- Ajustes de horas con signo, separados de las imputaciones. Un traslado son dos filas con el mismo\n-- grupo. saldo_inicial: horas de antes de Tempo, cargadas de golpe.\nCREATE TABLE IF NOT EXISTS ajustes (\n  id INTEGER PRIMARY KEY,\n  linea_id INTEGER NOT NULL REFERENCES lineas(id),\n  fecha TEXT NOT NULL,\n  mh INTEGER NOT NULL,\n  tipo TEXT NOT NULL CHECK (tipo IN ('correccion', 'traslado', 'reparto', 'sin_registro', 'saldo_inicial')),\n  fase_id INTEGER REFERENCES catalogo(id),\n  perfil_id INTEGER REFERENCES catalogo(id),\n  persona_id INTEGER REFERENCES personas(id),\n  grupo TEXT,\n  origen TEXT NOT NULL DEFAULT '',\n  motivo TEXT NOT NULL,\n  autor_id INTEGER REFERENCES personas(id),\n  creado TEXT NOT NULL DEFAULT (datetime('now'))\n);\nCREATE INDEX IF NOT EXISTS ajustes_linea ON ajustes (linea_id);\n\n-- El avance que introduce un Lead queda pendiente de validar por un Manager, pero cuenta desde\n-- que se introduce; uno rechazado deja de contar. El del Manager nace validado.\nCREATE TABLE IF NOT EXISTS avances (\n  id INTEGER PRIMARY KEY,\n  linea_id INTEGER NOT NULL REFERENCES lineas(id),\n  fecha TEXT NOT NULL,\n  pct REAL NOT NULL CHECK (pct >= 0 AND pct <= 100),\n  nota TEXT NOT NULL DEFAULT '',\n  autor_id INTEGER REFERENCES personas(id),\n  creado TEXT NOT NULL DEFAULT (datetime('now')),\n  estado TEXT NOT NULL DEFAULT 'validado' CHECK (estado IN ('pendiente', 'validado', 'rechazado')),\n  pct_original REAL, -- si el Manager lo corrigió al validar\n  validador_id INTEGER REFERENCES personas(id),\n  validado_ts TEXT,\n  motivo_validacion TEXT NOT NULL DEFAULT ''\n);\n\n-- Desvío: horas que el Manager suma o resta al consumo real para que cuadre con el avance\n-- (Actual MD = horas + desvío).\n-- tipo: propuesta = aprobada a partir de la propuesta calculada con un avance validado (mh puede\n-- diferir de propuesto_mh si el Manager la ajustó); descartada = propuesta descartada (mh = 0);\n-- manual = añadido por el Manager sin propuesta (también en bolsas).\nCREATE TABLE IF NOT EXISTS desvios (\n  id INTEGER PRIMARY KEY,\n  linea_id INTEGER NOT NULL REFERENCES lineas(id),\n  fecha TEXT NOT NULL,\n  mh INTEGER NOT NULL,\n  tipo TEXT NOT NULL CHECK (tipo IN ('propuesta', 'descartada', 'manual')),\n  avance_id INTEGER REFERENCES avances(id),\n  propuesto_mh INTEGER,\n  motivo TEXT NOT NULL DEFAULT '',\n  autor_id INTEGER REFERENCES personas(id),\n  creado TEXT NOT NULL DEFAULT (datetime('now'))\n);\nCREATE INDEX IF NOT EXISTS desvios_linea ON desvios (linea_id);\n\n-- justificada: cualquier otra ausencia justificada (p. ej. una baja). Sin motivo ni nota: Tempo no\n-- guarda por qué alguien falta.\nCREATE TABLE IF NOT EXISTS ausencias (\n  id INTEGER PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  fecha TEXT NOT NULL,\n  tipo TEXT NOT NULL CHECK (tipo IN ('vacaciones', 'ausencia_legal', 'justificada')),\n  mh INTEGER, -- NULL = día completo\n  UNIQUE (persona_id, fecha, tipo)\n);\n\n-- ── Operación ────────────────────────────────────────────────────────────────\n\nCREATE TABLE IF NOT EXISTS auditoria (\n  id INTEGER PRIMARY KEY,\n  ts TEXT NOT NULL DEFAULT (datetime('now')),\n  autor_id INTEGER REFERENCES personas(id),\n  entidad TEXT NOT NULL,\n  entidad_id INTEGER,\n  proyecto_id INTEGER REFERENCES proyectos(id),\n  accion TEXT NOT NULL,\n  antes TEXT,\n  despues TEXT,\n  motivo TEXT NOT NULL DEFAULT ''\n);\nCREATE INDEX IF NOT EXISTS auditoria_proyecto ON auditoria (proyecto_id);\n\nCREATE TABLE IF NOT EXISTS sesiones (\n  token TEXT PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  creado TEXT NOT NULL DEFAULT (datetime('now')) -- caduca a los 30 días (auth.ts)\n);\n\n-- Intentos fallidos de entrar, por usuario escrito: tras 5 seguidos se bloquea 15 minutos. En la base\n-- (y no en memoria) para que valga en todas las instancias de la versión publicada.\nCREATE TABLE IF NOT EXISTS intentos_entrada (\n  usuario TEXT PRIMARY KEY,\n  n INTEGER NOT NULL,\n  hasta INTEGER NOT NULL -- milisegundos desde 1970: hasta cuándo cuentan\n);\n\n-- Intentos fallidos de entrar, por dirección de red: tras 20 en 15 minutos se bloquea esa dirección.\nCREATE TABLE IF NOT EXISTS intentos_entrada_ip (\n  ip TEXT PRIMARY KEY,\n  n INTEGER NOT NULL,\n  hasta INTEGER NOT NULL -- milisegundos desde 1970: hasta cuándo cuentan\n);\n\n-- ── Squads ───────────────────────────────────────────────────────────────────\n\n-- Los Leads de un squad cross (es_cross = 1) tienen visibilidad sobre todos los squads y proyectos.\nCREATE TABLE IF NOT EXISTS squads (\n  id INTEGER PRIMARY KEY,\n  nombre TEXT NOT NULL UNIQUE,\n  descripcion TEXT NOT NULL DEFAULT '',\n  es_cross INTEGER NOT NULL DEFAULT 0,\n  manager_id INTEGER REFERENCES personas(id), -- valida los avances de sus proyectos\n  activo INTEGER NOT NULL DEFAULT 1\n);\n\nCREATE TABLE IF NOT EXISTS persona_squads (\n  id INTEGER PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  squad_id INTEGER NOT NULL REFERENCES squads(id),\n  desde TEXT NOT NULL,\n  hasta TEXT\n);\nCREATE INDEX IF NOT EXISTS persona_squads_persona ON persona_squads (persona_id);\n\nCREATE TABLE IF NOT EXISTS proyecto_squads (\n  proyecto_id INTEGER NOT NULL REFERENCES proyectos(id),\n  squad_id INTEGER NOT NULL REFERENCES squads(id),\n  PRIMARY KEY (proyecto_id, squad_id)\n);\n\n-- ── Preferencias de cada persona ──────────────────────────────────────────────\n-- Por ejemplo, las columnas visibles de una tabla (columnas:<tabla>, JSON) o el menú lateral plegado.\nCREATE TABLE IF NOT EXISTS preferencias (\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  clave TEXT NOT NULL,\n  valor TEXT NOT NULL,\n  PRIMARY KEY (persona_id, clave)\n);\n\n-- ── Acceso: enlaces para crear o cambiar la contraseña ───────────────────────\n-- Los genera un Admin y los pasa a la persona (Teams…): la aplicación no envía correos. Son de un\n-- solo uso, caducan y al generar uno nuevo se anulan los anteriores. Solo se guarda el hash del token.\nCREATE TABLE IF NOT EXISTS enlaces_clave (\n  id INTEGER PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  token_hash TEXT NOT NULL UNIQUE,\n  creado TEXT NOT NULL DEFAULT (datetime('now')),\n  expira TEXT NOT NULL, -- datetime UTC\n  usado TEXT, -- cuándo se usó (o se anuló)\n  autor_id INTEGER REFERENCES personas(id)\n);\n\n-- «¿Has olvidado tu contraseña?»: queda como aviso para los Admins hasta que generan un enlace.\nCREATE TABLE IF NOT EXISTS solicitudes_clave (\n  id INTEGER PRIMARY KEY,\n  persona_id INTEGER NOT NULL REFERENCES personas(id),\n  creado TEXT NOT NULL DEFAULT (datetime('now')),\n  atendida TEXT\n);\n";
globalThis.__TEMPO_PUBLICO = {"app.js":{"tipo":"text/javascript; charset=utf-8","base64":"Ly8gTWVqb3JhcyBwcm9ncmVzaXZhczogbGEgYXBsaWNhY2nDs24gZnVuY2lvbmEgc2luIEphdmFTY3JpcHQuCgpmdW5jdGlvbiBwYXJzZUR1cmFjaW9uKHQpIHsKICB0ID0gdC50cmltKCkudG9Mb3dlckNhc2UoKS5yZXBsYWNlKC9ccysvZywgJycpOwogIGlmICghdCkgcmV0dXJuIDA7CiAgbGV0IG0gPSAvXihcZCspWzpoXShcZHsxLDJ9KShtfG1pbik/JC8uZXhlYyh0KTsKICBpZiAobSkgcmV0dXJuIE51bWJlcihtWzFdKSArIE51bWJlcihtWzJdKSAvIDYwOwogIG0gPSAvXihcZCspaCQvLmV4ZWModCk7CiAgaWYgKG0pIHJldHVybiBOdW1iZXIobVsxXSk7CiAgbSA9IC9eKFxkKykobXxtaW4pJC8uZXhlYyh0KTsKICBpZiAobSkgcmV0dXJuIE51bWJlcihtWzFdKSAvIDYwOwogIGlmICgvXlxkKyhbLixdXGQrKT8kLy50ZXN0KHQpKSByZXR1cm4gTnVtYmVyKHQucmVwbGFjZSgnLCcsICcuJykpOwogIHJldHVybiBOYU47Cn0KCmNvbnN0IGZtdCA9IG5ldyBJbnRsLk51bWJlckZvcm1hdCgnZXMtRVMnLCB7IG1heGltdW1GcmFjdGlvbkRpZ2l0czogMiB9KTsKCi8vIOKUgOKUgCBIb2phIGRlIGhvcmFzIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgApjb25zdCBob2phID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2hvamEnKTsKaWYgKGhvamEpIHsKICBjb25zdCByZWNhbGN1bGFyID0gKCkgPT4gewogICAgY29uc3QgcG9yRGlhID0ge307CiAgICBob2phLnF1ZXJ5U2VsZWN0b3JBbGwoJ3Rib2R5IHRyJykuZm9yRWFjaCgodHIpID0+IHsKICAgICAgbGV0IHRvdGFsID0gMDsKICAgICAgdHIucXVlcnlTZWxlY3RvckFsbCgnaW5wdXQuaCcpLmZvckVhY2goKGlucCkgPT4gewogICAgICAgIGNvbnN0IHYgPSBwYXJzZUR1cmFjaW9uKGlucC52YWx1ZSk7CiAgICAgICAgaW5wLmNsYXNzTGlzdC50b2dnbGUoJ2NhbWJpYWRvJywgaW5wLnZhbHVlICE9PSBpbnAuZGF0YXNldC5vcmlnKTsKICAgICAgICBpbnAuc2V0Q3VzdG9tVmFsaWRpdHkoTnVtYmVyLmlzTmFOKHYpID8gJ0R1cmFjacOzbiBubyB2w6FsaWRhJyA6ICcnKTsKICAgICAgICBpZiAoIU51bWJlci5pc05hTih2KSkgewogICAgICAgICAgdG90YWwgKz0gdjsKICAgICAgICAgIHBvckRpYVtpbnAuZGF0YXNldC5mZWNoYV0gPSAocG9yRGlhW2lucC5kYXRhc2V0LmZlY2hhXSA/PyAwKSArIHY7CiAgICAgICAgfQogICAgICB9KTsKICAgICAgY29uc3QgY2VsZGEgPSB0ci5xdWVyeVNlbGVjdG9yKCcudG90YWwtZmlsYScpOwogICAgICBpZiAoY2VsZGEpIGNlbGRhLnRleHRDb250ZW50ID0gZm10LmZvcm1hdCh0b3RhbCk7CiAgICB9KTsKICAgIC8vIE5pbmfDum4gZMOtYSBwdWVkZSBzdXBlcmFyIHN1IG9iamV0aXZvOiBzZSBtYXJjYSB5IHNlIGJsb3F1ZWEgZWwgZ3VhcmRhZG8uCiAgICBjb25zdCBleGNlc29zID0gW107CiAgICBob2phLnF1ZXJ5U2VsZWN0b3JBbGwoJy50b3RhbC1kaWEnKS5mb3JFYWNoKCh0ZCkgPT4gewogICAgICBjb25zdCB0b3RhbCA9IHBvckRpYVt0ZC5kYXRhc2V0LmZlY2hhXSA/PyAwOwogICAgICBjb25zdCBtYXggPSBOdW1iZXIodGQuZGF0YXNldC5tYXgpOwogICAgICB0ZC50ZXh0Q29udGVudCA9IGZtdC5mb3JtYXQodG90YWwpOwogICAgICBjb25zdCBleGNlZGUgPSB0b3RhbCA+IG1heCArIDFlLTk7CiAgICAgIHRkLmNsYXNzTGlzdC50b2dnbGUoJ2V4Y2VkZScsIGV4Y2VkZSk7CiAgICAgIGlmIChleGNlZGUpIGV4Y2Vzb3MucHVzaChtYXggPT09IDAgPyBgJHt0ZC5kYXRhc2V0LmZlY2hhLnNsaWNlKDgpfTogZMOtYSBzaW4gaG9yYXNgIDogYCR7dGQuZGF0YXNldC5mZWNoYS5zbGljZSg4KX06IG3DoXguICR7Zm10LmZvcm1hdChtYXgpfSBoYCk7CiAgICB9KTsKICAgIGNvbnN0IGJvdG9uID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2d1YXJkYXItaG9yYXMnKTsKICAgIGNvbnN0IGF2aXNvID0gaG9qYS5xdWVyeVNlbGVjdG9yKCcuYXZpc28tZXhjZXNvJyk7CiAgICBpZiAoYm90b24pIGJvdG9uLmRpc2FibGVkID0gZXhjZXNvcy5sZW5ndGggPiAwOwogICAgaWYgKGF2aXNvKSB7CiAgICAgIGF2aXNvLmhpZGRlbiA9IGV4Y2Vzb3MubGVuZ3RoID09PSAwOwogICAgICBhdmlzby50ZXh0Q29udGVudCA9ICdUZSBwYXNhcyBkZSBsYXMgaG9yYXMgZGVsIGTDrWEgKCcgKyBleGNlc29zLmpvaW4oJyDCtyAnKSArICcpJzsKICAgIH0KICB9OwogIHJlY2FsY3VsYXIoKTsKICAvLyBDYW1iaW9zIHNpbiBndWFyZGFyOiBob3JhcyBvIG5vdGFzIGRpc3RpbnRhcyBkZSBsYXMgZ3VhcmRhZGFzLCBvIGZpbGFzIGHDsWFkaWRhcyBxdWUgYcO6bgogIC8vIG5vIHNlIGhhbiBndWFyZGFkby4gU2UgY29tcHJ1ZWJhIGVuIGVsIG1vbWVudG8gZGUgc2FsaXIsIG5vIGNvbiB1bmEgbWFyY2EuCiAgY29uc3QgaGF5VmFsb3Jlc1Npbkd1YXJkYXIgPSAoKSA9PgogICAgWy4uLmhvamEucXVlcnlTZWxlY3RvckFsbCgnaW5wdXRbdHlwZT10ZXh0XTpub3QoW2Rpc2FibGVkXSknKV0uc29tZSgoaSkgPT4gaS52YWx1ZSAhPT0gaS5kZWZhdWx0VmFsdWUpOwogIGNvbnN0IGhheUZpbGFzTnVldmFzID0gKCkgPT4gISFob2phLnF1ZXJ5U2VsZWN0b3IoJ3RyW2RhdGEtbnVldmFdJyk7CiAgbGV0IGVudmlhbmRvID0gZmFsc2U7IC8vIHNlIGVzdMOhIGd1YXJkYW5kbyBsYSBob2phCiAgbGV0IGNvbnNlcnZhRmlsYXMgPSBmYWxzZTsgLy8gYcOxYWRpciBvdHJhIGZpbGEsIHJlcGV0aXIgbyBmcmVjdWVudGVzOiBsYXMgZmlsYXMgbnVldmFzIHNlIG1hbnRpZW5lbgogIGhvamEuYWRkRXZlbnRMaXN0ZW5lcignaW5wdXQnLCByZWNhbGN1bGFyKTsKICBob2phLmFkZEV2ZW50TGlzdGVuZXIoJ3N1Ym1pdCcsICgpID0+IChlbnZpYW5kbyA9IHRydWUpKTsKICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZm9ybS1maWxhJyk/LmFkZEV2ZW50TGlzdGVuZXIoJ3N1Ym1pdCcsICgpID0+IChjb25zZXJ2YUZpbGFzID0gdHJ1ZSkpOwogIGRvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGwoJ2EubWFudGllbmUtZmlsYXMnKS5mb3JFYWNoKChhKSA9PiBhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4gKGNvbnNlcnZhRmlsYXMgPSB0cnVlKSkpOwogIC8vIERpw6Fsb2dvIG5hdGl2byBkZWwgbmF2ZWdhZG9yIGFsIHNhbGlyIGNvbiBjYW1iaW9zIHNpbiBndWFyZGFyLgogIC8vIHJldHVyblZhbHVlIGhhY2UgZmFsdGEgcGFyYSBTYWZhcmkgeSBuYXZlZ2Fkb3JlcyBhbnRpZ3Vvcy4KICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcignYmVmb3JldW5sb2FkJywgKGUpID0+IHsKICAgIGNvbnN0IHBlcmRlciA9ICFlbnZpYW5kbyAmJiAoaGF5VmFsb3Jlc1Npbkd1YXJkYXIoKSB8fCAoIWNvbnNlcnZhRmlsYXMgJiYgaGF5RmlsYXNOdWV2YXMoKSkpOwogICAgY29uc2VydmFGaWxhcyA9IGZhbHNlOwogICAgaWYgKCFwZXJkZXIpIHJldHVybjsKICAgIGUucHJldmVudERlZmF1bHQoKTsKICAgIGUucmV0dXJuVmFsdWUgPSAnJzsKICAgIHJldHVybiAnJzsKICB9KTsKICAvLyBTaSBlbCBuYXZlZ2Fkb3IgcmVzdGF1cmEgbGEgcMOhZ2luYSBkZXNkZSBsYSBjYWNow6kgYWwgdm9sdmVyIGF0csOhcywgc2UgcmVpbmljaWFuIGxhcyBtYXJjYXMuCiAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BhZ2VzaG93JywgKCkgPT4gewogICAgZW52aWFuZG8gPSBmYWxzZTsKICAgIGNvbnNlcnZhRmlsYXMgPSBmYWxzZTsKICB9KTsKICAvLyBGbGVjaGFzIGFycmliYS9hYmFqbyBwYXJhIG1vdmVyc2UgZW50cmUgZmlsYXMgZW4gbGEgbWlzbWEgY29sdW1uYS4KICBob2phLmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCAoZSkgPT4gewogICAgaWYgKCEoZS50YXJnZXQgaW5zdGFuY2VvZiBIVE1MSW5wdXRFbGVtZW50KSB8fCAhZS50YXJnZXQuY2xhc3NMaXN0LmNvbnRhaW5zKCdoJykpIHJldHVybjsKICAgIGlmIChlLmtleSAhPT0gJ0Fycm93RG93bicgJiYgZS5rZXkgIT09ICdBcnJvd1VwJykgcmV0dXJuOwogICAgY29uc3QgY29sID0gZS50YXJnZXQuZGF0YXNldC5mZWNoYTsKICAgIGNvbnN0IHRvZG9zID0gWy4uLmhvamEucXVlcnlTZWxlY3RvckFsbChgaW5wdXQuaFtkYXRhLWZlY2hhPSIke2NvbH0iXTpub3QoW2Rpc2FibGVkXSlgKV07CiAgICBjb25zdCBpID0gdG9kb3MuaW5kZXhPZihlLnRhcmdldCkgKyAoZS5rZXkgPT09ICdBcnJvd0Rvd24nID8gMSA6IC0xKTsKICAgIGlmICh0b2Rvc1tpXSkgewogICAgICBlLnByZXZlbnREZWZhdWx0KCk7CiAgICAgIHRvZG9zW2ldLmZvY3VzKCk7CiAgICAgIHRvZG9zW2ldLnNlbGVjdCgpOwogICAgfQogIH0pOwp9CgovLyDilIDilIAgRm9ybXVsYXJpb3MgY29uIGNvbmZpcm1hY2nDs24g4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSACmRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoJ3N1Ym1pdCcsIChlKSA9PiB7CiAgY29uc3QgbXNnID0gZS50YXJnZXQuZGF0YXNldD8uY29uZmlybWFyOwogIGlmIChtc2cgJiYgIWNvbmZpcm0obXNnKSkgZS5wcmV2ZW50RGVmYXVsdCgpOwp9KTsKCi8vIOKUgOKUgCBGaWx0cm9zIHF1ZSBzZSBlbnbDrWFuIGFsIGNhbWJpYXIg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSACmRvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGwoJ2Zvcm0uYXV0byBzZWxlY3QsIGZvcm0uYXV0byBpbnB1dFt0eXBlPWRhdGVdLCBmb3JtLmF1dG8gaW5wdXRbdHlwZT1tb250aF0nKS5mb3JFYWNoKChlbCkgPT4gewogIGVsLmFkZEV2ZW50TGlzdGVuZXIoJ2NoYW5nZScsICgpID0+IGVsLmZvcm0ucmVxdWVzdFN1Ym1pdCgpKTsKfSk7CgovLyDilIDilIAgUmVwYXJ0bzogc3VtYSBkZSBwb3JjZW50YWplcyBlbiB2aXZvIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgApjb25zdCByZXBhcnRvID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2Zvcm0tcmVwYXJ0bycpOwppZiAocmVwYXJ0bykgewogIGNvbnN0IHN1bWEgPSByZXBhcnRvLnF1ZXJ5U2VsZWN0b3IoJy5zdW1hLXJlcGFydG8nKTsKICBjb25zdCByZWNhbGN1bGFyID0gKCkgPT4gewogICAgbGV0IHMgPSAwOwogICAgcmVwYXJ0by5xdWVyeVNlbGVjdG9yQWxsKCdpbnB1dC5wY3QnKS5mb3JFYWNoKChpKSA9PiAocyArPSBOdW1iZXIoaS52YWx1ZS5yZXBsYWNlKCcsJywgJy4nKSkgfHwgMCkpOwogICAgc3VtYS50ZXh0Q29udGVudCA9IGZtdC5mb3JtYXQocykgKyAnICUnOwogICAgc3VtYS5jbGFzc05hbWUgPSAnc3VtYS1yZXBhcnRvIGNoaXAgJyArIChNYXRoLmFicyhzIC0gMTAwKSA8IDFlLTkgPyAnY2hpcC1vaycgOiAnY2hpcC1hdmlzbycpOwogIH07CiAgcmVwYXJ0by5hZGRFdmVudExpc3RlbmVyKCdpbnB1dCcsIHJlY2FsY3VsYXIpOwogIHJlY2FsY3VsYXIoKTsKfQoKLy8g4pSA4pSAIExpc3RhcyBkZSBjYXNpbGxhcyBjb24gYnVzY2Fkb3Ig4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSACmRvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGwoJ2lucHV0LmZpbHRyby1saXN0YScpLmZvckVhY2goKGJ1c2NhcikgPT4gewogIGNvbnN0IGxpc3RhID0gYnVzY2FyLm5leHRFbGVtZW50U2libGluZzsKICBpZiAoIWxpc3RhKSByZXR1cm47CiAgY29uc3Qgbm9ybWFsID0gKHQpID0+IHQudG9Mb3dlckNhc2UoKS5ub3JtYWxpemUoJ05GRCcpLnJlcGxhY2UoL1vMgC3Nr10vZywgJycpOwogIGJ1c2Nhci5hZGRFdmVudExpc3RlbmVyKCdpbnB1dCcsICgpID0+IHsKICAgIGNvbnN0IHEgPSBub3JtYWwoYnVzY2FyLnZhbHVlLnRyaW0oKSk7CiAgICBsaXN0YS5xdWVyeVNlbGVjdG9yQWxsKCdsYWJlbCcpLmZvckVhY2goKGwpID0+IChsLmhpZGRlbiA9ICEhcSAmJiAhbm9ybWFsKGwudGV4dENvbnRlbnQpLmluY2x1ZGVzKHEpKSk7CiAgfSk7CiAgLy8gSW50cm8gZW4gZWwgYnVzY2Fkb3Igbm8gZW52w61hIGVsIGZvcm11bGFyaW8uCiAgYnVzY2FyLmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCAoZSkgPT4gZS5rZXkgPT09ICdFbnRlcicgJiYgZS5wcmV2ZW50RGVmYXVsdCgpKTsKfSk7CgovLyDilIDilIAgTW92ZXIgY29sdW1uYXMgZW4gZWwgc2VsZWN0b3IgKGFycmFzdHJhciBvIOKGkSDihpMpIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgApkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsKCdbZGF0YS1vcmRlbmFibGVdJykuZm9yRWFjaCgobGlzdGEpID0+IHsKICBsZXQgYXJyYXN0cmFkbyA9IG51bGw7CiAgbGlzdGEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoZSkgPT4gewogICAgY29uc3QgYiA9IGUudGFyZ2V0LmNsb3Nlc3QoJ1tkYXRhLW1vdmVyXScpOwogICAgaWYgKCFiKSByZXR1cm47CiAgICBjb25zdCBpdGVtID0gYi5jbG9zZXN0KCcuY29sLWl0ZW0nKTsKICAgIGNvbnN0IG90cm8gPSBiLmRhdGFzZXQubW92ZXIgPT09ICctMScgPyBpdGVtLnByZXZpb3VzRWxlbWVudFNpYmxpbmcgOiBpdGVtLm5leHRFbGVtZW50U2libGluZzsKICAgIGlmIChvdHJvKSBiLmRhdGFzZXQubW92ZXIgPT09ICctMScgPyBvdHJvLmJlZm9yZShpdGVtKSA6IG90cm8uYWZ0ZXIoaXRlbSk7CiAgfSk7CiAgbGlzdGEuYWRkRXZlbnRMaXN0ZW5lcignZHJhZ3N0YXJ0JywgKGUpID0+IHsKICAgIGFycmFzdHJhZG8gPSBlLnRhcmdldC5jbG9zZXN0KCcuY29sLWl0ZW0nKTsKICAgIGFycmFzdHJhZG8/LmNsYXNzTGlzdC5hZGQoJ2FycmFzdHJhbmRvJyk7CiAgfSk7CiAgbGlzdGEuYWRkRXZlbnRMaXN0ZW5lcignZHJhZ2VuZCcsICgpID0+IGFycmFzdHJhZG8/LmNsYXNzTGlzdC5yZW1vdmUoJ2FycmFzdHJhbmRvJykpOwogIGxpc3RhLmFkZEV2ZW50TGlzdGVuZXIoJ2RyYWdvdmVyJywgKGUpID0+IHsKICAgIGNvbnN0IHNvYnJlID0gZS50YXJnZXQuY2xvc2VzdCgnLmNvbC1pdGVtJyk7CiAgICBpZiAoIWFycmFzdHJhZG8gfHwgIXNvYnJlIHx8IHNvYnJlID09PSBhcnJhc3RyYWRvKSByZXR1cm47CiAgICBlLnByZXZlbnREZWZhdWx0KCk7CiAgICBjb25zdCByID0gc29icmUuZ2V0Qm91bmRpbmdDbGllbnRSZWN0KCk7CiAgICBlLmNsaWVudFkgPCByLnRvcCArIHIuaGVpZ2h0IC8gMiA/IHNvYnJlLmJlZm9yZShhcnJhc3RyYWRvKSA6IHNvYnJlLmFmdGVyKGFycmFzdHJhZG8pOwogIH0pOwp9KTsKCi8vIOKUgOKUgCBNb3ZlciBmaWxhcyBhcnJhc3Ryw6FuZG9sYXMgKG9yZGVuIG1hbnVhbCkg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSACi8vIENhZGEgcHJveWVjdG8gc2UgbXVldmUgY29uIHN1cyBsw61uZWFzIChmaWxhcyBjb24gZWwgbWlzbW8gZGF0YS1ncnVwbykuIEFsIHNvbHRhciBzZSBndWFyZGEgZWwgb3JkZW4uCmRvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGwoJ3RhYmxlLmZpbGFzLW1vdmlibGVzJykuZm9yRWFjaCgodGFibGEpID0+IHsKICBjb25zdCBjdWVycG8gPSB0YWJsYS50Qm9kaWVzWzBdOwogIGNvbnN0IGZvcm0gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnb3JkZW4tZmlsYXMnKTsKICBsZXQgZ3J1cG8gPSBudWxsOwogIGNvbnN0IGZpbGFzRGUgPSAoZykgPT4gWy4uLmN1ZXJwby5xdWVyeVNlbGVjdG9yQWxsKGB0cltkYXRhLWdydXBvPSIke2d9Il1gKV07CiAgY3VlcnBvLmFkZEV2ZW50TGlzdGVuZXIoJ2RyYWdzdGFydCcsIChlKSA9PiB7CiAgICBjb25zdCB0ciA9IGUudGFyZ2V0LmNsb3Nlc3QoJ3RyW2RyYWdnYWJsZV0nKTsKICAgIGlmICghdHIpIHJldHVybjsKICAgIGdydXBvID0gdHIuZGF0YXNldC5ncnVwbzsKICAgIGZpbGFzRGUoZ3J1cG8pLmZvckVhY2goKGYpID0+IGYuY2xhc3NMaXN0LmFkZCgnYXJyYXN0cmFuZG8nKSk7CiAgfSk7CiAgY3VlcnBvLmFkZEV2ZW50TGlzdGVuZXIoJ2RyYWdvdmVyJywgKGUpID0+IHsKICAgIGNvbnN0IHRyID0gZS50YXJnZXQuY2xvc2VzdCgndHJbZGF0YS1ncnVwb10nKTsKICAgIGlmICghZ3J1cG8gfHwgIXRyIHx8IHRyLmRhdGFzZXQuZ3J1cG8gPT09IGdydXBvKSByZXR1cm47CiAgICBlLnByZXZlbnREZWZhdWx0KCk7CiAgICBjb25zdCBkZXN0aW5vID0gZmlsYXNEZSh0ci5kYXRhc2V0LmdydXBvKTsKICAgIGNvbnN0IHIgPSB0ci5nZXRCb3VuZGluZ0NsaWVudFJlY3QoKTsKICAgIGNvbnN0IGFudGVzID0gZS5jbGllbnRZIDwgci50b3AgKyByLmhlaWdodCAvIDIgJiYgdHIgPT09IGRlc3Rpbm9bMF07CiAgICBjb25zdCBtaWFzID0gZmlsYXNEZShncnVwbyk7CiAgICBpZiAoYW50ZXMpIGRlc3Rpbm9bMF0uYmVmb3JlKC4uLm1pYXMpOwogICAgZWxzZSBkZXN0aW5vLmF0KC0xKS5hZnRlciguLi5taWFzKTsKICB9KTsKICBjdWVycG8uYWRkRXZlbnRMaXN0ZW5lcignZHJhZ2VuZCcsICgpID0+IHsKICAgIGlmICghZ3J1cG8pIHJldHVybjsKICAgIGZpbGFzRGUoZ3J1cG8pLmZvckVhY2goKGYpID0+IGYuY2xhc3NMaXN0LnJlbW92ZSgnYXJyYXN0cmFuZG8nKSk7CiAgICBncnVwbyA9IG51bGw7CiAgICAvLyBSZWVzY3JpYmUgZWwgb3JkZW4gZW4gZWwgZm9ybXVsYXJpbyB5IGxvIGd1YXJkYS4KICAgIGZvcm0ucXVlcnlTZWxlY3RvckFsbCgnaW5wdXRbbmFtZT0iaWQiXScpLmZvckVhY2goKGkpID0+IGkucmVtb3ZlKCkpOwogICAgY29uc3QgdmlzdG9zID0gbmV3IFNldCgpOwogICAgY3VlcnBvLnF1ZXJ5U2VsZWN0b3JBbGwoJ3RyW2RhdGEtZ3J1cG9dJykuZm9yRWFjaCgodHIpID0+IHsKICAgICAgaWYgKHZpc3Rvcy5oYXModHIuZGF0YXNldC5ncnVwbykpIHJldHVybjsKICAgICAgdmlzdG9zLmFkZCh0ci5kYXRhc2V0LmdydXBvKTsKICAgICAgY29uc3QgaSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2lucHV0Jyk7CiAgICAgIGkudHlwZSA9ICdoaWRkZW4nOwogICAgICBpLm5hbWUgPSAnaWQnOwogICAgICBpLnZhbHVlID0gdHIuZGF0YXNldC5ncnVwbzsKICAgICAgZm9ybS5hcHBlbmQoaSk7CiAgICB9KTsKICAgIGZvcm0ucmVxdWVzdFN1Ym1pdCgpOwogIH0pOwp9KTsKCi8vIOKUgOKUgCBBanVzdGFyIGVsIGF2YW5jZSBkZSB1biBMZWFkOiBwaWRlIGVsICUgY29ycmVjdG8geSB1biBjb21lbnRhcmlvIG9wY2lvbmFsIOKUgApkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsIChlKSA9PiB7CiAgY29uc3QgYiA9IGUudGFyZ2V0LmNsb3Nlc3QoJ2J1dHRvbltkYXRhLWFqdXN0YXJdJyk7CiAgaWYgKCFiKSByZXR1cm47CiAgY29uc3QgaWQgPSBiLmRhdGFzZXQuYWp1c3RhcjsKICBjb25zdCBwY3RDYW1wbyA9IGIuZm9ybT8ucXVlcnlTZWxlY3RvcihgW25hbWU9InBjdF8ke2lkfSJdYCk7CiAgY29uc3Qgbm90YUNhbXBvID0gYi5mb3JtPy5xdWVyeVNlbGVjdG9yKGBbbmFtZT0ibm90YV8ke2lkfSJdYCk7CiAgaWYgKCFwY3RDYW1wbykgcmV0dXJuOwogIGNvbnN0IHYgPSB3aW5kb3cucHJvbXB0KCclIGRlIGF2YW5jZSBjb3JyZWN0byAocXVlZGEgdmFsaWRhZG8geSBlbCBMZWFkIGxvIHZlcsOhKTonLCBwY3RDYW1wby52YWx1ZSB8fCBiLmRhdGFzZXQucGN0KTsKICBpZiAodiA9PT0gbnVsbCB8fCAhdi50cmltKCkgfHwgdi50cmltKCkgPT09IGIuZGF0YXNldC5wY3QpIHsKICAgIGUucHJldmVudERlZmF1bHQoKTsKICAgIHJldHVybjsKICB9CiAgcGN0Q2FtcG8udmFsdWUgPSB2LnRyaW0oKTsKICBjb25zdCBjID0gd2luZG93LnByb21wdCgnQ29tZW50YXJpbyBwYXJhIGVsIExlYWQgKG9wY2lvbmFsKTonLCBub3RhQ2FtcG8/LnZhbHVlID8/ICcnKTsKICBpZiAoYyAhPT0gbnVsbCAmJiBub3RhQ2FtcG8pIG5vdGFDYW1wby52YWx1ZSA9IGMudHJpbSgpOwp9KTsKCi8vIOKUgOKUgCBCYWphciB1biAlIGRlIGF2YW5jZSB5YSBndWFyZGFkbyBwaWRlIGNvbmZpcm1hY2nDs24g4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSACi8vIExvcyBjYW1wb3MgZGUgYXZhbmNlIGxsZXZhbiBkYXRhLWFudGVzIChlbCDDumx0aW1vIGd1YXJkYWRvKSB5IGRhdGEtbm9tYnJlLgpkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKCdzdWJtaXQnLCAoZSkgPT4gewogIGNvbnN0IGZvcm0gPSBlLnRhcmdldDsKICBpZiAoIShmb3JtIGluc3RhbmNlb2YgSFRNTEZvcm1FbGVtZW50KSB8fCBlLmRlZmF1bHRQcmV2ZW50ZWQpIHJldHVybjsKICBjb25zdCBiYWphZGFzID0gWy4uLmZvcm0ucXVlcnlTZWxlY3RvckFsbCgnaW5wdXRbZGF0YS1hbnRlc10nKV0KICAgIC5tYXAoKGkpID0+ICh7IGksIGFudGVzOiBOdW1iZXIoaS5kYXRhc2V0LmFudGVzKSwgZGVzcHVlczogTnVtYmVyKFN0cmluZyhpLnZhbHVlKS50cmltKCkucmVwbGFjZSgnJScsICcnKS5yZXBsYWNlKCcsJywgJy4nKSkgfSkpCiAgICAuZmlsdGVyKCh4KSA9PiB4LmkudmFsdWUudHJpbSgpICE9PSAnJyAmJiB4LmkuZGF0YXNldC5hbnRlcyAhPT0gJycgJiYgTnVtYmVyLmlzRmluaXRlKHguZGVzcHVlcykgJiYgeC5kZXNwdWVzIDwgeC5hbnRlcyk7CiAgaWYgKCFiYWphZGFzLmxlbmd0aCkgcmV0dXJuOwogIGNvbnN0IGxpc3RhID0gYmFqYWRhcy5tYXAoKHgpID0+IGDCtyAke3guaS5kYXRhc2V0Lm5vbWJyZX06IGRlICR7Zm10LmZvcm1hdCh4LmFudGVzKX0gJSBhICR7Zm10LmZvcm1hdCh4LmRlc3B1ZXMpfSAlYCkuam9pbignXG4nKTsKICBpZiAoIXdpbmRvdy5jb25maXJtKGBFc3TDoXMgYmFqYW5kbyBlbCBhdmFuY2U6XG4ke2xpc3RhfVxuXG7Cv1NlZ3VybyBxdWUgcXVpZXJlcyBoYWNlciBlbCBjYW1iaW8/YCkpIHsKICAgIGUucHJldmVudERlZmF1bHQoKTsKICAgIHJldHVybjsKICB9CiAgbGV0IGNhbXBvID0gZm9ybS5xdWVyeVNlbGVjdG9yKCdpbnB1dFtuYW1lPSJjb25maXJtYXJfYmFqYWRhIl0nKTsKICBpZiAoIWNhbXBvKSB7CiAgICBjYW1wbyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2lucHV0Jyk7CiAgICBjYW1wby50eXBlID0gJ2hpZGRlbic7CiAgICBjYW1wby5uYW1lID0gJ2NvbmZpcm1hcl9iYWphZGEnOwogICAgZm9ybS5hcHBlbmQoY2FtcG8pOwogIH0KICBjYW1wby52YWx1ZSA9ICcxJzsKfSk7CgovLyDilIDilIAgVHV0b3JpYWw6IHJlc2FsdGEgbGEgcGFydGUgZGUgbGEgcGFudGFsbGEgZGUgbGEgcXVlIGhhYmxhIGVsIHBhc28g4pSA4pSA4pSA4pSA4pSA4pSA4pSACmNvbnN0IHBhc29UdXRvcmlhbCA9IGRvY3VtZW50LnF1ZXJ5U2VsZWN0b3IoJ2FzaWRlLnR1dG9yaWFsW2RhdGEtc2VsZWN0b3JdJyk7CmlmIChwYXNvVHV0b3JpYWwpIHsKICBjb25zdCBmb2NvID0gZG9jdW1lbnQucXVlcnlTZWxlY3RvcihwYXNvVHV0b3JpYWwuZGF0YXNldC5zZWxlY3Rvcik7CiAgaWYgKGZvY28pIHsKICAgIGZvY28uY2xhc3NMaXN0LmFkZCgndHV0b3JpYWwtZm9jbycpOwogICAgZm9jby5zY3JvbGxJbnRvVmlldyh7IGJsb2NrOiAnY2VudGVyJywgYmVoYXZpb3I6ICdzbW9vdGgnIH0pOwogIH0KfQoKLy8g4pSA4pSAIFByb3llY3RvczogZGVzcGxlZ2FyIGxhcyBsw61uZWFzIGRlIHVuIHByb3llY3RvIHkgc3UgZGVzZ2xvc2UgcG9yIGZhc2UgeSBwZXJmaWwg4pSA4pSACmNvbnN0IGFsdGVybmFyRGVzZ2xvc2UgPSAoaWQsIGFicmlyKSA9PiB7CiAgY29uc3QgZmlsYXMgPSBkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsKGB0cltkYXRhLWRlc2dsb3NlPSIke2lkfSJdLCB0cltkYXRhLWxpbmVhLWRlPSIke2lkfSJdYCk7CiAgY29uc3QgYm90b24gPSBkb2N1bWVudC5xdWVyeVNlbGVjdG9yKGBidXR0b25bZGF0YS1kZXNwbGVnYXI9IiR7aWR9Il1gKTsKICBpZiAoIWZpbGFzLmxlbmd0aCB8fCAhYm90b24pIHJldHVybjsKICBjb25zdCBtb3N0cmFyID0gYWJyaXIgPT09IHVuZGVmaW5lZCA/IGJvdG9uLmdldEF0dHJpYnV0ZSgnYXJpYS1leHBhbmRlZCcpICE9PSAndHJ1ZScgOiBhYnJpcjsKICBmaWxhcy5mb3JFYWNoKChmKSA9PiAoZi5oaWRkZW4gPSAhbW9zdHJhcikpOwogIGJvdG9uLnRleHRDb250ZW50ID0gbW9zdHJhciA/ICfilr4nIDogJ+KWuCc7CiAgYm90b24uc2V0QXR0cmlidXRlKCdhcmlhLWV4cGFuZGVkJywgU3RyaW5nKG1vc3RyYXIpKTsKfTsKZG9jdW1lbnQuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoZSkgPT4gewogIGNvbnN0IGIgPSBlLnRhcmdldC5jbG9zZXN0KCdidXR0b25bZGF0YS1kZXNwbGVnYXJdJyk7CiAgaWYgKGIpIHJldHVybiBhbHRlcm5hckRlc2dsb3NlKGIuZGF0YXNldC5kZXNwbGVnYXIpOwogIGNvbnN0IHRvZG8gPSBlLnRhcmdldC5jbG9zZXN0KCdbZGF0YS1kZXNwbGVnYXItdG9kb10sIFtkYXRhLXBsZWdhci10b2RvXScpOwogIGlmICh0b2RvKSBkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsKCdidXR0b25bZGF0YS1kZXNwbGVnYXJdJykuZm9yRWFjaCgoeCkgPT4gYWx0ZXJuYXJEZXNnbG9zZSh4LmRhdGFzZXQuZGVzcGxlZ2FyLCB0b2RvLmhhc0F0dHJpYnV0ZSgnZGF0YS1kZXNwbGVnYXItdG9kbycpKSk7Cn0pOwoKLy8g4pSA4pSAIFJhbmdvcyBkZSBmZWNoYXM6IMKrSGFzdGHCuyBubyBwdWVkZSBzZXIgYW50ZXJpb3IgYSDCq0Rlc2Rlwrsg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSACi8vIEVuIGN1YWxxdWllciBmb3JtdWxhcmlvIGNvbiBmZWNoYXMgwqtkZXNkZcK7IHkgwqtoYXN0YcK7OiBlbCBzZWxlY3RvciBkZSDCq2hhc3RhwrsgZW1waWV6YSBlbiDCq2Rlc2RlwrsKLy8geSwgc2kgc2UgcXVlZGEgYW50ZXMsIHNlIG11ZXZlIGEgwqtkZXNkZcK7Lgpkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsKCdmb3JtJykuZm9yRWFjaCgoZm9ybSkgPT4gewogIGNvbnN0IGRlc2RlID0gZm9ybS5xdWVyeVNlbGVjdG9yKCdpbnB1dFt0eXBlPWRhdGVdW25hbWU9ImRlc2RlIl0nKTsKICBjb25zdCBoYXN0YSA9IGZvcm0ucXVlcnlTZWxlY3RvcignaW5wdXRbdHlwZT1kYXRlXVtuYW1lPSJoYXN0YSJdJyk7CiAgaWYgKCFkZXNkZSB8fCAhaGFzdGEpIHJldHVybjsKICBjb25zdCBhanVzdGFyID0gKCkgPT4gewogICAgaGFzdGEubWluID0gZGVzZGUudmFsdWUgfHwgJyc7CiAgICBpZiAoZGVzZGUudmFsdWUgJiYgaGFzdGEudmFsdWUgJiYgaGFzdGEudmFsdWUgPCBkZXNkZS52YWx1ZSkgaGFzdGEudmFsdWUgPSBkZXNkZS52YWx1ZTsKICB9OwogIGRlc2RlLmFkZEV2ZW50TGlzdGVuZXIoJ2NoYW5nZScsIGFqdXN0YXIpOwogIGRlc2RlLmFkZEV2ZW50TGlzdGVuZXIoJ2lucHV0JywgYWp1c3Rhcik7CiAgYWp1c3RhcigpOwp9KTsKCi8vIOKUgOKUgCBTZWxlY3RvciBkZSByYW5nbyBkZSBmZWNoYXMg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSACi8vIFN1c3RpdHV5ZSBsb3MgZG9zIGNhbXBvcyDCq2Rlc2RlwrsgeSDCq2hhc3RhwrsgcG9yIHVuIGNhbXBvIMKrRGVsIOKApiBhbCDigKbCuyBxdWUgYWJyZSB1biBjYWxlbmRhcmlvOgovLyBwcmltZXIgY2xpYywgZWwgcHJpbWVyIGTDrWE7IHNlZ3VuZG8gY2xpYywgZWwgw7psdGltby4gU2luIEphdmFTY3JpcHQgcXVlZGFuIGxvcyBkb3MgY2FtcG9zLgpkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsKCdbZGF0YS1yYW5nb10nKS5mb3JFYWNoKChjYWphKSA9PiB7CiAgY29uc3QgZGVzZGUgPSBjYWphLnF1ZXJ5U2VsZWN0b3IoJ2lucHV0W25hbWU9ImRlc2RlIl0nKTsKICBjb25zdCBoYXN0YSA9IGNhamEucXVlcnlTZWxlY3RvcignaW5wdXRbbmFtZT0iaGFzdGEiXScpOwogIGlmICghZGVzZGUgfHwgIWhhc3RhKSByZXR1cm47CiAgY29uc3QgZmVzdGl2b3MgPSBuZXcgU2V0KEpTT04ucGFyc2UoY2FqYS5kYXRhc2V0LmZlc3Rpdm9zIHx8ICdbXScpKTsKICBjb25zdCBuYXRpdm8gPSBjYWphLnF1ZXJ5U2VsZWN0b3IoJy5yYW5nby1uYXRpdm8nKTsKICBuYXRpdm8uaGlkZGVuID0gdHJ1ZTsKICBjb25zdCBpc28gPSAoZCkgPT4gYCR7ZC5nZXRGdWxsWWVhcigpfS0ke1N0cmluZyhkLmdldE1vbnRoKCkgKyAxKS5wYWRTdGFydCgyLCAnMCcpfS0ke1N0cmluZyhkLmdldERhdGUoKSkucGFkU3RhcnQoMiwgJzAnKX1gOwogIGNvbnN0IGRlSXNvID0gKHQpID0+IHsgY29uc3QgW3ksIG0sIGRdID0gdC5zcGxpdCgnLScpLm1hcChOdW1iZXIpOyByZXR1cm4gbmV3IERhdGUoeSwgbSAtIDEsIGQpOyB9OwogIGNvbnN0IGNvcnRvID0gKHQpID0+IGRlSXNvKHQpLnRvTG9jYWxlRGF0ZVN0cmluZygnZXMtRVMnLCB7IGRheTogJ251bWVyaWMnLCBtb250aDogJ3Nob3J0JyB9KTsKICBjb25zdCBob3kgPSBpc28obmV3IERhdGUoKSk7CiAgY29uc3QgbGFib3JhYmxlcyA9IChhLCBiKSA9PiB7CiAgICBsZXQgbiA9IDA7CiAgICBmb3IgKGxldCBkID0gZGVJc28oYSk7IGlzbyhkKSA8PSBiOyBkLnNldERhdGUoZC5nZXREYXRlKCkgKyAxKSkgaWYgKGQuZ2V0RGF5KCkgJSA2ICE9PSAwICYmICFmZXN0aXZvcy5oYXMoaXNvKGQpKSkgbisrOwogICAgcmV0dXJuIG47CiAgfTsKCiAgY29uc3QgYm90b24gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdidXR0b24nKTsKICBib3Rvbi50eXBlID0gJ2J1dHRvbic7CiAgYm90b24uY2xhc3NOYW1lID0gJ3JhbmdvLWJvdG9uJzsKICBib3Rvbi5zZXRBdHRyaWJ1dGUoJ2FyaWEtaGFzcG9wdXAnLCAnZGlhbG9nJyk7CiAgY29uc3QgcGFuZWwgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdkaXYnKTsKICBwYW5lbC5jbGFzc05hbWUgPSAncmFuZ28tcGFuZWwnOwogIHBhbmVsLmhpZGRlbiA9IHRydWU7CiAgcGFuZWwuc2V0QXR0cmlidXRlKCdyb2xlJywgJ2RpYWxvZycpOwogIHBhbmVsLnNldEF0dHJpYnV0ZSgnYXJpYS1sYWJlbCcsICdFbGlnZSBlbCBwcmltZXIgeSBlbCDDumx0aW1vIGTDrWEnKTsKICBjYWphLmFwcGVuZChib3RvbiwgcGFuZWwpOwoKICBsZXQgbWVzID0gZGVJc28oZGVzZGUudmFsdWUgfHwgaG95KTsKICBtZXMuc2V0RGF0ZSgxKTsKICBsZXQgZWxpZ2llbmRvID0gZmFsc2U7IC8vIHlhIGhheSBwcmltZXIgZMOtYSB5IGZhbHRhIGVsIMO6bHRpbW8KICBsZXQgc29icmUgPSBudWxsOyAvLyBkw61hIGJham8gZWwgcmF0w7NuLCBwYXJhIHByZXZpc3VhbGl6YXIgZWwgdHJhbW8KCiAgY29uc3QgdGV4dG8gPSAoKSA9PiB7CiAgICBjb25zdCBhID0gZGVzZGUudmFsdWUsIGIgPSBoYXN0YS52YWx1ZSB8fCBkZXNkZS52YWx1ZTsKICAgIGlmICghYSkgcmV0dXJuICdFbGlnZSBsYXMgZmVjaGFzJzsKICAgIGNvbnN0IG4gPSBsYWJvcmFibGVzKGEsIGIpOwogICAgcmV0dXJuIGAke2EgPT09IGIgPyBjb3J0byhhKSA6IGBEZWwgJHtjb3J0byhhKX0gYWwgJHtjb3J0byhiKX1gfSDCtyAke259ICR7biA9PT0gMSA/ICdkw61hIGxhYm9yYWJsZScgOiAnZMOtYXMgbGFib3JhYmxlcyd9YDsKICB9OwogIGNvbnN0IHBvbmVyID0gKGEsIGIpID0+IHsKICAgIGRlc2RlLnZhbHVlID0gYTsKICAgIGhhc3RhLnZhbHVlID0gYjsKICAgIGRlc2RlLmRpc3BhdGNoRXZlbnQobmV3IEV2ZW50KCdjaGFuZ2UnLCB7IGJ1YmJsZXM6IHRydWUgfSkpOwogICAgYm90b24udGV4dENvbnRlbnQgPSB0ZXh0bygpOwogIH07CgogIGNvbnN0IHBpbnRhciA9ICgpID0+IHsKICAgIGNvbnN0IGEgPSBkZXNkZS52YWx1ZSwgYiA9IGVsaWdpZW5kbyA/IChzb2JyZSAmJiBzb2JyZSA+PSBhID8gc29icmUgOiBhKSA6IGhhc3RhLnZhbHVlOwogICAgY29uc3QgcHJpbWVybyA9IG5ldyBEYXRlKG1lcyk7CiAgICBjb25zdCBpbmljaW8gPSBuZXcgRGF0ZShwcmltZXJvKTsKICAgIGluaWNpby5zZXREYXRlKDEgLSAoKHByaW1lcm8uZ2V0RGF5KCkgKyA2KSAlIDcpKTsgLy8gbHVuZXMgZGUgbGEgcHJpbWVyYSBzZW1hbmEKICAgIGNvbnN0IG5vbWJyZSA9IHByaW1lcm8udG9Mb2NhbGVEYXRlU3RyaW5nKCdlcy1FUycsIHsgbW9udGg6ICdsb25nJywgeWVhcjogJ251bWVyaWMnIH0pOwogICAgbGV0IGNlbGRhcyA9ICcnOwogICAgZm9yIChsZXQgaSA9IDA7IGkgPCA0MjsgaSsrKSB7CiAgICAgIGNvbnN0IGQgPSBuZXcgRGF0ZShpbmljaW8pOwogICAgICBkLnNldERhdGUoaW5pY2lvLmdldERhdGUoKSArIGkpOwogICAgICBjb25zdCB0ID0gaXNvKGQpOwogICAgICBjb25zdCBjbGFzZXMgPSBbJ3JhbmdvLWRpYSddOwogICAgICBpZiAoZC5nZXRNb250aCgpICE9PSBwcmltZXJvLmdldE1vbnRoKCkpIGNsYXNlcy5wdXNoKCdmdWVyYScpOwogICAgICBpZiAoZC5nZXREYXkoKSAlIDYgPT09IDApIGNsYXNlcy5wdXNoKCdmaW5kZScpOwogICAgICBpZiAoZmVzdGl2b3MuaGFzKHQpKSBjbGFzZXMucHVzaCgnZmVzdGl2bycpOwogICAgICBpZiAodCA9PT0gaG95KSBjbGFzZXMucHVzaCgnaG95Jyk7CiAgICAgIGlmIChhICYmIHQgPj0gYSAmJiB0IDw9IGIpIGNsYXNlcy5wdXNoKCdlbi1yYW5nbycpOwogICAgICBpZiAodCA9PT0gYSkgY2xhc2VzLnB1c2goJ2luaWNpbycpOwogICAgICBpZiAodCA9PT0gYikgY2xhc2VzLnB1c2goJ2ZpbicpOwogICAgICBjZWxkYXMgKz0gYDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iJHtjbGFzZXMuam9pbignICcpfSIgZGF0YS1kaWE9IiR7dH0iIHRpdGxlPSIke2Zlc3Rpdm9zLmhhcyh0KSA/ICdGZXN0aXZvJyA6ICcnfSI+JHtkLmdldERhdGUoKX08L2J1dHRvbj5gOwogICAgfQogICAgcGFuZWwuaW5uZXJIVE1MID0gYDxkaXYgY2xhc3M9InJhbmdvLWNhYiI+PGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJlbmxhY2UiIGRhdGEtbWVzPSItMSIgYXJpYS1sYWJlbD0iTWVzIGFudGVyaW9yIj7igLk8L2J1dHRvbj4KICAgICAgPHN0cm9uZz4ke25vbWJyZVswXS50b1VwcGVyQ2FzZSgpICsgbm9tYnJlLnNsaWNlKDEpfTwvc3Ryb25nPjxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iZW5sYWNlIiBkYXRhLW1lcz0iMSIgYXJpYS1sYWJlbD0iTWVzIHNpZ3VpZW50ZSI+4oC6PC9idXR0b24+PC9kaXY+CiAgICAgIDxkaXYgY2xhc3M9InJhbmdvLXNlbWFuYSI+JHtbJ0wnLCAnTScsICdYJywgJ0onLCAnVicsICdTJywgJ0QnXS5tYXAoKHgpID0+IGA8c3Bhbj4ke3h9PC9zcGFuPmApLmpvaW4oJycpfTwvZGl2PgogICAgICA8ZGl2IGNsYXNzPSJyYW5nby1kaWFzIj4ke2NlbGRhc308L2Rpdj4KICAgICAgPHAgY2xhc3M9InJhbmdvLWF5dWRhIj4ke2VsaWdpZW5kbyA/ICdBaG9yYSBwdWxzYSBlbCDDumx0aW1vIGTDrWEuJyA6ICdQdWxzYSBlbCBwcmltZXIgZMOtYSB5IGx1ZWdvIGVsIMO6bHRpbW8uIExvcyBmaW5lcyBkZSBzZW1hbmEgeSBmZXN0aXZvcyBzZSBvbWl0ZW4uJ308L3A+YDsKICB9OwoKICBib3Rvbi50ZXh0Q29udGVudCA9IHRleHRvKCk7CiAgYm90b24uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7CiAgICBwYW5lbC5oaWRkZW4gPSAhcGFuZWwuaGlkZGVuOwogICAgaWYgKCFwYW5lbC5oaWRkZW4pIHsKICAgICAgbWVzID0gZGVJc28oZGVzZGUudmFsdWUgfHwgaG95KTsKICAgICAgbWVzLnNldERhdGUoMSk7CiAgICAgIGVsaWdpZW5kbyA9IGZhbHNlOwogICAgICBwaW50YXIoKTsKICAgIH0KICB9KTsKICBwYW5lbC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsIChlKSA9PiB7CiAgICAvLyBBbCByZWRpYnVqYXIsIGVsIGJvdMOzbiBwdWxzYWRvIGRlc2FwYXJlY2UgZGVsIGRvY3VtZW50bzogcXVlIGVsIGNsaWMgbm8gbGxlZ3VlIGFsIGNpZXJyZSDCq3BvciBmdWVyYcK7LgogICAgZS5zdG9wUHJvcGFnYXRpb24oKTsKICAgIGNvbnN0IG0gPSBlLnRhcmdldC5jbG9zZXN0KCdbZGF0YS1tZXNdJyk7CiAgICBpZiAobSkgewogICAgICBtZXMuc2V0TW9udGgobWVzLmdldE1vbnRoKCkgKyBOdW1iZXIobS5kYXRhc2V0Lm1lcykpOwogICAgICByZXR1cm4gcGludGFyKCk7CiAgICB9CiAgICBjb25zdCBkaWEgPSBlLnRhcmdldC5jbG9zZXN0KCdbZGF0YS1kaWFdJyk/LmRhdGFzZXQuZGlhOwogICAgaWYgKCFkaWEpIHJldHVybjsKICAgIGlmICghZWxpZ2llbmRvIHx8IGRpYSA8IGRlc2RlLnZhbHVlKSB7CiAgICAgIHBvbmVyKGRpYSwgZGlhKTsKICAgICAgZWxpZ2llbmRvID0gdHJ1ZTsKICAgICAgcGludGFyKCk7CiAgICB9IGVsc2UgewogICAgICBwb25lcihkZXNkZS52YWx1ZSwgZGlhKTsKICAgICAgZWxpZ2llbmRvID0gZmFsc2U7CiAgICAgIHNvYnJlID0gbnVsbDsKICAgICAgcGFuZWwuaGlkZGVuID0gdHJ1ZTsKICAgIH0KICB9KTsKICBwYW5lbC5hZGRFdmVudExpc3RlbmVyKCdtb3VzZW92ZXInLCAoZSkgPT4gewogICAgY29uc3QgZGlhID0gZS50YXJnZXQuY2xvc2VzdCgnW2RhdGEtZGlhXScpPy5kYXRhc2V0LmRpYTsKICAgIGlmIChlbGlnaWVuZG8gJiYgZGlhICYmIGRpYSAhPT0gc29icmUpIHsKICAgICAgc29icmUgPSBkaWE7CiAgICAgIHBpbnRhcigpOwogICAgfQogIH0pOwogIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKGUpID0+IHsKICAgIGlmICghcGFuZWwuaGlkZGVuICYmIGUudGFyZ2V0LmlzQ29ubmVjdGVkICYmICFjYWphLmNvbnRhaW5zKGUudGFyZ2V0KSkgcGFuZWwuaGlkZGVuID0gdHJ1ZTsKICB9KTsKICBkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKCdrZXlkb3duJywgKGUpID0+IHsKICAgIGlmIChlLmtleSA9PT0gJ0VzY2FwZScpIHBhbmVsLmhpZGRlbiA9IHRydWU7CiAgfSk7Cn0pOwoKLy8g4pSA4pSAIEVzdGltYWNpw7NuIHBvciBmYXNlIHkgcGVyZmlsIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgAovLyBMYSB0YWJsYSBzZSBkaWJ1amEgYXF1w60gYSBwYXJ0aXIgZGUgc3VzIGRhdG9zOiBzZSBwdWVkZW4gYcOxYWRpciBmYXNlcyB5IHBlcmZpbGVzIChkZWwgY2F0w6Fsb2dvIG8KLy8gbnVldm9zKSwgcXVpdGFybG9zIHkgZ2lyYXJsYSAoZmFzZXMgbyBwZXJmaWxlcyBlbiBjb2x1bW5hcywgc2UgcmVjdWVyZGEgcGFyYSBjYWRhIHBlcnNvbmEpLgovLyBMb3MgY2FtcG9zIHNpZW1wcmUgc29uIGRfPGZhc2U+XzxwZXJmaWw+OyB1bmEgZmFzZSBvIHBlcmZpbCBudWV2byB2YSBjb24gc3Ugbm9tYnJlIGVuIG5mXy9ucF8uCmRvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGwoJ1tkYXRhLXJlamlsbGEtZXN0aW1hY2lvbl0nKS5mb3JFYWNoKChjYWphKSA9PiB7CiAgY29uc3QgZWRpdGFibGUgPSBjYWphLmRhdGFzZXQuZWRpdGFibGUgPT09ICcxJzsKICBsZXQgb3JpZW50ID0gY2FqYS5kYXRhc2V0Lm9yaWVudGFjaW9uID09PSAncGVyZmlsZXMnID8gJ3BlcmZpbGVzJyA6ICdmYXNlcyc7CiAgY29uc3QgaXRlbXMgPSB7IGZhc2U6IEpTT04ucGFyc2UoY2FqYS5kYXRhc2V0LmZhc2VzKSwgcGVyZmlsOiBKU09OLnBhcnNlKGNhamEuZGF0YXNldC5wZXJmaWxlcykgfTsKICBjb25zdCBjYXRhbG9nbyA9IHsgZmFzZTogSlNPTi5wYXJzZShjYWphLmRhdGFzZXQuY2F0RmFzZXMpLCBwZXJmaWw6IEpTT04ucGFyc2UoY2FqYS5kYXRhc2V0LmNhdFBlcmZpbGVzKSB9OwogIGNvbnN0IHZhbG9yZXMgPSBuZXcgTWFwKCk7IC8vICJmYXNlfHBlcmZpbCIg4oaSIHRleHRvCiAgaWYgKGVkaXRhYmxlKSB7CiAgICBjYWphLnF1ZXJ5U2VsZWN0b3JBbGwoJ2lucHV0W25hbWVePSJkXyJdJykuZm9yRWFjaCgoaSkgPT4gewogICAgICBjb25zdCBtID0gL15kXyguKylfKC4rKSQvLmV4ZWMoaS5uYW1lKTsKICAgICAgaWYgKG0gJiYgaS52YWx1ZS50cmltKCkpIHZhbG9yZXMuc2V0KGAke21bMV19fCR7bVsyXX1gLCBpLnZhbHVlLnRyaW0oKSk7CiAgICB9KTsKICB9IGVsc2UgZm9yIChjb25zdCBbaywgdl0gb2YgT2JqZWN0LmVudHJpZXMoSlNPTi5wYXJzZShjYWphLmRhdGFzZXQudmFsb3JlcykpKSB2YWxvcmVzLnNldChrLCBmbXQuZm9ybWF0KHYpKTsKICBsZXQgbnVldm9zID0gMDsKICBjb25zdCBudW0gPSAodikgPT4gewogICAgY29uc3QgdCA9IFN0cmluZyh2ID8/ICcnKS50cmltKCkucmVwbGFjZSgvXHMvZywgJycpOwogICAgY29uc3QgbiA9IE51bWJlcih0LmluY2x1ZGVzKCcsJykgPyB0LnJlcGxhY2UoL1wuL2csICcnKS5yZXBsYWNlKCcsJywgJy4nKSA6IHQpOyAvLyBjb21vIHBhcnNlTnVtZXJvIGRlbCBzZXJ2aWRvcgogICAgcmV0dXJuIE51bWJlci5pc0Zpbml0ZShuKSAmJiBuID4gMCA/IG4gOiAwOwogIH07CiAgY29uc3QgdGV4dG8gPSAobikgPT4gKG4gPyBmbXQuZm9ybWF0KG4pIDogJycpOwogIGNvbnN0IG5vbWJyZVRpcG8gPSB7IGZhc2U6ICdmYXNlJywgcGVyZmlsOiAncGVyZmlsJyB9OwogIGNvbnN0IGVsID0gKHRhZywgcHJvcHMgPSB7fSwgLi4uaGlqb3MpID0+IHsKICAgIGNvbnN0IGUgPSBPYmplY3QuYXNzaWduKGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQodGFnKSwgcHJvcHMpOwogICAgZS5hcHBlbmQoLi4uaGlqb3MuZmlsdGVyKChoKSA9PiBoICE9PSBudWxsICYmIGggIT09IHVuZGVmaW5lZCkpOwogICAgcmV0dXJuIGU7CiAgfTsKICBjb25zdCBlamVzID0gKCkgPT4gKG9yaWVudCA9PT0gJ2Zhc2VzJyA/IFsnZmFzZScsICdwZXJmaWwnXSA6IFsncGVyZmlsJywgJ2Zhc2UnXSk7CiAgY29uc3QgY2xhdmUgPSAodGYsIGYsIGMpID0+ICh0ZiA9PT0gJ2Zhc2UnID8gYCR7Zi5rfXwke2Mua31gIDogYCR7Yy5rfXwke2Yua31gKTsKICBjb25zdCBxdWl0YXIgPSAodGlwbywgaXQpID0+CiAgICBlbCgnYnV0dG9uJywgeyB0eXBlOiAnYnV0dG9uJywgY2xhc3NOYW1lOiAnZW5sYWNlIHBlcSBxdWl0YXItZWplJywgdGV4dENvbnRlbnQ6ICfDlycsIHRpdGxlOiBgUXVpdGFyICR7aXQubn1gLCBvbmNsaWNrOiAoKSA9PiB7CiAgICAgIGNvbnN0IGkgPSB0aXBvID09PSAnZmFzZScgPyAwIDogMTsKICAgICAgY29uc3QgY29uID0gWy4uLnZhbG9yZXMua2V5cygpXS5maWx0ZXIoKGspID0+IGsuc3BsaXQoJ3wnKVtpXSA9PT0gaXQuayAmJiBudW0odmFsb3Jlcy5nZXQoaykpKTsKICAgICAgaWYgKGNvbi5sZW5ndGggJiYgIWNvbmZpcm0oYFNlIHF1aXRhcsOhbiBsb3MgTUQgZGUgwqske2l0Lm59wrsgZGUgZXN0YSBlc3RpbWFjacOzbi4gwr9TZWd1cm8/YCkpIHJldHVybjsKICAgICAgWy4uLnZhbG9yZXMua2V5cygpXS5maWx0ZXIoKGspID0+IGsuc3BsaXQoJ3wnKVtpXSA9PT0gaXQuaykuZm9yRWFjaCgoaykgPT4gdmFsb3Jlcy5kZWxldGUoaykpOwogICAgICBpdGVtc1t0aXBvXSA9IGl0ZW1zW3RpcG9dLmZpbHRlcigoeCkgPT4geC5rICE9PSBpdC5rKTsKICAgICAgZGlidWphcigpOwogICAgfSB9KTsKCiAgZnVuY3Rpb24gdG90YWxlcygpIHsKICAgIGNvbnN0IFt0ZiwgdGNdID0gZWplcygpOwogICAgbGV0IHRvdGFsID0gMDsKICAgIGNhamEucXVlcnlTZWxlY3RvckFsbCgnW2RhdGEtdGZdJykuZm9yRWFjaCgodGQpID0+IHsKICAgICAgY29uc3QgZiA9IGl0ZW1zW3RmXS5maW5kKCh4KSA9PiB4LmsgPT09IHRkLmRhdGFzZXQudGYpOwogICAgICBjb25zdCBzID0gaXRlbXNbdGNdLnJlZHVjZSgoYSwgYykgPT4gYSArIG51bSh2YWxvcmVzLmdldChjbGF2ZSh0ZiwgZiwgYykpKSwgMCk7CiAgICAgIHRvdGFsICs9IHM7CiAgICAgIHRkLnRleHRDb250ZW50ID0gdGV4dG8ocyk7CiAgICB9KTsKICAgIGNhamEucXVlcnlTZWxlY3RvckFsbCgnW2RhdGEtdGNdJykuZm9yRWFjaCgodGQpID0+IHsKICAgICAgY29uc3QgYyA9IGl0ZW1zW3RjXS5maW5kKCh4KSA9PiB4LmsgPT09IHRkLmRhdGFzZXQudGMpOwogICAgICB0ZC50ZXh0Q29udGVudCA9IHRleHRvKGl0ZW1zW3RmXS5yZWR1Y2UoKGEsIGYpID0+IGEgKyBudW0odmFsb3Jlcy5nZXQoY2xhdmUodGYsIGYsIGMpKSksIDApKTsKICAgIH0pOwogICAgY2FqYS5xdWVyeVNlbGVjdG9yKCdbZGF0YS10dF0nKS50ZXh0Q29udGVudCA9IGZtdC5mb3JtYXQodG90YWwpOwogIH0KCiAgZnVuY3Rpb24gZGlidWphcigpIHsKICAgIGNvbnN0IFt0ZiwgdGNdID0gZWplcygpOwogICAgY29uc3QgZmlsYXMgPSBpdGVtc1t0Zl07CiAgICBjb25zdCBjb2xzID0gaXRlbXNbdGNdOwogICAgY29uc3QgY2FiID0gZWwoJ3RyJywge30sIGVsKCd0aCcsIHsgdGV4dENvbnRlbnQ6IHRmID09PSAnZmFzZScgPyAnRmFzZSBcXCBQZXJmaWwnIDogJ1BlcmZpbCBcXCBGYXNlJyB9KSk7CiAgICBjb2xzLmZvckVhY2goKGMpID0+IGNhYi5hcHBlbmQoZWwoJ3RoJywgeyBjbGFzc05hbWU6ICduJyB9LCBjLm4sIGVkaXRhYmxlID8gcXVpdGFyKHRjLCBjKSA6IG51bGwpKSk7CiAgICBjYWIuYXBwZW5kKGVsKCd0aCcsIHsgY2xhc3NOYW1lOiAnbicsIHRleHRDb250ZW50OiAnVG90YWwnIH0pKTsKICAgIGNvbnN0IGN1ZXJwbyA9IGVsKCd0Ym9keScpOwogICAgZmlsYXMuZm9yRWFjaCgoZikgPT4gewogICAgICBjb25zdCB0ciA9IGVsKCd0cicsIHt9LCBlbCgndGQnLCB7fSwgZi5uLCBlZGl0YWJsZSA/IHF1aXRhcih0ZiwgZikgOiBudWxsKSk7CiAgICAgIGNvbHMuZm9yRWFjaCgoYykgPT4gewogICAgICAgIGNvbnN0IGsgPSBjbGF2ZSh0ZiwgZiwgYyk7CiAgICAgICAgY29uc3QgW2ZhLCBwZV0gPSBrLnNwbGl0KCd8Jyk7CiAgICAgICAgdHIuYXBwZW5kKGVsKCd0ZCcsIHsgY2xhc3NOYW1lOiAnbicgfSwgZWRpdGFibGUKICAgICAgICAgID8gZWwoJ2lucHV0JywgeyB0eXBlOiAndGV4dCcsIG5hbWU6IGBkXyR7ZmF9XyR7cGV9YCwgdmFsdWU6IHZhbG9yZXMuZ2V0KGspID8/ICcnLCBpbnB1dE1vZGU6ICdkZWNpbWFsJywgc3R5bGU6ICd3aWR0aDo2NHB4O3RleHQtYWxpZ246cmlnaHQnLCBhcmlhTGFiZWw6IGAke2Yubn0gwrcgJHtjLm59IChNRClgIH0pCiAgICAgICAgICA6IHZhbG9yZXMuZ2V0KGspID8/ICcnKSk7CiAgICAgIH0pOwogICAgICBjb25zdCB0b3QgPSBlbCgndGQnLCB7IGNsYXNzTmFtZTogJ24nIH0pOwogICAgICB0b3QuZGF0YXNldC50ZiA9IGYuazsKICAgICAgdHIuYXBwZW5kKHRvdCk7CiAgICAgIGN1ZXJwby5hcHBlbmQodHIpOwogICAgfSk7CiAgICBjb25zdCBwaWUgPSBlbCgndHInLCB7fSwgZWwoJ3RkJywgeyB0ZXh0Q29udGVudDogJ1RvdGFsJyB9KSk7CiAgICBjb2xzLmZvckVhY2goKGMpID0+IHsKICAgICAgY29uc3QgdGQgPSBlbCgndGQnLCB7IGNsYXNzTmFtZTogJ24nIH0pOwogICAgICB0ZC5kYXRhc2V0LnRjID0gYy5rOwogICAgICBwaWUuYXBwZW5kKHRkKTsKICAgIH0pOwogICAgY29uc3QgdHQgPSBlbCgnc3Ryb25nJyk7CiAgICB0dC5kYXRhc2V0LnR0ID0gJyc7CiAgICBwaWUuYXBwZW5kKGVsKCd0ZCcsIHsgY2xhc3NOYW1lOiAnbicgfSwgdHQsIGNhamEuZGF0YXNldC5waWUgfHwgbnVsbCkpOwogICAgY29uc3QgdGFibGEgPSBlbCgndGFibGUnLCB7IGNsYXNzTmFtZTogJ3JlamlsbGEtZXN0aW1hY2lvbicgfSwgZWwoJ3RoZWFkJywge30sIGNhYiksIGN1ZXJwbywgZWwoJ3Rmb290Jywge30sIHBpZSkpOwogICAgLy8gTm9tYnJlcyBkZSBsYXMgZmFzZXMgeSBwZXJmaWxlcyBudWV2b3MgKHNlIGNyZWFuIGVuIGVsIGNhdMOhbG9nbyBhbCBndWFyZGFyKS4KICAgIGNvbnN0IG9jdWx0b3MgPSBbJ2Zhc2UnLCAncGVyZmlsJ10uZmxhdE1hcCgodCkgPT4gaXRlbXNbdF0uZmlsdGVyKCh4KSA9PiB4Lmsuc3RhcnRzV2l0aCgnbicpKS5tYXAoKHgpID0+IGVsKCdpbnB1dCcsIHsgdHlwZTogJ2hpZGRlbicsIG5hbWU6IGAke3QgPT09ICdmYXNlJyA/ICduZicgOiAnbnAnfV8ke3gua31gLCB2YWx1ZTogeC5uIH0pKSk7CiAgICBjYWphLnF1ZXJ5U2VsZWN0b3IoJy50YWJsYS1lbnZvbHR1cmEnKS5yZXBsYWNlQ2hpbGRyZW4odGFibGEsIC4uLm9jdWx0b3MpOwogICAgaWYgKCFmaWxhcy5sZW5ndGggfHwgIWNvbHMubGVuZ3RoKSBjYWphLnF1ZXJ5U2VsZWN0b3IoJy50YWJsYS1lbnZvbHR1cmEnKS5hcHBlbmQoZWwoJ3AnLCB7IGNsYXNzTmFtZTogJ211dGVkIHBlcScsIHRleHRDb250ZW50OiBgQcOxYWRlIGFsIG1lbm9zIHVuYSBmYXNlIHkgdW4gcGVyZmlsLmAgfSkpOwogICAgY29udHJvbGVzKCk7CiAgICB0b3RhbGVzKCk7CiAgfQoKICBmdW5jdGlvbiBzZWxlY3Rvcih0aXBvKSB7CiAgICBjb25zdCB2aXNpYmxlcyA9IG5ldyBTZXQoaXRlbXNbdGlwb10ubWFwKCh4KSA9PiB4LmspKTsKICAgIGNvbnN0IHNlbCA9IGVsKCdzZWxlY3QnLCB7IHN0eWxlOiAnbWF4LXdpZHRoOjIwMHB4JywgYXJpYUxhYmVsOiBgQcOxYWRpciAke25vbWJyZVRpcG9bdGlwb119YCB9LAogICAgICBlbCgnb3B0aW9uJywgeyB2YWx1ZTogJycsIHRleHRDb250ZW50OiBgKyBBw7FhZGlyICR7bm9tYnJlVGlwb1t0aXBvXX3igKZgIH0pLAogICAgICAuLi5jYXRhbG9nb1t0aXBvXS5maWx0ZXIoKHgpID0+ICF2aXNpYmxlcy5oYXMoeC5rKSkubWFwKCh4KSA9PiBlbCgnb3B0aW9uJywgeyB2YWx1ZTogeC5rLCB0ZXh0Q29udGVudDogeC5uIH0pKSwKICAgICAgZWwoJ29wdGlvbicsIHsgdmFsdWU6ICcqJywgdGV4dENvbnRlbnQ6IHRpcG8gPT09ICdmYXNlJyA/ICdOdWV2YSBmYXNlIChlc2NyaWJpciBlbCBub21icmUp4oCmJyA6ICdOdWV2byBwZXJmaWwgKGVzY3JpYmlyIGVsIG5vbWJyZSnigKYnIH0pKTsKICAgIHNlbC5hZGRFdmVudExpc3RlbmVyKCdjaGFuZ2UnLCAoKSA9PiB7CiAgICAgIGlmIChzZWwudmFsdWUgPT09ICcqJykgewogICAgICAgIGNvbnN0IG5vbWJyZSA9IChwcm9tcHQodGlwbyA9PT0gJ2Zhc2UnID8gJ05vbWJyZSBkZSBsYSBudWV2YSBmYXNlIChwLiBlai4gSHlwZXJjYXJlKScgOiAnTm9tYnJlIGRlbCBudWV2byBwZXJmaWwgKHAuIGVqLiBVWCwgRGV2T3BzKScpID8/ICcnKS50cmltKCkucmVwbGFjZSgvXHMrL2csICcgJyk7CiAgICAgICAgaWYgKG5vbWJyZSkgewogICAgICAgICAgY29uc3QgaWd1YWwgPSAoeCkgPT4geC5uLnRvTG93ZXJDYXNlKCkgPT09IG5vbWJyZS50b0xvd2VyQ2FzZSgpOwogICAgICAgICAgaWYgKGl0ZW1zW3RpcG9dLnNvbWUoaWd1YWwpKSBhbGVydChgwqske25vbWJyZX3CuyB5YSBlc3TDoSBlbiBsYSB0YWJsYS5gKTsKICAgICAgICAgIGVsc2UgaXRlbXNbdGlwb10ucHVzaChjYXRhbG9nb1t0aXBvXS5maW5kKGlndWFsKSA/PyB7IGs6IGBuJHtudWV2b3MrK31gLCBuOiBub21icmUuc2xpY2UoMCwgNDApIH0pOwogICAgICAgIH0KICAgICAgfSBlbHNlIGlmIChzZWwudmFsdWUpIGl0ZW1zW3RpcG9dLnB1c2goY2F0YWxvZ29bdGlwb10uZmluZCgoeCkgPT4geC5rID09PSBzZWwudmFsdWUpKTsKICAgICAgZGlidWphcigpOwogICAgfSk7CiAgICByZXR1cm4gc2VsOwogIH0KCiAgZnVuY3Rpb24gY29udHJvbGVzKCkgewogICAgY29uc3QgY2FqID0gY2FqYS5xdWVyeVNlbGVjdG9yKCcucmVqaWxsYS1jb250cm9sZXMnKTsKICAgIGNvbnN0IGdpcmFyID0gZWwoJ2J1dHRvbicsIHsgdHlwZTogJ2J1dHRvbicsIGNsYXNzTmFtZTogJ2JvdG9uIHNlYyBwZXEnLCB0ZXh0Q29udGVudDogYOKfsiBHaXJhcjogJHtvcmllbnQgPT09ICdmYXNlcycgPyAnZmFzZXMnIDogJ3BlcmZpbGVzJ30gZW4gY29sdW1uYXNgLCB0aXRsZTogJ0NhbWJpYSBmaWxhcyBwb3IgY29sdW1uYXM7IHNlIHJlY3VlcmRhIHBhcmEgdGknIH0pOwogICAgZ2lyYXIuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7CiAgICAgIG9yaWVudCA9IG9yaWVudCA9PT0gJ2Zhc2VzJyA/ICdwZXJmaWxlcycgOiAnZmFzZXMnOwogICAgICBkaWJ1amFyKCk7CiAgICAgIGZldGNoKCcvcHJlZmVyZW5jaWFzL2VzdGltYWNpb24nLCB7IG1ldGhvZDogJ1BPU1QnLCBib2R5OiBuZXcgVVJMU2VhcmNoUGFyYW1zKHsgb3JpZW50YWNpb246IG9yaWVudCB9KSwgcmVkaXJlY3Q6ICdtYW51YWwnIH0pLmNhdGNoKCgpID0+IHt9KTsKICAgICAgLy8gTGFzIGRlbcOhcyB0YWJsYXMgZGUgbGEgcMOhZ2luYSBnaXJhbiB0YW1iacOpbi4KICAgICAgZG9jdW1lbnQucXVlcnlTZWxlY3RvckFsbCgnW2RhdGEtcmVqaWxsYS1lc3RpbWFjaW9uXScpLmZvckVhY2goKG8pID0+IG8gIT09IGNhamEgJiYgby5kaXNwYXRjaEV2ZW50KG5ldyBDdXN0b21FdmVudCgnZ2lyYXInLCB7IGRldGFpbDogb3JpZW50IH0pKSk7CiAgICB9KTsKICAgIGNhai5yZXBsYWNlQ2hpbGRyZW4oLi4uKGVkaXRhYmxlID8gW3NlbGVjdG9yKCdmYXNlJyksIHNlbGVjdG9yKCdwZXJmaWwnKV0gOiBbXSksIGdpcmFyKTsKICAgIGNhai5oaWRkZW4gPSBmYWxzZTsKICB9CgogIGNhamEuYWRkRXZlbnRMaXN0ZW5lcignZ2lyYXInLCAoZSkgPT4gewogICAgb3JpZW50ID0gZS5kZXRhaWw7CiAgICBkaWJ1amFyKCk7CiAgfSk7CiAgY2FqYS5hZGRFdmVudExpc3RlbmVyKCdpbnB1dCcsIChlKSA9PiB7CiAgICBjb25zdCBtID0gL15kXyguKylfKC4rKSQvLmV4ZWMoZS50YXJnZXQubmFtZSA/PyAnJyk7CiAgICBpZiAoIW0pIHJldHVybjsKICAgIHZhbG9yZXMuc2V0KGAke21bMV19fCR7bVsyXX1gLCBlLnRhcmdldC52YWx1ZSk7CiAgICB0b3RhbGVzKCk7CiAgfSk7CiAgY2FqYS5xdWVyeVNlbGVjdG9yKCcucmVqaWxsYS1zaW4tanMnKT8ucmVtb3ZlKCk7CiAgZGlidWphcigpOwp9KTsKCi8vIOKUgOKUgCBFbmxhY2VzIGRlIGFjY2Vzbzogc2VsZWNjaW9uYXIgYWwgcHVsc2FyIHkgY29waWFyIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgApkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsKCcuZW5sYWNlLWNvcGlhYmxlJykuZm9yRWFjaCgoY2FqYSkgPT4gewogIGNvbnN0IGNhbXBvID0gY2FqYS5xdWVyeVNlbGVjdG9yKCdpbnB1dCcpOwogIGNhbXBvLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4gY2FtcG8uc2VsZWN0KCkpOwogIGNhamEucXVlcnlTZWxlY3RvcignW2RhdGEtY29waWFyXScpPy5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsIChlKSA9PiB7CiAgICBuYXZpZ2F0b3IuY2xpcGJvYXJkPy53cml0ZVRleHQoY2FtcG8udmFsdWUpOwogICAgZS50YXJnZXQudGV4dENvbnRlbnQgPSAnQ29waWFkbyc7CiAgfSk7Cn0pOwo="},"estilos.css":{"tipo":"text/css; charset=utf-8","base64":"OnJvb3QgewogIC0tZm9uZG86ICNmNmY3Zjk7CiAgLS1zdXBlcmZpY2llOiAjZmZmZmZmOwogIC0tc3VwZXJmaWNpZS0yOiAjZjBmMmY1OwogIC0tYm9yZGU6ICNkZGUxZTc7CiAgLS10ZXh0bzogIzFjMjQzMDsKICAtLXRleHRvLTI6ICM1YjY1NzM7CiAgLS1hY2VudG86ICMyZjViZDM7CiAgLS1hY2VudG8tc3VhdmU6ICNlOGVlZmM7CiAgLS1vazogIzFmOGE0YzsKICAtLW9rLXN1YXZlOiAjZTNmNGVhOwogIC0tYXZpc286ICNhODY2MDA7CiAgLS1hdmlzby1zdWF2ZTogI2ZkZjBkOTsKICAtLW1hbDogI2MyMzYyYjsKICAtLW1hbC1zdWF2ZTogI2ZiZTZlNDsKICAtLWluZm86ICM1YTQ5YzY7CiAgLS1pbmZvLXN1YXZlOiAjZWNlOWZiOwogIC0tbmV1dHJvLXN1YXZlOiAjZWNlZmYzOwogIC0tcmFkaW86IDZweDsKICAtLXNvbWJyYTogMCAxcHggMnB4IHJnYmEoMTYsIDI0LCA0MCwgMC4wNik7CiAgY29sb3Itc2NoZW1lOiBsaWdodDsKfQoKLyogVGVtYSBvc2N1cm86IGVsZWdpZG8gYSBtYW5vIChkYXRhLXRoZW1lPSJkYXJrIikgbyBwb3IgZWwgc2lzdGVtYSBzaSBubyBzZSBoYSBlbGVnaWRvIGNsYXJvLiAqLwo6cm9vdFtkYXRhLXRoZW1lPSJkYXJrIl0gewogIC0tZm9uZG86ICMxMjE2MWM7CiAgLS1zdXBlcmZpY2llOiAjMWExZjI3OwogIC0tc3VwZXJmaWNpZS0yOiAjMjEyNzMyOwogIC0tYm9yZGU6ICMyZjM3NDQ7CiAgLS10ZXh0bzogI2U2ZTllZTsKICAtLXRleHRvLTI6ICM5YWE0YjI7CiAgLS1hY2VudG86ICM3ZWEyZmY7CiAgLS1hY2VudG8tc3VhdmU6ICMxZjJhNDQ7CiAgLS1vazogIzVjYzk4YTsKICAtLW9rLXN1YXZlOiAjMTczMzI2OwogIC0tYXZpc286ICNmMGI0NWE7CiAgLS1hdmlzby1zdWF2ZTogIzNhMmMxNDsKICAtLW1hbDogI2YwN2E3MDsKICAtLW1hbC1zdWF2ZTogIzNkMWQxYjsKICAtLWluZm86ICNhOTljZjU7CiAgLS1pbmZvLXN1YXZlOiAjMjkyNDRhOwogIC0tbmV1dHJvLXN1YXZlOiAjMjYyYzM2OwogIC0tc29tYnJhOiBub25lOwogIGNvbG9yLXNjaGVtZTogZGFyazsKfQoKQG1lZGlhIChwcmVmZXJzLWNvbG9yLXNjaGVtZTogZGFyaykgewogIDpyb290Om5vdChbZGF0YS10aGVtZT0ibGlnaHQiXSkgewogICAgLS1mb25kbzogIzEyMTYxYzsKICAgIC0tc3VwZXJmaWNpZTogIzFhMWYyNzsKICAgIC0tc3VwZXJmaWNpZS0yOiAjMjEyNzMyOwogICAgLS1ib3JkZTogIzJmMzc0NDsKICAgIC0tdGV4dG86ICNlNmU5ZWU7CiAgICAtLXRleHRvLTI6ICM5YWE0YjI7CiAgICAtLWFjZW50bzogIzdlYTJmZjsKICAgIC0tYWNlbnRvLXN1YXZlOiAjMWYyYTQ0OwogICAgLS1vazogIzVjYzk4YTsKICAgIC0tb2stc3VhdmU6ICMxNzMzMjY7CiAgICAtLWF2aXNvOiAjZjBiNDVhOwogICAgLS1hdmlzby1zdWF2ZTogIzNhMmMxNDsKICAgIC0tbWFsOiAjZjA3YTcwOwogICAgLS1tYWwtc3VhdmU6ICMzZDFkMWI7CiAgICAtLWluZm86ICNhOTljZjU7CiAgICAtLWluZm8tc3VhdmU6ICMyOTI0NGE7CiAgICAtLW5ldXRyby1zdWF2ZTogIzI2MmMzNjsKICAgIC0tc29tYnJhOiBub25lOwogICAgY29sb3Itc2NoZW1lOiBkYXJrOwogIH0KfQoKKiB7IGJveC1zaXppbmc6IGJvcmRlci1ib3g7IH0KCi8qIEVsIGF0cmlidXRvIGhpZGRlbiBzaWVtcHJlIG9jdWx0YSwgYXVucXVlIGxhIGNsYXNlIGRlbCBlbGVtZW50byBmaWplIG90cm8gZGlzcGxheS4gKi8KW2hpZGRlbl0geyBkaXNwbGF5OiBub25lICFpbXBvcnRhbnQ7IH0KCmJvZHkgewogIG1hcmdpbjogMDsKICBiYWNrZ3JvdW5kOiB2YXIoLS1mb25kbyk7CiAgY29sb3I6IHZhcigtLXRleHRvKTsKICBmb250OiAxNHB4LzEuNDUgc3lzdGVtLXVpLCAtYXBwbGUtc3lzdGVtLCAnU2Vnb2UgVUknLCBSb2JvdG8sIHNhbnMtc2VyaWY7CiAgZm9udC12YXJpYW50LW51bWVyaWM6IHRhYnVsYXItbnVtczsKfQoKYSB7IGNvbG9yOiB2YXIoLS1hY2VudG8pOyB0ZXh0LWRlY29yYXRpb246IG5vbmU7IH0KYTpob3ZlciB7IHRleHQtZGVjb3JhdGlvbjogdW5kZXJsaW5lOyB9CgpoMSB7IGZvbnQtc2l6ZTogMjJweDsgbWFyZ2luOiAwIDAgNHB4OyB9CmgyIHsgZm9udC1zaXplOiAxN3B4OyBtYXJnaW46IDI4cHggMCAxMHB4OyB9CmgzIHsgZm9udC1zaXplOiAxNXB4OyBtYXJnaW46IDE4cHggMCA4cHg7IH0KcCB7IG1hcmdpbjogNnB4IDAgMTBweDsgfQouc3ViIHsgY29sb3I6IHZhcigtLXRleHRvLTIpOyBtYXJnaW46IDAgMCAxOHB4OyB9Ci5tdXRlZCB7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoucGVxIHsgZm9udC1zaXplOiAxMnB4OyB9Ci52YWNpbyB7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoKLyog4pSA4pSAIENhYmVjZXJhIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgCAqLwoKLmNhYmVjZXJhIHsKICBkaXNwbGF5OiBmbGV4OwogIGFsaWduLWl0ZW1zOiBjZW50ZXI7CiAgZ2FwOiAyNHB4OwogIHBhZGRpbmc6IDAgMjRweDsKICBoZWlnaHQ6IDUycHg7CiAgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZSk7CiAgYm9yZGVyLWJvdHRvbTogMXB4IHNvbGlkIHZhcigtLWJvcmRlKTsKICBwb3NpdGlvbjogc3RpY2t5OwogIHRvcDogMDsKICB6LWluZGV4OiAxMDsKfQoubWFyY2EgeyBmb250LXdlaWdodDogNzAwOyBmb250LXNpemU6IDE2cHg7IGNvbG9yOiB2YXIoLS10ZXh0byk7IGxldHRlci1zcGFjaW5nOiAtMC4ycHg7IH0KLm1hcmNhOmhvdmVyIHsgdGV4dC1kZWNvcmF0aW9uOiBub25lOyB9Ci5uYXYgeyBkaXNwbGF5OiBmbGV4OyBnYXA6IDJweDsgZmxleDogMTsgb3ZlcmZsb3cteDogYXV0bzsgfQoubmF2IGEgewogIHBhZGRpbmc6IDZweCAxMHB4OwogIGJvcmRlci1yYWRpdXM6IHZhcigtLXJhZGlvKTsKICBjb2xvcjogdmFyKC0tdGV4dG8tMik7CiAgd2hpdGUtc3BhY2U6IG5vd3JhcDsKfQoubmF2IGE6aG92ZXIgeyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llLTIpOyB0ZXh0LWRlY29yYXRpb246IG5vbmU7IH0KLm5hdiBhLmFjdGl2byB7IGNvbG9yOiB2YXIoLS10ZXh0byk7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUtMik7IGZvbnQtd2VpZ2h0OiA2MDA7IH0KLnVzdWFyaW8geyBkaXNwbGF5OiBmbGV4OyBhbGlnbi1pdGVtczogY2VudGVyOyBnYXA6IDhweDsgd2hpdGUtc3BhY2U6IG5vd3JhcDsgfQoudXN1YXJpbyBmb3JtIHsgbWFyZ2luOiAwOyB9Ci51c3VhcmlvLW5vbWJyZSB7IGZvbnQtd2VpZ2h0OiA2MDA7IH0KLmJhbmRhLWRlbW8gewogIGJhY2tncm91bmQ6IHZhcigtLWF2aXNvLXN1YXZlKTsKICBjb2xvcjogdmFyKC0tYXZpc28pOwogIGZvbnQtc2l6ZTogMTJweDsKICB0ZXh0LWFsaWduOiBjZW50ZXI7CiAgcGFkZGluZzogMnB4Owp9CgptYWluIHsgbWF4LXdpZHRoOiAxMjQwcHg7IG1hcmdpbjogMCBhdXRvOyBwYWRkaW5nOiAyNHB4OyB9Cm1haW4uYW5jaG8geyBtYXgtd2lkdGg6IG5vbmU7IH0KCi8qIOKUgOKUgCBDb21wb25lbnRlcyDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIAgKi8KCi50YXJqZXRhIHsKICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llKTsKICBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1ib3JkZSk7CiAgYm9yZGVyLXJhZGl1czogOHB4OwogIHBhZGRpbmc6IDE2cHg7CiAgYm94LXNoYWRvdzogdmFyKC0tc29tYnJhKTsKICBtYXJnaW4tYm90dG9tOiAxNnB4Owp9Ci50YXJqZXRhID4gaDI6Zmlyc3QtY2hpbGQsIC50YXJqZXRhID4gaDM6Zmlyc3QtY2hpbGQgeyBtYXJnaW4tdG9wOiAwOyB9CgoucmVqaWxsYSB7IGRpc3BsYXk6IGdyaWQ7IGdhcDogMTZweDsgZ3JpZC10ZW1wbGF0ZS1jb2x1bW5zOiByZXBlYXQoYXV0by1maXQsIG1pbm1heCgyNDBweCwgMWZyKSk7IH0KLmZpbGEgeyBkaXNwbGF5OiBmbGV4OyBnYXA6IDEycHg7IGFsaWduLWl0ZW1zOiBjZW50ZXI7IGZsZXgtd3JhcDogd3JhcDsgfQouZW50cmUgeyBkaXNwbGF5OiBmbGV4OyBqdXN0aWZ5LWNvbnRlbnQ6IHNwYWNlLWJldHdlZW47IGFsaWduLWl0ZW1zOiBmbGV4LXN0YXJ0OyBnYXA6IDE2cHg7IGZsZXgtd3JhcDogd3JhcDsgfQoKLmtwaXMgeyBkaXNwbGF5OiBncmlkOyBnYXA6IDEycHg7IGdyaWQtdGVtcGxhdGUtY29sdW1uczogcmVwZWF0KGF1dG8tZml0LCBtaW5tYXgoMTUwcHgsIDFmcikpOyBtYXJnaW46IDEycHggMCAxOHB4OyB9Ci5rcGkgewogIGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUpOwogIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWJvcmRlKTsKICBib3JkZXItcmFkaXVzOiA4cHg7CiAgcGFkZGluZzogMTBweCAxNHB4Owp9Ci5rcGktZXRxIHsgY29sb3I6IHZhcigtLXRleHRvLTIpOyBmb250LXNpemU6IDEycHg7IH0KLmtwaS12YWwgeyBmb250LXNpemU6IDIwcHg7IGZvbnQtd2VpZ2h0OiA2NTA7IG1hcmdpbi10b3A6IDJweDsgfQoua3BpLW5vdGEgeyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IGZvbnQtc2l6ZTogMTJweDsgfQoua3BpLXZhbCAucnVud2F5LWZhbHRhIHsgZm9udC13ZWlnaHQ6IDQwMDsgbWFyZ2luLXRvcDogMnB4OyB9Ci5rcGkubWFsIC5rcGktdmFsIHsgY29sb3I6IHZhcigtLW1hbCk7IH0KLmtwaS5hdmlzbyAua3BpLXZhbCB7IGNvbG9yOiB2YXIoLS1hdmlzbyk7IH0KLmtwaS5vayAua3BpLXZhbCB7IGNvbG9yOiB2YXIoLS1vayk7IH0KCi5jaGlwIHsKICBkaXNwbGF5OiBpbmxpbmUtYmxvY2s7CiAgcGFkZGluZzogMXB4IDhweDsKICBib3JkZXItcmFkaXVzOiA5OTlweDsKICBmb250LXNpemU6IDEycHg7CiAgZm9udC13ZWlnaHQ6IDU1MDsKICB3aGl0ZS1zcGFjZTogbm93cmFwOwogIGJhY2tncm91bmQ6IHZhcigtLW5ldXRyby1zdWF2ZSk7CiAgY29sb3I6IHZhcigtLXRleHRvLTIpOwp9Ci5jaGlwLW9rIHsgYmFja2dyb3VuZDogdmFyKC0tb2stc3VhdmUpOyBjb2xvcjogdmFyKC0tb2spOyB9Ci5jaGlwLWF2aXNvIHsgYmFja2dyb3VuZDogdmFyKC0tYXZpc28tc3VhdmUpOyBjb2xvcjogdmFyKC0tYXZpc28pOyB9Ci5jaGlwLW1hbCB7IGJhY2tncm91bmQ6IHZhcigtLW1hbC1zdWF2ZSk7IGNvbG9yOiB2YXIoLS1tYWwpOyB9Ci5jaGlwLWluZm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1pbmZvLXN1YXZlKTsgY29sb3I6IHZhcigtLWluZm8pOyB9Ci5jaGlwLXJvbCB7IGJhY2tncm91bmQ6IHZhcigtLWFjZW50by1zdWF2ZSk7IGNvbG9yOiB2YXIoLS1hY2VudG8pOyB9CgouYXZpc28geyBwYWRkaW5nOiAxMHB4IDE0cHg7IGJvcmRlci1yYWRpdXM6IHZhcigtLXJhZGlvKTsgbWFyZ2luLWJvdHRvbTogMTZweDsgfQouYXZpc28tb2sgeyBiYWNrZ3JvdW5kOiB2YXIoLS1vay1zdWF2ZSk7IGNvbG9yOiB2YXIoLS1vayk7IH0KLmF2aXNvLWVycm9yIHsgYmFja2dyb3VuZDogdmFyKC0tbWFsLXN1YXZlKTsgY29sb3I6IHZhcigtLW1hbCk7IH0KLmF2aXNvLWluZm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1hY2VudG8tc3VhdmUpOyBjb2xvcjogdmFyKC0tdGV4dG8pOyB9Ci5hdmlzby1hdmlzbyB7IGJhY2tncm91bmQ6IHZhcigtLWF2aXNvLXN1YXZlKTsgY29sb3I6IHZhcigtLXRleHRvKTsgfQp1bC5hdmlzb3MgeyBtYXJnaW46IDRweCAwOyBwYWRkaW5nLWxlZnQ6IDE4cHg7IGNvbG9yOiB2YXIoLS1hdmlzbyk7IH0KCi5iYXJyYSB7CiAgZGlzcGxheTogaW5saW5lLWJsb2NrOwogIHdpZHRoOiA3MHB4OwogIGhlaWdodDogNnB4OwogIGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUtMik7CiAgYm9yZGVyLXJhZGl1czogM3B4OwogIG92ZXJmbG93OiBoaWRkZW47CiAgdmVydGljYWwtYWxpZ246IG1pZGRsZTsKICBtYXJnaW4tbGVmdDogNnB4Owp9Ci5iYXJyYS1yZWxsZW5vIHsgZGlzcGxheTogYmxvY2s7IGhlaWdodDogMTAwJTsgfQouYmFycmEtb2sgeyBiYWNrZ3JvdW5kOiB2YXIoLS1vayk7IH0KLmJhcnJhLWF2aXNvIHsgYmFja2dyb3VuZDogdmFyKC0tYXZpc28pOyB9Ci5iYXJyYS1tYWwgeyBiYWNrZ3JvdW5kOiB2YXIoLS1tYWwpOyB9CgoudGFicyB7IGRpc3BsYXk6IGZsZXg7IGdhcDogNHB4OyBib3JkZXItYm90dG9tOiAxcHggc29saWQgdmFyKC0tYm9yZGUpOyBtYXJnaW46IDhweCAwIDE4cHg7IG92ZXJmbG93LXg6IGF1dG87IH0KLnRhYnMgYSB7IHBhZGRpbmc6IDhweCAxMnB4OyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IGJvcmRlci1ib3R0b206IDJweCBzb2xpZCB0cmFuc3BhcmVudDsgd2hpdGUtc3BhY2U6IG5vd3JhcDsgfQoudGFicyBhOmhvdmVyIHsgdGV4dC1kZWNvcmF0aW9uOiBub25lOyBjb2xvcjogdmFyKC0tdGV4dG8pOyB9Ci50YWJzIGEuYWN0aXZvIHsgY29sb3I6IHZhcigtLXRleHRvKTsgYm9yZGVyLWNvbG9yOiB2YXIoLS1hY2VudG8pOyBmb250LXdlaWdodDogNjAwOyB9CgovKiDilIDilIAgVGFibGFzIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgCAqLwoKLnRhYmxhLWVudm9sdHVyYSB7IG92ZXJmbG93LXg6IGF1dG87IGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWJvcmRlKTsgYm9yZGVyLXJhZGl1czogOHB4OyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llKTsgfQp0YWJsZSB7IGJvcmRlci1jb2xsYXBzZTogY29sbGFwc2U7IHdpZHRoOiAxMDAlOyB9CnRoLCB0ZCB7IHBhZGRpbmc6IDdweCAxMHB4OyBib3JkZXItYm90dG9tOiAxcHggc29saWQgdmFyKC0tYm9yZGUpOyB0ZXh0LWFsaWduOiBsZWZ0OyB2ZXJ0aWNhbC1hbGlnbjogdG9wOyB9CnRoIHsgZm9udC1zaXplOiAxMnB4OyBmb250LXdlaWdodDogNjAwOyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUtMik7IHdoaXRlLXNwYWNlOiBub3dyYXA7IH0KdGJvZHkgdHI6bGFzdC1jaGlsZCB0ZCB7IGJvcmRlci1ib3R0b206IG5vbmU7IH0KdGJvZHkgdHI6aG92ZXIgdGQgeyBiYWNrZ3JvdW5kOiBjb2xvci1taXgoaW4gc3JnYiwgdmFyKC0tc3VwZXJmaWNpZS0yKSA1MCUsIHRyYW5zcGFyZW50KTsgfQp0ZC5uLCB0aC5uIHsgdGV4dC1hbGlnbjogcmlnaHQ7IHdoaXRlLXNwYWNlOiBub3dyYXA7IH0KdGQuYywgdGguYyB7IHRleHQtYWxpZ246IGNlbnRlcjsgfQp0Zm9vdCB0ZCB7IGZvbnQtd2VpZ2h0OiA2NTA7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUtMik7IGJvcmRlci10b3A6IDFweCBzb2xpZCB2YXIoLS1ib3JkZSk7IH0KdHIuZ3J1cG8gdGQgeyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llLTIpOyBmb250LXdlaWdodDogNjAwOyB9CgovKiDilIDilIAgRm9ybXVsYXJpb3Mg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAICovCgpsYWJlbCB7IGRpc3BsYXk6IGJsb2NrOyBmb250LXNpemU6IDEycHg7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgbWFyZ2luLWJvdHRvbTogM3B4OyBmb250LXdlaWdodDogNTUwOyB9CmlucHV0LCBzZWxlY3QsIHRleHRhcmVhLCBidXR0b24gewogIGZvbnQ6IGluaGVyaXQ7CiAgY29sb3I6IGluaGVyaXQ7Cn0KaW5wdXRbdHlwZT0ndGV4dCddLCBpbnB1dFt0eXBlPSdkYXRlJ10sIGlucHV0W3R5cGU9J2VtYWlsJ10sIGlucHV0W3R5cGU9J251bWJlciddLCBpbnB1dFt0eXBlPSdtb250aCddLCBpbnB1dFt0eXBlPSdzZWFyY2gnXSwgc2VsZWN0LCB0ZXh0YXJlYSB7CiAgd2lkdGg6IDEwMCU7CiAgcGFkZGluZzogNnB4IDhweDsKICBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1ib3JkZSk7CiAgYm9yZGVyLXJhZGl1czogdmFyKC0tcmFkaW8pOwogIGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUpOwp9CnRleHRhcmVhIHsgbWluLWhlaWdodDogNjBweDsgfQppbnB1dDpmb2N1cywgc2VsZWN0OmZvY3VzLCB0ZXh0YXJlYTpmb2N1cyB7IG91dGxpbmU6IDJweCBzb2xpZCB2YXIoLS1hY2VudG8tc3VhdmUpOyBib3JkZXItY29sb3I6IHZhcigtLWFjZW50byk7IH0KLmNhbXBvcyB7IGRpc3BsYXk6IGdyaWQ7IGdhcDogMTJweDsgZ3JpZC10ZW1wbGF0ZS1jb2x1bW5zOiByZXBlYXQoYXV0by1maXQsIG1pbm1heCgxOTBweCwgMWZyKSk7IG1hcmdpbi1ib3R0b206IDEycHg7IH0KLmNhbXBvLWFuY2hvIHsgZ3JpZC1jb2x1bW46IDEgLyAtMTsgfQouYXl1ZGEgeyBmb250LXNpemU6IDEycHg7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgbWFyZ2luLXRvcDogM3B4OyB9CgouYm90b24gewogIGRpc3BsYXk6IGlubGluZS1ibG9jazsKICBwYWRkaW5nOiA3cHggMTRweDsKICBib3JkZXItcmFkaXVzOiB2YXIoLS1yYWRpbyk7CiAgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tYWNlbnRvKTsKICBiYWNrZ3JvdW5kOiB2YXIoLS1hY2VudG8pOwogIGNvbG9yOiAjZmZmOwogIGZvbnQtd2VpZ2h0OiA2MDA7CiAgY3Vyc29yOiBwb2ludGVyOwogIHdoaXRlLXNwYWNlOiBub3dyYXA7Cn0KLmJvdG9uOmhvdmVyIHsgdGV4dC1kZWNvcmF0aW9uOiBub25lOyBmaWx0ZXI6IGJyaWdodG5lc3MoMS4wNyk7IH0KLmJvdG9uLnNlYyB7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUpOyBjb2xvcjogdmFyKC0tYWNlbnRvKTsgYm9yZGVyLWNvbG9yOiB2YXIoLS1ib3JkZSk7IH0KLmJvdG9uLnBlbGlncm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llKTsgY29sb3I6IHZhcigtLW1hbCk7IGJvcmRlci1jb2xvcjogdmFyKC0tYm9yZGUpOyB9Ci5ib3Rvbi5wZXEgeyBwYWRkaW5nOiAzcHggOXB4OyBmb250LXNpemU6IDEycHg7IH0KLmVubGFjZSB7IGJhY2tncm91bmQ6IG5vbmU7IGJvcmRlcjogbm9uZTsgY29sb3I6IHZhcigtLWFjZW50byk7IGN1cnNvcjogcG9pbnRlcjsgcGFkZGluZzogMDsgfQouYWNjaW9uZXMgeyBkaXNwbGF5OiBmbGV4OyBnYXA6IDhweDsgZmxleC13cmFwOiB3cmFwOyBhbGlnbi1pdGVtczogY2VudGVyOyBtYXJnaW4tdG9wOiA4cHg7IH0KZGV0YWlscyA+IHN1bW1hcnkgeyBjdXJzb3I6IHBvaW50ZXI7IGNvbG9yOiB2YXIoLS1hY2VudG8pOyBmb250LXdlaWdodDogNTUwOyBtYXJnaW46IDZweCAwOyB9CmRldGFpbHNbb3Blbl0gPiBzdW1tYXJ5IHsgbWFyZ2luLWJvdHRvbTogMTBweDsgfQoKLmZpbHRyb3MgeyBkaXNwbGF5OiBmbGV4OyBnYXA6IDEwcHg7IGZsZXgtd3JhcDogd3JhcDsgYWxpZ24taXRlbXM6IGZsZXgtZW5kOyBtYXJnaW4tYm90dG9tOiAxNHB4OyB9Ci5maWx0cm9zID4gZGl2IHsgbWluLXdpZHRoOiAxNDBweDsgfQouZmlsdHJvcyA+IGRpdi50ZXh0byB7IG1pbi13aWR0aDogMjAwcHg7IH0KCi8qIOKUgOKUgCBNaXMgaG9yYXMg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAICovCgouc2VtYW5hLW5hdiB7IGRpc3BsYXk6IGZsZXg7IGFsaWduLWl0ZW1zOiBjZW50ZXI7IGdhcDogOHB4OyB9Ci5ob2phIHRkLCAuaG9qYSB0aCB7IHBhZGRpbmc6IDVweCA2cHg7IH0KLmhvamEgdGguZGlhIHsgdGV4dC1hbGlnbjogY2VudGVyOyBtaW4td2lkdGg6IDc0cHg7IH0KLmhvamEgdGguZGlhLmhveSB7IGNvbG9yOiB2YXIoLS1hY2VudG8pOyB9Ci5ob2phIHRkLmNlbGRhIHsgdGV4dC1hbGlnbjogY2VudGVyOyB9Ci5ob2phIGlucHV0LmggewogIHdpZHRoOiA2MnB4OwogIHRleHQtYWxpZ246IHJpZ2h0OwogIHBhZGRpbmc6IDRweCA2cHg7Cn0KLmhvamEgaW5wdXQuaC5jYW1iaWFkbyB7IGJvcmRlci1jb2xvcjogdmFyKC0tYWNlbnRvKTsgYmFja2dyb3VuZDogdmFyKC0tYWNlbnRvLXN1YXZlKTsgfQouaG9qYSBpbnB1dC5oOmRpc2FibGVkIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZS0yKTsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB9Ci5ob2phIHRkLmZpbi1zZW1hbmEsIC5ob2phIHRoLmZpbi1zZW1hbmEgeyBiYWNrZ3JvdW5kOiBjb2xvci1taXgoaW4gc3JnYiwgdmFyKC0tc3VwZXJmaWNpZS0yKSA2MCUsIHRyYW5zcGFyZW50KTsgfQouaG9qYSAuZmlsYS1vYmpldGl2byB0ZCB7IGZvbnQtc2l6ZTogMTJweDsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB0ZXh0LWFsaWduOiBjZW50ZXI7IH0KLmhvamEgLmxpbmVhLWRlc2MgeyBtaW4td2lkdGg6IDI2MHB4OyB9Ci5ob2phIC5saW5lYS1kZXNjIC5wcm95IHsgZm9udC13ZWlnaHQ6IDYwMDsgfQouaG9qYSAubGluZWEtZGVzYyAuZGV0IHsgZm9udC1zaXplOiAxMnB4OyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IH0KLmhvamEgc2VsZWN0IHsgcGFkZGluZzogM3B4IDRweDsgZm9udC1zaXplOiAxMnB4OyB9CgovKiDilIDilIAgQ2FsZW5kYXJpb3Mg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAICovCgoubWVzIHsgZGlzcGxheTogZ3JpZDsgZ3JpZC10ZW1wbGF0ZS1jb2x1bW5zOiByZXBlYXQoNywgMWZyKTsgZ2FwOiA0cHg7IH0KLm1lcyAuY2FiIHsgZm9udC1zaXplOiAxMnB4OyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IHRleHQtYWxpZ246IGNlbnRlcjsgcGFkZGluZzogNHB4OyB9Ci5tZXMgLmRpYSB7CiAgbWluLWhlaWdodDogNzJweDsKICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llKTsKICBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1ib3JkZSk7CiAgYm9yZGVyLXJhZGl1czogdmFyKC0tcmFkaW8pOwogIHBhZGRpbmc6IDRweCA2cHg7CiAgZm9udC1zaXplOiAxMnB4Owp9Ci5tZXMgLmRpYSAubnVtIHsgZm9udC13ZWlnaHQ6IDY1MDsgZm9udC1zaXplOiAxM3B4OyB9Ci5tZXMgLmRpYS5mdWVyYSB7IHZpc2liaWxpdHk6IGhpZGRlbjsgfQoubWVzIC5kaWEuZS1wZW5kaWVudGUgeyBib3JkZXItY29sb3I6IHZhcigtLW1hbCk7IH0KLm1lcyAuZGlhLmUtY29tcGxldG8geyBiYWNrZ3JvdW5kOiB2YXIoLS1vay1zdWF2ZSk7IH0KLm1lcyAuZGlhLmUtZXhlbnRvIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZS0yKTsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB9Ci5tZXMgLmRpYS5lLWV4Y2VzbyB7IGJhY2tncm91bmQ6IHZhcigtLWluZm8tc3VhdmUpOyB9Ci5tZXMgLmRpYS5lLXNpbl9jb25maWd1cmFyIHsgYmFja2dyb3VuZDogdmFyKC0tYXZpc28tc3VhdmUpOyB9Ci5tZXMgLmRpYS5mdXR1cm8geyBvcGFjaXR5OiAwLjc7IH0KCi5tYXRyaXogdGQuZCB7IHRleHQtYWxpZ246IGNlbnRlcjsgcGFkZGluZzogNHB4IDJweDsgbWluLXdpZHRoOiAzMHB4OyBmb250LXNpemU6IDExcHg7IH0KLm1hdHJpeiB0ZC5kLmUtcGVuZGllbnRlIHsgYmFja2dyb3VuZDogdmFyKC0tbWFsLXN1YXZlKTsgY29sb3I6IHZhcigtLW1hbCk7IGZvbnQtd2VpZ2h0OiA2NTA7IH0KLm1hdHJpeiB0ZC5kLmUtY29tcGxldG8geyBiYWNrZ3JvdW5kOiB2YXIoLS1vay1zdWF2ZSk7IGNvbG9yOiB2YXIoLS1vayk7IH0KLm1hdHJpeiB0ZC5kLmUtZXhlbnRvIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZS0yKTsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB9Ci5tYXRyaXogdGQuZC5lLWV4Y2VzbyB7IGJhY2tncm91bmQ6IHZhcigtLWluZm8tc3VhdmUpOyBjb2xvcjogdmFyKC0taW5mbyk7IH0KLm1hdHJpeiB0ZC5kLmUtc2luX2NvbmZpZ3VyYXIgeyBiYWNrZ3JvdW5kOiB2YXIoLS1hdmlzby1zdWF2ZSk7IGNvbG9yOiB2YXIoLS1hdmlzbyk7IH0KLm1hdHJpeiB0ZC5kLmZ1dHVybyB7IGJhY2tncm91bmQ6IG5vbmU7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoKLyog4pSA4pSAIExvZ2luIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgCAqLwoKLmxvZ2luIHsgbWF4LXdpZHRoOiA3NjBweDsgbWFyZ2luOiAzMHB4IGF1dG87IH0KLmxvZ2luIC5ncnVwby11c3VhcmlvcyB7IGRpc3BsYXk6IGdyaWQ7IGdhcDogOHB4OyBncmlkLXRlbXBsYXRlLWNvbHVtbnM6IHJlcGVhdChhdXRvLWZpbGwsIG1pbm1heCgyMjBweCwgMWZyKSk7IG1hcmdpbi1ib3R0b206IDE4cHg7IH0KLmxvZ2luIGJ1dHRvbi51c3VhcmlvLWJ0biB7CiAgdGV4dC1hbGlnbjogbGVmdDsKICB3aWR0aDogMTAwJTsKICBwYWRkaW5nOiAxMHB4IDEycHg7CiAgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tYm9yZGUpOwogIGJvcmRlci1yYWRpdXM6IDhweDsKICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llKTsKICBjdXJzb3I6IHBvaW50ZXI7Cn0KLmxvZ2luIGJ1dHRvbi51c3VhcmlvLWJ0bjpob3ZlciB7IGJvcmRlci1jb2xvcjogdmFyKC0tYWNlbnRvKTsgfQoubG9naW4gLm5vbWJyZSB7IGZvbnQtd2VpZ2h0OiA2MDA7IGRpc3BsYXk6IGJsb2NrOyB9Ci5sb2dpbiAuZGV0YWxsZSB7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgZm9udC1zaXplOiAxMnB4OyB9CgpAbWVkaWEgKG1heC13aWR0aDogNzYwcHgpIHsKICAuY2FiZWNlcmEgeyBoZWlnaHQ6IGF1dG87IGZsZXgtd3JhcDogd3JhcDsgcGFkZGluZzogOHB4IDE2cHg7IGdhcDogOHB4OyB9CiAgLnVzdWFyaW8tbm9tYnJlIHsgZGlzcGxheTogbm9uZTsgfQogIG1haW4geyBwYWRkaW5nOiAxNnB4OyB9Cn0KCi5ob2phIHRkLnRvdGFsLWRpYS5leGNlZGUgeyBjb2xvcjogdmFyKC0tbWFsKTsgYmFja2dyb3VuZDogdmFyKC0tbWFsLXN1YXZlKTsgZm9udC13ZWlnaHQ6IDcwMDsgfQouYm90b246ZGlzYWJsZWQgeyBvcGFjaXR5OiAwLjU7IGN1cnNvcjogbm90LWFsbG93ZWQ7IGZpbHRlcjogbm9uZTsgfQoKLyogU2VsZWN0b3IgZGUgdGVtYSAqLwoudGVtYSB7IGRpc3BsYXk6IGlubGluZS1mbGV4OyBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1ib3JkZSk7IGJvcmRlci1yYWRpdXM6IDk5OXB4OyBvdmVyZmxvdzogaGlkZGVuOyB9Ci50ZW1hIGEgeyBwYWRkaW5nOiAzcHggOXB4OyBmb250LXNpemU6IDEycHg7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoudGVtYSBhOmhvdmVyIHsgdGV4dC1kZWNvcmF0aW9uOiBub25lOyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llLTIpOyB9Ci50ZW1hIGEuYWN0aXZvIHsgYmFja2dyb3VuZDogdmFyKC0tYWNlbnRvLXN1YXZlKTsgY29sb3I6IHZhcigtLWFjZW50byk7IGZvbnQtd2VpZ2h0OiA2MDA7IH0KCi5tYXRyaXogdGgubWVzLWNhYiB7IHRleHQtdHJhbnNmb3JtOiBjYXBpdGFsaXplOyBib3JkZXItbGVmdDogMXB4IHNvbGlkIHZhcigtLWJvcmRlKTsgfQoubWF0cml6IHRoLmhveSB7IGNvbG9yOiB2YXIoLS1hY2VudG8pOyB9CgovKiBCYXJyYSBwYXJhIGHDsWFkaXIgZmlsYXMgZW5jaW1hIGRlIGxhIGhvamEgZGUgaG9yYXMgKi8KLnRhcmpldGEuYW5hZGlyIHsgcGFkZGluZzogMTJweCAxNHB4OyB9Ci5iYXJyYS1maWxhIHsgZGlzcGxheTogZmxleDsgZ2FwOiAxMHB4OyBhbGlnbi1pdGVtczogZmxleC1lbmQ7IGZsZXgtd3JhcDogd3JhcDsgfQouYmFycmEtZmlsYSA+IGRpdiB7IG1pbi13aWR0aDogMTMwcHg7IH0KLmJhcnJhLWZpbGEgPiAucHJveWVjdG8geyBmbGV4OiAxIDEgMjgwcHg7IH0KLmJhcnJhLWZpbGEgbGFiZWwgeyBtYXJnaW4tYm90dG9tOiAycHg7IH0KLnRhcmpldGEuYW5hZGlyIC5hY2Npb25lcyB7IG1hcmdpbi10b3A6IDEwcHg7IH0KCi8qIE1hcmNhOiBlbCByZWxvaiB5IGVsIG5vbWJyZSAqLwoubWFyY2EgeyBkaXNwbGF5OiBpbmxpbmUtZmxleDsgYWxpZ24taXRlbXM6IGNlbnRlcjsgZ2FwOiA4cHg7IHdoaXRlLXNwYWNlOiBub3dyYXA7IH0KCkBtZWRpYSAobWF4LXdpZHRoOiA3NjBweCkgewogIC5jYWJlY2VyYSAubmF2IHsgb3JkZXI6IDEwOyBmbGV4LWJhc2lzOiAxMDAlOyB9CiAgLnVzdWFyaW8gLmNoaXAtcm9sIHsgZGlzcGxheTogbm9uZTsgfQp9CgovKiBBeXVkYSAqLwouZW5sYWNlLWF5dWRhIHsgZm9udC1zaXplOiAxM3B4OyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IHdoaXRlLXNwYWNlOiBub3dyYXA7IGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWJvcmRlKTsgYm9yZGVyLXJhZGl1czogOTk5cHg7IHBhZGRpbmc6IDNweCAxMHB4OyB9Ci5lbmxhY2UtYXl1ZGE6aG92ZXIgeyB0ZXh0LWRlY29yYXRpb246IG5vbmU7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUtMik7IH0Kc2VjdGlvbi5heXVkYSB7IHNjcm9sbC1tYXJnaW4tdG9wOiA3MHB4OyB9CnNlY3Rpb24uYXl1ZGEgaDIgeyBtYXJnaW46IDAgMCA0cHg7IH0Kc2VjdGlvbi5heXVkYSBoNCB7IG1hcmdpbjogMTRweCAwIDRweDsgZm9udC1zaXplOiAxNHB4OyB9CnNlY3Rpb24uYXl1ZGEgdWwgeyBwYWRkaW5nLWxlZnQ6IDIwcHg7IH0Kc2VjdGlvbi5heXVkYSBsaSB7IG1hcmdpbjogM3B4IDA7IH0KCi8qIOKVkOKVkCBJZGVudGlkYWQgdmlzdWFsIHByb3BpYSB5IG5ldXRyYSDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZDilZAKICAgVGludGEgY2FzaSBuZWdyYSB5IHVuIGFjZW50byB2ZXJkZSBhenVsYWRvLCBtw6FzIGJsYW5jbyB5IGdyaXNlcy4gRWwgYWNlbnRvIHNlIHVzYSBjb21vIGRldGFsbGUKICAgKHJheWEgZGUgbGEgY2FiZWNlcmEsIGVsZW1lbnRvcyBhY3Rpdm9zLCByZWxvaiBkZSBsYSBtYXJjYSksIG5vIGNvbW8gZm9uZG8uICovCgo6cm9vdCB7CiAgLS10aW50YTogIzFiMjQzMDsKICAtLWFjZW50by1tYXJjYTogIzNmYjhhOTsKICAtLWFjY2lvbi1mb25kbzogdmFyKC0tdGludGEpOwogIC0tYWNjaW9uLXRleHRvOiAjZmZmZmZmOwogIC0tYWNlbnRvOiB2YXIoLS10aW50YSk7CiAgLS1hY2VudG8tc3VhdmU6ICNlY2VjZWE7CiAgLS1jYWItZm9uZG86ICNmZmZmZmY7CiAgLS1jYWItdGV4dG86IHZhcigtLXRpbnRhKTsKICAtLWNhYi10ZXh0by0yOiAjNWI2NTczOwogIC0tY2FiLWhvdmVyOiByZ2JhKDI3LCAzNiwgNDgsIDAuMDYpOwogIC0tY2FiLWJvcmRlOiByZ2JhKDI3LCAzNiwgNDgsIDAuMTYpOwp9Cjpyb290W2RhdGEtdGhlbWU9ImRhcmsiXSB7CiAgLS1hY2Npb24tZm9uZG86ICNmMmYyZjA7IC0tYWNjaW9uLXRleHRvOiB2YXIoLS10aW50YSk7IC0tYWNlbnRvOiAjZjJmMmYwOyAtLWFjZW50by1zdWF2ZTogIzI2MmMzNjsKICAtLWNhYi1mb25kbzogIzFkMmEzNjsgLS1jYWItdGV4dG86ICNmZmZmZmY7IC0tY2FiLXRleHRvLTI6IHJnYmEoMjU1LCAyNTUsIDI1NSwgMC43NSk7IC0tY2FiLWhvdmVyOiByZ2JhKDI1NSwgMjU1LCAyNTUsIDAuMDgpOyAtLWNhYi1ib3JkZTogcmdiYSgyNTUsIDI1NSwgMjU1LCAwLjIyKTsKfQpAbWVkaWEgKHByZWZlcnMtY29sb3Itc2NoZW1lOiBkYXJrKSB7CiAgOnJvb3Q6bm90KFtkYXRhLXRoZW1lPSJsaWdodCJdKSB7CiAgICAtLWFjY2lvbi1mb25kbzogI2YyZjJmMDsgLS1hY2Npb24tdGV4dG86IHZhcigtLXRpbnRhKTsgLS1hY2VudG86ICNmMmYyZjA7IC0tYWNlbnRvLXN1YXZlOiAjMjYyYzM2OwogICAgLS1jYWItZm9uZG86ICMxZDJhMzY7IC0tY2FiLXRleHRvOiAjZmZmZmZmOyAtLWNhYi10ZXh0by0yOiByZ2JhKDI1NSwgMjU1LCAyNTUsIDAuNzUpOyAtLWNhYi1ob3ZlcjogcmdiYSgyNTUsIDI1NSwgMjU1LCAwLjA4KTsgLS1jYWItYm9yZGU6IHJnYmEoMjU1LCAyNTUsIDI1NSwgMC4yMik7CiAgfQp9CgouY2FiZWNlcmEgeyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWItZm9uZG8pOyBjb2xvcjogdmFyKC0tY2FiLXRleHRvKTsgYm9yZGVyLWJvdHRvbTogM3B4IHNvbGlkIHZhcigtLWFjZW50by1tYXJjYSk7IGhlaWdodDogNThweDsgfQouY2FiZWNlcmEgLm5hdiBhIHsgY29sb3I6IHZhcigtLWNhYi10ZXh0by0yKTsgfQouY2FiZWNlcmEgLm5hdiBhOmhvdmVyIHsgYmFja2dyb3VuZDogdmFyKC0tY2FiLWhvdmVyKTsgY29sb3I6IHZhcigtLWNhYi10ZXh0byk7IH0KLmNhYmVjZXJhIC5uYXYgYS5hY3Rpdm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWItaG92ZXIpOyBjb2xvcjogdmFyKC0tY2FiLXRleHRvKTsgYm94LXNoYWRvdzogaW5zZXQgMCAtMnB4IDAgdmFyKC0tYWNlbnRvLW1hcmNhKTsgfQouY2FiZWNlcmEgLnVzdWFyaW8tbm9tYnJlIHsgY29sb3I6IHZhcigtLWNhYi10ZXh0byk7IH0KLmNhYmVjZXJhIC5jaGlwLXJvbCB7IGJhY2tncm91bmQ6IHZhcigtLWNhYi1ob3Zlcik7IGNvbG9yOiB2YXIoLS1jYWItdGV4dG8pOyB9Ci5jYWJlY2VyYSAuZW5sYWNlIHsgY29sb3I6IHZhcigtLWNhYi10ZXh0by0yKTsgfQouY2FiZWNlcmEgLmVubGFjZTpob3ZlciB7IGNvbG9yOiB2YXIoLS1jYWItdGV4dG8pOyB9Ci5jYWJlY2VyYSAudGVtYSwgLmNhYmVjZXJhIC5lbmxhY2UtYXl1ZGEgeyBib3JkZXItY29sb3I6IHZhcigtLWNhYi1ib3JkZSk7IH0KLmNhYmVjZXJhIC50ZW1hIGEsIC5jYWJlY2VyYSAuZW5sYWNlLWF5dWRhIHsgY29sb3I6IHZhcigtLWNhYi10ZXh0by0yKTsgfQouY2FiZWNlcmEgLnRlbWEgYTpob3ZlciwgLmNhYmVjZXJhIC5lbmxhY2UtYXl1ZGE6aG92ZXIgeyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWItaG92ZXIpOyBjb2xvcjogdmFyKC0tY2FiLXRleHRvKTsgfQouY2FiZWNlcmEgLnRlbWEgYS5hY3Rpdm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWItaG92ZXIpOyBjb2xvcjogdmFyKC0tY2FiLXRleHRvKTsgfQouY2FiZWNlcmEgLmh1ZWNvIHsgZmxleDogMTsgfQoKLm1hcmNhIHsgZ2FwOiA5cHg7IG1pbi13aWR0aDogMTIwcHg7IGNvbG9yOiB2YXIoLS1jYWItdGV4dG8pOyBmb250LXNpemU6IDIzcHg7IGZvbnQtd2VpZ2h0OiA3MDA7IGxpbmUtaGVpZ2h0OiAxOyBsZXR0ZXItc3BhY2luZzogLTAuM3B4OyB9Ci5tYXJjYS1sb2dvIHsgd2lkdGg6IDI2cHg7IGhlaWdodDogMjZweDsgY29sb3I6IHZhcigtLWFjZW50by1tYXJjYSk7IGZsZXgtc2hyaW5rOiAwOyB9Ci5tYXJjYTpob3ZlciB7IHRleHQtZGVjb3JhdGlvbjogbm9uZTsgfQoKLmJhbmRhLWRlbW8geyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llLTIpOyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IH0KCi8qIEJvdG9uZXMgeSBhY2VudG9zIHNvYnJpb3MgKi8KLmJvdG9uIHsgYmFja2dyb3VuZDogdmFyKC0tYWNjaW9uLWZvbmRvKTsgYm9yZGVyLWNvbG9yOiB2YXIoLS1hY2Npb24tZm9uZG8pOyBjb2xvcjogdmFyKC0tYWNjaW9uLXRleHRvKTsgfQouYm90b24uc2VjIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZSk7IGNvbG9yOiB2YXIoLS10ZXh0byk7IGJvcmRlci1jb2xvcjogdmFyKC0tYm9yZGUpOyB9Ci5ib3Rvbi5zZWM6aG92ZXIgeyBiYWNrZ3JvdW5kOiB2YXIoLS1hY2VudG8tc3VhdmUpOyBmaWx0ZXI6IG5vbmU7IH0KLnRhYnMgYS5hY3Rpdm8geyBib3JkZXItY29sb3I6IHZhcigtLWFjZW50by1tYXJjYSk7IGNvbG9yOiB2YXIoLS10ZXh0byk7IH0KLmNoaXAtaW5mbyB7IGJhY2tncm91bmQ6IHZhcigtLWFjZW50by1zdWF2ZSk7IGNvbG9yOiB2YXIoLS10ZXh0byk7IH0KYSB7IHRleHQtZGVjb3JhdGlvbi1jb2xvcjogdmFyKC0tYWNlbnRvLW1hcmNhKTsgfQpoMSB7IGxldHRlci1zcGFjaW5nOiAtMC4zcHg7IH0KCkBtZWRpYSAobWF4LXdpZHRoOiA3NjBweCkgewogIC5jYWJlY2VyYSB7IGhlaWdodDogYXV0bzsgfQogIC5tYXJjYSB7IG1pbi13aWR0aDogMDsgZm9udC1zaXplOiAyMHB4OyB9Cn0KCi8qIOKUgOKUgCBDYWxlbmRhcmlvIG1lbnN1YWw6IHRpcG9zIGRlIGTDrWEgeSBsZXllbmRhIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgCAqLwo6cm9vdCB7CiAgLS1jYWwtY29tcGxldG86ICNlM2Y0ZWE7IC0tY2FsLWNvbXBsZXRvLWJvcmRlOiAjOWZkNmI1OwogIC0tY2FsLXZhY2FjaW9uZXM6ICNmZmY2YjM7IC0tY2FsLXZhY2FjaW9uZXMtYm9yZGU6ICNlNmNmM2E7CiAgLS1jYWwtYXVzZW5jaWE6ICNlNGVjZjU7IC0tY2FsLWF1c2VuY2lhLWJvcmRlOiAjYTliZmQ4OwogIC0tY2FsLWp1c3RpZmljYWRhOiAjZmJlM2U2OyAtLWNhbC1qdXN0aWZpY2FkYS1ib3JkZTogI2UwYTNhZDsKICAtLWNhbC1mZXN0aXZvOiAjZWZlOWZiOyAtLWNhbC1mZXN0aXZvLWJvcmRlOiAjYmZhZWU4OwogIC0tY2FsLWZpbmRlOiByZXBlYXRpbmctbGluZWFyLWdyYWRpZW50KDEzNWRlZywgI2YxZjFlZiAwIDZweCwgI2U4ZThlNSA2cHggMTJweCk7Cn0KOnJvb3RbZGF0YS10aGVtZT0iZGFyayJdIHsKICAtLWNhbC1jb21wbGV0bzogIzE3MzExZjsgLS1jYWwtY29tcGxldG8tYm9yZGU6ICMyZjZiNDU7CiAgLS1jYWwtdmFjYWNpb25lczogIzNhMzQxMjsgLS1jYWwtdmFjYWNpb25lcy1ib3JkZTogIzhhN2ExYzsKICAtLWNhbC1hdXNlbmNpYTogIzFkMmEzYTsgLS1jYWwtYXVzZW5jaWEtYm9yZGU6ICMzZjVhN2E7CiAgLS1jYWwtanVzdGlmaWNhZGE6ICMzYTFkMjM7IC0tY2FsLWp1c3RpZmljYWRhLWJvcmRlOiAjOGE0NjUyOwogIC0tY2FsLWZlc3Rpdm86ICMyYTIzNDA7IC0tY2FsLWZlc3Rpdm8tYm9yZGU6ICM1YjRhOTQ7CiAgLS1jYWwtZmluZGU6IHJlcGVhdGluZy1saW5lYXItZ3JhZGllbnQoMTM1ZGVnLCAjMWMyMTI5IDAgNnB4LCAjMjMyOTMzIDZweCAxMnB4KTsKfQpAbWVkaWEgKHByZWZlcnMtY29sb3Itc2NoZW1lOiBkYXJrKSB7CiAgOnJvb3Q6bm90KFtkYXRhLXRoZW1lPSJsaWdodCJdKSB7CiAgICAtLWNhbC1jb21wbGV0bzogIzE3MzExZjsgLS1jYWwtY29tcGxldG8tYm9yZGU6ICMyZjZiNDU7CiAgICAtLWNhbC12YWNhY2lvbmVzOiAjM2EzNDEyOyAtLWNhbC12YWNhY2lvbmVzLWJvcmRlOiAjOGE3YTFjOwogICAgLS1jYWwtYXVzZW5jaWE6ICMxZDJhM2E7IC0tY2FsLWF1c2VuY2lhLWJvcmRlOiAjM2Y1YTdhOwogICAgLS1jYWwtanVzdGlmaWNhZGE6ICMzYTFkMjM7IC0tY2FsLWp1c3RpZmljYWRhLWJvcmRlOiAjOGE0NjUyOwogICAgLS1jYWwtZmVzdGl2bzogIzJhMjM0MDsgLS1jYWwtZmVzdGl2by1ib3JkZTogIzViNGE5NDsKICAgIC0tY2FsLWZpbmRlOiByZXBlYXRpbmctbGluZWFyLWdyYWRpZW50KDEzNWRlZywgIzFjMjEyOSAwIDZweCwgIzIzMjkzMyA2cHggMTJweCk7CiAgfQp9CgoubWVzLW5hdiB7IGRpc3BsYXk6IGZsZXg7IGFsaWduLWl0ZW1zOiBjZW50ZXI7IGp1c3RpZnktY29udGVudDogc3BhY2UtYmV0d2VlbjsgZ2FwOiAxMnB4OyBtYXJnaW46IDZweCAwIDEycHg7IH0KLm1lcy10aXR1bG8geyBmb250LXNpemU6IDI2cHg7IGZvbnQtd2VpZ2h0OiA3MDA7IGxldHRlci1zcGFjaW5nOiAtMC40cHg7IHRleHQtYWxpZ246IGNlbnRlcjsgbGluZS1oZWlnaHQ6IDEuMjsgfQoubWVzLXRpdHVsbyBhIHsgZGlzcGxheTogYmxvY2s7IGZvbnQtc2l6ZTogMTJweDsgZm9udC13ZWlnaHQ6IDUwMDsgbGV0dGVyLXNwYWNpbmc6IDA7IH0KCi5tZXMgLmRpYSB7IGNvbG9yOiBpbmhlcml0OyB0ZXh0LWRlY29yYXRpb246IG5vbmU7IGRpc3BsYXk6IGZsZXg7IGZsZXgtZGlyZWN0aW9uOiBjb2x1bW47IGdhcDogMnB4OyBtaW4taGVpZ2h0OiA4NHB4OyB9Ci5tZXMgLmRpYTpob3ZlciB7IGJveC1zaGFkb3c6IDAgMCAwIDJweCB2YXIoLS1ib3JkZSk7IHRleHQtZGVjb3JhdGlvbjogbm9uZTsgfQoubWVzIC5kaWEgLm51bSB7IGZvbnQtc2l6ZTogMTVweDsgfQoubWVzIC5kaWEgLmhvcmFzLWRpYSB7IGZvbnQtc2l6ZTogMTFweDsgY29sb3I6IHZhcigtLXRleHRvLTIpOyBmb250LXZhcmlhbnQtbnVtZXJpYzogdGFidWxhci1udW1zOyB9Ci5tZXMgLmRpYSAuZXRxIHsgZm9udC1zaXplOiAxMXB4OyBsaW5lLWhlaWdodDogMS4yNTsgfQoubWVzIC5kaWEudC1jb21wbGV0byB7IGJhY2tncm91bmQ6IHZhcigtLWNhbC1jb21wbGV0byk7IGJvcmRlci1jb2xvcjogdmFyKC0tY2FsLWNvbXBsZXRvLWJvcmRlKTsgfQoubWVzIC5kaWEudC1wZW5kaWVudGUgeyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llKTsgYm9yZGVyOiAycHggc29saWQgdmFyKC0tbWFsKTsgfQoubWVzIC5kaWEudC1wZW5kaWVudGUgLmV0cSB7IGNvbG9yOiB2YXIoLS1tYWwpOyBmb250LXdlaWdodDogNjAwOyB9Ci5tZXMgLmRpYS50LXZhY2FjaW9uZXMgeyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWwtdmFjYWNpb25lcyk7IGJvcmRlci1jb2xvcjogdmFyKC0tY2FsLXZhY2FjaW9uZXMtYm9yZGUpOyB9Ci5tZXMgLmRpYS50LWF1c2VuY2lhIHsgYmFja2dyb3VuZDogdmFyKC0tY2FsLWF1c2VuY2lhKTsgYm9yZGVyLWNvbG9yOiB2YXIoLS1jYWwtYXVzZW5jaWEtYm9yZGUpOyB9Ci5tZXMgLmRpYS50LWp1c3RpZmljYWRhIHsgYmFja2dyb3VuZDogdmFyKC0tY2FsLWp1c3RpZmljYWRhKTsgYm9yZGVyLWNvbG9yOiB2YXIoLS1jYWwtanVzdGlmaWNhZGEtYm9yZGUpOyB9Ci5tZXMgLmRpYS50LWZlc3Rpdm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWwtZmVzdGl2byk7IGJvcmRlci1jb2xvcjogdmFyKC0tY2FsLWZlc3Rpdm8tYm9yZGUpOyB9Ci5tZXMgLmRpYS50LWZpbmRlIHsgYmFja2dyb3VuZDogdmFyKC0tY2FsLWZpbmRlKTsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB9Ci5tZXMgLmRpYS50LWZ1dHVybyB7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUpOyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IH0KLm1lcyAuZGlhLnQtc2luX2NvbmZpZ3VyYXIgeyBiYWNrZ3JvdW5kOiB2YXIoLS1hdmlzby1zdWF2ZSk7IGJvcmRlci1jb2xvcjogdmFyKC0tYXZpc28pOyB9Ci5tZXMgLmRpYS50LWZ1ZXJhIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZS0yKTsgY29sb3I6IHZhcigtLXRleHRvLTIpOyBvcGFjaXR5OiAwLjY7IH0KLm1lcyAuZGlhLmhveSB7IGJveC1zaGFkb3c6IDAgMCAwIDJweCB2YXIoLS10aW50YSk7IH0KOnJvb3RbZGF0YS10aGVtZT0iZGFyayJdIC5tZXMgLmRpYS5ob3kgeyBib3gtc2hhZG93OiAwIDAgMCAycHggI2ZmZjsgfQoKLmxleWVuZGEgeyBkaXNwbGF5OiBmbGV4OyBmbGV4LXdyYXA6IHdyYXA7IGdhcDogNnB4IDE2cHg7IGZvbnQtc2l6ZTogMTJweDsgY29sb3I6IHZhcigtLXRleHRvLTIpOyBtYXJnaW4tYm90dG9tOiAxMHB4OyB9Ci5sZXllbmRhIHNwYW4geyBkaXNwbGF5OiBpbmxpbmUtZmxleDsgYWxpZ24taXRlbXM6IGNlbnRlcjsgZ2FwOiA2cHg7IH0KLm11ZXN0cmEgeyBkaXNwbGF5OiBpbmxpbmUtYmxvY2s7IHdpZHRoOiAxNnB4OyBoZWlnaHQ6IDEycHg7IGJvcmRlci1yYWRpdXM6IDNweDsgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tYm9yZGUpOyB9Ci5tdWVzdHJhLnQtY29tcGxldG8geyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWwtY29tcGxldG8pOyBib3JkZXItY29sb3I6IHZhcigtLWNhbC1jb21wbGV0by1ib3JkZSk7IH0KLm11ZXN0cmEudC1wZW5kaWVudGUgeyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llKTsgYm9yZGVyOiAycHggc29saWQgdmFyKC0tbWFsKTsgfQoubXVlc3RyYS50LXZhY2FjaW9uZXMgeyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWwtdmFjYWNpb25lcyk7IGJvcmRlci1jb2xvcjogdmFyKC0tY2FsLXZhY2FjaW9uZXMtYm9yZGUpOyB9Ci5tdWVzdHJhLnQtYXVzZW5jaWEgeyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWwtYXVzZW5jaWEpOyBib3JkZXItY29sb3I6IHZhcigtLWNhbC1hdXNlbmNpYS1ib3JkZSk7IH0KLm11ZXN0cmEudC1qdXN0aWZpY2FkYSB7IGJhY2tncm91bmQ6IHZhcigtLWNhbC1qdXN0aWZpY2FkYSk7IGJvcmRlci1jb2xvcjogdmFyKC0tY2FsLWp1c3RpZmljYWRhLWJvcmRlKTsgfQoubXVlc3RyYS50LWZlc3Rpdm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWwtZmVzdGl2byk7IGJvcmRlci1jb2xvcjogdmFyKC0tY2FsLWZlc3Rpdm8tYm9yZGUpOyB9Ci5tdWVzdHJhLnQtZmluZGUgeyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWwtZmluZGUpOyB9Ci5tdWVzdHJhLnQtZnV0dXJvIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZSk7IH0KLm11ZXN0cmEudC1zaW5fY29uZmlndXJhciB7IGJhY2tncm91bmQ6IHZhcigtLWF2aXNvLXN1YXZlKTsgYm9yZGVyLWNvbG9yOiB2YXIoLS1hdmlzbyk7IH0KLm11ZXN0cmEuaG95IHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZSk7IGJvcmRlcjogMnB4IHNvbGlkIHZhcigtLXRpbnRhKTsgfQoKQG1lZGlhIChtYXgtd2lkdGg6IDc2MHB4KSB7CiAgLm1lcyB7IGdhcDogMnB4OyB9CiAgLm1lcyAuZGlhIHsgbWluLWhlaWdodDogNTZweDsgcGFkZGluZzogM3B4OyB9CiAgLm1lcyAuZGlhIC5ldHEsIC5tZXMgLmRpYSAuaG9yYXMtZGlhIHsgZGlzcGxheTogbm9uZTsgfQogIC5tZXMtdGl0dWxvIHsgZm9udC1zaXplOiAyMHB4OyB9Cn0KCi8qIERlc3BsZWdhYmxlczogZmxlY2hhIHByb3BpYSwgY2VudHJhZGEgeSBjb24gZWwgbWlzbW8gbWFyZ2VuIGVuIHRvZG9zIGxvcyBuYXZlZ2Fkb3Jlcy4gKi8KOnJvb3QgewogIC0tZmxlY2hhOiB1cmwoImRhdGE6aW1hZ2Uvc3ZnK3htbCwlM0NzdmcgeG1sbnM9J2h0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnJyB2aWV3Qm94PScwIDAgMTIgOCclM0UlM0NwYXRoIGQ9J00xIDEuNSA2IDYuNSAxMSAxLjUnIGZpbGw9J25vbmUnIHN0cm9rZT0nJTIzNWI2NTczJyBzdHJva2Utd2lkdGg9JzEuNicgc3Ryb2tlLWxpbmVjYXA9J3JvdW5kJyBzdHJva2UtbGluZWpvaW49J3JvdW5kJy8lM0UlM0Mvc3ZnJTNFIik7Cn0KOnJvb3RbZGF0YS10aGVtZT0iZGFyayJdIHsKICAtLWZsZWNoYTogdXJsKCJkYXRhOmltYWdlL3N2Zyt4bWwsJTNDc3ZnIHhtbG5zPSdodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2Zycgdmlld0JveD0nMCAwIDEyIDgnJTNFJTNDcGF0aCBkPSdNMSAxLjUgNiA2LjUgMTEgMS41JyBmaWxsPSdub25lJyBzdHJva2U9JyUyMzlhYTRiMicgc3Ryb2tlLXdpZHRoPScxLjYnIHN0cm9rZS1saW5lY2FwPSdyb3VuZCcgc3Ryb2tlLWxpbmVqb2luPSdyb3VuZCcvJTNFJTNDL3N2ZyUzRSIpOwp9CkBtZWRpYSAocHJlZmVycy1jb2xvci1zY2hlbWU6IGRhcmspIHsKICA6cm9vdDpub3QoW2RhdGEtdGhlbWU9ImxpZ2h0Il0pIHsKICAgIC0tZmxlY2hhOiB1cmwoImRhdGE6aW1hZ2Uvc3ZnK3htbCwlM0NzdmcgeG1sbnM9J2h0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnJyB2aWV3Qm94PScwIDAgMTIgOCclM0UlM0NwYXRoIGQ9J00xIDEuNSA2IDYuNSAxMSAxLjUnIGZpbGw9J25vbmUnIHN0cm9rZT0nJTIzOWFhNGIyJyBzdHJva2Utd2lkdGg9JzEuNicgc3Ryb2tlLWxpbmVjYXA9J3JvdW5kJyBzdHJva2UtbGluZWpvaW49J3JvdW5kJy8lM0UlM0Mvc3ZnJTNFIik7CiAgfQp9CnNlbGVjdCB7CiAgLXdlYmtpdC1hcHBlYXJhbmNlOiBub25lOwogIGFwcGVhcmFuY2U6IG5vbmU7CiAgYmFja2dyb3VuZC1jb2xvcjogdmFyKC0tc3VwZXJmaWNpZSk7CiAgYmFja2dyb3VuZC1pbWFnZTogdmFyKC0tZmxlY2hhKTsKICBiYWNrZ3JvdW5kLXJlcGVhdDogbm8tcmVwZWF0OwogIGJhY2tncm91bmQtcG9zaXRpb246IHJpZ2h0IDEwcHggY2VudGVyOwogIGJhY2tncm91bmQtc2l6ZTogMTFweCA3cHg7CiAgcGFkZGluZy1yaWdodDogMzBweCAhaW1wb3J0YW50OwogIHRleHQtb3ZlcmZsb3c6IGVsbGlwc2lzOwogIGN1cnNvcjogcG9pbnRlcjsKfQpzZWxlY3Q6ZGlzYWJsZWQgeyBjdXJzb3I6IG5vdC1hbGxvd2VkOyBvcGFjaXR5OiAwLjY7IH0KLmhvamEgc2VsZWN0LCBzZWxlY3QucGVxIHsgYmFja2dyb3VuZC1wb3NpdGlvbjogcmlnaHQgN3B4IGNlbnRlcjsgcGFkZGluZy1yaWdodDogMjRweCAhaW1wb3J0YW50OyB9CgovKiBHZXN0acOzbiBkZSBtaWVtYnJvcyB5IHByb3llY3RvcyBkZSB1biBzcXVhZCAqLwouZ2VzdGlvbi1zcXVhZCB7IGRpc3BsYXk6IGZsZXg7IGZsZXgtZGlyZWN0aW9uOiBjb2x1bW47IGdhcDogOHB4OyBtYXJnaW4tdG9wOiAxMHB4OyB9Ci5nZXN0aW9uLXNxdWFkIGRldGFpbHMgPiAudGFyamV0YSB7IG1hcmdpbjogMDsgfQouZmlsdHJvLWxpc3RhIHsgbWF4LXdpZHRoOiAzMjBweDsgbWFyZ2luLWJvdHRvbTogOHB4OyB9Ci5saXN0YS1jaGVjayB7IG1heC1oZWlnaHQ6IDI4MHB4OyBvdmVyZmxvdy15OiBhdXRvOyBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1ib3JkZSk7IGJvcmRlci1yYWRpdXM6IDZweDsgcGFkZGluZzogNHB4IDA7IH0KLmxpc3RhLWNoZWNrIGxhYmVsIHsgZGlzcGxheTogZmxleDsgZ2FwOiA4cHg7IGFsaWduLWl0ZW1zOiBiYXNlbGluZTsgbWFyZ2luOiAwOyBwYWRkaW5nOiA1cHggMTBweDsgZm9udC1zaXplOiAxM3B4OyBjb2xvcjogdmFyKC0tdGV4dG8pOyBjdXJzb3I6IHBvaW50ZXI7IH0KLmxpc3RhLWNoZWNrIGxhYmVsOmhvdmVyIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZS0yKTsgfQoubGlzdGEtY2hlY2sgbGFiZWxbaGlkZGVuXSB7IGRpc3BsYXk6IG5vbmU7IH0KCi8qIOKUgOKUgCBNZW7DuiBsYXRlcmFsIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgCAqLwouYXBwLmNvbi1sYXRlcmFsIHsgZGlzcGxheTogZmxleDsgYWxpZ24taXRlbXM6IGZsZXgtc3RhcnQ7IH0KLmFwcC5jb24tbGF0ZXJhbCA+IG1haW4geyBmbGV4OiAxOyBtaW4td2lkdGg6IDA7IH0KLmxhdGVyYWwgewogIHdpZHRoOiAyMDBweDsKICBmbGV4LXNocmluazogMDsKICBwb3NpdGlvbjogc3RpY2t5OwogIHRvcDogNjFweDsKICBoZWlnaHQ6IGNhbGMoMTAwdmggLSA2MXB4KTsKICBvdmVyZmxvdy15OiBhdXRvOwogIGJveC1zaXppbmc6IGJvcmRlci1ib3g7CiAgcGFkZGluZzogMTJweCAxMHB4OwogIGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUpOwogIGJvcmRlci1yaWdodDogMXB4IHNvbGlkIHZhcigtLWJvcmRlKTsKfQoucGxlZ2FkbyAubGF0ZXJhbCB7IHdpZHRoOiA0NHB4OyBwYWRkaW5nOiAxMnB4IDZweDsgfQoucGxlZ2FkbyAubGF0ZXJhbCAubmF2IHsgZGlzcGxheTogbm9uZTsgfQoubGF0ZXJhbCAucGxlZ2FyIHsgbWFyZ2luOiAwIDAgMTBweDsgdGV4dC1hbGlnbjogcmlnaHQ7IH0KLnBsZWdhZG8gLmxhdGVyYWwgLnBsZWdhciB7IHRleHQtYWxpZ246IGNlbnRlcjsgfQoubGF0ZXJhbCAucGxlZ2FyIC5lbmxhY2UgeyBmb250LXNpemU6IDEycHg7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoubGF0ZXJhbCAubmF2IHsgZGlzcGxheTogZmxleDsgZmxleC1kaXJlY3Rpb246IGNvbHVtbjsgZ2FwOiAycHg7IG92ZXJmbG93OiB2aXNpYmxlOyB9Ci5sYXRlcmFsIC5uYXYgYSB7IGRpc3BsYXk6IGJsb2NrOyBwYWRkaW5nOiA4cHggMTBweDsgYm9yZGVyLXJhZGl1czogdmFyKC0tcmFkaW8pOyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IGJvcmRlci1sZWZ0OiAzcHggc29saWQgdHJhbnNwYXJlbnQ7IH0KLmxhdGVyYWwgLm5hdiBhOmhvdmVyIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZS0yKTsgY29sb3I6IHZhcigtLXRleHRvKTsgdGV4dC1kZWNvcmF0aW9uOiBub25lOyB9Ci5sYXRlcmFsIC5uYXYgYS5hY3Rpdm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llLTIpOyBjb2xvcjogdmFyKC0tdGV4dG8pOyBmb250LXdlaWdodDogNjAwOyBib3JkZXItbGVmdC1jb2xvcjogdmFyKC0tYWNlbnRvLW1hcmNhKTsgfQoKLyogRW4gZWwgbcOzdmlsIGVsIG1lbsO6IHZ1ZWx2ZSBhIHNlciB1bmEgYmFycmEgaG9yaXpvbnRhbCBiYWpvIGxhIGNhYmVjZXJhLiAqLwpAbWVkaWEgKG1heC13aWR0aDogNzYwcHgpIHsKICAuYXBwLmNvbi1sYXRlcmFsIHsgZGlzcGxheTogYmxvY2s7IH0KICAubGF0ZXJhbCwgLnBsZWdhZG8gLmxhdGVyYWwgeyBwb3NpdGlvbjogc3RhdGljOyB3aWR0aDogYXV0bzsgaGVpZ2h0OiBhdXRvOyBwYWRkaW5nOiA2cHggMTBweDsgYm9yZGVyLXJpZ2h0OiBub25lOyBib3JkZXItYm90dG9tOiAxcHggc29saWQgdmFyKC0tYm9yZGUpOyB9CiAgLmxhdGVyYWwgLnBsZWdhciB7IGRpc3BsYXk6IG5vbmU7IH0KICAucGxlZ2FkbyAubGF0ZXJhbCAubmF2LCAubGF0ZXJhbCAubmF2IHsgZGlzcGxheTogZmxleDsgZmxleC1kaXJlY3Rpb246IHJvdzsgb3ZlcmZsb3cteDogYXV0bzsgfQogIC5sYXRlcmFsIC5uYXYgYSB7IGJvcmRlci1sZWZ0OiBub25lOyB3aGl0ZS1zcGFjZTogbm93cmFwOyB9CiAgLmxhdGVyYWwgLm5hdiBhLmFjdGl2byB7IGJveC1zaGFkb3c6IGluc2V0IDAgLTJweCAwIHZhcigtLWFjZW50by1tYXJjYSk7IH0KfQoKLyogU2VsZWN0b3IgZGUgY29sdW1uYXMgKi8KLnNlbGVjdG9yLWNvbHVtbmFzIHsgcG9zaXRpb246IHJlbGF0aXZlOyBkaXNwbGF5OiBpbmxpbmUtYmxvY2s7IH0KLnNlbGVjdG9yLWNvbHVtbmFzID4gc3VtbWFyeSB7IGxpc3Qtc3R5bGU6IG5vbmU7IG1hcmdpbjogMDsgfQouc2VsZWN0b3ItY29sdW1uYXMgPiBzdW1tYXJ5Ojotd2Via2l0LWRldGFpbHMtbWFya2VyIHsgZGlzcGxheTogbm9uZTsgfQouc2VsZWN0b3ItY29sdW1uYXNbb3Blbl0gPiBmb3JtIHsgcG9zaXRpb246IGFic29sdXRlOyByaWdodDogMDsgdG9wOiBjYWxjKDEwMCUgKyA2cHgpOyB6LWluZGV4OiAyMDsgd2lkdGg6IDI2MHB4OyBtYXJnaW46IDA7IH0KLmxpc3RhLWNvbHVtbmFzIHsgZGlzcGxheTogZmxleDsgZmxleC1kaXJlY3Rpb246IGNvbHVtbjsgZ2FwOiA0cHg7IG1heC1oZWlnaHQ6IDMyMHB4OyBvdmVyZmxvdy15OiBhdXRvOyB9Ci5saXN0YS1jb2x1bW5hcyBsYWJlbCB7IGRpc3BsYXk6IGZsZXg7IGdhcDogOHB4OyBhbGlnbi1pdGVtczogY2VudGVyOyBtYXJnaW46IDA7IGZvbnQtc2l6ZTogMTNweDsgY29sb3I6IHZhcigtLXRleHRvKTsgfQouc2luLWNvcnRlIHsgd2hpdGUtc3BhY2U6IG5vd3JhcDsgfQoKLyogQm9saXRhIGNvbiBlbCBuw7ptZXJvIGRlIGF2aXNvcyBlbiBlbCBtZW7DuiAqLwouYm9saXRhIHsKICBkaXNwbGF5OiBpbmxpbmUtZmxleDsgYWxpZ24taXRlbXM6IGNlbnRlcjsganVzdGlmeS1jb250ZW50OiBjZW50ZXI7CiAgbWluLXdpZHRoOiAxOHB4OyBoZWlnaHQ6IDE4cHg7IHBhZGRpbmc6IDAgNXB4OyBtYXJnaW4tbGVmdDogOHB4OyBib3gtc2l6aW5nOiBib3JkZXItYm94OwogIGJvcmRlci1yYWRpdXM6IDk5OXB4OyBmb250LXNpemU6IDExcHg7IGZvbnQtd2VpZ2h0OiA3MDA7IGxpbmUtaGVpZ2h0OiAxOyB2ZXJ0aWNhbC1hbGlnbjogMXB4OwogIGJhY2tncm91bmQ6IHZhcigtLWFjZW50by1tYXJjYSk7IGNvbG9yOiB2YXIoLS10aW50YSk7Cn0KLmJvbGl0YS5ncmF2ZSB7IGJhY2tncm91bmQ6IHZhcigtLW1hbCk7IGNvbG9yOiAjZmZmZmZmOyB9Ci5wbGVnYWRvIC5sYXRlcmFsIC5wbGVnYXIgLmJvbGl0YSB7IGRpc3BsYXk6IGZsZXg7IG1hcmdpbjogNnB4IGF1dG8gMDsgfQoKLyogUmVnaXN0cm8gZGUgdmFjYWNpb25lcyB5IGF1c2VuY2lhcywgYXJyaWJhIGRlbCBjYWxlbmRhcmlvICovCi5yZWdpc3RyYXItYXVzZW5jaWEgaDMgeyBtYXJnaW4tdG9wOiAwOyB9Ci5yZWdpc3RyYXItYXVzZW5jaWEgLmNhbXBvcyB7IG1hcmdpbi1ib3R0b206IDA7IH0KLnJlZ2lzdHJhci1hdXNlbmNpYSAuY2FtcG9zIHsgZGlzcGxheTogZmxleDsgZmxleC13cmFwOiB3cmFwOyBnYXA6IDEwcHggMTJweDsgYWxpZ24taXRlbXM6IGZsZXgtZW5kOyB9Ci5yZWdpc3RyYXItYXVzZW5jaWEgLmNhbXBvcyA+IGRpdiB7IGZsZXg6IDAgMSAxNzBweDsgfQoucmVnaXN0cmFyLWF1c2VuY2lhIC5jYW1wb3MgPiBkaXYubm90YSB7IGZsZXg6IDEgMSAyNDBweDsgfQoucmVnaXN0cmFyLWF1c2VuY2lhIC5jYW1wb3MgPiBkaXY6bGFzdC1jaGlsZCB7IGZsZXg6IDAgMCBhdXRvOyB9CgovKiBDb2x1bW5hcyBxdWUgc2UgbXVldmVuIGVuIGVsIHNlbGVjdG9yICovCi5jb2wtaXRlbSB7IGRpc3BsYXk6IGZsZXg7IGFsaWduLWl0ZW1zOiBjZW50ZXI7IGdhcDogOHB4OyBwYWRkaW5nOiAzcHggNHB4OyBib3JkZXItcmFkaXVzOiA2cHg7IH0KLmNvbC1pdGVtIGxhYmVsIHsgZmxleDogMTsgfQouY29sLWl0ZW0gLmFzYSwgLm1vdmVyLWZpbGEgLmFzYSB7IGN1cnNvcjogZ3JhYjsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB1c2VyLXNlbGVjdDogbm9uZTsgfQouY29sLWl0ZW0gLm1vdmVyIC5lbmxhY2UsIC5tb3Zlci1maWxhIC5lbmxhY2UgeyBwYWRkaW5nOiAwIDNweDsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB9Ci5jb2wtaXRlbS5hcnJhc3RyYW5kbywgdHIuYXJyYXN0cmFuZG8gdGQgeyBvcGFjaXR5OiAwLjU7IH0KCi8qIE9yZGVuYXIgcG9yIGNvbHVtbmEgeSBvcmRlbiBtYW51YWwgZGUgZmlsYXMgKi8KdGggYS5vcmRlbmFyIHsgY29sb3I6IGluaGVyaXQ7IHRleHQtZGVjb3JhdGlvbjogbm9uZTsgfQp0aCBhLm9yZGVuYXI6aG92ZXIgeyBjb2xvcjogdmFyKC0tdGV4dG8pOyB9CnRoIGEub3JkZW5hci5hY3RpdmEgeyBjb2xvcjogdmFyKC0tdGV4dG8pOyB9Ci5vcmRlbi1maWxhcyB7IGdhcDogOHB4OyBtYXJnaW46IDAgMCA4cHg7IH0KLm9yZGVuLWZpbGFzIGEgeyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IHBhZGRpbmc6IDJweCA4cHg7IGJvcmRlci1yYWRpdXM6IDk5OXB4OyBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1ib3JkZSk7IH0KLm9yZGVuLWZpbGFzIGE6aG92ZXIgeyB0ZXh0LWRlY29yYXRpb246IG5vbmU7IGNvbG9yOiB2YXIoLS10ZXh0byk7IH0KLm9yZGVuLWZpbGFzIC5hY3Rpdm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1hY2VudG8tc3VhdmUpOyBjb2xvcjogdmFyKC0tdGV4dG8pOyBmb250LXdlaWdodDogNjAwOyBwYWRkaW5nOiAycHggOHB4OyBib3JkZXItcmFkaXVzOiA5OTlweDsgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tYm9yZGUpOyB9Ci5tb3Zlci1maWxhIHsgZGlzcGxheTogaW5saW5lLWZsZXg7IGdhcDogMnB4OyBtYXJnaW4tcmlnaHQ6IDZweDsgdmVydGljYWwtYWxpZ246IDFweDsgfQp0YWJsZS5maWxhcy1tb3ZpYmxlcyB0cltkcmFnZ2FibGVdIHsgY3Vyc29yOiBncmFiOyB9Ci5hY2Npb25lcy12YWxpZGFyIHsgZ2FwOiA2cHg7IG1hcmdpbi10b3A6IDZweDsgZmxleC13cmFwOiBub3dyYXA7IH0KLm1lcyAuZGlhLnQtbm9faW1wdXRhIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZSk7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoKLyog4pSA4pSAIFR1dG9yaWFsIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgCAqLwoubGF0ZXJhbC10dXRvcmlhbCB7IGRpc3BsYXk6IGJsb2NrOyBtYXJnaW46IDE0cHggMTBweCAwOyBmb250LXNpemU6IDEzcHg7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoubGF0ZXJhbC10dXRvcmlhbDpob3ZlciB7IGNvbG9yOiB2YXIoLS10ZXh0byk7IHRleHQtZGVjb3JhdGlvbjogbm9uZTsgfQoucGxlZ2FkbyAubGF0ZXJhbC10dXRvcmlhbCB7IGRpc3BsYXk6IG5vbmU7IH0KLnR1dG9yaWFsLWludml0YWNpb24geyBkaXNwbGF5OiBmbGV4OyBhbGlnbi1pdGVtczogY2VudGVyOyBnYXA6IDEwcHg7IGZsZXgtd3JhcDogd3JhcDsgcGFkZGluZzogMTBweCAxNHB4OyBtYXJnaW4tYm90dG9tOiAxNHB4OyBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1hY2VudG8tbWFyY2EpOyBib3JkZXItcmFkaXVzOiA4cHg7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUpOyB9Ci50dXRvcmlhbCB7IHBvc2l0aW9uOiBmaXhlZDsgcmlnaHQ6IDIwcHg7IGJvdHRvbTogMjBweDsgei1pbmRleDogNTA7IHdpZHRoOiBtaW4oMzgwcHgsIGNhbGMoMTAwdncgLSAzMnB4KSk7IHBhZGRpbmc6IDE0cHggMTZweDsgYm9yZGVyLXJhZGl1czogMTBweDsKICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llKTsgYm9yZGVyOiAycHggc29saWQgdmFyKC0tYWNlbnRvLW1hcmNhKTsgYm94LXNoYWRvdzogMCAxMHB4IDMwcHggcmdiYSgwLCAwLCAwLCAwLjM1KTsgfQoudHV0b3JpYWwgaDMgeyBtYXJnaW46IDRweCAwIDZweDsgfQoudHV0b3JpYWwgcCB7IG1hcmdpbjogMCAwIDEwcHg7IH0KLnR1dG9yaWFsLWNhYiB7IGRpc3BsYXk6IGZsZXg7IGp1c3RpZnktY29udGVudDogc3BhY2UtYmV0d2VlbjsgZm9udC1zaXplOiAxMnB4OyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IH0KLyogTGEgcGFydGUgZGUgbGEgcGFudGFsbGEgZGUgbGEgcXVlIGhhYmxhIGVsIHBhc28gc2UgcmVzYWx0YSB5IGVsIHJlc3RvIHNlIG9zY3VyZWNlLiAqLwoudHV0b3JpYWwtZm9jbyB7IHBvc2l0aW9uOiByZWxhdGl2ZTsgei1pbmRleDogNDU7IG91dGxpbmU6IDNweCBzb2xpZCB2YXIoLS1hY2VudG8tbWFyY2EpOyBvdXRsaW5lLW9mZnNldDogNHB4OyBib3JkZXItcmFkaXVzOiA2cHg7IGJveC1zaGFkb3c6IDAgMCAwIDk5OTlweCByZ2JhKDAsIDAsIDAsIDAuNDUpOyB9CgovKiBEZXNnbG9zZSBkZSB1biBwcm95ZWN0byBwb3IgZmFzZSB5IHBlcmZpbCAqLwovKiBQcmltZXJhIGNvbHVtbmE6IGxvcyBjb250cm9sZXMgKGZsZWNoYSwgYXNhKSBlbiB1biBodWVjbyBmaWpvIHkgZWwgbm9tYnJlIGNvbiBzdSBkZXRhbGxlIGRlYmFqbywgYWxpbmVhZG9zLiAqLwouY2VsZGEtcHJveWVjdG8geyBkaXNwbGF5OiBmbGV4OyBhbGlnbi1pdGVtczogZmxleC1zdGFydDsgZ2FwOiA2cHg7IH0KLmNlbGRhLWNvbnRyb2xlcyB7IGRpc3BsYXk6IGlubGluZS1mbGV4OyBhbGlnbi1pdGVtczogY2VudGVyOyBqdXN0aWZ5LWNvbnRlbnQ6IGZsZXgtZW5kOyBtaW4td2lkdGg6IDMwcHg7IGZsZXg6IG5vbmU7IG1pbi1oZWlnaHQ6IDI4cHg7IH0KLmNlbGRhLXRleHRvIHsgbWluLXdpZHRoOiAwOyB9Ci8qIExhIGZsZWNoYSBzZSBkaWJ1amEgY29uIENTUyAoZWwgdGV4dG8g4pa4L+KWviBkZWwgYm90w7NuIHNlIG9jdWx0YSkgcGFyYSBxdWUgc2VhIGdyYW5kZSB5IG7DrXRpZGEuICovCi5kZXNwbGVnYXIgeyB3aWR0aDogMjhweDsgaGVpZ2h0OiAyOHB4OyBkaXNwbGF5OiBpbmxpbmUtZmxleDsgYWxpZ24taXRlbXM6IGNlbnRlcjsganVzdGlmeS1jb250ZW50OiBjZW50ZXI7IGZvbnQtc2l6ZTogMDsgYm9yZGVyLXJhZGl1czogNnB4OyBjb2xvcjogdmFyKC0tdGV4dG8tMik7IH0KLmRlc3BsZWdhcjo6YmVmb3JlIHsgY29udGVudDogIiI7IHdpZHRoOiA5cHg7IGhlaWdodDogOXB4OyBib3JkZXItcmlnaHQ6IDIuNXB4IHNvbGlkIGN1cnJlbnRDb2xvcjsgYm9yZGVyLWJvdHRvbTogMi41cHggc29saWQgY3VycmVudENvbG9yOyB0cmFuc2Zvcm06IHJvdGF0ZSgtNDVkZWcpOyB0cmFuc2l0aW9uOiB0cmFuc2Zvcm0gLjEyczsgfQouZGVzcGxlZ2FyW2FyaWEtZXhwYW5kZWQ9InRydWUiXTo6YmVmb3JlIHsgdHJhbnNmb3JtOiByb3RhdGUoNDVkZWcpOyB9Ci5kZXNwbGVnYXI6aG92ZXIgeyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llLTIpOyBjb2xvcjogdmFyKC0tdGV4dG8pOyB9Ci5kZXNwbGVnYXItaHVlY28geyBkaXNwbGF5OiBpbmxpbmUtYmxvY2s7IHdpZHRoOiAyOHB4OyB9CnRyLmxpbmVhIC5jZWxkYS1jb250cm9sZXMgeyBtaW4td2lkdGg6IDMwcHg7IH0KdHIuZGVzZ2xvc2UgPiB0ZCB7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUtMik7IHBhZGRpbmc6IDEwcHggMTRweCAxMnB4IDQwcHg7IH0KLnRhYmxhLWRlc2dsb3NlIHsgd2lkdGg6IGF1dG87IG1pbi13aWR0aDogNjQwcHg7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUpOyBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1ib3JkZSk7IGJvcmRlci1yYWRpdXM6IDZweDsgfQoudGFibGEtZGVzZ2xvc2UgdHIuZGVzZ2xvc2UtZmFzZSB0ZCB7IGJhY2tncm91bmQ6IGNvbG9yLW1peChpbiBzcmdiLCB2YXIoLS1zdXBlcmZpY2llLTIpIDYwJSwgdHJhbnNwYXJlbnQpOyB9Ci50YWJsYS1kZXNnbG9zZSB0ZC5kZXNnbG9zZS1wZXJmaWwgeyBwYWRkaW5nLWxlZnQ6IDIycHg7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoKLyogU2VsZWN0b3IgZGUgcmFuZ28gZGUgZmVjaGFzICovCi5yYW5nby1jYW1wbyB7IHBvc2l0aW9uOiByZWxhdGl2ZTsgfQoucmVnaXN0cmFyLWF1c2VuY2lhIC5jYW1wb3MgPiBkaXYucmFuZ28tY2FtcG8geyBmbGV4OiAwIDEgMzAwcHg7IH0KLnJhbmdvLW5hdGl2byB7IGRpc3BsYXk6IGZsZXg7IGdhcDogNnB4OyBhbGlnbi1pdGVtczogY2VudGVyOyB9Ci5yYW5nby1ib3RvbiB7IHdpZHRoOiAxMDAlOyB0ZXh0LWFsaWduOiBsZWZ0OyBwYWRkaW5nOiA3cHggMTBweDsgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tYm9yZGUpOyBib3JkZXItcmFkaXVzOiB2YXIoLS1yYWRpbyk7IGJhY2tncm91bmQ6IHZhcigtLXN1cGVyZmljaWUpOyBjb2xvcjogdmFyKC0tdGV4dG8pOyBmb250OiBpbmhlcml0OyBjdXJzb3I6IHBvaW50ZXI7IH0KLnJhbmdvLWJvdG9uOmhvdmVyIHsgYm9yZGVyLWNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoucmFuZ28tcGFuZWwgeyBwb3NpdGlvbjogYWJzb2x1dGU7IHRvcDogY2FsYygxMDAlICsgNnB4KTsgbGVmdDogMDsgei1pbmRleDogMzA7IHdpZHRoOiAzMDBweDsgcGFkZGluZzogMTBweDsgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tYm9yZGUpOyBib3JkZXItcmFkaXVzOiAxMHB4OyBiYWNrZ3JvdW5kOiB2YXIoLS1zdXBlcmZpY2llKTsgYm94LXNoYWRvdzogMCAxMHB4IDMwcHggcmdiYSgwLCAwLCAwLCAwLjMpOyB9Ci5yYW5nby1jYWIgeyBkaXNwbGF5OiBmbGV4OyBqdXN0aWZ5LWNvbnRlbnQ6IHNwYWNlLWJldHdlZW47IGFsaWduLWl0ZW1zOiBjZW50ZXI7IG1hcmdpbi1ib3R0b206IDZweDsgfQoucmFuZ28tY2FiIC5lbmxhY2UgeyBmb250LXNpemU6IDE4cHg7IHBhZGRpbmc6IDAgOHB4OyBjb2xvcjogdmFyKC0tdGV4dG8pOyB9Ci5yYW5nby1zZW1hbmEsIC5yYW5nby1kaWFzIHsgZGlzcGxheTogZ3JpZDsgZ3JpZC10ZW1wbGF0ZS1jb2x1bW5zOiByZXBlYXQoNywgMWZyKTsgZ2FwOiAycHg7IH0KLnJhbmdvLXNlbWFuYSBzcGFuIHsgdGV4dC1hbGlnbjogY2VudGVyOyBmb250LXNpemU6IDExcHg7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgcGFkZGluZzogMnB4IDA7IH0KLnJhbmdvLWRpYSB7IGhlaWdodDogMzRweDsgYm9yZGVyOiBub25lOyBib3JkZXItcmFkaXVzOiA2cHg7IGJhY2tncm91bmQ6IHRyYW5zcGFyZW50OyBjb2xvcjogdmFyKC0tdGV4dG8pOyBmb250OiBpbmhlcml0OyBmb250LXNpemU6IDEzcHg7IGN1cnNvcjogcG9pbnRlcjsgfQoucmFuZ28tZGlhOmhvdmVyIHsgYmFja2dyb3VuZDogdmFyKC0tc3VwZXJmaWNpZS0yKTsgfQoucmFuZ28tZGlhLmZ1ZXJhIHsgY29sb3I6IHZhcigtLXRleHRvLTIpOyBvcGFjaXR5OiAwLjQ1OyB9Ci5yYW5nby1kaWEuZmluZGUsIC5yYW5nby1kaWEuZmVzdGl2byB7IGNvbG9yOiB2YXIoLS10ZXh0by0yKTsgfQoucmFuZ28tZGlhLmZlc3Rpdm8geyB0ZXh0LWRlY29yYXRpb246IHVuZGVybGluZSBkb3R0ZWQ7IH0KLnJhbmdvLWRpYS5ob3kgeyBib3gtc2hhZG93OiBpbnNldCAwIDAgMCAxcHggdmFyKC0tdGV4dG8tMik7IH0KLnJhbmdvLWRpYS5lbi1yYW5nbyB7IGJhY2tncm91bmQ6IGNvbG9yLW1peChpbiBzcmdiLCB2YXIoLS1hY2VudG8tbWFyY2EpIDI4JSwgdHJhbnNwYXJlbnQpOyBib3JkZXItcmFkaXVzOiAwOyB9Ci5yYW5nby1kaWEuaW5pY2lvLCAucmFuZ28tZGlhLmZpbiB7IGJhY2tncm91bmQ6IHZhcigtLWFjZW50by1tYXJjYSk7IGNvbG9yOiB2YXIoLS10aW50YSk7IGZvbnQtd2VpZ2h0OiA3MDA7IGJvcmRlci1yYWRpdXM6IDZweDsgfQoucmFuZ28tYXl1ZGEgeyBtYXJnaW46IDhweCAwIDA7IGZvbnQtc2l6ZTogMTJweDsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB9Ci5yYW5nby1kaWEuZnVlcmEuZW4tcmFuZ28sIC5yYW5nby1kaWEuZnVlcmEuaW5pY2lvLCAucmFuZ28tZGlhLmZ1ZXJhLmZpbiB7IG9wYWNpdHk6IDE7IH0KLyogRmlsYXMgZGUgdmFjYWNpb25lcyB5IGF1c2VuY2lhIGxlZ2FsIGVuIE1pcyBob3Jhczogbm8gc29uIHRyYWJham8gKi8KLmhvamEgdHIuZmlsYS1hdXNlbmNpYSB0ZCB7IGJhY2tncm91bmQ6IGNvbG9yLW1peChpbiBzcmdiLCB2YXIoLS1hY2VudG8tbWFyY2EpIDclLCB0cmFuc3BhcmVudCk7IH0KLmhvamEgdHIuZmlsYS1hdXNlbmNpYSAucHJveSB7IGZvbnQtc3R5bGU6IGl0YWxpYzsgfQoKLyogVGFibGEgZGUgZXN0aW1hY2nDs24gcG9yIGZhc2UgeSBwZXJmaWw6IHF1aXRhciBmYXNlcyBvIHBlcmZpbGVzIHkgY29udHJvbGVzIGRlYmFqby4gKi8KLnJlamlsbGEtZXN0IC5xdWl0YXItZWplIHsgbWFyZ2luLWxlZnQ6IDZweDsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB0ZXh0LWRlY29yYXRpb246IG5vbmU7IGZvbnQtd2VpZ2h0OiA0MDA7IH0KLnJlamlsbGEtZXN0IC5xdWl0YXItZWplOmhvdmVyIHsgY29sb3I6IHZhcigtLW1hbCk7IH0KLnJlamlsbGEtZXN0IC5yZWppbGxhLWNvbnRyb2xlcyB7IG1hcmdpbi10b3A6IDhweDsgZ2FwOiA4cHg7IGZsZXgtd3JhcDogd3JhcDsgfQoKLyogQ2FtcGFuYSBkZSBhdmlzb3MgZW4gbGEgY2FiZWNlcmEsIGNvbiBsYSBib2xpdGEgZGVsIG7Dum1lcm8gZGUgYXZpc29zLiAqLwouY2FtcGFuYSB7IGRpc3BsYXk6IGlubGluZS1mbGV4OyBhbGlnbi1pdGVtczogY2VudGVyOyBnYXA6IDRweDsgZm9udC1zaXplOiAxNXB4OyB3aGl0ZS1zcGFjZTogbm93cmFwOyBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1jYWItYm9yZGUpOyBib3JkZXItcmFkaXVzOiA5OTlweDsgcGFkZGluZzogMnB4IDlweDsgY29sb3I6IHZhcigtLWNhYi10ZXh0by0yKTsgdGV4dC1kZWNvcmF0aW9uOiBub25lOyB9Ci5jYW1wYW5hOmhvdmVyLCAuY2FtcGFuYS5hY3Rpdm8geyBiYWNrZ3JvdW5kOiB2YXIoLS1jYWItaG92ZXIpOyBjb2xvcjogdmFyKC0tY2FiLXRleHRvKTsgdGV4dC1kZWNvcmF0aW9uOiBub25lOyB9Ci5jYW1wYW5hIC5ib2xpdGEgeyBtYXJnaW46IDA7IH0KCi8qIExpc3RhIGRlIHByb3llY3RvczogZmlsdHJvcyBzZWN1bmRhcmlvcyBwbGVnYWRvcyBlbiDCq03DoXMgZmlsdHJvc8K7LiAqLwouZmlsdHJvcyA+IGRldGFpbHMubWFzLWZpbHRyb3MgeyBmbGV4LWJhc2lzOiAxMDAlOyBtaW4td2lkdGg6IDA7IH0KLm1hcy1maWx0cm9zID4gc3VtbWFyeSB7IGN1cnNvcjogcG9pbnRlcjsgY29sb3I6IHZhcigtLXRleHRvLTIpOyB9Ci5tYXMtZmlsdHJvcyA+IC5maWx0cm9zIHsgbWFyZ2luOiA4cHggMCAwOyB9CgovKiBGaWNoYSBkZWwgcHJveWVjdG8sIHBlc3Rhw7FhIEhvcmFzOiBzZWNjaW9uZXMgcGxlZ2FibGVzLiAqLwpkZXRhaWxzLnNlY2Npb24taG9yYXMgPiBzdW1tYXJ5IHsgY3Vyc29yOiBwb2ludGVyOyB9CmRldGFpbHMuc2VjY2lvbi1ob3Jhc1tvcGVuXSA+IHN1bW1hcnkgeyBtYXJnaW4tYm90dG9tOiAxMHB4OyB9CgovKiBFbnRyYXIsIGNvbnRyYXNlw7FhIG9sdmlkYWRhIHkgY3JlYXIgY29udHJhc2XDsWE6IHRhcmpldGEgY2VudHJhZGEuICovCi5hY2Nlc28geyBkaXNwbGF5OiBmbGV4OyBqdXN0aWZ5LWNvbnRlbnQ6IGNlbnRlcjsgcGFkZGluZzogNDhweCAxNnB4OyB9Ci5hY2Nlc28tdGFyamV0YSB7IHdpZHRoOiAxMDAlOyBtYXgtd2lkdGg6IDQwMHB4OyBwYWRkaW5nOiAyOHB4IDI4cHggMjBweDsgfQouYWNjZXNvLXRhcmpldGEgaDEgeyBtYXJnaW46IDAgMCA0cHg7IH0KLmFjY2Vzby10YXJqZXRhIC5zdWIgeyBtYXJnaW4tdG9wOiAwOyB9Ci5jYW1wb3MtYXBpbGFkb3MgeyBkaXNwbGF5OiBmbGV4OyBmbGV4LWRpcmVjdGlvbjogY29sdW1uOyBnYXA6IDE0cHg7IG1hcmdpbjogMThweCAwIDEwcHg7IH0KLmNhbXBvcy1hcGlsYWRvcyBsYWJlbCB7IGRpc3BsYXk6IGJsb2NrOyBtYXJnaW4tYm90dG9tOiA0cHg7IH0KLmNhbXBvcy1hcGlsYWRvcyBpbnB1dCB7IHdpZHRoOiAxMDAlOyBib3gtc2l6aW5nOiBib3JkZXItYm94OyB9Ci5jYW1wb3MtYXBpbGFkb3MgLmJvdG9uIHsgYWxpZ24tc2VsZjogc3RyZXRjaDsganVzdGlmeS1jb250ZW50OiBjZW50ZXI7IH0KLmFjY2Vzby1kZW1vIHsgbWFyZ2luLXRvcDogMjJweDsgcGFkZGluZy10b3A6IDE0cHg7IGJvcmRlci10b3A6IDFweCBzb2xpZCB2YXIoLS1ib3JkZSk7IH0KLmVubGFjZS1jb3BpYWJsZSB7IGRpc3BsYXk6IGZsZXg7IGdhcDogOHB4OyBhbGlnbi1pdGVtczogY2VudGVyOyB9Ci5lbmxhY2UtY29waWFibGUgaW5wdXQgeyBmbGV4OiAxOyBmb250LWZhbWlseTogdWktbW9ub3NwYWNlLCBTRk1vbm8tUmVndWxhciwgTWVubG8sIG1vbm9zcGFjZTsgZm9udC1zaXplOiAxMnB4OyB9CgovKiBXTyB5IENSOiBmaWxhcyBlZGl0YWJsZXMsIGNvbiBsb3MgQ1IgZGVudHJvIGRlIHN1IFdPLiAqLwo="},"favicon.svg":{"tipo":"image/svg+xml","base64":"PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAzMiAzMiI+PHJlY3Qgd2lkdGg9IjMyIiBoZWlnaHQ9IjMyIiByeD0iNyIgZmlsbD0iIzFiMjQzMCIvPjxjaXJjbGUgY3g9IjE2IiBjeT0iMTYiIHI9IjkiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzNmYjhhOSIgc3Ryb2tlLXdpZHRoPSIyLjUiLz48cGF0aCBkPSJNMTYgMTB2Nmw0IDMiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzNmYjhhOSIgc3Ryb2tlLXdpZHRoPSIyLjUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIvPjwvc3ZnPgo="},"og.jpg":{"tipo":"image/jpeg","base64":"/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgICAkICQsLCwsLCw0MDQ0NDQ0NDQ0NDQ0ODg4REREODg4NDQ4OEBARERITEhERERETExQUFBgYFxccHB0iIin/xAC8AAEBAAIDAQEAAAAAAAAAAAAAAQIIBwMGBQQBAQEBAQEBAQAAAAAAAAAAAAABAgMEBQYQAQABAgIFBwUKCggGAgICAwABAgMEEVEGBTEhQZMWVRIH4XETYaGBcnTRNcEispGxs3OSUjIzQhc2FRQ005QjU0NigvDCYyRFoqTSRMNkoyZU8REBAAECBAIHBwMDBQEAAAAAAAECEQQxEgNhIXGBE0EUBVFUglXwFSIyQmLRsaFSkeEzcjQG/8AAEQgCdgSwAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8A4iBHZhUFAAAQAAAVBQRQAAABAURQEAFABFAAEBRFBBQEVAFRQEAAFQAABUUBABUFABAAABUAABFABQABAUAEAABAURQH29g7FvbcxtNiiZot0/OvXcs/N0ej/VVupj4HxHMWy4t6q6sVYuumPP3qYu5Tvqu3eFm35KYmM409qXyvN8buYTDxGzF9/erja2Y/dV+rq/rZ6cLtRu13q/CiNVfR6da7a29g9VcNRs/Z9ujz8U8Kd9NmJ/zLvLXcq3xHtng4kxeLxGOvTexN2u9cq31Vznl6IjdTHoh13r13EXa7t2qa7lyqa66p31VTvn4PQ62vLfK9rAUX/wCTfr57u9POqqqc7TPOIvkmIxFW9P8AjRHKmnuiP5ft2ds+/tTF28LY7PnLnay7c9mmIppmqZmYiZyiI5IXaWzsRsrF14XEdjzlEUzM0TNVExVGcTEzET9cPu6l/H+G9xf+5qXXf4/v/grH0Dxe79VjC8uz8N2v7tWu2fpbuOyp8N2n6u009Vnm8Nir+Du03rF2uzcp3V0TlPt5Jj0Twcs7D1gwus2Hr2ftC3bm9VTxp3UX4j9aj8i7Tvyjyw4eZ2rtyxcou2qport1RXRVG+mqN0/8ci+ZeWbXmG3/AIb1HPa3o5VU1RlzjnMepsb9WxPrRP5UzlP+77O39iXdh4ybMzNdqvOuxc/Loz3T/qp3VfXyvhuYsd5vWvVmMRRTHn7dNV2IjfTftR/e249FcRMfiy4eY8oxu5i9iqnei2/sVztbsesxlV739YlcVsxtVxNP4Vxqp6J7kAfVeZFABQAEQFAAAAAAAAAAAABQQFBAAURQAQAFAABAAAUEFAQAAAFRQEAARUBRFAAARQEUAAAVFQEUAQUAAAABRUAAAAARQEFQBUAAAAQFAAUAEUBBQEFQAAAAAVAAAAABUAABUFBFQBUABUAUAEAAFAEFARQAQBRFAABAAAARQB+rB2IxOKw9md129atz5K64ifVMuSe8bEdizgMLHCKq7l2Y/BUxTEf+/qcebKri1tHBVzupxNiZ8nnKXu+8i3M3NnXf1eziaM/Tnbqj64z+p8DHRq868tir8Yp36o/7aZ/iJe3a5YTEWzvRHVdxoA++8L1Wpf7wYX3N/wC6qZa8fH178DY+jL4+xdpfwjaNjF+b87Fuaoqozymaa6Zpnszu7UROcZuS9rbGwGt2Ep2hs+5TGIy7Panh2pp/yb9O+iuP1avth+dxm7GB832sVvRVGxXsdh2kRemiua5n7vSHv2qe2w1W3TbXFevT6xbucPq7L+HvYW9XZvW6rVy3PZroqjKYn5dMTul1v0UTExExMTExExMc4njDwz6OUO7rETNvH4ed1Ndq7Ee7pmmfoQ47x1iMNjcVZjhFq/doj0U01zER9TkDu5sz29oXeTLD0RPpjzlU/bDwm1q4ubSx1UbqsVfy5yqHwMF9vnfmUU/jNGzVMfv0x/Mvbu88Hh5771x1Xl89FH33iQAFQUEAAFAQAAABRAFRQAAAAAAQFBFRQAABFAQAAAFEBUVAFRQRQAABAAAAAAAAAABAFAAAABAUAAAFRUBRAGSIAoACKgAAAAAqAKiggABmgCiKAAAAAAAAAAAKgAICgAAAAAAAAoIAAqAAoCCoCoAAAAACiAAACgIKgCooHknKdOj0w5i2xanWXVe1ibUdq9bpoxEUx/iW4mm9RHp/OiPY4de91J1gp2feqwOJrimxiKs7dc7rV6eHztFNzhE8kTk+J51sb1W3tYrYjVu4SvtYjvqo/XT690S9eErpiqrbq5U7kab+k90vAj3+tuqd3B3bmOwdua8PXM1XbVEZ1WKp31REb7U7+H5vkcfxxfRweM2cfs072zN4nOO+ie+mqPWP7uG7tV7Nc01Ra39+MMn1tj7ZxexMTF6xOcTwu2qv0d2nRV6dFW+JfIV23drb36KtvcpiumqLTTPOJYpqmiYqibTGUuU9vXdiaxbGr2jRcps4jD05REzHnor5MPcp/Xpq/UqjdvjlcV5kxy6OXQ5B1S1UrxNdGPx1E0WKJiqzaq4TemOMV1xO63G+M/zvI+VT2HkGE3O03q69uKpnaormJqi+W1R3zee/uen78bu02oiKv1TGU/ul6TZNHRfVi5ibsdm9coqvzTPD+9uRFNq3Pk+bE+2XDfHlnOeWZ5Z0vba56wU7UxEYXD1drDYaqc6o3Xb26ao/00R82n2y8QnkmH3aNvdxO/Ft7F19rVE500/opnqm9u69lxddM1U0Uc6duNMT6z3yog+08gKgCooCKgKCAAACoCoqAogAKgKIoAIAqACooAAAAIqAAACgCCgIACggKgAqAACggoCKgACAoAAAAAAAAgCgAAAqAAKAgoAgAAAqKgAAAACCgIqACgAigAAAACgCKAgACKACgIKAigCKigCKCCoCKACoAAACgIKgAAAoCAoIKgAAAqAqsQHIOr2uteBopw20Irv2afm0XY+ddtU/k1R/mUR+NHpeixOrOr+sdM4nAX6bVyrjNeGmmaJqn/EsTllVpy7FWlw67Ldy5Zqiu3XXbqjdVRVVRVH+6mYn1vh7/ksdtO/g9+vB71XOrTz265/dQ9dGLnRo3aI3KYyvnHRL3N/u82pRV/dYjCXadNU3LVXtp7Fcf+0rZ7vdpVz/AHuJwtuP9PnLs/V2bcf+z4FrWjbtqmKacfemI3duKK/XVTnP1l3Wfbl6JirH3oifyOxR66aYlz7L/wCg/HxGDt/n2c3/ANGtWBz0bvRqizkLD6ubA1dpjEY69TduU8YrxE0xTE/9OxGec6M+3V6XmtYtcrm0aK8Lgoqs2J+bXcn5t27H5MR/l0ej86eXJ4e5cuXqpruV13Kp31V1VV1T/uqmZYN4fyWI3YxGM368Zu0/jqi21RPrTR/RmvF/bNG1RG1TOds56ZRFR915AAAABUAVAAAABQEVABQEUAEAAAAUBFQBUAFABBUAAAABRFAEAAABUAAAAAABQQAAAAEUQFEAUAAAEFAAARRAXODOG2M6o6udVYLm/FOiWrkf+KwXN+LOqOK2aoZx6DONLa/olq51Vgub8Tolq71Vgub8TV0lmp/AzbY9E9XeqsFzfidEtXeqsFzfiauks1OzjSmcNsuiWrvVWC5vxOiervVWC5vxNXSWanZwvBtf0T1d6qwXN+J0S1c6qwfN+JqjiWaocDOG2HRPV3qrBc34p0T1d6qwXN+JqjiWan5wZw2x6J6u9VYLm/E6Jau9VYLm/E1RxLNTs4TOG2XRLV3qrBc34nRHVzqrBc34mrpLNTc4XOG2PRHV3qrBc34p0R1c6qwfN+JqLNT8/SjbGNUtXeqsFzfivRLV3qrBc34mos1Nzhc4bYdEtXeqsFzfidEtXeqsFzfiauks1OzjSvBth0S1c6qwXN+J0T1d6qwXN+Jq6SzU/h6F4aYbYdE9XeqsFzfinRPV3qrBc34mrpLNT84M4bYdEtXeqsFzfivRLV3qrBc34mrpLNTs4M4bY9EtXeqsFzfinRLV3qrBc34mqOJZqhwODa/olq71Vgub8V6J6u9VYLm/E1RxLNTs4M22PRPV3qrBc34nRPV3qrBc34mqOJZqdw9CZw2y6J6u9VYLm/FOiervVWC5vxNUcSzU7OFzhth0S1c6qwXN+KdEdXOqsFzfiao4lmqGZm2v6I6udVYPm5+E6I6udVYPm5+E1RxLNUM4M4bX9EdXOqsHzfivRLVzqrB834mqOJZqhnCcG2HRLV3qrBc34nRPV3qrBc34mqOJaWp5wbYdE9XeqsFzfidEtXeqsFzfiao4lmp+cGcNsOiWrnVWC5vxOiWrnVWC5vxNRZqfnBnDbDonq51Vgub8Tonq71Vgub8TUWan5wZw2w6Jau9VYLm/E6JaudVYLm/E1dJZqfnHoM4bYdEtXeqsFzfidEtXeqsFzfiauks1PzM4bYdEtXeqsFzfidEtXOqsFzfiao4lmp+cGcNsOiWrvVWC5vxOiervVWC5vxNUcSzU/MzbYdEtXOqsFzfidEtXOqsFzfiao4lmp+a5w2u6JaudVYPm/FeiWrvVWC5vxNXSWan5wZtsOiervVWC5vxOiWrnVWC5vxNUcSzVDNM4bYdE9XeqsFzfivRPV3qrBc34mrpLNTs4M4bYdE9XeqsFzfidEdXJ/wDFYLm/E1cJLNT84TOG2HRDVzqnBc34suiWrnVWC5vxNUcSzU3OPQucNsOiWrvVWC5vxXolq71Vgub8TVBZqdnC5w2v6Jau9VYLm/E6I6udVYLm/E1QWaoZxpM4bX9EtXOqsFzfidEtXeqsFzfiao4lmqGZnDa/olq51Vgub8U6I6udVYLm/E1dJaWp+caTONLbHojq51Vgub8Tolq71Vgub8TVBaWp+cGcNsOiWrvVWD5vxOiOrnVWD5vxNUcSzU7OFzhth0R1c6qwfN+KdEdXOqsFzfiao4lmqGcGcNsOiWrnVWC5vxOiWrnVWC5vxNUcSzU/ODOG2HRLV3qrBc34nRPV3qrBc34mqOJaWp+cJnHobY9EtXeqsFzfidEtXOqsFzfiao4lmp+cGcNsOiWrnVWC5vxOiersf+KwXN+JqjiWan5wZw2w6Jau9VYLm/FOiOrnVWD5vxNUcSzU/OPQZxpbYdEdXOqsFzfidEdXOqcHzfiao4lmp+cGcaW2HRHVzqrB834r0R1c6qwfN+JqjiWan5x6EzbY9EdXOqsHzfidEtXOqsHzfiao4lmp2cLnDbDolq51Vg+b8U6I6udVYPm/E1RxLNUM4M40tsOiOrnVWC5vxOiOrnVWD5vxNUcSzU/ODOG1/RHVzqrB834r0S1c6qwXN+JqjiWan5wZw2w6I6udVYPm/E6J6u9VYLm/E1RxLNT84M40tsOiervVWC5vxOiWrnVWC5vxNUcSzU/ONJnDbDolq71Vgub8Tonq71Vgub8TVHEtLU/ONJwbYdEtXeqsFzfinRLV3qrBc34mqOJZqhnBnGmG2HRLVzqrBc34nRLVzqrBc34mqOJZqfnGkzbYdEdXOqsFzfidEtXOqsFzfiao4lmp+Y2w6Jau9VYLm/E6Jau9VYLm/E1RxLNT84M4bX9EtXOqsFzfivRLV3qrBc34mqOJaWp+cGcNseiWrvVWC5vxOiervVWC5vxNUcS0tTs4M4bYdEtXOqsFzfidEtXOqsFzfiao4lmp2cGcaW2HRLVzqrBc34r0S1c6qwXN+JqjiWan5wZx6G2HRLV3qrBc34nRLVzqrBc34mrpLNTs49CZtsuiWrnVWC5vxOiOrnVWC5vxNXSWanZwucNsOiWrvVWC5vxOiWrnVWC5vxNXSWan5wmcehtj0S1d6qwXN+J0S1c6qwXN+JqjiWanZxpM4bY9EtXOqsFzfidEtXOqsFzfiao4lmp2cGcNseiervVWC5vxOiWrnVWC5vxNUcSzU7ODONLbHolq71Vgub8Tonq71Vgub8TVHEs1OzheDbHolq71Vgub8Tonq71Vgub8TVHEs1OzgzbY9E9XeqsFzfinRPV3qrBc34mos1Pzgzj0NseimrvVWC5vxOimr3VWC5rxNRZqdnHoTOG2fRTV3qrBc1HwnRbV/qrA81Hwmos9CgMNCoAoigIKCCgIKAijEGQgCggKIAogAqKCCAKAACAoACKgCgACAoIACgiiAqMkAAAFAEVAUQABQEUBAUGIqAqCgGQoIoAIqAKxUAABFQBRQRQAEUEABBkgAKCAAKICAoAAAgCgoJkKgAAAAAoCEKgCLmAgoCKAAKCCgIKAIAAACoAAoIKgCKgAoCKACKgCooAgCoqACqCIqAAAKigAACoAqKACAAgKKgAAAoCZKAAIAAACApkigAAIoAAAAACggqAAACoAAACAoAAigKgAACjFQVFQFEUAEBUAFQARUUAUBAAFQBUVAAUEVABQBAAFABFAQAAFBMhUBUAAAAAAABUUAEAAAFAQADIVAAAAARVQAAAABUUBABUUBFQAFQAAAQBQUEAAFQEFQAAFAAAAABRAAUBBQBFABAFRUAABRIUEAAAAEAUAAAFRUAAABAURQAAVAAAAAAFAQRQAUEAAUQAAFAARUQAFAAAVAVEAUFBBQBAAAAFAAQAVAUQBRFBAABUAABQQFEAAAAUEAAABUAFEUBAAABUAAAAAAAAABUAAUEUARQBBUAAAAAEAZIACKgAAAAKIoCooIogAAAKCKgACAoigIoAAAAAAAAAAAIoAqAAgKAAAACAoAKgAAgKACoACoACKAACiKCKigIqAAAAAKgCiKCCoCoqAAoIACiAKgoAAIogAAAigAAqKgCoAqAAIoAAAAAACooCAAACooCAAAAAAIqggACooIogKIAoCAAogqACKCoAAqAIqAoiggqAAAKigqAAAAKgAAAICgAAAAoIAAAAACKigAACKAAAACoqAigACAoIACgioAoigqAAAAAAAAqKAMVAVAAEBQAAARQAFQAABWKgAAAAAAoAIAAqAAAIqAMhAAAAQBkMVBAAURQAAAAAAVAAAAEUAAAAAABUAVAAABRAAAFEAUAEFQADMAAEUAAAAAQABSAAAAABUAUQARQAY1VRTvM40gyVjnC5wCiZwmcAKmcGcAomcGcAoZwmcADGqumnlXONIKrHODOAZCZxpM4BRM4M4BRM4M4BRM4M4AGNVcUrnE8oMkTODOAZZCZwZwCiZwZwCjHOFzBRjnC5wAJVXFMEVRPKCqxzhc4AEzgzgFVM4M4BVY5wZwCjHODOAZDHOEiuKgZiZwZwCiZwZwCiZnagFE7UGcAomcGcAyRjNURG8iuJjPMGQnag7UAyRO1BnAKrHODtQCidqFzgFEzgzjSAJnGljFdNQOwY5wZgomZnAKJnBnAKJnBnAMkTODtQCoucMO3TM5AyVjnC5wCiZxpTONIKrHOFzgBkxzjSdqAZImcaTONIKhnDGK6ZneDJUzg7UAomcaTOAUY5wZwDNEzgzgFEzjSZwCidqNLHzlOeWYM1Y5wZgyGPaXOAVEzhM4BkrHODtQDJDOEzgFEzjSxprircDNUAVFQBABVQABAVUAAAQFgFEABFABQEVARRAURQY1xExxXhBVukBQAAAAAAAAAY1UxOXlUn5YAAAFAARQAQFRQGNURMbl4QVbgBUAVFARQBFRQAAY1xE0zmyyiEq3SoHARQQFBBQEAAUAMmNMREM2MAvAAEVFBAAFEBUACYiY4wlERFMMkjdHkBUAFAAQUAAAAE4MaaYjdHKzYx8sgqgABkAACAoIoAMOzHazy5GRy+yAUQAyXJFAEUBFQFEAGMUxEzwZHLIAAKIoCACgAAAjHsx2s8uRknL7AZHBFAAABQQFBBQE4MKYiI4aZ+1mxj5Z+0FABQABQEAAAAAAABFQBUUARQAABUUECUBQASd0qk7lAAAAAAAEUFRUBJ+WAn4AFEUAAAEBUUAAyBJ3MmM7lARQEVFBFAAQBQASd0qk7pUARQRQAABBUAVFASNypTuBQQGSAAAAACKgCpG6FI3R5AVAAAAVAAVAAAEhUj5QUAAABFAAAAQA5fZAnL7AZIKCAAAoAACAAmlkmkBQBFRQAAAABUBE5fYqcoKoAAAAAAAAgKkfLKpHyyCgAKICoAAAIqKACAoAIACgAAAAAigACggqAk7pZMZ3KCoACKgCgAIAoigT8sCT8sKCKgCgAAAAgKACTuCdyggqAKgCoAKguQIKAk7pCd0qArEBRAFEAFAAQBUp3CRuBkAAigCKgKAAioCkbo8iFO6PICgAAgKAAAACAqR8qsY+UGQAAICgAAgKioAcvsVOX2QCoAAACoAoIAKZAJpVOWQFDIAAAAAAAABOVU5fYDJAAAAAAVAFQAEj5ZEj5ZBmgAIoCKAIoAAAgAKACAAKigAAAACoAqAKgAk7pVjO6VBUFBBTIBFAQVAFRQSflgJ+WAAAFQAVBQAAAASdypO5QEUBBQEUQFBAUAEndIVbpAAUEFQAABQAABEhUgGSsVAAAAAEUAABI3R5FYxujyAyEAVFARQAAABQRjHyskj5QUAAAAAAFBiLkAJy+yFTl9kAAAAAKAIKgKAAmlWPLPsBVQBRFAEUBBQAAGPL7FTl9gMgQFEUEUQFEAFABjG72z9rJjHyz9oKoAAAAAAAqAAigIoAgKAKAgACooAgCoAAIDC5MxG5lEzMbslncoJ7PsM/QoBnOhM50MkAznR9iZ+iWSAmfoM/QqAZzo+wznR9ioDrrrmMuHKyiZ0LPwKCcdB7J9TIBOOgz9E+pkgJnOiTP0SoCZzoTP0SyATP0Jn6FAdddUxG5nFUzG6SdygZ+j7DOdAoGc6Ez9EqAmfolM50T6mQDHOdEmc6J9TJAM50T6jP0T6gBhXVMRuWJmYzyWrdKgZzoM50Cgmc6JTOdH2KAmc6JX2T6lATOdBnOhQE46PsM/RPqZIDGZmOSWFFUzyO1jALx0T6kznQyAY5zokz9E+pkAmfokznRKgMc/RJx0fYyUGOfo+wznR9igMapmI3SxoqmaY4OxI3R5AM/R9hnOhVBhn6DOdEs0BM/RJn6FATP0Gfon1Cgxz9E+pc/RPqUBjnMfqywoqmeTldiU/CC5+j7DP0T6lATOdBn6J9SgJnOiTOdE+pVBjnOj7DOdE+pkAxznR9hnOj7FATOdE+p1durtT83wdycvsBM50fYufoFBjn6DOdE+pkgGfon1Gc6PsUBM50fYmc6JZAMc50T6lznRPqZIDHOdE+p101VTVPDwdycs+wEznRPqOOj7GSgw46PsOOifUzAY5+ifUZ+j7FATP0fYmfon1MkAz9Epx0KAZzon1Ortz28uzyO05fZ8oHHRPqM50T6lAY5+ifUufon1ABnOifUmfolkAxznQufoFBM50fYZ+iVASZmOSfU67dUzG7S7Uj4ftBVQAAAAAAARQAVAVABFRQVABFRQAQFRQEVFARUAncqTulQAAAAEVAFRQEVQYT8DJJ+BkCKioCAoAAIoCKigk7gncoAAIKgPg6x7do1d2dONrs1X6Yu27fYpqiifn58c5iqOGW7J4D9rmE6rxH9oo/qnIu3diYXWDAzgsTVdotzcouZ2ppivOjPLjVTVGXHjweQo7rdXKd9W0K/LiKP8AlsQ19qc3yf2uYTqu/wD2m3/VJ+1zCdV3/wC02/6p6K33basUb8PiK/dYm5/y9l+qnu/1Wp/8fn7q/iJ//bB9pzeT/a5hOq7/APaaP6lf2t4Tqu//AGm3/VPYxqNqxTu2XZ9ty/P23n4tq6nau4fZuNu29m2Ka7eFv10VZ3Zmmqm3VMTGdyY4TxPtObzM97eF6rv/ANpo/qV/a5hOq7/9oo/qXBtPGI8itaYZvLnH9reE6rv/ANoo/qU/a5heq7/9pt/1L2dvUzVqu3RM7Lw/GimZ43Y3x6LhOo2q8/8Ai7PsuYiP/wBzP2tc3jf2t4TqvEf2i3/VL+1zCdV4j+0W/wCqerq7v9Vqv/HRT7m/iI+27L81fdtqxVuw+Io9zibn/Nmfac3nJ73cHEfFeI/tFH9U5TwGLpx+Dw2KppmiMRaouxTM5zTFcZ5TMZZ5PB3O63VyvPKrH0e5v0Tl+NZl77B4W3gcLYw1uaposW6LVE1cappojKO1MREZ6Um3cP0qCKCAKkblYxuBkAAIoAICiKAigDGN0MmMbo8gKqAKqKCIoCCgAACQqQCqiggoCCpkAAAAAnL7FTl9gCoAqACgAAgKIoDHllkx5ZBkIAqoAAgKAAioAnL7FTl9gKAAoAAgCooIKAJHyz9qpG76/tAUUGKgCKIChCggqAqCggAIqKAKAgogxGSKIKAigAACTuVJ3SoCKACKCKIAqAKIAT8DJjPywoAAKgAigACAAAs7lSdwAioAKAgoCAAPmbb+KNo+88T91U+m+Xtr4p2j7zxP3VQNQ6fzY8kMkp3R5B1lzblWOFq37ij6MO112f0Vv3FH0Ydjk6AAAKCKgCgAMYZJG4AVABUBUABUUBFARI3R5GSRujyACgAAIKAigAAAxj5WTGPlBkIACoAqKAIoIKAhy+xU5Z8kAqKAgqAqCgIoCKADHllknLIAoCKAICgAAigAnL7FTl9gAAKAACAoAAICpG76/tVI3fX9oKqKACAIoAAAACiAAKDFUUFEUABBAFAABUAAQCd0qk7lAAABAUABFAQUBJ+BWM/LCgsoqAKICgoMVJAQUBJ3Kk7lARQAFBEUBAAHzNtfFO0PeeJ+6qfTfM218U7R954n7qoGocbo8kHgkbo8kK6y5ty7X6K37ij6MOx12f0Vv3FH0Ydjk6AqAKigI6MXi8NgbFd/E3rdi1RGdVy5VFNMfXvnREcZcW7W71sFYqm3s3CV4uYz/vr0+Zs8NFMZ3Jj08C0yOWkcHYXWfvD27HnNn4O3RandXThqabfsu37kdvy0xMO3E7Q70dnU+duWKbtEcauxYsXso9NFuqK/qiV0yl3NqQ4N2f3s423VFG0MBauxE5VV4eqbVyNOduvOnOOWM4lyrsPWPZWsFuasFfiqqmM67Ncdi/b91RO+P9VOcekmJhbvvAiCoPI62a106rWsLcqwtWK/ma7lGVNyLfZ7FMVZ8YnPPMHrlcN/tdtdU3f7TR/9Xt9U9a6NarOJuU4WrC/y9yiiYquRX2u3TNWecRGWWS2lLvWj8eP2hg9l4erE4y/bw9qn9aucs50U076qp5KaYmXEu1u9iKa6qNmYKK6Y4RfxUzTn6abVPHL0VSREyXczDW653ma0VznF/CW40U4WnL/2rnN9DA9622rFUfzeHwmLo5ezTNivL0TE1U5+WMl0yXhsCkboeZ1d1t2XrLRP8tXNu/RGdzDXcou0x+VTlwuUf6qd3K9LG6PIyrJHTiMTYwlmu9fu27NqiM6rlyqKaKY9Mz6o3zyOLdsd6uCw1VVvZuGqxkx/nXZm1Z8tNOXnKo0TORaZHLA1zvd5+s1yrOirBWafyacP2/8A2qr4/U/Rhe9Tb9mr+/tYLE08sebqsz9dNVX2NaZS8NhR4fVzX3ZW366cPPawWLq4U2LsxNNydFq5Hzap0UzlV5Xt2VFQBR57Wbb9Orezv52qxViY87btdimuKJ/vM+Ocxlwyce/tds9U3f7Tb/8AqtpHMSR8svEaqa7W9aMTiLFODrw02bUXc6rlNcVRNcU5cIjLe9diMXh8FYrv4m7bsWqM5quXKoppj2zvmeSI4zyIP1jiPa/ethLFdVvZmEqxWXDz9+ZtWp9zRGdyY9M5ZvH3u9DWW5PzJwVqNEYft+uq58i6ZS8Nixr3he9PWC1Meet4HE06PNVWp/Gprq+x73YveZsnaNVNrGUVbOuzlEVVz28PVP4SONH+6PaWmC8ORwiYqiKomJiqImJic4mJ3TExwmJ5JhUVAAFHXevWsPaqu3rlFq3RGddyuqKaKY01VTlEA7E5fZDi7a/ensvCVVW8BYubQrjOPOTPmcPn6JmJrrjyUw8zhtedddvXJjZeBsTETlPmsPN2in0VXrtyiiJj6/QtplLw53Vw5VX3qUU9vsWKuXsU04aZ+rtR9r4/7Rda9kX/ADO08DYmr/Du2K8NXOW+aa6aqqavLTnBpku57HG+xu8zY+0Jpt4umvZ1yZyibnz7Ez+Ep40/7o9rkamqmummqmqmqmqImmqmYmmqJ3TExwmJ5JhFUAFEUAFBGPLLJjyyDIAAEAFAAAAQFTl9gnKCigCAAoAIqAqACpHw/asJHw/aCgACoAACKAAAAoCAAiooKCAoAIAAKiAAoAAk7pV1XIqmnhPiyiKuWQdiJx0nHSCocdPqOOkFE46fUcf+IBROOn1HHT6gUTjp9Rx0+oCflgddyK5yynlhnGfLPqBVY8dPqXjp9QKJx0+pOOn1AyGPHT6l4/8AEAox46fUvHT6gUTjp9Rx0+oCVddyKsuErHa5ZB2DHjp9Rx0+oFQ46fUnHT6gZDHjp9Rx0+oGSJx0+peOn1APmba+Kdoe88T91U+lx0+p8zbWf8J2hx//AA8T91UDUOPzY8kKRujyQOsubcuz+it+4o+jDsdVrPzVvj+pRyf6YdvHT6nJ0UTjp9Rx0+oB8rbW2cHsHA3MZi6sqKeFFEfn3bk/m26I5ap+qI4y+p7WsmvOsVW39r1xbrmcJhJqs4eM/m1TE5V3stNcxlE/kxCxF0nk+drFrLj9ZMT5zE1dm1TM+Zw1Mz5qzH/NX+VXPGeTKOD3fd9qVax1unau0bcXLOc/ytiqM6bs0z+muR+tRE8LdM8Jn508jjPZGz69rbRwmCo34i9RbmdFMz86r2U5tubFi3hrNuzaiKLdqim3RTEcIppjKI+pqqbQkOyI7MREcIjhERwiI0REcIU46fUnHT6mGnGHeFqjZ2hg7u1MJbijF4ent3oojL+Zs0x87OI33KI+dTVvmImJcEYTF38Fft4jDXa7N23MVUXLc5VUz6Jjk0xumN7cSqM4mKsppnhVExwmJ3x7Y4NSduYCNmbWx2Dj82xiLlFPuO1PZ9Ut0zdmWwOpeuFvWXDzav8AZt46xTE3aI4U3qN3nrccnH8+n9Wd3CXuGoWydpX9jbQw+OszMV2K4qmI/Xo3V0TpiqnOPLk21w2Ioxli1iLVUTbvW6blExy01xEwzVFliXe4i72/6Hsr8PiPu6XLuU6fU4h73P6Jsr8PiPu6SnMnJwg5P1F1jwerWyNr4jEfPrqv4anD2KZyrv3Zt3MqadEctVWXCPS4vcsd1mx8DjcRjMbftU3b2DmzTh+3xotzciuZr7M8JrjsR2Znc3LMP129U9Y9dL8bQ2ziP5C1Vxs2OxNVdFud0WrE1UxbiY/XuT26t80vSWu63V6inKuvH3qvyqr8Ueq3bop9Tkfjp9RlOljV1NWcO7Y7qbXmqrmy8Vc85ETMWMV2Zpr/ANNN6mmmaJ93TVEzvmHDWJw17CXrli/bqtXbVU0V0VxlVTVHJMf8Q3H46fU4X719j0U/ym1bdMRVXV/K4jKPzvmzVarn0xlVRnvnOmORqmpJhxDhMXiMBiLWJw9yqzes1RXbrp30zH2xO6qJ4THCWy2D1z2dc1co2ziKotRTHm71qnjV/M08Js245e1wqo/0VRMtYXIHd1svCbX2tXaxnau28Lb/AJu1h6p/uK70VU0duujdVNNNXCOXlWYuQ9D/AAnWTvCu04vGV/wzZueeHtVRNXzfyrdnOmbtU8t65NNP5HB6fD912rtqmIuzjcRVy1VX/N8fRTapoiPW5FynT6l46WNXUtnFO0u6nZ12iqdn4q/h7n6tN+Yv2Z9EzlTdpz/Kzry/JcL7U2XjNjYy5hMZam1do9tNdM7q6Kt1VFXJMeScpbfcXHHebsajHbFnGxTHnsBVFcVZcZsVzEXKJ0xuqj0rTUkw15iZiYmJmJic4mN8THLE6WyeoGste39mVW8TX2sXg+zRdqn867bmPmXZ/wBXDs1zyzGfK1se97t8dOE1ks2s8qcXbuWJ0TVl26M/JNMtVRySGyInHT6jjp9Tm24770P3an33hfpS12bFd58f/wCNVe+8L9KWurpTkzOb3uoW3cFq9iNo4vF1TFMYLKi3Tl5y9c89b7Nu3E76p9UZzyPWU6uaw69Xacdte9OzcHn2sNhKYmq5TRO6abdWVNM1R/m3c6quSjJ5ju02fhcftyucRapu/wAth6r9qK4zpi7FyimKpp3TlFU5Z8vFsTHa08spVNpIh4TD92mrFmnK5h8RiZ/Lu4m7E/VZm1R/6sMZ3ZauYmjK1RicJVyVWr9Vce2m/wCdpn2ZeVyBx0nHSzeVs1m1m1J2jq3/AH0zGKwkzlGJopmOxnui9bmaptzPJOdVE6c3jW492zRft12rtNNy3cpmiuiqM6a6Z30zGiWsOuOrs6t7Vqs0Zzhr0eew1U74omcptzOm3V83yZTytxVdmYs+zqVrte2HeoweMuVXNn1z2fnTnOEmZ/Po5fN5/n0bo/OhsTTVFURVTMVRMRMTE5xMTGcTE8sTDTNz93Y7crx2zrmzrtedzA9nzWfGZw1f5senzdUTT6KeylUd6xLk8Tjp9R7WGnztr7WwexMFcxmLr7NujhERxruVzut245ap9W+WtWsute0NZb+d6rzWHpnOzhaJ/u6NE1/4lzTXPkpyh+zXfWSvWHalUW6p/k8LNVrDU8lcxwrvzpmufzZ/Jy0vIWbNzEXbdm3E1V3a6bdERxmaq5iI9bcRZmZe51H1P6R36sRie1TgbFURXlnFWIub/M0zyUxHG5VHHLhDYrDYaxg7dNjD26LNqimIot26YoopiNER/wD9fi2Nsu3sbZ2GwNrLKxbimqYj8+5PGuufdVZz5Mn74pr7W9mZvKxFnc+dtTZWB21hasNjbNN63Vuzj59E8ldurfRVHJMP35Tp9Rx0orVjWjVvEas4+cPXM3bNyJrw17LLzlvRVyRcp3Vx7Y3v36ra6Y3Vy5TaqmrEYGqf7zDzOc0Z767Ez+bVG+afza+Xjxc167bFjbew8RRTHav4eJxOHnL53btxM1URy/3lGdOX5XZawOkfdDGTcLA47DbTwtrFYW5Tds3qe1RXHL6JjfFUTwmmeMS/W177t9Yq9m7RjZ12v/tsdVlRnutYmfzZjRF38yr/AFdmWwmU/wDEMTFmlEynT6jjp9SKonHT6k46fUCpyz7Djp9Trppr7U5yDuGPHScdIMkTjpOOn1AyMk46fUcdPqBROOn1HHT6gUTKdPqOOn1AHL7Djp9Tqyr7e/kB3DHjp9S8dPqAE46fUvHT6gFTjp9Rx0+oFROOk46fUDITjp9Rx0+oFYx8P2rOenL2Ou3FUb50g7QzAAAFQBUAAFBFAERkgIsIsAoCAiiiAAKIAqKAioCTukJ3KCKAKgAAAAgCoAT8sBPwACgCCgAigAAAAk7lSdygIqACgIKgCgCPmbb+Kdo+88T91U+m+Ztr4p2h7zxP3VQNQ6d0eSAjdHkhXWXNuVZ/RW/cUfRh2Ouz+it+4o+jDtcnQRUB5TXbas7I1fxl6irs3blMYe1Mb4rvT2O1HuYmavY1byyc5d7eI7GC2bh/8S/duz5LVvs/bccGulGTE5uR+67BxiNYartX/wCLhbtyPdVzTaj6efsbENYtULes83cVc2BFHbiiim/VV5rhTVMzTH95PLMTu0PcT+1bTa+rCfClUc1iXMo4Zy71/wAq1/8AE+FJp71/yrX/AMRm3QrmSWt3eLai1rPipj/MtYa57Zs0xM/XD1nZ71/yrX/xPhec2nqjrztjE/zONwtF+92KaO3F3D0fNp3RlTVENUxaUlx82T7usX/Nas4WmZznD13cP5KaK5mmPZRNMQ4f/Z7rV1fH9os//dy53fbG2lsPZmJw+Ps+Zrqxc3bcdumvOibNunPOiZy+dTJVkQ964f73P6Lsr8PiPu6HL7iDvc/ouyvw2J+7oZpzWcnB7mzui/Q7W/CYT6N5wm5t7ov0O1vwmF+jebnJIcxgrm0jwfeVbivVfEzO+i9hqo52mPsl714fvG/dbGfhMN99SsZpLWdyP3W1ZaxVx+Vg7/qmmXHDkXuu/eOfel/5HScmYbFCwrk2xfL25Zpv7I2jbq4xVhMR6rdUx64fVfg2p8XY73rifuagaeUz82PI+/qtXNGsOyao5MZaj684+yXwKd0PuatfH2yvflj6TtLm22nfPlRZ3z5UcHRx53ofuzV77wv05a5NjO9D92qvfeF+nLXR0pyZnNyf3UfHmK95V/e2nP8ADX/uo+PcT7yufe2mwEfKlWawyAZVHHXebs2nGbB/mcv7zA3aLkT/ANO7MW66fJnNFX+1yK+NrFh4xWxNp2ZjPt4LExHuotVTTPsqiJjyEZpLUt7HULaFWA1kwXHKnETVha/TF6MqY52Lc+x42Jz4v14G/OGxmFvRvtX7NyP9lyJ+R1nJhuG8hrztWdk6vYq5RV2bt/LC2p5e1eziqY9NNuK6o8j2FW+fLLh3vbvzFjZdjPhVcxF2Y9NFNFET/wC9X1ucZty4S3Pbd3eBjG6zYSaozpw1NzEzHpt05UT7LlVEvEuVe6a32tq4+5+Rg4p/HvUf/R0nJlzycvsDlcmwAE3NStvYGNm7Y2hhaYyps4m7Tbj/AKc1dq3/AP1zS21lrV3i24taz4zL/Mow9z67NNP/ACtUs1PE01VW6oqoqmmqmYqpqjhNNUTnFUTyTE8Y9LbfYW0Y2vsnBY3hnfsUVV5bouR825HsuRVDUdsT3YXpuatxRM/ocVfoj0RV2Ln0q6pWrIhyKAw0AAiRvn2MkjlBUUBBQAVAEZIAAAnL7FTl9gKCgIqAAoIKAgADGP8Aj62TGAVUUAABUUEBAZCKAAAigMVhQBFQFRUAAAAAFQAEAncqTuZAIqAgKAAAigIKgE/LCpPywoIqAKAAIoAAIqKCTuVJ3KAACoIAqKAAA+Ztr4p2h7zxP3VT6b5e2vijaPvPE/dVA1Cp3R5IVjT+bHkhl4OssNy7P6K37ij6MO11Wv0Vv3FH0Ydjk2qKA4T73s/O7H0djG/X2sO4bc7d7WFmvZ+z8TEfocRXbmdEXref20RDgl0pyYnNzD3RXIi/tW3yzaw9fsprqifpQ5ua6d2GLjDaxeameGKw121/up7NyPb8zL2ti2Ks2oyVUEUYxuZMYBQAHD/e5/RdlfhsT93Q5gcP97n9F2T+GxP3dC05pLhBzZ3RfoNrfhML9G84Tc2d0X6Da34TC/RvNzkkOY1RXNoyeH7xv3Wxnu8N99S9w8P3jfutjPwmG++pWM0lrO5F7rv3jn3pf+Rx25F7rv3jn3pf+R0qylmM2xQiuTY/BtT4ux3vTE/c1P3vwbU+Lsd70xP3NQNO6fzY8j7urXx9sr35Y+k+HTuh9zVr4+2X78sfSdpc220758qLO+fKjg6OO+9D92qvfeF+lLXNsZ3ofu1V77wv0pa5utGXWzObk/uo+PMT7yufe2mwENf+6j49xPvK597abAwzVmsZKAyqPx7Q/oOLz3fy9/Pmqn7HxtYsRGE2HtS9P6mCxOXuptVRTHtqmIO8akU/mx5IdluJquUUxvmuiI9tTDLJ9nV7CzjttbOsRGfnMVZz9zTXFVU+ymJmXVzbbVfnT5Z+1wp3txPndlVcnm8THt7dqflc17+LinvYwk3Nl4HFRGfmMVVbq9FN+3PGf91umP8Ac505tzk4Hct90k/99tOP/wCPZ9V2fhcRuTe6nERb25iLUz+mwdzL0zbu26svxe1PsdKsmYbBHL7A5XJsAAa395c56z3vRhsLH/rU2Qax6/3ova0bQynPsTZte2ixbzj2VZtU5pU8a2D7q4n+AXp0427l7LVpr22a7vcFVgtWcH2oyqxE3cTMei5X8z67dNFXtaqySM3tgHNoAATSqaQUAARQFQAAAAAY8vsZJygMmKgqAAqAAAAigJHwqRuAAAEUAABBQAAURQEVABFgFAEAEVAFBUUEAABQYzulUncoKgAAgKIoCgCIoCT8sCT8sKCoKAAAAAACCgJO5Sd0oCoAKZIoAAAgA+Ztr4p2j7zxP3VT6b5m2vinaHvPE/dVA1Cp3R5IUjdHkgdWG5dr9Fb9xR9GHa6rX6K37ij6MO1ybBAHndbNkztrYeNwlMRNybfnLOf+Lant0fXNOXtap5TyxMTyxO+J0T6Y3S3Oa9d4eqteysbVtHDUf9niq87nZjhh79W+J0UXJ+dTO7POG6Z7mZeC2djbuzcbhsZaz7eHu0XacuXszxj2xnDbjA42xtHCWMXYqiq1ft03KJjRVG7y0zwn0w07ci6i66fwGucFjZqqwN2rtU1RE1VYW5VvqiI4zaq/XpjjE/Ogqi5DYlXVYvWsTaovWblF21cjtUXLdUV0VRppqjhMOxhpWMK667luzbquXK6LdFETNVddUU0UxHLVVVlEQDKuui1RVXXVFFFFM1V1VTlTTTTGc1TPJEQ/BsvauC21hacXgrvnrNU1UxV2aqfnUTlVGVURPCXFOsOseI1yxlGwNhzP8vdq/wC7xWUxFdumfnTHLFijfMzlNyrKI4OWtnYCxsvBYfB4ens2sPbpt0aZy31T6ap4zOlbI/a4g73P6Lsr8PiPu6HL7iDvc/ouyfw2J+7oKcyXB7mzui/QbW/CYX6N5wm5s7ov0G1vwmF+jebnJIcxqg5tMnh+8b91sb7vD/fUvbvEd437rY33eH++pWM4SWs7kXuu/eKfel/5HHTkXuu/eKr3pf8AkdJylmM2xIDk2r8G1Pi7He9MT9zU/c/BtT4ux3vTE/c1A0+p3Q+3q38fbL9+WPpPiRujyPtat/H2y/ftj6TrLm23nfPlCd8+UcnRx33ofu1V77wv05a5tjO9D92qvfeF+lLXN0py62Zzcn91Hx7ifeVz7202Aj4WuPdttLC7O29liLkWoxVirD266uFPnaq6Kqaap5O12ZpidOTY6IZqzWFAZUcdd5m0qcHsCcNn8/G3aLcRy+btTF2uryZxRT/ucg3btuzbruXK6bduimaq66pypppjfVMzyQ1g1z1j6R7Vqu284w1iPNYameGdGec3Jjkm5PHyZQtMXlJl5Nyh3WbJnE7VvbQqp+Zg7c0W5/69+Jp4e5tdrP3cON8Hg8RtDE2sNhrc3b16qKLdEcszp0RG+qeSOLanVvYdrV3ZdnBUTFVUfPv3I/zb1f59Xk/Vp0UxDdUsw+6+NrBsqnbeyMZgZ4VXrc+bqn9W7RPbt1eyuIz9D7I5ttMq6K7VdduumaK6KqqK6Z301UzlVTPpiYmJfe1U2jTsnb2z8VVV2aKb0UXJ5It3Ym3XM+SmqZ9j3veVqpXZvVbawlGdq7l/OUUx+jubov5R+rXwiueSrKeVxC65wxk3Q3HL7HjdRtYaNvbHt9uqP5rCU02MRTyz2Yyou8eOVdMcZ/KiXseX2OTagAwuXaLNFdy5PZot01V11TupppjOqfZEZtP9oYurH43E4qv87EX7t6fR52uasvJGeTnjvK1gp2fs3+HWq/8AuMdGVyI328NE/Ozy/wAWfmR/p7TXtuiGZfR2Ts27tjaGGwNrPtYi5TRnH6lG+u55KKImqfI25sWLeGs27NqOzbtUU26KdFNERTTHsiMnGvd1qnXsnDztLGUdnFYmjs2rdUfOsWJ48YndcucJqjkpiIcnpVN1hRBlWQgAmlkx0gAoAAAgAACgAJyhygoAKCAAoCKgCoAqQJAKIoAAIqKAAACgiooICAKigCoAAAAAAAqKAAgk7hjVMRDJRFABFARUUFQABFBjPywqVTEZeVQUEAABRFAAABAJ3KxqmIjioKCAKICoAAoCPm7Z+Kdoe88T91U+m6rtqi/brtXKYrouU1UV0zuqpqjKaZ9ExwBpnTujyQuWeXlhtJVqRqrEfFOE4f6Z+FY1I1W3xsnB/iz8LeqGbPT2v0Vv3FP0YZpERTERHCI4R5IVhpRFBHTiMPZxdm5Yv26Ltq7TNFduuO1TVTPJMf8AGU8YdwDgHWju3xmz6q8TsqmvF4bjVNj87EWY0R/i0RyTHz4jfHK4vmJprmiqJpqp301RMVR5aZymPbDc58baWr+x9sf03A4e/V+XNERcjyV05VZ+nNqKmbNY9k6w7W2HVM4HF3LNMznVa4V2ap01Wq4mjOeWqOzV6XuMP3sbYtxlfweCvz+VTN2zn7Im7D21/ut1duzM26sbh/RRe7cRzsVvyU90+xYnOrGbRqjR2rFPrpsxPrW9JzeUxHe1teumfM4LA2J/Kqqu3svZna+18ixa1s1+vRTXdu3MPFUTVXXHmcDZ9MU0RFNdUckR26/S5hwOoGrOz5iuMFGIqp4xVia672Uxy9mqez6nr7UUU0RTRTTTTTuppiKaY8lMZRCXiMoLS+Bq3qzgdWsLNmx/eXa8pv4iqIi5eqj0fq24/Vojdy5y9GDMzdocP97n9F2V+HxP3dDmB8vaexdl7apt04/CWsVFqaptxciZ7E1RGcxlMb8oIm0jURzd3RR/2+1p/wCrhfoXXtug2q3VOE/Fq+F9bZmxNmbFi7GAwtrCxemmbkW88qpoz7Mznozn62pqiYSz6oDKq8P3i/utjfd4f76l7d+THYDCbTw9eGxdmi/Zrymq3XGdNU0znGfkniQNPHI3db+8VXvO/wDbS5e6E6rR/wCJwn4s/C/fs3V3Ymyr38xgcBh8NcmmaO3bpyq7M76d7c1RLNpfbVBhofh2n8XY33rifuan7nXct0XrdduuIqprpqoqpndVTVGUxPomJBpnTuh9rVv4+2V79sfSbF9B9Vo/8RhPxZ+F3WNTtW8Let3rOy8LbuWqort100znTVTOcVRx3w3qZs9NO+UBhpx53n/u1V77wv05a6Ni+8/92qvfeF+lLXR0py62Zzes1R1ds6zYnF4Su5NmqnCVXbNyOMUXablER26f1qJiZiqN/LHF7HD626x6lXKcBtvC1YyxR821emqe3NEbvNYiY7F2Mt1Nzs1xuzfi7qPjrF+8qvvbTnW7Zw2NtVWb9u3ft1ZxVRcpiumfZMSkzzIeGw/ehq1epibleLw9XLTXh6qsv91vtUz7JdWK70tXrFM+ZjF4qrkpps+bif8AdcmmHfjO7PVrFVTVbtX8JM8li7MUR5KK+3THsh8v9k2yM/6dtDLR/wBv9vmU+31lebjfWXXfaeskTZmIwmEzzjDW6pnt5bpvV5RNeXJTERRE6XwNlbG2htzERYwNiu/V+tVHC1bjTcuT82mI9M56Ic+4Pu21awkxNdm9i5jj/wBxdqmmfLRR2aJ+p7fDYbD4S1FrD2rdi3Tuot0U0U/VTC6ojJLS8lqjqbhdWbU3KqqcRjblOVy/l82inltWYnjFOmqfnVeTg9oDEzdoABjVTTXTVTVTFVNUTTVTVETTVE8JiYnhMTG+JcK61d2lymqvFbFp7dM51V4KZyqp0/y9VXCqn/p1TExyTLmwWJmEmLtStmbT2lqvtKL9qK7F+3nTcs3qaqYuUZ/Ot3KJymadExxieMOfNi94Owdr00xdvRgMRMRE2cRPZp7X/Tu/mVxo3Tph6naGytnbVo7GNwljEx/1aIqmPJV+dHsl4nFd2GrWJqnzcYrDZxutX5mn2U3IriPIt4k5w9zO09nRT2pxuDinT/MWsvr7bxe3u8bY2zLdVGCuU7RxOWVNNqf7iidNy7uyj8mnOZfKjui2FE/0zHzGjPD/ANS+vhO7TVnC5TVZv4qY/wAe/VNPtoo7NOXsOXqc3A9yramsu0a7nZu43F36s6ot0zOWimIjhRRTHCImYiIcxao93dGza7eO2r2L2JpmKrWHjKqzZq5Kq53XLkckR8ynfxlyVg8Dg9n2/NYTD2cNR+Taopoj25RnPtfrJq9CwqDKqAAqKgicsqxiYmZUZIAKACCoAAAoAicqsc47WXoBkqKCoZgAgCgAAAiR/wAfWyY0zEwCqigAAAgKgAoACiAqACLCKCiAAqAAAAAAACKDCumJhl2YjkJ3LIJlGiEyjQoBlGgygAMo0GUABlGgygAMo0JlGiFAYVUUzl5WWUaFkAyjQZRoFBMo0GUaFATKNC5RoADKNCZRoVAMo0GUaIAGNVETC9mI5FncAZRoMo0CgmUaDKNCoBlGgyjQKCZRoMo0KAmUaDKNAoMK6ImFimmORZ3SAZRoMo0ABlGgyjRAAZRoMo0KAmUGUaAAygygATKJ5GNNFMRpZpAGUaIXKNAoJlGgyjQAGUGUaIUBMo0JlGhQEyjQuUaFAYzTTMbkpppiIZpG6AMo0LlGhFBMo0GUaAAyjQZQAGUaDKNAA4770P3an33hfpS10bF96H7tVe+8L9KWujpTl1szm5P7qeO28XGnA1/fWnPdFFMcmbgXuo+O8V7xr++tOfaflYqzWMmWUaDKNAqKmUaDKFQDKNBlGgAMo0GUaAAyjQZRoFBMo0MOxT2tzsTl9gJ2Y0LlAAmUGUaFATKNBlGhQEyjQuUaFQDKNBlGhUBMo0MYoiJlmgLlGgyjRAAZRoMo0ABlBlAoJlGhcoADKNCZRoUBOzGiGHYjtOxOX2AmUaFyjQAGULlCKBlGgyjQqAZRoTKNCgGUaEyjQqAdmJ5GNNMR62aQAACiKCKgCgoIAAAAioAsIoAKAIAAABkAKgAKgE7hJ3KCKgAqACooCKAgAJPwKk/AoKAAjJiCiAKACAoE7hJ3AAqAogCgAqACKAE7pEncoAqAiooAqACAKGSgiQJAKAAqAKIAoAAICpG6FSN0AoqAigAACKAOO+9D92qvfeF+m1ybf7V2Tgtt4X+Vxtqbtnt03OzFddHzqJzpntUTE8PK8z+znVX/AP0a/wC04j+saiYhmYcbd0/x3iveVf3tpz/T8rz2yNVdjbBv138Dh6rNyuibdUzdu3M6ZmJyyrrqjfEPQwk85WFVFRQEAFAAAAAE5fYqcvsBRFAAAAAVAFYqgKnLIAKigioAqKgKIoCKgKnL7A5QFRYAAAEAUFAQACBIBQAAABAFAAAAAARQEVFBQAQVARQAABFFBAQCdwTuWQEAAFAEAUQAAAn4GST8AAIoCKAiiAAAKIBO4J3KAgAoICgAAgKACTuZMZ3SoAgCgAqCAAoAgAkKQC5GT4N/Z2JuXaqoriqJmZiZqynLw3On+F4rTT+M+Buedb9FdVP07FVaZmL8udpzy73tjCUTET2+1F/7PSpk81/C8Xpp/GT+FYvTT+O5/XcR8Mxfz7rXg6PaNp6bJcnmP4Vi9NP46/wvF6afxl+u4j4bi/n3Twe37RtfPW9MPM/wvFaafxk/hWL00fjn1zEfDMX8+6eD2/aNp6bIyea/hWL00fjr/C8Xpp/GPruI+GYv5908HR7RtPS5JEcIeb/heK00/jMf4Xi9NP459dxHwzF/Pung6PaNr563p8jJ5j+F4vTT+Mv8Kxf+n8ZPruI+GYv5908HR7RtPTZGTzP8KxWmn8Y/hWL/ANP4x9dxHwzF/Pung6PaNp6Yyea/heK/0/jH8LxWmn8ZfruI+GYv5908HR7RtPS5GTzP8LxWmn8Zf4XitNP4x9d3/hmL+fdPB0e0bT0uQ8z/AAvF6afxnZRsvFRVTPappymOPa3LT53vzMR9NxcXm3zyScHREf8Ao2noEhUh+geFVRVBFQAAFEUAQBU5Q5QUAAQAAAVFBFABNKppAVFARQEVFABAVFAE5VTlAVAFQAFQBUVAFAAgSAVFQBkgACAqoAIACgAACKigoICoAAAAAKIAoiATuVJ3KAAAioCoACooAIBPwBPwACoAogCoKCCgIABO5U5AAAFQAVAAABUACdwTukABQQABUXMAABFQBIVI3AoAAAAKCCoAKAiRuhkkboAFQAAAFBioAAoIkMkgFVioCACooACggAIcvsVOX2AqCgIAKIAoIACghpAAAAAFBAFEBQAROVTlAFAQAFEAVABRFASFSPhAAABQQVAFRQRUUBFARRAUAFQAAABUBFAAABFQGNdXZjysoqiUncoGaZqAma5igmZmAGZmAGZmqAwqqiMmUTErPFQTMzZICZwmagJmZqAZwmagJmZqoMKqsoXtRMLO5QTMzFBjmZsgEz8pmKCZmagJmZwqAxrqyhYqiVncAZmagMc1zUBjmZsgGOZmyATOPSmbIBjMxDCmvN2JHADMzUAzTNkoMM1zUBM4M1ATNcwBjVVEQlNUTDIjhEAZmcCgxzXNQEzM1AY5rnCoBnC5wKDHtRDrprz0u1jEZAZrmKCZmYoJmZqgGZnCoBmZqgGcOvtx2snYmXEDNcwATNVBjmuagJmmbIBjmuYoMc4YxXnMuxNIGZmAGZmqAZmYAZpmqgmZmqAZw6+3852scuPsBczMUGOZmyAY5mbIBjmZqoMc1zUBJqhjTVm7GMfCCooACgiCgigACAqooIjJAEFBUAAAFEAFQAAAEAJ3BO4AUAAAQAAVAVBQSVSVBBQEAAAABQRYACdwTuAQUAAARQAAAAEncLO6QAAEVAFEAVUABGQIkMmMAKAAAAIAogKAAnIqRugAUAAAABFAFEAGMMkgFRQAAAAARQEUBDlDlAVAAFBBQAAEFAQjfKpAKCAoAAAAigKigjHlZseUAAFVioKgoIACKACQpAAgDJAAEUAAAAAAFEARUUAAEBQRQAAAFQBFQCQkAAAABRFARUAVFBJABUVAAUAAEVFBBUBZ3ISAqKAiiAoAICgigCTuVORQEFBAUEBQAARkgCsYVIBQQFABBQEFAQUATkhU5AURQAAAQFEUBFAQhUgFRUAVFABAUAAQBU5VOUEFARRAVFQFEUBFQACABQEUAEUBBQEUAVjO9U5QAAFAAAAAAQBSAgAAAAEVFAEAVUUEUAQVARUUAAAABFARUUAAEBQYyqSoKCAoiggAKAAIAAAAACgIACoqAqKgAAAKAioAoAAAAASJO4AFQAABUUBFQFABCAgFEAAUBFABAFQUBI3KnJAKgAAAoigigAioAQAAAAACgCKAIqKAnKHKCiAKIAAoAAAAIKgKIoCKgAAKIAoAIcqpygAAqKAgAKgAAoCKgCoAKiggqACgCKgKAAACLAAAAiiAqCgAACKAioBIlU5QZgoAAAChmAIACpmAMZqXMFAzAAAVAFQzMwAMwBJnKFzzADMzAVMwFEMwVFzQBUMwJ3CTPBYkFQzTMFEzXMAAFDMzAEzMwCDNIkGSGYAqGYKhmZgoZmYAmYARuhM8iJ4AoZrmCAZgAABmAAABmkSCgABmAAAAAohmCoubDPiDIAAAFEAURcwAzMwQM2MTxBkACiZrmAhmAAAoGYBymbHtcQUABUXMDIM0BUVAFEBUM0pnMFAAVFBBUBVQBBUBRFBUAEVFAAARQEUAAQFEUBFASQAAUBFQBUUEUAQAAAAUBBUAFMwQVAAAJ3KAIogAoCCgIKgAAE7gUEBQQAFRUAFAQUASAAUAEFBFAAAEBQQjcqAoACCggoCCoAogKgACoAAAAAAAKgKnKAAAAKCAoCCgiooCKgAKCKAIACioAAAipICooIqAKZiAogCgAhDJiAAAAAKAioAqCgigAACAAKigKAAgCKigAgKIoCCgigAigIACggKgoIAAqKAioAACgAIACnIgAACoAoACACooCKgCoAKAAioACgCABAAqKAIAKIAKIAKAJyKQACAoigIqAAAoiggAKIAqCggAAAAAKgAAAoIAqAAACooCLKAKgCoACooAICgAIAAAKAAAAioCggKigIAAAAqAAAKIAyRFAQAFyRQBUBRAAAAVAAARQARQEUQFQAFABFQAAAAFAARUAFAAAEVAAAAAFRQUQBBQAABAAAAABUABRAAAAAFQBUAAAAFAAAAARQEAAAAVAFABAAAAAAVFQAAAFBBUAVAAAAVAVAAVFBAABUAFAQAFQAUABFQAABUAVBQEVAUQBUAFRUAUAQAAAAUABQQAEABQARQABAVFAAAVBAFQBUFBBQAABFABQGIAAoCKKCAAAoIAAigIqKArFQBFAAAVAEkUBFRQAARUUBFARQBBUBRFBBUBQAAAAABAFQUEFARRAXIAFRQGIoCCoAqKAAAioCooAigCKgCooAAIoAAAgKCKgCiKCoAIKgKIAKiggACkAAACKAAAAgAqAoACKAigAIoAAAAICgigAACAoICggqAoACKAAACACooAAAKDFRAZIICgAKgAioCgAgoAioCqgAigAigqCggIAqAKgAAoAqAAgKCAAoAAAAAigAACoAigIoAAAAAqAAACKAAAAAAAIKAigAioAAAoAAAgqAoigCAKACCoAAAKAKAIjJARQAFAEVAAAAAQVAUAAABFARQBFQAAAVAFQUEABRFAAAEAFRQVAAABBUAVFAAAAARQEVFABAFQBUUABABUAVFAEUAEAVAFQAURQAARRQQEBQABAFRQBFQAFAEUEVAFAARUAAAAAVGQIAAAACAoAAIAqAKCAAoAACKgAAKIAogCmQoMRUAVAFEAVAAAAAAVAFBAZDFQBFBUVAAAEUBBQAQBUVAUEBUAFQABUABQQAFCSAAAQABkiggAKioAKAiKAiooAAAAIqKAACAoAjIERUBQQFRkxAVFAABAUAOUAAkAFBAQFAAAAABAAUABFARUUAAAABFQFAARUBQAAAAAAARQBFRkCCoAKgCKAiosAAoIKAgAIAAAAqKCAAoAAKCKiggAAqAiooAAIoAiooKioAqEgACgKIgICgAIoAioCooCCoD/2Q=="}};

const fabricas = {};
const cache = {};
async function __cargar(id) {
  if (cache[id]) return cache[id];
  const __exports = {};
  cache[id] = __exports;
  await fabricas[id](__cargar, __exports);
  return __exports;
}
fabricas["app.js"] = async function (__cargar, __exports) {
  const crearManejador = (await __cargar("http.js"))["crearManejador"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const usuarioDeSesion = (await __cargar("auth.js"))["usuarioDeSesion"];
  const paginaError = (await __cargar("vistas/layout.js"))["paginaError"];
  await __cargar("paginas/sesion.js");
  await __cargar("paginas/mis-horas.js");
  await __cargar("paginas/mi-calendario.js");
  await __cargar("paginas/proyectos.js");
  await __cargar("paginas/proyecto.js");
  await __cargar("paginas/equipo.js");
  await __cargar("paginas/squads.js");
  await __cargar("paginas/alertas.js");
  await __cargar("paginas/config.js");
  await __cargar("paginas/ayuda.js");
  await __cargar("paginas/preferencias.js");
  await __cargar("paginas/avance.js");
  await __cargar("paginas/tutorial.js");
// La aplicación (pantallas y opciones), sin servidor: la usan src/server.ts (en local) y
// src/vercel.ts (en Vercel).





















const DIR_PUBLICO = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

function opcionesApp(acceso                        )              {
  return {
    dirPublico: DIR_PUBLICO,
    usuarioDeSesion,
    paginaError: (ctx, status, mensaje) => htmlResp(paginaError(ctx, status, mensaje), status),
    acceso,
  };
}

const crearApp = (acceso                        ) => crearManejador(opcionesApp(acceso));

  Object.defineProperty(__exports, "DIR_PUBLICO", { enumerable: true, get: () => DIR_PUBLICO });
  Object.defineProperty(__exports, "opcionesApp", { enumerable: true, get: () => opcionesApp });
  Object.defineProperty(__exports, "crearApp", { enumerable: true, get: () => crearApp });
};
fabricas["auth.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const prohibido = (await __cargar("http.js"))["prohibido"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
// Sesiones y permisos. Toda comprobación se hace en el servidor.
//
// Tipos de usuario (rol interno → etiqueta):
// - normal → «Equipo»: imputa sus horas y registra sus vacaciones y ausencias.
// - lead → «Lead»: además ve las horas de su squad y sus proyectos (con los registros por persona),
//   y pone el % de avance de los proyectos de los que es responsable de avance (o, si el proyecto
//   no tiene responsable, de los de su squad). Un Lead de un squad cross ve todos los proyectos.
// - manager → «Manager»: proyectos, squads, avance y desvío.
// - Admin (marca aparte, solo Managers): personas y sus accesos, catálogos, jornadas, calendarios y
//   configuración.






function crearSesion(personaId        )         {
  const token = randomBytes(24).toString('hex');
  run("DELETE FROM sesiones WHERE creado <= datetime('now', '-30 days')"); // caducadas (como la cookie)
  run('INSERT INTO sesiones (token, persona_id) VALUES (?, ?)', token, personaId);
  return token;
}

function cerrarSesion(token                    )       {
  if (token) run('DELETE FROM sesiones WHERE token = ?', token);
}

function usuarioDeSesion(token                    )                 {
  if (!token) return null;
  return (
    get         (
      `SELECT p.id, p.nombre, p.usuario, p.rol, p.admin
       FROM sesiones s JOIN personas p ON p.id = s.persona_id
       WHERE s.token = ? AND s.creado > datetime('now', '-30 days') AND (p.baja IS NULL OR p.baja >= ?)`,
      token,
      hoyMadrid(),
    ) ?? null
  );
}

// gestion: crear y gestionar proyectos (presupuestos en MD, ajustes, avance, desvío, asignaciones) y
// squads: el Manager. admin: personas y sus accesos, catálogos, jornadas, calendarios y
// configuración: solo los Managers marcados como Admin.
                                          

function puede(u                , p         )          {
  if (u?.rol !== 'manager') return false;
  return p === 'admin' ? !!u.admin : true;
}

const esAdmin = (u                ) => puede(u, 'admin');

function exigir(u                , p         )                       {
  if (!puede(u, p)) throw prohibido();
}

const esManager = (u                ) => u?.rol === 'manager';
const esLead = (u                ) => u?.rol === 'lead';

// Lead o Manager: ven horas de equipo y proyectos, con los registros por persona.
function veEquipo(u                )          {
  return esManager(u) || esLead(u);
}

// La cartera y las fichas de proyecto: Leads y Managers. El Equipo no.
function exigirVerProyectos(u                )                       {
  if (!veEquipo(u)) throw prohibido('Los proyectos los consultan los Leads y los Managers');
}

                                                                            

// Squads a los que pertenece una persona en una fecha (por defecto, hoy).
function squadsDe(personaId        , fecha = hoyMadrid())                 {
  return all              (
    `SELECT s.id, s.nombre, s.es_cross FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id
     WHERE ps.persona_id = ? AND ps.desde <= ? AND (ps.hasta IS NULL OR ps.hasta >= ?) AND s.activo = 1 ORDER BY s.nombre`,
    personaId,
    fecha,
    fecha,
  );
}

// Lead cross: Lead que pertenece a un squad cross; su ámbito son todos los squads y proyectos.
function esLeadCross(u                )          {
  return !!u && esLead(u) && squadsDe(u.id).some((s) => s.es_cross === 1);
}

// "Mis proyectos": asignados, los de sus squads vigentes y el trabajo transversal.
function proyectosPropios(u         )              {
  const hoy = hoyMadrid();
  const filas = all                (
    `SELECT proyecto_id AS id FROM asignaciones WHERE persona_id = ?1
     UNION SELECT id FROM proyectos WHERE transversal = 1 OR responsable_avance_id = ?1
     UNION SELECT pq.proyecto_id FROM proyecto_squads pq JOIN persona_squads ps ON ps.squad_id = pq.squad_id
       JOIN squads s ON s.id = ps.squad_id
       WHERE ps.persona_id = ?1 AND s.activo = 1 AND ps.desde <= ?2 AND (ps.hasta IS NULL OR ps.hasta >= ?2)`,
    u.id,
    hoy,
  );
  return new Set(filas.map((f) => f.id));
}

// Proyectos autorizados: el Manager y el Lead cross ven todos; el resto, "sus proyectos".
function proyectosVisibles(u         )                        {
  if (esManager(u) || esLeadCross(u)) return 'todos';
  return proyectosPropios(u);
}

function veProyecto(u         , proyectoId        )          {
  const v = proyectosVisibles(u);
  return v === 'todos' || v.has(proyectoId);
}

// gestion = acciones de gestión del proyecto, que solo hace el Manager.
function exigirProyecto(u         , proyectoId        , gestion = false)       {
  exigirVerProyectos(u);
  if (!veProyecto(u, proyectoId)) throw prohibido('No tienes acceso a este proyecto');
  if (gestion) exigir(u, 'gestion');
}

// ¿Puede actualizar el % de avance de este proyecto? El Manager, en cualquiera. El Lead, en los que
// piden avance semanal: si el proyecto tiene responsable de avance, solo ese Lead; si no, los Leads
// de sus squads o asignados (también el cross, aunque vea todo, solo en los suyos).
function puedeAvance(u         , proyectoId        )          {
  if (esManager(u)) return true;
  if (!esLead(u)) return false;
  const p = get                                                                  ('SELECT avance_semanal, responsable_avance_id FROM proyectos WHERE id = ?', proyectoId);
  if (!p?.avance_semanal) return false;
  if (p.responsable_avance_id !== null) return p.responsable_avance_id === u.id;
  return proyectosPropios(u).has(proyectoId) && veProyecto(u, proyectoId);
}

// Personas cuyas horas y cumplimiento puede revisar: el Manager, todas; el Lead, los miembros
// de sus squads (el Lead cross, todas); el Normal, nadie.
function equipoVisible(u         )           {
  if (esManager(u) || esLeadCross(u)) return all                ('SELECT id FROM personas ORDER BY nombre').map((p) => p.id);
  if (!esLead(u)) return [];
  const hoy = hoyMadrid();
  return all                (
    `SELECT DISTINCT otro.persona_id AS id FROM persona_squads mio JOIN persona_squads otro ON otro.squad_id = mio.squad_id
     WHERE mio.persona_id = ?1 AND mio.desde <= ?2 AND (mio.hasta IS NULL OR mio.hasta >= ?2)
       AND otro.desde <= ?2 AND (otro.hasta IS NULL OR otro.hasta >= ?2) AND otro.persona_id <> ?1`,
    u.id,
    hoy,
  ).map((p) => p.id);
}

// Leads de los squads de una persona (a quién avisar de una corrección de horas).
function leadsDe(personaId        )                                   {
  const hoy = hoyMadrid();
  return all                                (
    `SELECT DISTINCT p.id, p.nombre FROM persona_squads mio JOIN persona_squads otro ON otro.squad_id = mio.squad_id
     JOIN personas p ON p.id = otro.persona_id
     WHERE mio.persona_id = ?1 AND p.rol = 'lead' AND p.id <> ?1
       AND mio.desde <= ?2 AND (mio.hasta IS NULL OR mio.hasta >= ?2) AND otro.desde <= ?2 AND (otro.hasta IS NULL OR otro.hasta >= ?2)
     ORDER BY p.nombre`,
    personaId,
    hoy,
  );
}

const NOMBRE_ROL                                 = {
  manager: 'Manager',
  lead: 'Lead',
  normal: 'Equipo',
};

  Object.defineProperty(__exports, "crearSesion", { enumerable: true, get: () => crearSesion });
  Object.defineProperty(__exports, "cerrarSesion", { enumerable: true, get: () => cerrarSesion });
  Object.defineProperty(__exports, "usuarioDeSesion", { enumerable: true, get: () => usuarioDeSesion });
  Object.defineProperty(__exports, "puede", { enumerable: true, get: () => puede });
  Object.defineProperty(__exports, "esAdmin", { enumerable: true, get: () => esAdmin });
  Object.defineProperty(__exports, "exigir", { enumerable: true, get: () => exigir });
  Object.defineProperty(__exports, "esManager", { enumerable: true, get: () => esManager });
  Object.defineProperty(__exports, "esLead", { enumerable: true, get: () => esLead });
  Object.defineProperty(__exports, "veEquipo", { enumerable: true, get: () => veEquipo });
  Object.defineProperty(__exports, "exigirVerProyectos", { enumerable: true, get: () => exigirVerProyectos });
  Object.defineProperty(__exports, "squadsDe", { enumerable: true, get: () => squadsDe });
  Object.defineProperty(__exports, "esLeadCross", { enumerable: true, get: () => esLeadCross });
  Object.defineProperty(__exports, "proyectosPropios", { enumerable: true, get: () => proyectosPropios });
  Object.defineProperty(__exports, "proyectosVisibles", { enumerable: true, get: () => proyectosVisibles });
  Object.defineProperty(__exports, "veProyecto", { enumerable: true, get: () => veProyecto });
  Object.defineProperty(__exports, "exigirProyecto", { enumerable: true, get: () => exigirProyecto });
  Object.defineProperty(__exports, "puedeAvance", { enumerable: true, get: () => puedeAvance });
  Object.defineProperty(__exports, "equipoVisible", { enumerable: true, get: () => equipoVisible });
  Object.defineProperty(__exports, "leadsDe", { enumerable: true, get: () => leadsDe });
  Object.defineProperty(__exports, "NOMBRE_ROL", { enumerable: true, get: () => NOMBRE_ROL });
};
fabricas["comprobar-db.js"] = async function (__cargar, __exports) {
  const ClienteLibsql = (await __cargar("libsql.js"))["ClienteLibsql"];
  const filas = (await __cargar("libsql.js"))["filas"];
  const tokenBaseRemota = (await __cargar("turso-env.js"))["tokenBaseRemota"];
  const urlBaseRemota = (await __cargar("turso-env.js"))["urlBaseRemota"];
// Comprueba la base de datos publicada (Turso): que se puede conectar y que hace lo que necesita la
// réplica de src/db.ts (transacciones de un solo viaje, claves ajenas, números exactos).
//   npm run comprobar-db        (lee TEMPO_DB_URL y TEMPO_DB_TOKEN de .env)




const url = urlBaseRemota();
if (!url) {
  console.error('Falta TEMPO_DB_URL (y TEMPO_DB_TOKEN) en .env: copia .env.ejemplo como .env y rellénalo.');
  process.exit(1);
}
const c = new ClienteLibsql(url, tokenBaseRemota());
let mal = 0;
async function paso(nombre        , fn                       ) {
  try {
    console.log(`✓ ${nombre}: ${await fn()}`);
  } catch (e) {
    mal++;
    console.log(`✗ ${nombre}: ${(e         ).message}`);
  }
}

await paso('Conexión', async () => {
  const [r] = await c.ejecutar([{ sql: 'SELECT sqlite_version() AS v' }]);
  return `${c.url} (SQLite ${filas(r)[0].v})`;
});
await paso('Transacción que se deshace si un paso falla', async () => {
  const r = await c.lote(
    [
      { sentencia: { sql: 'BEGIN IMMEDIATE' } },
      { condicion: { type: 'ok', step: 0 }, sentencia: { sql: 'SELECT CASE WHEN 1 = 2 THEN 1 ELSE abs(-9223372036854775808) END' } },
      { condicion: { type: 'ok', step: 1 }, sentencia: { sql: 'COMMIT' } },
      { condicion: { type: 'not', cond: { type: 'ok', step: 2 } }, sentencia: { sql: 'ROLLBACK' } },
    ],
    [{ sql: 'PRAGMA foreign_keys = ON' }],
  );
  if (!r.errores[1] || !/overflow/i.test(r.errores[1].message)) throw new Error(`el paso de control no ha fallado como se esperaba (${JSON.stringify(r.errores)})`);
  if (r.resultados[2] || !r.resultados[3]) throw new Error('no se ha deshecho la transacción');
  return 'correcto';
});
await paso('Números exactos', async () => {
  const [r] = await c.ejecutar([{ sql: 'SELECT json_array(1, 2.5, 3.0) AS j, typeof(?) AS t', args: [2] }]);
  const f = filas(r)[0];
  if (f.j !== '[1,2.5,3.0]' || f.t !== 'real') throw new Error(`${f.j} ${f.t}`);
  return 'correcto';
});
await paso('Datos', async () => {
  const [t] = await c.ejecutar([{ sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('_replica', 'personas', 'proyectos', 'imputaciones')" }]);
  const hay = new Set(filas(t).map((x) => String(x.name)));
  if (!hay.has('personas')) return 'base vacía (Tempo crea las tablas la primera vez que se abre, o con npm run subir-db)';
  const cuenta = async (tabla        ) => (hay.has(tabla) ? Number(filas((await c.ejecutar([{ sql: `SELECT count(*) AS n FROM ${tabla}` }]))[0])[0].n) : 0);
  const version = hay.has('_replica') ? Number(filas((await c.ejecutar([{ sql: 'SELECT version FROM _replica' }]))[0])[0].version) : 0;
  return `${await cuenta('personas')} personas, ${await cuenta('proyectos')} proyectos, ${await cuenta('imputaciones')} imputaciones (versión ${version})`;
});
console.log(mal ? `\n${mal} comprobación(es) fallida(s).` : '\nTodo correcto: Tempo puede usar esta base de datos.');
process.exit(mal ? 1 : 0);


};
fabricas["crear-admin.js"] = async function (__cargar, __exports) {
  const auditar = (await __cargar("db.js"))["auditar"];
  const enUnidad = (await __cargar("db.js"))["enUnidad"];
  const get = (await __cargar("db.js"))["get"];
  const modoReplica = (await __cargar("db.js"))["modoReplica"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const generarEnlace = (await __cargar("servicios/acceso.js"))["generarEnlace"];
  const usuarioPropuesto = (await __cargar("servicios/acceso.js"))["usuarioPropuesto"];
  const usuarioValido = (await __cargar("servicios/acceso.js"))["usuarioValido"];
// Primer Admin de una instalación nueva (la versión real empieza vacía y sin modo demo):
//   npm run crear-admin -- "Nombre Apellido" [usuario]
// Crea a la persona como Manager y Admin y muestra un enlace de un solo uso para que ponga su
// contraseña. Si el usuario ya existe, solo genera un enlace nuevo (sirve para recuperar el acceso).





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
  const existente = get                                            ('SELECT id, rol, admin FROM personas WHERE usuario = ?', usuario);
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


};
fabricas["csv.js"] = async function (__cargar, __exports) {

// CSV para Excel en español: separador ";", coma decimal y BOM UTF-8.

                                                       

const NUM = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 4, useGrouping: false });

function celda(v       )         {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? (Number.isFinite(v) ? NUM.format(v) : '') : v;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// meta: líneas de cabecera con los filtros, la unidad y la fecha de corte.
function aCsv(filas           , meta                    = [])         {
  const lineas = [...meta.map(([k, v]) => [k, v]), ...(meta.length ? [[]] : []), ...filas];
  return '﻿' + lineas.map((f) => f.map(celda).join(';')).join('\r\n') + '\r\n';
}

  Object.defineProperty(__exports, "aCsv", { enumerable: true, get: () => aCsv });
};
fabricas["db.js"] = async function (__cargar, __exports) {
  const ClienteLibsql = (await __cargar("libsql.js"))["ClienteLibsql"];
  const ErrorLibsql = (await __cargar("libsql.js"))["ErrorLibsql"];
  const filas = (await __cargar("libsql.js"))["filas"];
  const tokenBaseRemota = (await __cargar("turso-env.js"))["tokenBaseRemota"];
  const urlBaseRemota = (await __cargar("turso-env.js"))["urlBaseRemota"];
// Base de datos. Dos modos con el mismo código de consultas (síncrono, node:sqlite):
//
// - Local (por defecto): un fichero SQLite (TEMPO_DB, o data/tempo.db).
// - Réplica (con TEMPO_DB_URL o TEMPO_TURSO_URL, p. ej. en Grok Build, que no tiene disco): la base de verdad es remota
//   (libSQL/Turso) y cada instancia trabaja sobre una copia en memoria. Cada petición es una
//   «unidad»: antes se comprueba que la copia está al día (una consulta pequeña a la versión) y, si
//   ha escrito algo, sus cambios se mandan al final en una sola transacción remota que solo se
//   aplica si nadie ha escrito entretanto. Si alguien lo ha hecho, se recarga la copia y la
//   petición se repite. Así todas las lecturas son locales y las consultas no cambian.










const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUTA_DB = process.env.TEMPO_DB ?? join(raiz, 'data', 'tempo.db');
const URL_REMOTA = urlBaseRemota();
const modoReplica = () => Boolean(URL_REMOTA);
// En el hosting no hay disco. Sin Turso se arranca igual, con una base en memoria, para que la
// dirección de Tempo responda con la pantalla de entrada. Los datos de verdad solo viven en Turso.
const publicado = Boolean(process.env.CURSOR_APP_ID) || Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production';
if (publicado && !URL_REMOTA) console.error('Falta TEMPO_TURSO_URL (y TEMPO_TURSO_TOKEN) o TEMPO_DB_URL (y TEMPO_DB_TOKEN): la base publicada está en Turso.');

                                  

const esquemaSql = () => {
  const embebido = (globalThis                                ).__TEMPO_ESQUEMA;
  if (embebido) return embebido;
  return readFileSync(join(raiz, 'src', 'schema.sql'), 'utf8');
};

function abrir(ruta = RUTA_DB)               {
  if (ruta !== ':memory:') mkdirSync(dirname(ruta), { recursive: true });
  const nueva = new DatabaseSync(ruta);
  if (ruta !== ':memory:') nueva.exec('PRAGMA journal_mode = WAL');
  const esquema = esquemaSql();
  nueva.exec(esquema);
  migrar(nueva, esquema);
  return nueva;
}

// Cambios de esquema que CREATE TABLE IF NOT EXISTS no aplica a una base existente. SQLite no
// permite cambiar un CHECK: la tabla se rehace con la definición actual y se copian los datos.
// marcador: texto que solo tiene la definición nueva. Ej.: ['ausencias', "'justificada'"].
const REHACER                                      = [];

// Columnas nuevas que se pueden añadir sin rehacer la tabla: [tabla, columna, definición].
const AÑADIR                                                         = [];

function migrar(d              , esquema        )       {
  for (const [tabla, marcador] of REHACER) {
    const actual = (d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tabla)                               )?.sql ?? '';
    if (actual.includes(marcador)) continue;
    const crear = esquema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${tabla} \\([\\s\\S]*?\\n\\);`)) [0].replace(`IF NOT EXISTS ${tabla}`, `${tabla}_nueva`);
    // Solo se copian las columnas que existen en las dos versiones de la tabla.
    const nombresDe = (t        ) => (d.prepare(`PRAGMA table_info(${t})`).all()                      ).map((c) => c.name);
    const viejas = nombresDe(tabla);
    d.exec('PRAGMA foreign_keys = OFF');
    d.exec('SAVEPOINT migrar');
    try {
      d.exec(crear);
      const columnas = nombresDe(`${tabla}_nueva`).filter((c) => viejas.includes(c)).map((c) => `"${c}"`).join(', ');
      d.exec(`INSERT INTO ${tabla}_nueva (${columnas}) SELECT ${columnas} FROM ${tabla}`);
      d.exec(`DROP TABLE ${tabla}`);
      d.exec(`ALTER TABLE ${tabla}_nueva RENAME TO ${tabla}`);
      d.exec('RELEASE migrar');
    } catch (e) {
      d.exec('ROLLBACK TO migrar');
      d.exec('RELEASE migrar');
      throw e;
    } finally {
      d.exec('PRAGMA foreign_keys = ON');
    }
  }
  for (const [tabla, columna, definicion] of AÑADIR) {
    const columnas = (d.prepare(`PRAGMA table_info(${tabla})`).all()                      ).map((c) => c.name);
    if (!columnas.includes(columna)) d.exec(`ALTER TABLE ${tabla} ADD COLUMN ${columna} ${definicion}`);
  }
}

// En modo réplica empieza con el esquema vacío (para que existan las tablas) hasta la primera carga.
let db               = URL_REMOTA || publicado ? abrir(':memory:') : abrir();

// Solo para tests: sustituye la conexión por otra (p. ej. en memoria).
function usarDb(otra              )       {
  db = otra;
}

function all   (sql        , ...params         )      {
  return db.prepare(sql).all(...params)       ;
}

function get   (sql        , ...params         )                {
  return db.prepare(sql).get(...params)                 ;
}

function run(sql        , ...params         )         {
  return Number(db.prepare(sql).run(...params).lastInsertRowid);
}

// Transacción anidable (SAVEPOINT): vale dentro de otra tx y dentro de una unidad en modo réplica.
let nivelTx = 0;
function tx   (fn         )    {
  const nombre = `tx${++nivelTx}`;
  const marca = captura?.length;
  db.exec(`SAVEPOINT ${nombre}`);
  try {
    const r = fn();
    db.exec(`RELEASE ${nombre}`);
    return r;
  } catch (e) {
    db.exec(`ROLLBACK TO ${nombre}`);
    db.exec(`RELEASE ${nombre}`);
    if (captura && marca !== undefined) captura.length = marca; // lo deshecho no se manda
    throw e;
  } finally {
    nivelTx--;
  }
}

function config(clave        )                     {
  return get                   ('SELECT valor FROM config WHERE clave = ?', clave)?.valor;
}

function auditar(a   
                         
                  
                           
                             
                 
                  
                    
                  
 )       {
  run(
    `INSERT INTO auditoria (autor_id, entidad, entidad_id, proyecto_id, accion, antes, despues, motivo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    a.autorId,
    a.entidad,
    a.entidadId,
    a.proyectoId ?? null,
    a.accion,
    a.antes === undefined ? null : JSON.stringify(a.antes),
    a.despues === undefined ? null : JSON.stringify(a.despues),
    a.motivo ?? '',
  );
}

// ── Unidades (una por petición) ──────────────────────────────────────────────────────────────
// En modo local solo ejecutan la función. En modo réplica: copia al día → función → cambios a la
// base remota en una transacción. Las escrituras hechas fuera de una tx() fallida se guardan
// aunque la función lance un error, igual que en modo local.

class ErrorBaseDatos extends Error {}

// Avisos para vaciar lo que se guarde en memoria a partir de los datos (p. ej. cachés): en modo
// réplica, cuando se recarga la copia o se deshace una unidad.
const oyentes                 = [];
const alCambiarDatos = (fn            ) => void oyentes.push(fn);
const avisar = () => oyentes.forEach((fn) => fn());

function enUnidad   (fn                      )             {
  if (!URL_REMOTA) return Promise.resolve().then(fn);
  // Una unidad cada vez por instancia: todas comparten la copia en memoria.
  const r = cola.then(() => unidadReplica(fn));
  cola = r.catch(() => undefined);
  return r;
}

let cola                   = Promise.resolve();
let captura                     = null;
let versionLocal = -1; // -1: hay que (re)cargar la copia
const remoto = URL_REMOTA ? new ClienteLibsql(URL_REMOTA, tokenBaseRemota()) : null;

const comoErrorBaseDatos = (e         , que        ) => (e instanceof ErrorLibsql ? new ErrorBaseDatos(`${que}: ${e.message}`) : e);

async function unidadReplica   (fn                      )             {
  for (let intento = 1; ; intento++) {
    try {
      await sincronizar();
    } catch (e) {
      versionLocal = -1;
      throw comoErrorBaseDatos(e, 'No se puede leer la base de datos');
    }
    captura = [];
    db.exec('SAVEPOINT unidad');
    let resultado               ;
    let error         ;
    let fallo = false;
    try {
      resultado = await fn();
    } catch (e) {
      error = e;
      fallo = true;
    }
    const cambios = captura;
    captura = null;
    if (cambios.length === 0) {
      db.exec('RELEASE unidad');
      if (fallo) throw error;
      return resultado     ;
    }
    let confirmado         ;
    try {
      confirmado = await confirmar(cambios, true);
    } catch (e) {
      deshacer();
      throw comoErrorBaseDatos(e, 'No se ha podido guardar');
    }
    if (confirmado) {
      db.exec('RELEASE unidad');
      versionLocal++;
      if (fallo) throw error;
      return resultado     ;
    }
    deshacer(); // otra instancia ha escrito entretanto: se recarga y se repite
    if (intento >= 4) throw new ErrorBaseDatos('No se ha podido guardar: hay demasiados cambios a la vez. Vuelve a intentarlo.');
  }
}

function deshacer() {
  db.exec('ROLLBACK TO unidad');
  db.exec('RELEASE unidad');
  versionLocal = -1;
  avisar();
}

// Truco para que un paso del lote falle si la versión no es la esperada: abs() del menor entero
// desborda. Si falla, los pasos siguientes no se ejecutan y la transacción se deshace.
const COMPROBAR_VERSION = 'SELECT CASE WHEN (SELECT version FROM _replica WHERE id = 1) = ? THEN 1 ELSE abs(-9223372036854775808) END';

// Manda los cambios en una transacción. false si la versión remota ya no es la de la copia.
async function confirmar(cambios             , clavesAjenas         )                   {
  const pasos         = [
    { sentencia: { sql: 'BEGIN IMMEDIATE' } },
    { sentencia: { sql: COMPROBAR_VERSION, args: [BigInt(versionLocal)] } },
    ...cambios.map((s) => ({ sentencia: s })),
    { sentencia: { sql: 'UPDATE _replica SET version = version + 1 WHERE id = 1' } },
    { sentencia: { sql: 'COMMIT' } },
  ];
  pasos.forEach((p, i) => i > 0 && (p.condicion = { type: 'ok', step: i - 1 }));
  const commit = pasos.length - 1;
  pasos.push({ condicion: { type: 'not', cond: { type: 'ok', step: commit } }, sentencia: { sql: 'ROLLBACK' } });
  const r = await remoto .lote(pasos, [{ sql: `PRAGMA foreign_keys = ${clavesAjenas ? 'ON' : 'OFF'}` }]);
  if (r.resultados[commit]) return true;
  if (r.errores[0] && /locked|busy/i.test(r.errores[0].message)) return false; // otra escritura en curso
  if (r.errores[1] && /overflow/i.test(r.errores[1].message)) return false; // conflicto de versión
  const i = r.errores.findIndex((e) => e);
  const donde = i >= 2 && i < commit ? ` (en: ${cambios[i - 2].sql.slice(0, 120)})` : '';
  throw new ErrorLibsql(`${r.errores[i]?.message ?? 'la transacción no se ha completado'}${donde}`);
}

async function sincronizar()                {
  if (versionLocal >= 0) {
    const [r] = await remoto .ejecutar([{ sql: 'SELECT version FROM _replica WHERE id = 1' }]);
    if (Number(filas(r)[0]?.version) === versionLocal) return;
  }
  for (let intento = 1; ; intento++) {
    if (await cargar()) break;
    if (intento >= 4) throw new ErrorBaseDatos('No se ha podido cargar la base de datos: cambia continuamente.');
  }
  // Tras cada carga (p. ej. después de subir una copia antigua): esquema y migraciones al día.
  await revisarEsquema();
}

// Copia completa de la base remota a una base nueva en memoria. Devuelve false si ha cambiado
// mientras se leía (se vuelve a intentar).
async function cargar()                   {
  const [, , rv, rm] = await remoto .ejecutar([
    { sql: 'CREATE TABLE IF NOT EXISTS _replica (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)' },
    { sql: 'INSERT OR IGNORE INTO _replica (id, version) VALUES (1, 0)' },
    { sql: 'SELECT version FROM _replica WHERE id = 1' },
    { sql: "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND tbl_name <> '_replica' ORDER BY rowid" },
  ]);
  const version = Number(filas(rv)[0].version);
  const objetos = filas(rm)                                                 ;

  const nueva = new DatabaseSync(':memory:');
  nueva.exec('PRAGMA foreign_keys = OFF');
  const tablas = objetos.filter((o) => o.type === 'table');
  for (const t of tablas) nueva.exec(t.sql);
  // Columnas de cada tabla, con el rowid explícito salvo si ya es la clave entera: así coincide con
  // la base remota y los siguientes INSERT reciben los mismos id en las dos.
  const sinRowid = (t                 ) => /WITHOUT\s+ROWID\s*;?\s*$/i.test(t.sql);
  const columnas = tablas.map((t) => {
    const info = nueva.prepare(`PRAGMA table_info("${t.name}")`).all()                                                ;
    const pks = info.filter((c) => c.pk > 0);
    const conRowid = !(pks.length === 1 && pks[0].type.toUpperCase() === 'INTEGER') && !sinRowid(t);
    return [...(conRowid ? ['rowid'] : []), ...info.map((c) => c.name)];
  });
  const conSecuencia = Boolean(nueva.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get());
  const q = (c        ) => (c === 'rowid' ? 'rowid' : `"${c.replace(/"/g, '""')}"`);
  const volcados              = tablas.map((t, i) => ({
    sql: `SELECT json_group_array(json_array(${columnas[i].map(q).join(', ')})) AS j FROM (SELECT ${columnas[i].map(q).join(', ')} FROM "${t.name}"${sinRowid(t) ? '' : ' ORDER BY rowid'})`,
  }));
  if (conSecuencia) volcados.push({ sql: 'SELECT json_group_array(json_array(name, seq)) AS j FROM sqlite_sequence' });

  const res = await remoto .ejecutar([{ sql: 'BEGIN' }, { sql: 'SELECT version FROM _replica WHERE id = 1' }, ...volcados, { sql: 'COMMIT' }]);
  if (Number(filas(res[1])[0].version) !== version) return false;

  // Los enteros llegan como números JSON: se leen como bigint para que se guarden como INTEGER (y
  // no como REAL), igual que en la base remota.
  const leer = (j        ) =>
    JSON.parse(j, (_k        , v         , ctx                      ) => (typeof v === 'number' && ctx?.source && /^-?\d+$/.test(ctx.source) ? BigInt(ctx.source) : v))                     ;
  nueva.exec('BEGIN');
  tablas.forEach((t, i) => {
    const cols = columnas[i];
    const ins = nueva.prepare(`INSERT INTO "${t.name}" (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
    for (const fila of leer(String(filas(res[2 + i])[0].j))) ins.run(...fila);
  });
  if (conSecuencia) {
    nueva.exec('DELETE FROM sqlite_sequence');
    const ins = nueva.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)');
    for (const fila of leer(String(filas(res[2 + tablas.length])[0].j))) ins.run(...fila);
  }
  nueva.exec('COMMIT');
  for (const o of objetos) if (o.type !== 'table') nueva.exec(o.sql);
  nueva.exec('PRAGMA foreign_keys = ON');

  db = vigilar(nueva);
  versionLocal = version;
  avisar();
  return true;
}

// Tras cada carga: aplica schema.sql y las migraciones sobre la copia y, si cambian algo
// (base nueva o esquema nuevo), manda esos cambios a la base remota.
async function revisarEsquema()                {
  for (let intento = 1; ; intento++) {
    const foto = () => JSON.stringify(db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all()) + (db.prepare('SELECT total_changes() AS n').get()                 ).n;
    const antes = foto();
    captura = [];
    db.exec('SAVEPOINT unidad');
    try {
      const esquema = esquemaSql();
      db.exec(esquema);
      migrar(db, esquema);
    } catch (e) {
      captura = null;
      deshacer();
      throw e;
    }
    const cambios = captura;
    captura = null;
    if (foto() === antes) {
      db.exec('RELEASE unidad');
      return;
    }
    if (await confirmar(cambios, false)) {
      db.exec('RELEASE unidad');
      versionLocal++;
      return;
    }
    deshacer();
    if (intento >= 4 || !(await cargar())) throw new ErrorBaseDatos('No se ha podido preparar la base de datos.');
  }
}

// ── Captura de escrituras en modo réplica ────────────────────────────────────────────────────

const NO_ESCRIBE = /^(savepoint|release|rollback|begin|commit|end|pragma|vacuum|select|explain|analyze)\b/i;
const ESCRIBE = /^(insert|update|delete|replace|create|drop|alter)\b/i;
const sinComentarios = (sql        ) => sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').trim();
const esEscritura = (sql        ) => {
  const s = sinComentarios(sql);
  return ESCRIBE.test(s) || (/^with\b/i.test(s) && /\b(insert|update|delete|replace)\b/i.test(s));
};

function capturar(sql        , args         ) {
  if (!captura) throw new Error('Escritura en la base de datos fuera de una petición (usa enUnidad)');
  captura.push({ sql, args });
}

function vigilar(d              )               {
  const exec = d.exec.bind(d);
  const prepare = d.prepare.bind(d)                                  ;
  d.exec = (sql        ) => {
    const escrituras = partirSql(sql).filter((s) => !NO_ESCRIBE.test(sinComentarios(s)));
    exec(sql);
    for (const s of escrituras) capturar(s, []);
  };
  d.prepare = ((sql        ) => {
    const st = prepare(sql);
    if (!esEscritura(sql)) return st;
    for (const m of ['run', 'get', 'all']         ) {
      const original = (st[m]                                ).bind(st);
      (st                                      )[m] = (...args           ) => {
        if (args.length && args[0] !== null && typeof args[0] === 'object' && !(args[0] instanceof Uint8Array)) throw new Error('Parámetros con nombre no admitidos en modo réplica');
        const r = original(...args);
        capturar(sql, args           );
        return r;
      };
    }
    return st;
  })                           ;
  return d;
}

if (URL_REMOTA) db = vigilar(db);

// Parte un texto SQL en sentencias (respeta comillas, comentarios y los BEGIN…END de los triggers).
function partirSql(sql        )           {
  const out           = [];
  let actual = '';
  let i = 0;
  let profundidad = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const cierre = c === '[' ? ']' : c;
      let j = i + 1;
      while (j < sql.length && !(sql[j] === cierre && sql[j + 1] !== cierre)) j += sql[j] === cierre ? 2 : 1;
      actual += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      const j = sql.indexOf('\n', i);
      i = j === -1 ? sql.length : j;
    } else if (c === '/' && sql[i + 1] === '*') {
      const j = sql.indexOf('*/', i + 2);
      i = j === -1 ? sql.length : j + 2;
    } else if (/[A-Za-z_]/.test(c) && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? ' ')) {
      const palabra = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i)) [0];
      if (/^begin$/i.test(palabra) && /\bcreate\s+(temp\s+|temporary\s+)?trigger\b/i.test(actual)) profundidad++;
      else if (/^end$/i.test(palabra) && profundidad > 0) profundidad--;
      actual += palabra;
      i += palabra.length;
    } else if (c === ';' && profundidad === 0) {
      if (actual.trim()) out.push(actual.trim());
      actual = '';
      i++;
    } else {
      actual += c;
      i++;
    }
  }
  if (actual.trim()) out.push(actual.trim());
  return out;
}

  Object.defineProperty(__exports, "RUTA_DB", { enumerable: true, get: () => RUTA_DB });
  Object.defineProperty(__exports, "modoReplica", { enumerable: true, get: () => modoReplica });
  Object.defineProperty(__exports, "abrir", { enumerable: true, get: () => abrir });
  Object.defineProperty(__exports, "db", { enumerable: true, get: () => db });
  Object.defineProperty(__exports, "usarDb", { enumerable: true, get: () => usarDb });
  Object.defineProperty(__exports, "all", { enumerable: true, get: () => all });
  Object.defineProperty(__exports, "get", { enumerable: true, get: () => get });
  Object.defineProperty(__exports, "run", { enumerable: true, get: () => run });
  Object.defineProperty(__exports, "tx", { enumerable: true, get: () => tx });
  Object.defineProperty(__exports, "config", { enumerable: true, get: () => config });
  Object.defineProperty(__exports, "auditar", { enumerable: true, get: () => auditar });
  Object.defineProperty(__exports, "ErrorBaseDatos", { enumerable: true, get: () => ErrorBaseDatos });
  Object.defineProperty(__exports, "alCambiarDatos", { enumerable: true, get: () => alCambiarDatos });
  Object.defineProperty(__exports, "enUnidad", { enumerable: true, get: () => enUnidad });
  Object.defineProperty(__exports, "partirSql", { enumerable: true, get: () => partirSql });
  Object.defineProperty(__exports, "tokenBaseRemota", { enumerable: true, get: () => tokenBaseRemota });
  Object.defineProperty(__exports, "urlBaseRemota", { enumerable: true, get: () => urlBaseRemota });
};
fabricas["domain/avance.js"] = async function (__cargar, __exports) {
  const mdDesdeMh = (await __cargar("domain/horas.js"))["mdDesdeMh"];
// Seguimiento de una línea de trabajo con un solo lenguaje: Planned (MD contratados), consumido (lo
// consumido: horas imputadas más ajustes), % done (avance real de los entregables) y avisos. El desvío,
// Actual = consumido + desvío, ETC y Remaining = Planned − Actual se calculan en desvio.ts.



                                               

                        
                                                                             
                                                                                                                 
  

                                  
                       
                     
                                                                
                           
                                                               
                     
                                             
  

                           
                           
                     
                     
                                                   
                           
                                                                                                        
                                
                   
  

const fmt = (n        ) => (Math.round(n * 10) / 10).toString().replace('.', ',');

function calcularSeguimiento(e                    )              {
  const everhourMd = mdDesdeMh(e.everhourMh, e.horasPorMd);
  const planned = e.plannedMd;
  const consumoPct = planned ? (everhourMd / planned) * 100 : null;
  const avancePct = e.modalidad === 'entregable' ? e.avancePct : null;
  const sobreconsumoMd = e.modalidad === 'entregable' && planned !== null && avancePct !== null ? everhourMd - (planned * avancePct) / 100 : null;

  const avisos           = [];
  if (!e.sinAvisos) {
    if (planned === null) avisos.push('Sin MD contratados');
    if (e.modalidad === 'entregable' && avancePct === null) avisos.push('Falta el % de avance');
    if (planned !== null && everhourMd > planned) avisos.push(`Consumido por encima de lo contratado: ${fmt(everhourMd - planned)} MD de más`);
    else if (e.modalidad === 'bolsa' && consumoPct !== null && consumoPct >= e.umbrales.consumoBolsaPct) avisos.push(`Bolsa consumida al ${Math.round(consumoPct)} %`);
    else if (sobreconsumoMd !== null && planned && sobreconsumoMd > (planned * e.umbrales.sobreconsumoPct) / 100) {
      avisos.push(`Consume ${fmt(sobreconsumoMd)} MD más de lo que justifica el avance`);
    }
  }
  return { plannedMd: planned, everhourMh: e.everhourMh, everhourMd, consumoPct, avancePct, sobreconsumoMd, avisos };
}

  Object.defineProperty(__exports, "calcularSeguimiento", { enumerable: true, get: () => calcularSeguimiento });
};
fabricas["domain/desvio.js"] = async function (__cargar, __exports) {
  const mdDesdeMh = (await __cargar("domain/horas.js"))["mdDesdeMh"];
  const mhDesdeMd = (await __cargar("domain/horas.js"))["mhDesdeMd"];
// Desvío: horas que el Manager suma o resta al consumo real (consumido) para que lo que se presenta
// al cliente cuadre con el avance. Actual MD = consumido + desvío; Remaining = contratados − Actual.
// En entregables, ETC = contratados × (1 − avance) y la propuesta de desvío es la que iguala
// Remaining y ETC (equivale a Actual = contratados × avance). En bolsas no hay ETC ni propuesta:
// el desvío solo se añade a mano. Con avance 0 % tampoco hay propuesta. El desvío no cambia lo
// consumido.


                                             

                             
                       
                     
                                                            
                                                   
                               
                                                       
                       
  

                      
                 
                   
                   
                   
                       
                             
                                                 
                                                                                              
  

function calcularDesvio(e               )         {
  const actualMh = e.realMh + e.desvioMh;
  const actualMd = mdDesdeMh(actualMh, e.horasPorMd);
  const remainingMd = e.mdContratados !== null ? e.mdContratados - actualMd : null;
  let etcMd                = null;
  let diferenciaMd                = null;
  let propuestaMh                = null;
  if (e.modalidad === 'entregable' && e.mdContratados !== null && e.avanceValidadoPct !== null) {
    etcMd = e.mdContratados * (1 - e.avanceValidadoPct / 100);
    diferenciaMd = remainingMd  - etcMd;
    // Con avance 0 % la propuesta quitaría todo lo trabajado: no se propone (el Manager puede añadirlo a mano).
    if (e.avanceValidadoPct > 0 && Math.abs(diferenciaMd) > e.toleranciaMd + 1e-9) {
      const objetivoMh = mhDesdeMd((e.mdContratados * e.avanceValidadoPct) / 100, e.horasPorMd);
      const p = Math.round((objetivoMh - actualMh) / 1000) * 1000;
      propuestaMh = p === 0 ? null : p;
    }
  }
  return {
    realMd: mdDesdeMh(e.realMh, e.horasPorMd),
    desvioMd: mdDesdeMh(e.desvioMh, e.horasPorMd),
    actualMh,
    actualMd,
    etcMd,
    remainingMd,
    diferenciaMd,
    propuestaMh,
  };
}

  Object.defineProperty(__exports, "calcularDesvio", { enumerable: true, get: () => calcularDesvio });
};
fabricas["domain/fechas.js"] = async function (__cargar, __exports) {

// Fechas de calendario como texto "YYYY-MM-DD" (zona Europe/Madrid). Se calculan en UTC
// para que el día de la semana no dependa de la zona horaria del equipo.

                           

function aDate(f       )       {
  const [y, m, d] = f.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function deDate(d      )        {
  return d.toISOString().slice(0, 10);
}

function esFechaValida(f        )          {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) return false;
  return deDate(aDate(f)) === f;
}

function sumarDias(f       , n        )        {
  const d = aDate(f);
  d.setUTCDate(d.getUTCDate() + n);
  return deDate(d);
}

// 0 = lunes … 6 = domingo
function diaSemana(f       )         {
  return (aDate(f).getUTCDay() + 6) % 7;
}

function lunesDe(f       )        {
  return sumarDias(f, -diaSemana(f));
}

function rangoFechas(desde       , hasta       )          {
  const out          = [];
  for (let f = desde; f <= hasta; f = sumarDias(f, 1)) out.push(f);
  return out;
}

// Hora actual en Madrid como "HH:MM".
function horaMadrid(ahora = new Date())         {
  return new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ahora);
}

// El % de avance semanal se pide antes del jueves a las 12:00 (Madrid) de cada semana.
function avanceSemanalVencido(hoy       , hora        )          {
  const jueves = sumarDias(lunesDe(hoy), 3);
  return hoy > jueves || (hoy === jueves && hora >= '12:00');
}

function hoyMadrid()        {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
}

// ¿La fecha está dentro de [desde, hasta]? hasta null = sin fin.
function vigente(f       , desde       , hasta              )          {
  return f >= desde && (hasta === null || f <= hasta);
}

const DIAS = ['lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'];
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

function formatFecha(f       )         {
  const [y, m, d] = f.split('-');
  return `${d}/${m}/${y}`;
}

function formatDiaCorto(f       )         {
  const [, m, d] = f.split('-').map(Number);
  return `${DIAS[diaSemana(f)]} ${d} ${MESES[m - 1]}`;
}

  Object.defineProperty(__exports, "aDate", { enumerable: true, get: () => aDate });
  Object.defineProperty(__exports, "deDate", { enumerable: true, get: () => deDate });
  Object.defineProperty(__exports, "esFechaValida", { enumerable: true, get: () => esFechaValida });
  Object.defineProperty(__exports, "sumarDias", { enumerable: true, get: () => sumarDias });
  Object.defineProperty(__exports, "diaSemana", { enumerable: true, get: () => diaSemana });
  Object.defineProperty(__exports, "lunesDe", { enumerable: true, get: () => lunesDe });
  Object.defineProperty(__exports, "rangoFechas", { enumerable: true, get: () => rangoFechas });
  Object.defineProperty(__exports, "horaMadrid", { enumerable: true, get: () => horaMadrid });
  Object.defineProperty(__exports, "avanceSemanalVencido", { enumerable: true, get: () => avanceSemanalVencido });
  Object.defineProperty(__exports, "hoyMadrid", { enumerable: true, get: () => hoyMadrid });
  Object.defineProperty(__exports, "vigente", { enumerable: true, get: () => vigente });
  Object.defineProperty(__exports, "formatFecha", { enumerable: true, get: () => formatFecha });
  Object.defineProperty(__exports, "formatDiaCorto", { enumerable: true, get: () => formatDiaCorto });
};
fabricas["domain/horas.js"] = async function (__cargar, __exports) {

// Las duraciones se guardan como enteros en milihoras (mh): 1 h = 1000 mh.
// Así 4,2 h, 309,75 h o 1.155,14 h son exactas y los repartos cuadran al céntimo de minuto.

const MH_POR_HORA = 1000;

function horasAMh(horas        )         {
  return Math.round(horas * MH_POR_HORA);
}

function mhAHoras(mh        )         {
  return mh / MH_POR_HORA;
}

// Acepta "4,2", "4.2", "4:12", "4h12m", "4 h 12 min", "4h", "45m" o "45 min".
// Devuelve milihoras, o null si el texto no es una duración válida.
function parseDuracion(texto        )                {
  const t = texto.trim().toLowerCase().replace(/\s+/g, '');
  if (t === '') return null;
  let m = /^(-?)(\d+)[:h](\d{1,2})(m|min)?$/.exec(t);
  if (m) {
    const minutos = Number(m[3]);
    if (minutos >= 60) return null;
    const mh = Number(m[2]) * MH_POR_HORA + Math.round((minutos * MH_POR_HORA) / 60);
    return m[1] ? -mh : mh;
  }
  m = /^(-?\d+)h$/.exec(t);
  if (m) return Number(m[1]) * MH_POR_HORA;
  m = /^(-?\d+)(m|min)$/.exec(t);
  if (m) return Math.round((Number(m[1]) * MH_POR_HORA) / 60);
  m = /^-?\d+([.,]\d+)?$/.exec(t);
  if (m) return horasAMh(Number(t.replace(',', '.')));
  return null;
}

const fmtHoras = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2, useGrouping: 'always' });

// 4200 → "4,2"
function formatHoras(mh        )         {
  return fmtHoras.format(mhAHoras(mh));
}

// 4200 → "4 h 12 min"
function formatHorasMinutos(mh        )         {
  const signo = mh < 0 ? '−' : '';
  const totalMin = Math.round((Math.abs(mh) * 60) / MH_POR_HORA);
  const h = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (h === 0) return `${signo}${min} min`;
  return min === 0 ? `${signo}${h} h` : `${signo}${h} h ${min} min`;
}

function mdDesdeMh(mh        , horasPorMd        )         {
  if (!(horasPorMd > 0)) throw new Error('La equivalencia MD debe ser mayor que cero');
  return mhAHoras(mh) / horasPorMd;
}

function mhDesdeMd(md        , horasPorMd        )         {
  if (!(horasPorMd > 0)) throw new Error('La equivalencia MD debe ser mayor que cero');
  return horasAMh(md * horasPorMd);
}

                                                            

// Reparte un total entre varias partes por porcentaje o por cantidad, conservando
// exactamente el total (el resto por redondeo va a las partes con mayor decimal).
function repartir(totalMh        , partes         )           {
  if (partes.length === 0) throw new Error('El reparto necesita al menos una parte');
  if (partes.every((p) => 'mh' in p)) {
    const suma = partes.reduce((s, p) => s + (p                  ).mh, 0);
    if (suma !== totalMh) throw new Error('Las cantidades del reparto no suman el total');
    return partes.map((p) => (p                  ).mh);
  }
  if (!partes.every((p) => 'porcentaje' in p)) {
    throw new Error('El reparto no puede mezclar porcentajes y cantidades');
  }
  const pcts = partes.map((p) => (p                          ).porcentaje);
  const sumaPct = pcts.reduce((s, p) => s + p, 0);
  if (Math.abs(sumaPct - 100) > 1e-9) throw new Error('Los porcentajes del reparto deben sumar 100');
  const exactos = pcts.map((p) => (totalMh * p) / 100);
  const enteros = exactos.map((x) => Math.trunc(x));
  let resto = totalMh - enteros.reduce((s, x) => s + x, 0);
  const orden = exactos
    .map((x, i) => ({ i, frac: Math.abs(x - Math.trunc(x)) }))
    .sort((a, b) => b.frac - a.frac);
  const paso = Math.sign(resto);
  for (let k = 0; resto !== 0; k = (k + 1) % orden.length) {
    enteros[orden[k].i] += paso;
    resto -= paso;
  }
  return enteros;
}

  Object.defineProperty(__exports, "MH_POR_HORA", { enumerable: true, get: () => MH_POR_HORA });
  Object.defineProperty(__exports, "horasAMh", { enumerable: true, get: () => horasAMh });
  Object.defineProperty(__exports, "mhAHoras", { enumerable: true, get: () => mhAHoras });
  Object.defineProperty(__exports, "parseDuracion", { enumerable: true, get: () => parseDuracion });
  Object.defineProperty(__exports, "formatHoras", { enumerable: true, get: () => formatHoras });
  Object.defineProperty(__exports, "formatHorasMinutos", { enumerable: true, get: () => formatHorasMinutos });
  Object.defineProperty(__exports, "mdDesdeMh", { enumerable: true, get: () => mdDesdeMh });
  Object.defineProperty(__exports, "mhDesdeMd", { enumerable: true, get: () => mhDesdeMd });
  Object.defineProperty(__exports, "repartir", { enumerable: true, get: () => repartir });
};
fabricas["domain/jornada.js"] = async function (__cargar, __exports) {
  const diaSemana = (await __cargar("domain/fechas.js"))["diaSemana"];
  const vigente = (await __cargar("domain/fechas.js"))["vigente"];
// Jornada efectiva, objetivo diario y cumplimiento (RF32–RF36).



// Un periodo sin fechas es la jornada ordinaria; uno con fechas ("07-16" a "09-15",
// ambos incluidos) tiene prioridad dentro de su intervalo, como una jornada intensiva de verano.
                              
                             
                             
                                                     
  

                                                              

function enIntervaloMesDia(mmdd        , desde        , hasta        )          {
  return desde <= hasta ? mmdd >= desde && mmdd <= hasta : mmdd >= desde || mmdd <= hasta;
}

function horasJornada(plantilla                  , fecha       )                {
  const mmdd = fecha.slice(5);
  const estacional = plantilla.periodos.find(
    (p) => p.desdeMesDia && p.hastaMesDia && enIntervaloMesDia(mmdd, p.desdeMesDia, p.hastaMesDia),
  );
  const periodo = estacional ?? plantilla.periodos.find((p) => !p.desdeMesDia);
  return periodo ? periodo.horasMh[diaSemana(fecha)] : null;
}

                                                                          

                                                                           
// mh null = día completo
                                                                 

                          
               
              
                     
                                     
                                                               
                        
                                                                                            
  

                                                                                          

                   
               
                    
                                                                                               
                        
                     
                            
                     
                      
                   
                   
  

function calcularDia(e            )      {
  const dia      = {
    fecha: e.fecha,
    estado: 'exento',
    motivoExento: null,
    baseMh: 0,
    ausenciaMh: 0,
    objetivoMh: 0,
    imputadoMh: e.imputadoMh,
    pendienteMh: 0,
    excesoMh: 0,
    avisos: [],
  };

  if (!vigente(e.fecha, e.alta, e.baja)) {
    dia.motivoExento = 'fuera_de_alta';
    if (e.imputadoMh > 0) dia.avisos.push('Horas imputadas fuera del periodo de alta');
    return dia;
  }

  const horas = e.plantilla ? horasJornada(e.plantilla, e.fecha) : null;
  if (horas === null || !e.calendario || !e.calendario.revisado) {
    dia.estado = 'sin_configurar';
    dia.baseMh = null;
    dia.objetivoMh = null;
    if (horas === null) dia.avisos.push('Falta la jornada de la persona para esta fecha');
    if (!e.calendario) dia.avisos.push('Falta el calendario laboral de este año');
    else if (!e.calendario.revisado) dia.avisos.push('El calendario laboral de este año está sin revisar');
    return dia;
  }

  const festivo = e.calendario.festivos.has(e.fecha);
  const base = festivo ? 0 : horas;
  dia.baseMh = base;

  // Las ausencias solo descuentan dentro de la base: un festivo con vacaciones no se descuenta dos veces.
  const ausenciaPedida = e.ausencias.reduce((s, a) => s + (a.mh === null ? base : a.mh), 0);
  dia.ausenciaMh = Math.min(base, ausenciaPedida);
  const objetivo = Math.max(0, base - dia.ausenciaMh);
  dia.objetivoMh = objetivo;

  if (objetivo === 0) {
    dia.estado = 'exento';
    dia.motivoExento = festivo ? 'festivo' : base === 0 ? 'no_laborable' : 'ausencia';
    if (e.imputadoMh > 0) dia.avisos.push('Horas trabajadas en un día sin horas exigibles: revisar');
    dia.excesoMh = e.imputadoMh;
    return dia;
  }

  dia.pendienteMh = Math.max(0, objetivo - e.imputadoMh);
  dia.excesoMh = Math.max(0, e.imputadoMh - objetivo);
  dia.estado = dia.pendienteMh > 0 ? 'pendiente' : dia.excesoMh > 0 ? 'exceso' : 'completo';
  if (dia.ausenciaMh > 0 && e.imputadoMh + dia.ausenciaMh > base) {
    dia.avisos.push('La ausencia coincide con horas imputadas: revisar');
  }
  return dia;
}

                              
                     
                     
                     
                      
                   
                         
                            
  

// Los excesos de un día no compensan los déficits de otro (RF36).
function resumirDias(dias       )                 {
  const r                 = {
    objetivoMh: 0,
    imputadoMh: 0,
    ausenciaMh: 0,
    pendienteMh: 0,
    excesoMh: 0,
    diasPendientes: 0,
    diasSinConfigurar: 0,
  };
  for (const d of dias) {
    r.objetivoMh += d.objetivoMh ?? 0;
    r.imputadoMh += d.imputadoMh;
    r.ausenciaMh += d.ausenciaMh;
    r.pendienteMh += d.pendienteMh;
    r.excesoMh += d.excesoMh;
    if (d.estado === 'pendiente') r.diasPendientes++;
    if (d.estado === 'sin_configurar') r.diasSinConfigurar++;
  }
  return r;
}

  Object.defineProperty(__exports, "horasJornada", { enumerable: true, get: () => horasJornada });
  Object.defineProperty(__exports, "calcularDia", { enumerable: true, get: () => calcularDia });
  Object.defineProperty(__exports, "resumirDias", { enumerable: true, get: () => resumirDias });
};
fabricas["html.js"] = async function (__cargar, __exports) {
  const formatHoras = (await __cargar("domain/horas.js"))["formatHoras"];
  const formatFecha = (await __cargar("domain/fechas.js"))["formatFecha"];
// Plantillas HTML con escape automático y formatos en español.




class Raw {
  s        ;
  constructor(s        ) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}

const raw = (s        ) => new Raw(s);

function esc(v         )         {
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function valor(v         )         {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(valor).join('');
  return esc(v);
}

function html(strings                      , ...vals           )      {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += valor(vals[i]) + strings[i + 1];
  return new Raw(out);
}

// ── Formatos ─────────────────────────────────────────────────────────────────

// useGrouping 'always': en español Intl no agrupa los números de cuatro cifras por defecto.
const nf = (dec        ) =>
  new Intl.NumberFormat('es-ES', { minimumFractionDigits: 0, maximumFractionDigits: dec, useGrouping: 'always' });
const NF1 = nf(1);
const NF2 = nf(2);
const EUR = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0, useGrouping: 'always' });
const EUR2 = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2, useGrouping: 'always' });

// Evita mostrar "-0" cuando un valor negativo muy pequeño se redondea a cero.
const sinMenosCero = (n        , dec        ) => (Math.abs(n) < 0.5 / 10 ** dec ? 0 : n);

const VACIO = raw('<span class="vacio" title="Sin dato">—</span>');

function num(n                           , dec = 1)               {
  if (n === null || n === undefined || !Number.isFinite(n)) return VACIO;
  return (dec === 1 ? NF1 : dec === 2 ? NF2 : nf(dec)).format(sinMenosCero(n, dec));
}

const md = (n                           ) => num(n, 1);

function horas(mh                           )               {
  return mh === null || mh === undefined ? VACIO : formatHoras(mh);
}

function eur(n                           , centimos = false)               {
  if (n === null || n === undefined || !Number.isFinite(n)) return VACIO;
  return (centimos ? EUR2 : EUR).format(sinMenosCero(n, centimos ? 2 : 0));
}

function pct(n                           , dec = 1)               {
  if (n === null || n === undefined || !Number.isFinite(n)) return VACIO;
  return `${nf(dec).format(sinMenosCero(n, dec))} %`;
}

function fecha(f                           )               {
  return f ? formatFecha(f) : VACIO;
}

// Número para un <input>: coma decimal, sin separador de miles.
function numInput(n                           , dec = 2)         {
  if (n === null || n === undefined) return '';
  return new Intl.NumberFormat('es-ES', { maximumFractionDigits: dec, useGrouping: false }).format(n);
}

function parseNumero(t                           )                {
  if (t === null || t === undefined) return null;
  const s = t.trim().replace(/\s/g, '').replace(/€/g, '');
  if (s === '') return null;
  // "1.234,5" → 1234.5 ; "1234.5" → 1234.5
  const norm = s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s;
  const n = Number(norm);
  return Number.isFinite(n) ? n : null;
}

function opciones                           (
  items                               ,
  seleccionado                      ,
  vacio         ,
)      {
  return html`${vacio !== undefined ? html`<option value="">${vacio}</option>` : ''}${items.map(
    (i) => html`<option value="${i.valor}" ${String(i.valor) === String(seleccionado ?? '') ? raw('selected') : ''}>${i.texto}</option>`,
  )}`;
}

function chip(texto        , tono                                             = 'neutro', title         )      {
  return html`<span class="chip chip-${tono}" ${title ? html`title="${title}"` : ''}>${texto}</span>`;
}

  Object.defineProperty(__exports, "Raw", { enumerable: true, get: () => Raw });
  Object.defineProperty(__exports, "raw", { enumerable: true, get: () => raw });
  Object.defineProperty(__exports, "esc", { enumerable: true, get: () => esc });
  Object.defineProperty(__exports, "html", { enumerable: true, get: () => html });
  Object.defineProperty(__exports, "num", { enumerable: true, get: () => num });
  Object.defineProperty(__exports, "md", { enumerable: true, get: () => md });
  Object.defineProperty(__exports, "horas", { enumerable: true, get: () => horas });
  Object.defineProperty(__exports, "eur", { enumerable: true, get: () => eur });
  Object.defineProperty(__exports, "pct", { enumerable: true, get: () => pct });
  Object.defineProperty(__exports, "fecha", { enumerable: true, get: () => fecha });
  Object.defineProperty(__exports, "numInput", { enumerable: true, get: () => numInput });
  Object.defineProperty(__exports, "parseNumero", { enumerable: true, get: () => parseNumero });
  Object.defineProperty(__exports, "opciones", { enumerable: true, get: () => opciones });
  Object.defineProperty(__exports, "chip", { enumerable: true, get: () => chip });
};
fabricas["http.js"] = async function (__cargar, __exports) {
  const enUnidad = (await __cargar("db.js"))["enUnidad"];
  const ErrorBaseDatos = (await __cargar("db.js"))["ErrorBaseDatos"];
// Enrutador mínimo sobre node:http: rutas con parámetros, formularios, cookies y estáticos.





                                     


                       
             
                 
                  
                                     
                                                      
  

                   
                       
           
                                 
                         
                        
                                                               
                                  
                       
  

                         
                 
                                             
                        
  

class HttpError extends Error {
  status        ;
  constructor(status        , mensaje        ) {
    super(mensaje);
    this.status = status;
  }
}

const prohibido = (msg = 'No tienes permiso para esta acción') => new HttpError(403, msg);
const noEncontrado = (msg = 'No encontrado') => new HttpError(404, msg);
const peticionInvalida = (msg        ) => new HttpError(400, msg);

                                                            
                                                                                                     

const rutas         = [];

function registrar(metodo        , path        , handler         , publica         ) {
  const claves           = [];
  const patron = new RegExp(
    '^' + path.replace(/:(\w+)/g, (_, k) => (claves.push(k), '([^/]+)')) + '/?$',
  );
  rutas.push({ metodo, patron, claves, handler, publica });
}

const get = (path        , h         , publica = false) => registrar('GET', path, h, publica);
const post = (path        , h         , publica = false) => registrar('POST', path, h, publica);

function htmlResp(body              , status = 200, headers                                    = {})            {
  return {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
    body: typeof body === 'string' ? body : body.s,
  };
}

function redirigir(location        , headers                                    = {})            {
  return { status: 303, headers: { location, ...headers }, body: '' };
}

// Destino de vuelta dentro de Tempo. Rechaza cualquier valor que el navegador pueda leer como otra
// web: //fuera, /\fuera (la barra invertida cuenta como barra) o una URL absoluta.
function destinoInterno(v                           , porDefecto = '/')         {
  if (!v) return porDefecto;
  const limpio = v.trim();
  if (!limpio.startsWith('/') || limpio.startsWith('//') || limpio.includes('\\') || /[\u0000-\u001f\u007f]/.test(limpio)) return porDefecto;
  try {
    const base = 'https://tempo.invalid';
    const u = new URL(limpio, base);
    if (u.origin !== base) return porDefecto;
    return u.pathname + u.search + u.hash;
  } catch {
    return porDefecto;
  }
}

// Lo que se enseña si falla la base: el detalle (SQL, respuesta remota) queda en el registro.
function mensajeBaseDatos(e         )         {
  if (!(e instanceof ErrorBaseDatos)) return 'Error interno';
  const m = e.message;
  if (m.startsWith('No se ha podido guardar: hay demasiados cambios')) return m;
  if (m.startsWith('No se ha podido cargar la base de datos: cambia continuamente.')) return m;
  if (m === 'No se ha podido preparar la base de datos.') return m;
  if (m.startsWith('No se puede leer la base de datos')) return 'No se puede leer la base de datos';
  if (m.startsWith('No se ha podido guardar')) return 'No se ha podido guardar';
  return 'Error interno';
}

// Añade un aviso (?ok= o ?error=) a una URL de vuelta.
function conAviso(location        , tipo                          , texto        )         {
  const u = new URL(location, 'http://x');
  u.searchParams.set(tipo, texto);
  return u.pathname + u.search + u.hash;
}

function descarga(nombre        , tipo        , body                 )            {
  return {
    status: 200,
    headers: {
      'content-type': tipo,
      'content-disposition': `attachment; filename="${encodeURIComponent(nombre)}"`,
      'cache-control': 'no-store', // datos personales: que no se guarden en cachés intermedias
    },
    body,
  };
}

function parseCookies(h                    )                         {
  const out                         = {};
  for (const parte of (h ?? '').split(';')) {
    const i = parte.indexOf('=');
    if (i > 0) out[parte.slice(0, i).trim()] = decodeURIComponent(parte.slice(i + 1).trim());
  }
  return out;
}

async function leerCuerpo(req                 )                  {
  const trozos           = [];
  let total = 0;
  for await (const t of req) {
    total += t.length;
    if (total > 20 * 1024 * 1024) throw peticionInvalida('El fichero es demasiado grande');
    trozos.push(t          );
  }
  return Buffer.concat(trozos);
}

// multipart/form-data sencillo: campos de texto y ficheros.
function parseMultipart(cuerpo        , boundary        , ctx     ) {
  const sep = Buffer.from('--' + boundary);
  let pos = cuerpo.indexOf(sep);
  while (pos !== -1) {
    const inicio = pos + sep.length + 2;
    const fin = cuerpo.indexOf(sep, inicio);
    if (fin === -1) break;
    const parte = cuerpo.subarray(inicio, fin - 2);
    const corte = parte.indexOf('\r\n\r\n');
    if (corte > 0) {
      const cab = parte.subarray(0, corte).toString('utf8');
      const datos = parte.subarray(corte + 4);
      const nombre = /name="([^"]*)"/.exec(cab)?.[1];
      const fichero = /filename="([^"]*)"/.exec(cab)?.[1];
      if (nombre && fichero !== undefined) {
        if (fichero) ctx.ficheros.set(nombre, { nombre: fichero, contenido: Buffer.from(datos) });
      } else if (nombre) ctx.form.append(nombre, datos.toString('utf8'));
    }
    pos = fin;
  }
}

const TIPOS                         = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

                           
                     
                                                                 
                                                                        
                                                                                                                   
  

function crearServidor(opts             ) {
  return createServer(crearManejador(opts));
}

// El manejador de peticiones, sin servidor: lo usan crearServidor (en local) y Vercel.
function crearManejador(opts             ) {
  const esperado = opts.acceso ? Buffer.from(`Basic ${Buffer.from(`${opts.acceso.usuario}:${opts.acceso.clave}`).toString('base64')}`) : null;
  return async (req                 , res                ) => {
    if (esperado) {
      const dado = Buffer.from(req.headers.authorization ?? '');
      if (dado.length !== esperado.length || !timingSafeEqual(dado, esperado)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Tempo", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Hace falta usuario y contraseña');
        return;
      }
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    // HEAD usa las mismas rutas que GET: el hosting comprueba así si hay página en /.
    const metodo = req.method === 'HEAD' ? 'GET' : req.method;
    const ctx      = {
      req,
      url,
      params: {},
      query: url.searchParams,
      form: new URLSearchParams(),
      ficheros: new Map(),
      cookies: parseCookies(req.headers.cookie),
      user: null,
    };
    let resp           ;
    if (metodo === 'GET' && (url.pathname === '/og.jpg' || url.pathname.startsWith('/static/'))) {
      const rutaEstatica = url.pathname === '/og.jpg' ? '/static/og.jpg' : url.pathname;
      resp = await estatico(opts.dirPublico, rutaEstatica).catch(() => ({ status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: 'No encontrado' }));
    } else {
      // El cuerpo se lee antes de la unidad: así la unidad se puede repetir si hay un conflicto.
      if (req.method === 'POST') {
        try {
          const tipo = req.headers['content-type'] ?? '';
          const cuerpo = await leerCuerpo(req);
          const b = /boundary=(.+)$/.exec(tipo)?.[1];
          if (tipo.startsWith('multipart/form-data') && b) parseMultipart(cuerpo, b, ctx);
          else ctx.form = new URLSearchParams(cuerpo.toString('utf8'));
        } catch (e) {
          res.writeHead(e instanceof HttpError ? e.status : 400, { ...SEGURIDAD, 'content-type': 'text/plain; charset=utf-8' });
          res.end(e instanceof Error ? e.message : 'Petición no válida');
          return;
        }
      }
      try {
        resp = await enUnidad(() => atender(ctx, opts));
      } catch (e) {
        // Sin base de datos no se puede pintar la página de error normal.
        console.error(e);
        const texto = mensajeBaseDatos(e);
        resp = { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5' }, body: `${texto}\n\nVuelve a intentarlo en unos segundos.` };
      }
    }
    res.writeHead(resp.status, { ...SEGURIDAD, ...resp.headers });
    res.end(req.method === 'HEAD' ? undefined : resp.body);
  };
}

async function estatico(dirPublico        , pathname        )                     {
  const nombre = pathname.slice('/static/'.length);
  if (!nombre || nombre.includes('..') || nombre.includes('/') || nombre.includes('\\')) throw noEncontrado();
  const embebido = (globalThis                                                                          ).__TEMPO_PUBLICO?.[nombre];
  if (embebido) {
    return {
      status: 200,
      headers: { 'content-type': embebido.tipo, 'cache-control': 'no-cache' },
      body: Buffer.from(embebido.base64, 'base64'),
    };
  }
  const ruta = normalize(join(dirPublico, nombre));
  if (!ruta.startsWith(dirPublico)) throw noEncontrado();
  const contenido = await readFile(ruta);
  return {
    status: 200,
    headers: { 'content-type': TIPOS[extname(ruta)] ?? 'application/octet-stream', 'cache-control': 'no-cache' },
    body: contenido,
  };
}

// Una petición dentro de su unidad de base de datos (ver db.ts).
async function atender(ctx     , opts             )                     {
  const { req, url } = ctx;
  try {
    ctx.user = opts.usuarioDeSesion(ctx.cookies.sesion);
    const metodo = req.method === 'HEAD' ? 'GET' : req.method;
    const ruta = rutas.find((r) => r.metodo === metodo && r.patron.test(url.pathname));
    if (!ruta) throw noEncontrado('Página no encontrada');
    const m = ruta.patron.exec(url.pathname) ;
    ruta.claves.forEach((k, i) => (ctx.params[k] = decodeURIComponent(m[i + 1])));
    if (!ruta.publica && !ctx.user) return redirigir('/login?volver=' + encodeURIComponent(url.pathname + url.search));
    return await ruta.handler(ctx);
  } catch (e) {
    if (e instanceof ErrorBaseDatos) throw e;
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    // Los HttpError llevan un mensaje pensado para la persona; el resto, uno genérico.
    const mensaje = e instanceof HttpError ? e.message : 'Error interno';
    return opts.paginaError(ctx, status, mensaje);
  }
}

// Cabeceras de seguridad de todas las respuestas: solo se cargan recursos de la propia aplicación,
// no se puede incrustar en otra web y el navegador no adivina tipos de contenido.
const SEGURIDAD                         = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'x-robots-tag': 'noindex, nofollow', // que no aparezca en buscadores
};

  Object.defineProperty(__exports, "HttpError", { enumerable: true, get: () => HttpError });
  Object.defineProperty(__exports, "prohibido", { enumerable: true, get: () => prohibido });
  Object.defineProperty(__exports, "noEncontrado", { enumerable: true, get: () => noEncontrado });
  Object.defineProperty(__exports, "peticionInvalida", { enumerable: true, get: () => peticionInvalida });
  Object.defineProperty(__exports, "get", { enumerable: true, get: () => get });
  Object.defineProperty(__exports, "post", { enumerable: true, get: () => post });
  Object.defineProperty(__exports, "htmlResp", { enumerable: true, get: () => htmlResp });
  Object.defineProperty(__exports, "redirigir", { enumerable: true, get: () => redirigir });
  Object.defineProperty(__exports, "destinoInterno", { enumerable: true, get: () => destinoInterno });
  Object.defineProperty(__exports, "mensajeBaseDatos", { enumerable: true, get: () => mensajeBaseDatos });
  Object.defineProperty(__exports, "conAviso", { enumerable: true, get: () => conAviso });
  Object.defineProperty(__exports, "descarga", { enumerable: true, get: () => descarga });
  Object.defineProperty(__exports, "crearServidor", { enumerable: true, get: () => crearServidor });
  Object.defineProperty(__exports, "crearManejador", { enumerable: true, get: () => crearManejador });
};
fabricas["libsql.js"] = async function (__cargar, __exports) {

// Cliente mínimo de una base de datos libSQL (Turso) por HTTP, sin dependencias: protocolo Hrana
// sobre /v2/pipeline (https://github.com/tursodatabase/libsql/blob/main/docs/HRANA_3_SPEC.md).
// Cada llamada abre su propia conexión y la cierra: no se mantiene estado entre peticiones.

                                                                 

                 
                    
                                      
                                    
                                   
                                     

                                                        

                       
                                          
                                    
                                               

                                                                                                                                           
                                                            

                                                                   
                                                                                                          

class ErrorLibsql extends Error {}

// node:sqlite enlaza los números de JavaScript siempre como REAL y los bigint como INTEGER: se
// envían igual para que la réplica local y la base remota guarden exactamente lo mismo.
function aHrana(v       )             {
  if (v === null) return { type: 'null' };
  if (typeof v === 'bigint') return { type: 'integer', value: String(v) };
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new ErrorLibsql(`Número no válido para la base de datos: ${v}`);
    return { type: 'float', value: v };
  }
  if (typeof v === 'string') return { type: 'text', value: v };
  if (v instanceof Uint8Array) return { type: 'blob', base64: Buffer.from(v).toString('base64') };
  throw new ErrorLibsql(`Tipo no admitido para la base de datos: ${typeof v}`);
}

function deHrana(v            )        {
  switch (v.type) {
    case 'null':
      return null;
    case 'integer': {
      const n = BigInt(v.value);
      return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
    }
    case 'float':
      return v.value;
    case 'text':
      return v.value;
    case 'blob':
      return new Uint8Array(Buffer.from(v.base64, 'base64'));
  }
}

const stmt = (s           ) => ({ sql: s.sql, args: (s.args ?? []).map(aHrana), want_rows: true });

class ClienteLibsql {
           url        ;
                   token                    ;

  constructor(url        , token         ) {
    // libsql://base-organizacion.turso.io → https://base-organizacion.turso.io
    this.url = url.replace(/^libsql:\/\//, 'https://').replace(/\/$/, '');
    this.token = token || undefined;
  }

          async pipeline(peticiones           )                                                                                    {
    let resp          ;
    try {
      resp = await fetch(`${this.url}/v2/pipeline`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: JSON.stringify({ baton: null, requests: [...peticiones, { type: 'close' }] }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new ErrorLibsql(`No se puede conectar con la base de datos: ${(e         ).message}`);
    }
    const texto = await resp.text();
    if (!resp.ok) throw new ErrorLibsql(`La base de datos ha respondido ${resp.status}: ${texto.slice(0, 300)}`);
    return JSON.parse(texto).results;
  }

  // Varias sentencias seguidas en la misma conexión; falla si alguna da error.
  async ejecutar(sentencias             )                                {
    const res = await this.pipeline(sentencias.map((s) => ({ type: 'execute', stmt: stmt(s) })));
    return res.slice(0, sentencias.length).map((r, i) => {
      if (r.type === 'error') throw new ErrorLibsql(`${r.error.message} (en: ${sentencias[i].sql.slice(0, 120)})`);
      return r.response.result                      ;
    });
  }

  // Un lote con condiciones entre pasos (para transacciones de un solo viaje). Antes se pueden
  // ejecutar sentencias sueltas en la misma conexión (p. ej. PRAGMA foreign_keys).
  async lote(pasos        , antes              = [])                         {
    const res = await this.pipeline([
      ...antes.map((s) => ({ type: 'execute', stmt: stmt(s) })),
      { type: 'batch', batch: { steps: pasos.map((p) => ({ condition: p.condicion ?? null, stmt: stmt(p.sentencia) })) } },
    ]);
    antes.forEach((s, i) => {
      const r = res[i];
      if (r.type === 'error') throw new ErrorLibsql(`${r.error.message} (en: ${s.sql})`);
    });
    const r = res[antes.length];
    if (r.type === 'error') throw new ErrorLibsql(r.error.message);
    const { step_results, step_errors } = r.response.result                                                                                       ;
    return { resultados: step_results, errores: step_errors };
  }
}

// Filas como objetos { columna: valor }.
function filas(r                    )                          {
  return r.rows.map((fila) => Object.fromEntries(r.cols.map((c, i) => [c.name, deHrana(fila[i])])));
}

  Object.defineProperty(__exports, "ErrorLibsql", { enumerable: true, get: () => ErrorLibsql });
  Object.defineProperty(__exports, "deHrana", { enumerable: true, get: () => deHrana });
  Object.defineProperty(__exports, "ClienteLibsql", { enumerable: true, get: () => ClienteLibsql });
  Object.defineProperty(__exports, "filas", { enumerable: true, get: () => filas });
};
fabricas["paginas/alertas.js"] = async function (__cargar, __exports) {
  const ruta = (await __cargar("http.js"))["get"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const html = (await __cargar("html.js"))["html"];
  const chip = (await __cargar("html.js"))["chip"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const calcularAvisos = (await __cargar("servicios/avisos.js"))["calcularAvisos"];
// Página de avisos (RF24, RF37). El cálculo está en servicios/avisos.ts.






ruta('/alertas', (ctx) => {
  const avisos = calcularAvisos(ctx.user );
  const orden = { mal: 0, aviso: 1, info: 2 }         ;
  avisos.sort((a, b) => orden[a.tono] - orden[b.tono]);
  const cuerpo = html`<h1>Avisos</h1>
    <p class="sub">Se calculan en el momento según los umbrales de Configuración. El envío por correo queda para una fase posterior.</p>
    ${avisos.length
      ? html`<div class="tabla-envoltura"><table><thead><tr><th>Tipo</th><th>Aviso</th><th>Por qué</th></tr></thead><tbody>
          ${avisos.map((a) => html`<tr><td>${chip(a.tipo, a.tono)}</td><td><a href="${a.enlace}">${a.texto}</a></td><td class="peq muted">${a.causa}</td></tr>`)}
        </tbody></table></div>`
      : html`<div class="aviso aviso-ok">Todo al día: no hay avisos.</div>`}`;
  return htmlResp(pagina(ctx, 'Avisos', cuerpo, { activo: 'alertas' }));
});


};
fabricas["paginas/avance.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const get = (await __cargar("db.js"))["get"];
  const ruta = (await __cargar("http.js"))["get"];
  const post = (await __cargar("http.js"))["post"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const redirigir = (await __cargar("http.js"))["redirigir"];
  const conAviso = (await __cargar("http.js"))["conAviso"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const prohibido = (await __cargar("http.js"))["prohibido"];
  const esManager = (await __cargar("auth.js"))["esManager"];
  const veEquipo = (await __cargar("auth.js"))["veEquipo"];
  const html = (await __cargar("html.js"))["html"];
  const chip = (await __cargar("html.js"))["chip"];
  const pct = (await __cargar("html.js"))["pct"];
  const numInput = (await __cargar("html.js"))["numInput"];
  const parseNumero = (await __cargar("html.js"))["parseNumero"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const avanceSemanalVencido = (await __cargar("domain/fechas.js"))["avanceSemanalVencido"];
  const formatFecha = (await __cargar("domain/fechas.js"))["formatFecha"];
  const horaMadrid = (await __cargar("domain/fechas.js"))["horaMadrid"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const lunesDe = (await __cargar("domain/fechas.js"))["lunesDe"];
  const sumarDias = (await __cargar("domain/fechas.js"))["sumarDias"];
  const avanceCorregible = (await __cargar("servicios/avances.js"))["avanceCorregible"];
  const decidirAvance = (await __cargar("servicios/avances.js"))["decidirAvance"];
  const lineasDeAvance = (await __cargar("servicios/avances.js"))["lineasDeAvance"];
  const registrarAvance = (await __cargar("servicios/avances.js"))["registrarAvance"];
  const squadsDeProyectos = (await __cargar("paginas/squads.js"))["squadsDeProyectos"];
  const confirmarBajadas = (await __cargar("vistas/bajada.js"))["confirmarBajadas"];
// Avance semanal: una sola pantalla para que el Lead (y el Manager) actualice de golpe el % de
// avance de todos los entregables que le tocan, y corrija lo que puso esta semana si se equivocó.







                                                       




const TONO_ESTADO                                         = { pendiente: 'aviso', validado: 'ok', rechazado: 'mal' };
const TEXTO_ESTADO                         = { pendiente: 'pendiente de validar', validado: 'validado', rechazado: 'rechazado' };

ruta('/avance', (ctx) => {
  const u = ctx.user ;
  if (!veEquipo(u)) throw prohibido('El avance lo actualizan los Leads y los Managers');
  const hoy = hoyMadrid();
  const lunes = lunesDe(hoy);
  const vencido = avanceSemanalVencido(hoy, horaMadrid());
  const manager = esManager(u);
  const squads = squadsDeProyectos();
  // Avances de Leads pendientes de validar (el último de cada línea): el Manager los decide aquí.
  const pendientes = new Map                                                       ();
  if (manager) {
    for (const a of all                                                                 (
      "SELECT id, linea_id, pct, autor_id FROM avances WHERE estado = 'pendiente' AND autor_id <> ? ORDER BY fecha, id",
      u.id,
    )) pendientes.set(a.linea_id, a);
  }
  const ls = lineasDeAvance(u).sort((a, b) => {
    // Primero lo que falta esta semana, luego lo pendiente de validar.
    const prioridad = (l       ) => (l.proyecto.avance_semanal && (!l.avance || l.avance.fecha < lunes) ? 0 : pendientes.has(l.id) ? 1 : 2);
    return prioridad(a) - prioridad(b) || a.proyecto.nombre.localeCompare(b.proyecto.nombre) || a.id - b.id;
  });
  const varias = new Map                ();
  for (const l of ls) varias.set(l.proyecto_id, (varias.get(l.proyecto_id) ?? 0) + 1);
  const autores = new Map(all                                ('SELECT id, nombre FROM personas').map((p) => [p.id, p.nombre]));
  const ultimos = new Map(
    all                                               (
      `SELECT linea_id, autor_id FROM (SELECT linea_id, autor_id, ROW_NUMBER() OVER (PARTITION BY linea_id ORDER BY fecha DESC, id DESC) AS n
       FROM avances WHERE estado <> 'rechazado') WHERE n = 1`,
    ).map((r) => [r.linea_id, r.autor_id]),
  );
  const faltan = ls.filter((l) => l.proyecto.avance_semanal && (!l.avance || l.avance.fecha < lunes)).length;
  const recientes = all                                                                                                                                                                                                 (
    `SELECT a.fecha, a.pct, a.estado, p.codigo, p.nombre AS proyecto, l.nombre AS linea, a.nota, a.pct_original AS original,
       (SELECT nombre FROM personas WHERE id = a.validador_id) AS validador, a.motivo_validacion AS motivo,
       (SELECT COUNT(*) FROM lineas l2 WHERE l2.proyecto_id = p.id) AS multi
     FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id
     WHERE a.autor_id = ? AND a.fecha >= ? ORDER BY a.fecha DESC, a.id DESC LIMIT 30`,
    u.id,
    sumarDias(lunes, -14),
  );

  const filas = ls.map((l) => {
    const propio = avanceCorregible(u.id, l.id, manager);
    const hechoSemana = !!l.avance && l.avance.fecha >= lunes;
    const estadoFila = hechoSemana ? chip('Hecho esta semana', 'ok') : l.proyecto.avance_semanal ? chip(vencido ? 'Fuera de plazo' : 'Falta esta semana', vencido ? 'mal' : 'aviso') : html`<span class="muted peq">Sin avance semanal</span>`;
    const nombre = `${l.proyecto.nombre}${(varias.get(l.proyecto_id) ?? 0) > 1 || l.nombre !== l.proyecto.nombre ? ` · ${l.nombre}` : ''}`;
    return html`<tr>
      <td><a href="/proyectos/${l.proyecto_id}?tab=avance">${nombre}</a><div class="peq muted">${[...(squads.get(l.proyecto_id) ?? []).map((s) => s.nombre), manager ? `Responsable: ${l.proyecto.responsable_avance ?? 'Leads del squad'}` : ''].filter(Boolean).join(' · ')}</div>
        <input type="hidden" name="linea" value="${l.id}"><input type="hidden" name="antes_${l.id}" value="${propio ? numInput(propio.pct, 0) : ''}"></td>
      <td>${l.avance
        ? html`<strong>${pct(l.avance.pct, 0)}</strong> <span class="peq muted">el ${formatFecha(l.avance.fecha)} · ${autores.get(ultimos.get(l.id) ?? 0) ?? '—'}</span>
            <div>${chip(TEXTO_ESTADO[l.avance.estado] ?? l.avance.estado, TONO_ESTADO[l.avance.estado] ?? 'neutro')}</div>`
        : html`<span class="muted">Sin avance</span>`}
        ${pendientes.has(l.id)
          ? html`<input type="hidden" name="pend_${l.id}" value="${pendientes.get(l.id) .id}">
              <div class="fila acciones-validar"><button class="boton peq" name="accion" value="validar:${l.id}" title="Valida el ${pct(pendientes.get(l.id) .pct, 0)}; si has escrito otro %, lo corrige y lo valida">✓ Validar</button>
                <button class="boton sec peq" name="accion" value="ajustar:${l.id}" data-ajustar="${l.id}" data-pct="${numInput(pendientes.get(l.id) .pct, 0)}" title="Pon el % correcto: queda validado y el Lead lo ve como aviso">✎ Ajustar</button></div>`
          : ''}</td>
      <td>${estadoFila}</td>
      <td><input type="text" name="pct_${l.id}" data-antes="${l.avance?.pct ?? ''}" data-nombre="${nombre}" inputmode="decimal" value="${propio ? numInput(propio.pct, 0) : ''}" placeholder="${l.avance ? numInput(l.avance.pct, 0) : '%'}" style="width:72px" aria-label="Nuevo % de ${nombre}">
        ${propio ? html`<div class="peq muted">Tuyo de esta semana: cámbialo para corregirlo</div>` : ''}</td>
      <td><input type="text" name="nota_${l.id}" value="${propio?.nota ?? ''}" placeholder="Nota (opcional)" style="min-width:200px"></td>
    </tr>`;
  });

  const cuerpo = html`
    <h1>Avance semanal</h1>
    <p class="sub">El % de avance real de los entregables ${manager ? '' : 'de tus squads '}que piden avance semanal, todos en una tabla. Plazo: el jueves a las 12:00. ${manager ? 'Como Manager, tu avance queda validado.' : 'Tu avance cuenta desde que lo guardas y queda pendiente de que un Manager lo valide.'}</p>
    <div class="kpis">
      <div class="kpi ${faltan ? (vencido ? 'mal' : 'aviso') : 'ok'}"><div class="kpi-etq">Faltan esta semana</div><div class="kpi-val">${faltan}</div><div class="kpi-nota">${vencido ? 'Fuera de plazo' : 'Antes del jueves a las 12:00'}</div></div>
      ${manager ? html`<div class="kpi ${pendientes.size ? 'aviso' : ''}"><div class="kpi-etq">Pendientes de validar</div><div class="kpi-val">${ls.filter((l) => pendientes.has(l.id)).length}</div><div class="kpi-nota">Avances de los Leads</div></div>` : ''}
      <div class="kpi"><div class="kpi-etq">Entregables</div><div class="kpi-val">${ls.length}</div></div>
    </div>
    ${ls.length
      ? html`<form method="post" action="/avance">
          <div class="fila" style="margin-bottom:10px"><button class="boton">Guardar avances</button>
            ${manager && ls.filter((l) => pendientes.has(l.id)).length > 1 ? html`<button class="boton sec" name="validar_todos" value="1" data-confirmar="¿Validar tal cual todos los avances pendientes de los Leads?">✓ Validar todos los pendientes</button>` : ''}</div>
          <div class="tabla-envoltura"><table>
            <thead><tr><th>Proyecto</th><th>Último avance</th><th>Esta semana</th><th>Nuevo %</th><th>Nota</th></tr></thead>
            <tbody>${filas}</tbody>
          </table></div>
          <div class="fila" style="margin-top:12px"><button class="boton">Guardar avances</button>
            <span class="ayuda">Solo se guardan las filas con un % nuevo. Si te equivocas, cambia aquí el que pusiste esta semana${manager ? '' : ' mientras siga pendiente de validar'}.${manager ? ' Los avances pendientes de un Lead se validan o rechazan con sus botones; para corregir uno, escribe el % y pulsa ✓ Validar.' : ''}</span></div>
        </form>`
      : html`<div class="aviso aviso-ok">No tienes entregables en curso en los que registrar avance.</div>`}

    <h2>Tus avances de las últimas semanas</h2>
    ${recientes.length
      ? html`<div class="tabla-envoltura"><table><thead><tr><th>Fecha</th><th>Proyecto</th><th class="n">Avance</th><th>Estado</th><th>Nota</th></tr></thead>
          <tbody>${recientes.map((r) => html`<tr class="${r.estado === 'rechazado' ? 'muted' : ''}"><td>${formatFecha(r.fecha)}</td><td>${r.proyecto}${r.multi > 1 ? ` · ${r.linea}` : ''}</td>
            <td class="n">${r.original !== null ? html`<s class="muted">${pct(r.original, 0)}</s> ` : ''}${pct(r.pct, 0)}</td>
            <td>${r.original !== null ? html`${chip('ajustado por el Manager', 'info')}<div class="peq muted">${r.validador ?? ''}${r.motivo ? `: ${r.motivo}` : ''}</div>` : chip(TEXTO_ESTADO[r.estado] ?? r.estado, TONO_ESTADO[r.estado] ?? 'neutro')}</td><td class="peq">${r.nota}</td></tr>`)}</tbody></table></div>`
      : html`<p class="muted">Aún no has registrado avances.</p>`}`;
  return htmlResp(pagina(ctx, 'Avance semanal', cuerpo, { activo: 'avance', ancho: true }));
});

post('/avance', (ctx) => {
  const u = ctx.user ;
  if (!veEquipo(u)) throw prohibido();
  const permitidas = new Map(lineasDeAvance(u).map((l) => [l.id, l]));
  const manager = esManager(u);
  const validarTodos = manager && ctx.form.get('validar_todos') === '1';
  // Botón de una fila: «validar:<línea>» o «ajustar:<línea>».
  const [accionFila, lineaAccion] = (ctx.form.get('accion') ?? '').split(':');
  // Bajar un % ya guardado pide confirmación.
  const bajadas           = [];
  for (const id of ctx.form.getAll('linea').map(Number)) {
    const l = permitidas.get(id);
    const texto = (ctx.form.get(`pct_${id}`) ?? '').trim().replace('%', '');
    if (!l || !l.avance || !texto || texto === (ctx.form.get(`antes_${id}`) ?? '').trim()) continue;
    const v = parseNumero(texto);
    if (v !== null && v < l.avance.pct) bajadas.push({ nombre: `${l.proyecto.nombre}${l.nombre !== l.proyecto.nombre ? ` · ${l.nombre}` : ''}`, antes: l.avance.pct, despues: v });
  }
  const confirmar = confirmarBajadas(ctx, bajadas);
  if (confirmar) return confirmar;
  let nuevos = 0;
  let corregidos = 0;
  const decididos = { validados: 0, corregidos: 0 };
  const errores           = [];
  for (const id of ctx.form.getAll('linea').map(Number)) {
    const texto = (ctx.form.get(`pct_${id}`) ?? '').trim().replace('%', '');
    const nota = (ctx.form.get(`nota_${id}`) ?? '').trim();
    // El Manager decide sobre el avance pendiente de un Lead en esa línea.
    const pendId = manager ? Number(ctx.form.get(`pend_${id}`)) : 0;
    if (pendId) {
      const l = permitidas.get(id);
      const pend = get                             ("SELECT id, pct FROM avances WHERE id = ? AND linea_id = ? AND estado = 'pendiente'", pendId, id);
      if (!l || !pend) continue; // ya decidido por otro
      const v = texto ? parseNumero(texto) : null;
      const decision = Number(lineaAccion) === id ? accionFila : null;
      try {
        if (decision === 'ajustar' && (v === null || v === pend.pct)) {
          throw new Error('para ajustarlo, indica el % correcto');
        } else if (v !== null && v !== pend.pct) {
          // Ajuste (con ✎ Ajustar, ✓ Validar o Guardar): queda validado con el % del Manager y el Lead
          // lo ve como aviso, sin tener que hacer nada.
          decidirAvance(u, pend.id, 'corregir', { pct: v, motivo: nota });
          decididos.corregidos++;
        } else if (decision === 'validar' || validarTodos) {
          decidirAvance(u, pend.id, 'validar', { motivo: nota });
          decididos.validados++;
        }
      } catch (e) {
        errores.push(`${l.proyecto.nombre}: ${(e         ).message}`);
      }
      continue;
    }
    if (!texto || texto === (ctx.form.get(`antes_${id}`) ?? '').trim()) continue; // sin cambios
    const l = permitidas.get(id);
    if (!l) throw prohibido('No puedes actualizar el avance de esa línea');
    const v = parseNumero(texto);
    if (v === null || v < 0 || v > 100) {
      errores.push(`${l.proyecto.nombre}: el avance debe estar entre 0 y 100`);
      continue;
    }
    const r = registrarAvance(u, { id: l.id, nombre: l.nombre, proyecto_id: l.proyecto_id }, v, nota || 'Avance semanal');
    if (r.corregido) corregidos++;
    else nuevos++;
  }
  const hechos = nuevos + corregidos + decididos.validados + decididos.corregidos;
  if (!hechos && errores.length) throw peticionInvalida(errores.join(' · '));
  const n = (x        , uno        , varios        ) => (x ? `${x} ${x === 1 ? uno : varios}` : '');
  const partes = [
    n(nuevos, 'avance guardado', 'avances guardados'),
    n(corregidos, 'corregido', 'corregidos'),
    n(decididos.validados, 'validado', 'validados'),
    n(decididos.corregidos, 'ajustado y validado', 'ajustados y validados'),
  ].filter(Boolean);
  const texto = partes.length ? partes.join(' y ') : 'No había cambios que guardar';
  return redirigir(conAviso('/avance', errores.length ? 'aviso' : 'ok', errores.length ? `${texto}. Revisa: ${errores.join(' · ')}` : texto));
});

                    


};
fabricas["paginas/ayuda.js"] = async function (__cargar, __exports) {
  const ruta = (await __cargar("http.js"))["get"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const esAdmin = (await __cargar("auth.js"))["esAdmin"];
  const esLeadCross = (await __cargar("auth.js"))["esLeadCross"];
  const esManager = (await __cargar("auth.js"))["esManager"];
  const veEquipo = (await __cargar("auth.js"))["veEquipo"];
  const NOMBRE_ROL = (await __cargar("auth.js"))["NOMBRE_ROL"];
  const html = (await __cargar("html.js"))["html"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const config = (await __cargar("db.js"))["config"];
  const get = (await __cargar("db.js"))["get"];
  const LONGITUD_MINIMA = (await __cargar("servicios/acceso.js"))["LONGITUD_MINIMA"];
// Ayuda de Tempo según el tipo de usuario de quien la consulta.
// REGLA: cualquier cambio de funcionalidad, permisos, cálculos o pantallas debe reflejarse aquí
// en el mismo cambio (ver CLAUDE.md).








// todos: Equipo, Lead y Manager · equipo: Lead y Manager · manager: solo Manager · admin: Managers con Administración.
                                                     

// Lo que necesita saber cada texto de quien lo lee: solo se muestra lo que aplica a su tipo de usuario.
                                                                                                              
                                                                                     
const si = (cond         , x              ) => (cond ? x : '');

function aplica(u         , para      )          {
  return para === 'todos' || (para === 'equipo' ? veEquipo(u) : para === 'admin' ? esAdmin(u) : esManager(u));
}

const par = (n                    , def        ) => Number(n ?? def).toLocaleString('es-ES');

const SECCIONES            = [
  {
    id: 'inicio',
    titulo: 'Cómo está organizada la aplicación',
    para: 'todos',
    cuerpo: (v) => html`
      <p>Tempo sirve para registrar horas, vacaciones y ausencias${v.lead ? ', y para seguir las horas y el avance de los proyectos' : ''}. Todo lo que necesitas está en el menú de la izquierda:</p>
      <ul>
        ${si(v.imputa, html`<li><strong>Mis horas</strong>: tu hoja semanal de horas.</li>`)}
        <li><strong>Mi calendario</strong>: tus vacaciones y ausencias, y cómo va cada día del mes.</li>
        ${si(v.lead, html`<li><strong>Equipo</strong>, <strong>Proyectos</strong> y <strong>Avance semanal</strong>: las horas de ${v.manager || v.cross ? 'todas las personas' : 'tu squad'}, ${v.manager || v.cross ? 'todos los proyectos' : 'tus proyectos'} y el % de avance de cada semana.</li>`)}
        ${si(v.manager, html`<li><strong>Squads</strong>: los equipos, sus miembros y sus proyectos.</li>`)}
        ${si(v.admin, html`<li><strong>Configuración</strong>: personas y sus accesos, catálogos, jornadas, calendarios, parámetros y la exportación de datos.</li>`)}
      </ul>
      <p>Tempo no guarda importes, tarifas, costes ni la empresa de cada persona: solo lo necesario para registrar horas.</p>
      <p>¿Es tu primera vez? Pulsa <strong>«Tutorial»</strong> en el menú: te lleva paso a paso por lo que vas a usar.</p>
      <p>Con «« Plegar» recoges el menú para que el contenido ocupe todo el ancho, y con «»» lo vuelves a desplegar; la aplicación lo recuerda para ti. En el móvil, el menú aparece como una barra bajo la cabecera. El selector ☀ / ☾ / Auto cambia entre tema claro, oscuro o el del sistema.</p>
      <h4>Tu tipo de usuario: ${NOMBRE_ROL[v.u.rol]}${v.cross ? ' cross' : ''}${v.admin ? ' · Admin' : ''}</h4>
      <p>${v.manager
        ? html`Ves todos los proyectos y gestionas proyectos, squads, el avance y su validación y el desvío.${v.admin ? html` Como <strong>Admin</strong>, además das de alta a las personas y gestionas sus accesos (contraseñas), quién es Admin, catálogos, jornadas, calendarios, la configuración general y la exportación.` : ' Las personas y sus accesos, los catálogos, calendarios y la configuración los gestiona un Admin.'}`
        : v.lead
          ? html`Además de tus horas, ves las horas de las personas de ${v.cross ? 'todos los squads' : 'tu squad'} y ${v.cross ? 'todos los proyectos' : 'tus proyectos'} con el detalle por persona, y actualizas cada semana el % de avance de los proyectos que lo piden y de los que eres <strong>responsable de avance</strong> (o, si un proyecto no tiene responsable, los de tu squad)${v.cross ? '; aunque veas todos los proyectos, el avance solo lo pones en esos' : ''}.`
          : 'Imputas tus horas y registras tus vacaciones y ausencias. Tus avisos están en la campana de arriba.'}</p>`,
  },
  {
    id: 'acceso',
    titulo: 'Entrar y tu contraseña',
    para: 'todos',
    cuerpo: (v) => html`
      <ul>
        <li><strong>Entrar</strong>: al abrir la dirección de Tempo, si aún no has entrado, ves la pantalla de acceso. Entras con tu <strong>usuario</strong> (del tipo <code>nombre.apellido</code>, en minúsculas y sin tildes) y tu contraseña. Tras 5 intentos fallidos seguidos, el usuario queda bloqueado 15 minutos. Tras 20 intentos fallidos desde la misma conexión, esa conexión queda bloqueada 15 minutos.</li>
        <li><strong>El alta</strong>: nadie se da de alta solo. Un Admin te da de alta y te pasa por Teams un enlace para crear tu contraseña, de al menos ${LONGITUD_MINIMA} caracteres y que no contenga tu usuario ni tu nombre. El enlace sirve una sola vez y caduca en 72 horas.</li>
        <li><strong>¿Has olvidado tu contraseña?</strong>: pulsa ese enlace en la pantalla de entrada y escribe tu usuario. A los Admins les llega un aviso y te pasan un enlace nuevo. La aplicación no envía correos.</li>
        <li><strong>Cambiarla</strong>: en «Contraseña», arriba a la derecha, con tu contraseña actual. «Salir» cierra tu sesión.</li>
        <li><strong>Tu sesión</strong> dura 30 días en ese navegador; después vuelve a pedirte la contraseña. Al cambiar tu contraseña se cierran tus sesiones en otros navegadores.</li>
        <li>Si alguna vez ves <strong>«No se puede leer la base de datos»</strong> o «No se ha podido guardar», espera unos segundos y vuelve a intentarlo: no se ha guardado nada a medias.</li>
        ${si(v.admin, html`<li><strong>Como Admin</strong>: en Configuración › Personas, la ficha de cada persona tiene la tarjeta «Acceso» para generar su enlace (para el alta o para resetear la contraseña). Pásaselo solo a esa persona, por un canal en el que sepas que es ella: quien tenga el enlace puede poner la contraseña. Al usarlo se cierran sus sesiones abiertas. Para quitarle el acceso a alguien, pon su fecha de baja.</li>`)}
      </ul>`,
  },
  {
    id: 'mis-horas',
    titulo: 'Mis horas',
    para: 'todos',
    cuerpo: (v) => html`
      <p>Hoja semanal: una fila por cada combinación de proyecto, fase y actividad, y una casilla por día. Escribe horas decimales (<code>4,5</code>) u horas y minutos (<code>4:30</code>, <code>4h30m</code>). La nota de cada fila es opcional.</p>
      <h4>Cuántas horas puedes imputar</h4>
      <ul>
        <li>Cada día tiene un <strong>objetivo</strong> según tu jornada (la plantilla que te asigna el Admin, p. ej. una intensiva en verano), el calendario de tu oficina y tus ausencias.</li>
        <li><strong>Nunca se puede imputar más que el objetivo del día</strong>: no hay horas extra. Fines de semana, festivos y días de vacaciones no admiten horas.</li>
        <li>Si te pasas, el total del día se pone en rojo y no se puede guardar. Si algo no es válido, no se guarda nada de la semana.</li>
        <li>Al guardar, si la semana no está completa, te dice cuántas horas te faltan.</li>
        <li><strong>Dedicación por cliente</strong>: cada persona puede tener una dedicación a cada cliente, en % (p. ej. 50 % a un cliente y 50 % a otro) o en horas fijas por semana; las horas fijas se descuentan primero y los % se reparten el resto. Cada semana solo puedes imputar en proyectos de un cliente hasta lo que te corresponde; dentro de la semana repartes como quieras. Arriba ves, por cliente, lo imputado, el máximo y lo que te queda. Si te pasas, no se guarda nada. El trabajo transversal interno no cuenta para ningún cliente.</li>
        ${si(!v.imputa, html`<li><strong>No imputas horas</strong>: no tienes horas exigibles ni avisos de horas pendientes.</li>`)}
        ${si(v.manager, html`<li><strong>Quien no imputa horas</strong> (p. ej. los SM o Managers sin proyecto, marcado en su ficha) no tiene horas exigibles ni avisos de horas pendientes, y no puede imputar.</li>`)}
      </ul>
      <h4>Vacaciones y ausencias</h4>
      <p>También se registran aquí, como una fila más: salen solas si la semana tiene alguna, y si no, elige «Vacaciones (ausencia)», «Ausencia legal (ausencia)» o «Ausencia justificada (ausencia)» en el selector de proyecto y pulsa «+ Añadir fila». Escribe las horas de cada día: la jornada entera es un día completo, menos es parcial, y vacío la quita. No son horas trabajadas ni consumen presupuesto: reducen las horas exigibles del día. Las horas trabajadas más la ausencia no pueden pasar de la jornada del día. Es lo mismo que registrarlas en Mi calendario.</p>
      <h4>Añadir filas</h4>
      <p>En la barra de encima de la hoja eliges proyecto, fase y actividad y pulsas «+ Añadir fila». También puedes repetir las filas de la semana anterior o añadir con un clic tus combinaciones frecuentes. Al añadir una fila la página se recarga: si has escrito horas sin guardar, el navegador te avisará. También te avisa si sales de Mis horas con horas escritas o filas añadidas sin guardar.</p>
      <p>Aparecen los proyectos en los que puedes imputar: los que tienes asignados, los de tus squads (puedes estar en varios) y el trabajo transversal (reuniones cross, gestión interna y formación). Los proyectos cerrados no admiten horas.</p>
      <p>El <strong>perfil</strong> no se elige: es el de tu ficha y se guarda en cada registro.</p>
      <h4>Semanas pasadas</h4>
      <p>Se ven en solo lectura. Para corregirlas, pulsa «Editar semana» después de marcar que avisarás al Lead de tu squad de los cambios. El motivo es obligatorio, queda en el historial y los Leads de tu squad lo ven en sus avisos.</p>
      <p class="muted">Consejo: con las flechas ↑ ↓ te mueves entre filas del mismo día.</p>`,
  },
  {
    id: 'mi-calendario',
    titulo: 'Mi calendario: vacaciones y ausencias',
    para: 'todos',
    cuerpo: () => html`
      <p>Arriba está el formulario para <strong>registrar vacaciones o una ausencia</strong>. Debajo ves las horas que te faltan este mes, y por separado las horas (y días) de vacaciones y de ausencias que has registrado en él.</p>
      <p>Vista del mes, con el nombre del mes en grande y flechas para ir al anterior o al siguiente. Cada día muestra las horas imputadas sobre su objetivo y se colorea según su tipo, como explica la leyenda de encima: imputado completo (verde), faltan horas (borde rojo), vacaciones (amarillo), ausencia legal (azul grisáceo), ausencia justificada (rosa), festivo (violeta, con su nombre), fin de semana (gris rayado), días por venir y días sin configurar (ámbar: falta tu jornada, tu oficina o el calendario del año). Hoy se marca con un contorno. Pulsa un día para ir a su semana en Mis horas.</p>
      <h4>Tipos de ausencia</h4>
      <ul>
        <li>Hay tres: <strong>vacaciones</strong>, <strong>ausencia legal</strong> (un permiso, p. ej. una gestión o una mudanza) y <strong>ausencia justificada</strong> (cualquier otra, p. ej. una baja). Los tres funcionan igual: reducen las horas exigibles y no son horas trabajadas.</li>
        <li><strong>Tempo no guarda el motivo</strong> de ninguna ausencia ni notas: solo el tipo, las fechas y las horas. No hace falta ningún dato médico.</li>
        <li>Se registran directamente, sin aprobación (ya se aprueban fuera). Indica tipo y fechas; para una ausencia parcial, las horas.</li>
        <li><strong>Fechas</strong>: pulsa el campo y, en el calendario que se abre, el primer día y luego el último; el tramo queda marcado y el campo dice cuántos días laborables son. Los fines de semana y festivos (subrayados) del intervalo se omiten. Para un solo día, pulsa dos veces el mismo.</li>
        <li>No se pueden registrar en un día que ya tiene horas que superarían su nuevo objetivo: quita antes esas horas.</li>
        <li>Al final de la página está la lista de las del mes; «Quitar» borra una.</li>
      </ul>
      <p>Los meses no se cierran: las semanas pasadas se corrigen desde Mis horas con «Editar semana», con motivo y aviso al Lead.</p>`,
  },
  {
    id: 'avisos',
    titulo: 'Avisos',
    para: 'todos',
    cuerpo: (v) => html`
      <p>Se calculan al abrir la página, explican su causa y solo muestran lo que puedes ver. Se abren con la <strong>campana 🔔</strong> de arriba, que muestra una bolita con cuántos avisos tienes: roja si alguno es urgente (por ejemplo, horas pendientes fuera de plazo) y amarilla si no. Cuando hay muchos del mismo tipo (por ejemplo, avances que faltan esta semana), salen en uno solo con el número y un enlace a la lista.</p>
      <ul>
        ${si(v.imputa, html`<li>Días con horas pendientes una vez pasado el plazo de imputación (${par(config('plazo_imputacion_dias'), 2)} días).</li>`)}
        <li>Días sin configuración laboral (falta tu jornada, tu oficina o el calendario del año).</li>
        ${si(v.lead, html`<li>Proyectos con avance semanal ${v.manager ? '' : 'de los que puedes poner el % '}a los que les falta el de esta semana (en ámbar antes del jueves a las 12:00, en rojo después); personas de ${v.manager ? 'los squads' : 'tu squad'} con días pendientes; y correcciones de semanas pasadas.</li>`)}
        ${si(v.lead && !v.manager, html`<li>Durante dos semanas y solo como información, tus avances que un Manager ha ajustado (con el % que pusiste, el nuevo y el comentario). No tienes que hacer nada.</li>`)}
        ${si(v.manager, html`<li>Avances de Leads pendientes de validar (primero los de sus squads); proyectos en curso que han consumido por encima de los MD contratados, bolsas por encima del ${par(config('alerta_consumo_pct'), 80)} % y entregables que consumen más de lo que justifica su % done (más del ${par(config('alerta_desvio_pct'), 10)} % de su Planned); y avance sin actualizar en más de ${par(config('alerta_avance_dias'), 30)} días.</li>`)}
        ${si(v.admin, html`<li>Personas que han pedido una contraseña nueva.</li>`)}
      </ul>
      ${si(v.admin, html`<p class="muted">Los umbrales se cambian en Configuración › General.</p>`)}`,
  },
  {
    id: 'equipo',
    titulo: 'Equipo: horas del squad',
    para: 'equipo',
    cuerpo: (v) => html`
      <p>Ves día a día a ${v.manager || v.cross ? 'todas las personas' : 'las personas de tus squads'}. Elige el periodo con las pestañas (esta semana, semana anterior, este mes, mes anterior, últimas 4 semanas o personalizado) y filtra por oficina o solo incidencias.</p>
      <ul>
        <li>Colores: verde completo, rojo pendiente, ámbar sin configurar. «A» es ausencia o vacaciones y «F» festivo. Hoy y los días futuros se muestran sin color y no cuentan como pendientes.</li>
        <li>Pulsa una celda para ver la hoja de horas de esa persona en solo lectura, y su nombre para ver su calendario.</li>
        <li>Se exporta a CSV con el detalle por día.</li>
      </ul>`,
  },
  {
    id: 'proyectos',
    titulo: 'Proyectos: la cartera',
    para: 'equipo',
    cuerpo: (v) => html`
      <p>Lista de los proyectos que puedes ver, con el lenguaje de seguimiento de toda la app: <strong>Planned</strong> (MD contratados), ${v.manager ? html`<strong>Actual</strong>, <strong>Remaining</strong>, <strong>% done</strong> y el <strong>desvío</strong>` : html`<strong>Consumido</strong> (horas imputadas y ajustes), <strong>% consumido</strong> y <strong>% done</strong>`}. Los proyectos con varias líneas (por ejemplo, Web y App) indican cuántas tienen y salen plegados: se despliegan con ▸. Debajo del nombre salen los avisos de consumo del proyecto.</p>
      <ul>
        <li>Ves ${v.manager || v.cross ? 'todos los proyectos' : 'tus proyectos: los asignados, los de tus squads y el trabajo transversal'}.</li>
        <li><strong>Filtros</strong>: a la vista, buscar (nombre, código o cliente), estado (por defecto, los activos: sin cerrados ni cancelados) y squad. El resto (modalidad, cliente, responsable y fechas) está en «Más filtros».</li>
        <li><strong>Columnas</strong>: elige qué columnas ver y en qué orden: arrástralas en la lista o usa ↑ ↓. El nombre del proyecto se ve siempre, a la izquierda. Puedes añadir responsable, modalidad${v.manager ? ', consumido, % consumido y ETC' : ''}, y las mismas cifras <strong>en horas</strong> además de en MD (Planned h, Consumido h${v.manager ? ', Actual h, Remaining h, ETC h y Desvío h' : ''}; horas = MD × H del proyecto). Se guarda para ti y «Restablecer» vuelve a las de por defecto.</li>
        <li><strong>Desplegar</strong>: con ▸ junto al nombre ves las líneas del proyecto (si tiene varias) y su desglose por fase y perfil (p. ej. «UAT · FE»): estimado y consumido en MD y en horas, lo que queda y la diferencia (consumido − estimado; en rojo si se ha pasado). «Desplegar todos» y «Plegar todos» lo hacen con toda la lista.</li>
        <li><strong>Ordenar</strong>: pulsa la cabecera de una columna para ordenar por ella; otra vez, al revés (▲ ▼). Con «Manual» puedes mover cada proyecto arrastrándolo o con ↑ ↓. «Por nombre» vuelve al orden alfabético. El orden que elijas se recuerda para ti.</li>
        <li>Exportar CSV descarga lo que estás viendo, con los filtros y la unidad.</li>
        ${si(v.manager, html`<li>Crea proyectos con «Nuevo proyecto». Arriba ves los totales: Planned, Actual y Remaining.</li>`)}
      </ul>`,
  },
  {
    id: 'calculos',
    titulo: 'Cómo se calculan los indicadores',
    para: 'equipo',
    cuerpo: (v) => html`
      <ul>
        <li><strong>MD</strong> (jornada de proyecto) = horas ÷ H, donde H son las horas por MD del proyecto (${par(config('horas_por_md'), 8.4)} por defecto). No tiene que ver con tu jornada diaria.</li>
        <li><strong>Planned</strong> = MD contratados de la versión vigente del presupuesto.</li>
        <li><strong>Consumido</strong> = horas imputadas + ajustes de trabajo ya realizado, en MD. <strong>% consumido</strong> = Consumido ÷ Planned (en una bolsa es su avance y puede pasar del 100 %).</li>
        <li><strong>% done</strong> (solo entregables) = el avance real que indica el Lead o el Manager.</li>
        ${si(v.manager, html`<li><strong>Actual</strong> = Consumido + desvío; <strong>Remaining</strong> = Planned − Actual; <strong>ETC</strong> = Planned × (1 − % done validado). Ver «Desvío: Actual, ETC y Remaining».</li>`)}
        <li><strong>Avisos</strong>: consumido por encima de los MD contratados, bolsa casi agotada y entregable que consume más de lo que justifica su % done (Consumido − Planned × % done).</li>
        <li>Los porcentajes de la cartera se calculan con los totales, no como media de porcentajes.</li>
      </ul>`,
  },
  {
    id: 'ficha-proyecto',
    titulo: 'La ficha de un proyecto',
    para: 'equipo',
    cuerpo: (v) => html`
      <ul>
        <li><strong>Resumen</strong>: datos del proyecto (con su código) y el seguimiento de cada línea: Planned, Consumido y % consumido, % done${v.manager ? ', desvío, Actual, ETC y Remaining' : ''}, con sus avisos.</li>
        <li><strong>Presupuesto</strong>: versiones del presupuesto de esfuerzo en MD. La inicial; una <em>ampliación comercial</em> cambia los MD contratados; una <em>reestimación técnica</em> cambia la estimación interna sin tocarlos. Incluye la estimación por fase y perfil.</li>
        <li><strong>Horas</strong>: horas imputadas, ajustes y consumido de cada línea, y el consumo por fase y perfil frente a la estimación, en MD y en horas. En secciones que se despliegan: por actividad y por mes, los registros (cada imputación con su persona, con filtros y exportación a CSV)${v.manager ? ', por persona, y los ajustes, traslados y repartos' : ''}. Las horas sin fase ni perfil aparecen como no clasificadas.</li>
        <li><strong>Avance</strong>: el % done de cada entregable, su historial con el estado de validación${v.manager ? ' y el desvío (añadir uno manual e historial)' : ''}.</li>
        ${si(v.manager, html`<li>Al final de la ficha, los enlaces a <strong>Equipo</strong> (asignaciones) e <strong>Historial</strong> de cambios.</li>`)}
      </ul>
      <p>Ves el detalle por persona en «Horas › Registros». La etiqueta «Avance semanal» indica que el proyecto pide el % de avance cada semana.</p>`,
  },
  {
    id: 'avance-semanal',
    titulo: 'Avance semanal',
    para: 'equipo',
    cuerpo: (v) => html`
      <p>Los proyectos marcados con «Avance semanal» piden el <strong>% de avance real de sus entregables cada semana, antes del jueves a las 12:00</strong> (hora de Madrid).</p>
      <ul>
        <li><strong>Dónde</strong>: en «Avance semanal» del menú (también llegas con la campana de avisos). Una tabla con ${v.manager ? 'todos los entregables en curso' : 'los entregables en curso de los proyectos de los que eres responsable de avance (y, en los que no tienen responsable, los de tus squads)'}${v.cross ? '; aunque veas todos los proyectos, el avance solo lo pones en esos' : ''}, con los que faltan esta semana arriba. Escribe el nuevo % en los que quieras, con una nota opcional, y pulsa «Guardar avances» una sola vez. Solo se guardan las filas con un % nuevo. También se puede hacer desde la pestaña «Avance» de cada proyecto.</li>
        <li><strong>Si te equivocas</strong>: ${v.manager
          ? 'tu avance de esta semana aparece ya escrito en la tabla; cámbialo y guarda, y se corrige ese mismo avance en lugar de añadir otro.'
          : 'mientras tu avance de esta semana siga pendiente de validar, aparece ya escrito en la tabla; cámbialo y guarda, y se corrige ese mismo avance en lugar de añadir otro. Si un Manager ya lo ha validado, el cambio se registra como un avance nuevo, pendiente de validar.'}</li>
        ${si(v.manager, html`<li><strong>Validar</strong>: en la misma tabla ves todos los entregables, con los que faltan y los pendientes de validar arriba. Puedes añadir el avance de los que el Lead no ha puesto (queda validado) y decidir los pendientes de los Leads sin entrar en cada proyecto: <strong>✓ Validar</strong> lo valida al momento y <strong>✎ Ajustar</strong> pide el % correcto y un comentario opcional: queda validado con ese %, se guarda el original y el Lead recibe un aviso informativo. Si hay varios pendientes, «✓ Validar todos los pendientes» los valida tal cual.</li>`)}
        <li><strong>Bajar un avance</strong>: si pones un % menor que el último guardado de ese proyecto (desde aquí, desde la ficha del proyecto o al ajustar), se avisa de que estás reduciendo el avance, de cuánto a cuánto, y se pide confirmar antes de guardar.</li>
        <li><strong>Responsable de avance</strong>: cada proyecto tiene una persona que pone su % (normalmente el PO de su squad); solo a ella le llega el aviso. Se ve en la ficha del proyecto${v.manager ? ' y se cambia en «Editar ficha y líneas»' : ''}. Si un proyecto no tiene responsable, lo puede poner cualquier Lead de sus squads. Los Managers pueden ponerlo siempre.</li>
        <li>Debajo están tus avances de las últimas semanas, con su estado.</li>
        <li>Mientras falte el de la semana, junto a «Avance semanal» en el menú aparece una bolita con cuántos faltan (roja pasado el plazo) y sale en Avisos: en ámbar hasta el jueves a las 12:00 y en rojo, «fuera de plazo», después.</li>
        ${v.manager
          ? html`<li>El % que introduce un Lead queda «pendiente de validar», aunque cuenta en los indicadores desde ese momento; el tuyo queda validado directamente. Lo valida el Manager asignado al squad del proyecto (o cualquier otro Manager), aquí o desde el proyecto.</li>`
          : html`<li><strong>Validación</strong>: tu % queda «pendiente de validar», aunque cuenta en los indicadores desde ese momento. Un Manager lo valida o lo ajusta; si lo ajusta, lo verás en Avisos y en tu lista de avances, sin tener que hacer nada.</li>
            <li>Los presupuestos, ajustes y desvíos los cambia el Manager.</li>`}
      </ul>`,
  },
  {
    id: 'squads',
    titulo: 'Squads',
    para: 'manager',
    cuerpo: () => html`
      <p>Un squad es un equipo con sus proyectos. Una persona puede estar en varios squads a la vez y un proyecto puede estar vinculado a varios squads: los miembros de todos ellos lo ven e imputan en él. Solo los ven los Managers. La página del squad muestra, para el periodo que elijas:</p>
      <ul>
        <li>horas y MD de sus miembros, y qué parte cae en proyectos del squad;</li>
        <li>sus proyectos con Planned, Consumido, % consumido y % done, y el desvío, Actual y Remaining;</li>
        <li>en qué proyectos imputan sus miembros, marcando los de fuera del squad;</li>
        <li>sus miembros, con los otros squads en los que está cada uno («También en») y sus horas; los antiguos miembros, plegados al final.</li>
      </ul>
      <p>Cada squad tiene un <strong>Manager asignado</strong>, que valida los avances que introducen sus Leads.</p>
      <p><strong>Gestión</strong>, en la misma página del squad:</p>
      <ul>
        <li><strong>Añadir personas</strong>: despliega la lista, busca por nombre, marca varias y elige la fecha de entrada. Añadirla no la saca de otros squads.</li>
        <li><strong>Sacar personas</strong>: marca las casillas de la tabla de miembros, elige la fecha de salida (su último día en el squad) y pulsa «Sacar a los marcados». Su historial se conserva. Si sale el mismo día en que entró, se entiende que se añadió por error y se borra.</li>
        <li><strong>Vincular y desvincular proyectos</strong>: igual, con casillas. Al desvincular, los miembros dejan de verlo salvo que lo tengan asignado o por otro squad.</li>
        <li>Un squad cross no tiene proyectos vinculados: sus Leads ven todos.</li>
      </ul>`,
  },
  {
    id: 'desvio',
    titulo: 'Desvío: Actual, ETC y Remaining',
    para: 'manager',
    cuerpo: () => html`
      <p>Es lo que se presenta al cliente en el avance de los proyectos, y solo lo ven los Managers: en el resumen de la ficha del proyecto, en su pestaña «Avance» y en las columnas Desvío, Actual y Remaining de la cartera y de los squads.</p>
      <ul>
        <li><strong>Consumido</strong>: MD de las horas imputadas, más los ajustes de trabajo realizado.</li>
        <li><strong>Desvío</strong>: MD que el Manager suma o resta, con signo. Negativo = se ha trabajado más de lo que justifica el avance; positivo = menos, o margen que el Manager deja a propósito.</li>
        <li><strong>Actual MD</strong> = Consumido + desvío.</li>
        <li><strong>ETC</strong> (solo entregables) = Planned × (1 − % done validado). Se calcula solo, con el último avance validado por un Manager.</li>
        <li><strong>Remaining</strong> = Planned − Actual MD. Es lo que el equipo ve que queda.</li>
      </ul>
      <p>Cuando hay un avance validado de un entregable y el Remaining no cuadra con el ETC, la pestaña «Avance» del proyecto muestra la <strong>propuesta de desvío</strong>: la que los iguala. Por ejemplo, un entregable de 100 MD al 30 % con 40 MD consumidos: ETC 70, Remaining 60, se proponen −10 MD. Puedes <strong>aplicarla</strong> (con la cifra que quieras) o <strong>descartarla</strong>; una vez decidida no se vuelve a proponer hasta el siguiente avance validado. La tolerancia (Configuración › General) es la diferencia por debajo de la cual no se propone nada.</p>
      <p>Además, el <strong>desvío manual</strong>, en cualquier proyecto (también en bolsas), con motivo: por ejemplo, un desvío positivo en un proyecto que va holgado para compensar el negativo de otro.</p>
      <p>El desvío no cambia el consumido ni el % consumido. Todo queda en el historial del proyecto.</p>`,
  },
  {
    id: 'gestion-proyecto',
    titulo: 'Gestionar proyectos',
    para: 'manager',
    cuerpo: () => html`
      <ul>
        <li><strong>Nuevo proyecto y Editar ficha y líneas</strong>: nombre, cliente (de la lista cerrada de Configuración › Catálogos), responsable (solo un Manager), <strong>responsable del avance</strong> (quien pone el % cada semana, normalmente el PO; vacío = los Leads de sus squads), estado, squads, avance semanal, H por MD y líneas de trabajo con su modalidad (un proyecto puede dividirse en líneas, p. ej. iOS y Android, cada una con su presupuesto y avance; al crearlo se crea la primera, «General» por defecto). El <strong>código</strong> (PRJ-…) lo pone Tempo al crear el proyecto y no cambia: es la clave para cruzar la exportación. Al crearlo también puedes poner la <strong>estimación inicial</strong> (opcional): MD contratados, estimación interna y la tabla de MD por fase y perfil. Los estados son Planificación, Listo, En curso, En pausa, Cerrado o Cancelado. Cerrar, cancelar o reabrir pide motivo; un proyecto cerrado no admite horas. Cambiar H en un proyecto con horas también pide motivo.</li>
        <li><strong>Presupuesto</strong>: nuevas versiones (ampliación o reestimación), cada una con su estimación por fase y perfil: una tabla de fases (Definición, Desarrollo, SIT, UAT) por perfiles (PO, FE, BE, QA, iOS, Android…) con los MD que necesita cada perfil en cada fase. «+ Añadir fase» y «+ Añadir perfil» añaden una del catálogo o una nueva escribiendo su nombre, y la × junto a un nombre la quita. «⟲ Girar» cambia filas por columnas; se recuerda para ti. Si dejas vacía la estimación interna, es la suma de la tabla; si la indicas, la tabla no puede superarla. El desglose de la versión vigente también se puede corregir sin crear otra versión.</li>
        <li><strong>Horas › Ajustes, traslados y repartos</strong>: correcciones con signo, horas sin registro detallado y saldos iniciales; <em>traslados</em> a otra línea o proyecto (quitan del origen y suman en el destino); y <em>repartos</em> de un total entre líneas por porcentaje, que conservan el total exacto.</li>
        <li><strong>Avance</strong>: % done (el tuyo nace validado), validación de los avances de los Leads y <strong>desvío</strong> (ver «Desvío: Actual, ETC y Remaining»).</li>
        <li><strong>Equipo</strong> (enlace al final de la ficha): asignaciones con fechas. Dan acceso al proyecto; las personas de sus squads ya lo tienen sin asignarlas.</li>
        <li><strong>Historial</strong> (enlace al final de la ficha): quién cambió qué, cuándo y por qué.</li>
      </ul>`,
  },
  {
    id: 'configuracion',
    titulo: 'Configuración',
    para: 'admin',
    cuerpo: () => html`
      <ul>
        <li><strong>Personas</strong>: nombre, <strong>usuario</strong> (del tipo nombre.apellido; si lo dejas vacío al crearla se propone a partir del nombre), fechas de alta y baja, tipo de usuario (Equipo, Lead o Manager), si es <strong>Admin</strong> (solo Managers; nadie se lo quita a sí mismo) y perfil profesional. No se guarda la empresa ni el email de nadie. La columna <strong>Acceso</strong> dice si tiene contraseña, si tiene un enlace sin usar o si aún no tiene. En su ficha, «Acceso» genera el enlace para crear o cambiar la contraseña: se muestra una vez para copiarlo y pasárselo por Teams (sirve una sola vez y caduca en 72 horas). «Enlaces para quien no tiene contraseña» los genera de golpe para todos. Si alguien pide una contraseña nueva, sale arriba en Personas y en tus avisos. La <strong>oficina</strong> (que fija el calendario de festivos) y la <strong>jornada</strong> se asignan con fecha de inicio. Nadie puede cambiarse su propio tipo de usuario. Cada persona indica si <strong>imputa horas</strong> o no, y su <strong>dedicación por cliente</strong> (% o horas fijas por periodos): limita cuánto imputa cada semana en cada cliente. Los squads de cada persona también se gestionan desde su ficha.</li>
        <li><strong>Catálogos</strong>: clientes (la lista cerrada que se elige en cada proyecto; renombrar uno lo cambia en sus proyectos), perfiles, fases y actividades. La cifra junto a cada valor es cuántos registros de horas lo usan (en clientes, cuántos proyectos). Los valores no se borran, se desactivan.</li>
        <li><strong>Jornadas</strong>: horas por día de cada plantilla y periodos especiales como la intensiva. Cambiar una plantilla afecta a todas las fechas; para un cambio desde una fecha, asigna otra plantilla a la persona.</li>
        <li><strong>Calendarios</strong>: festivos por oficina y año. Un calendario sin revisar deja los días como «sin configurar».</li>
        <li><strong>General</strong>: H por defecto, plazo de imputación, umbrales de avisos, tolerancia del desvío (en MD) y copia de seguridad (descarga toda la base de datos en un fichero, con los nombres y las horas de todos: guárdalo en un sitio seguro).</li>
        <li><strong>Exportación</strong>: ver «Exportar los datos».</li>
      </ul>`,
  },
  {
    id: 'exportacion',
    titulo: 'Exportar los datos',
    para: 'admin',
    cuerpo: () => html`
      <p>En Configuración › Exportación se descarga un Excel con <strong>todo el histórico</strong> de Tempo, una hoja por tipo de dato: personas, proyectos, líneas (con su seguimiento a hoy), horas, ajustes, ausencias, avances, desvíos y la capacidad de cada persona por mes. Es el fichero con el que se nutre la parte económica, que no está en Tempo.</p>
      <ul>
        <li>Las claves para cruzarlo con otros ficheros son el <strong>usuario</strong> de cada persona y el <strong>código</strong> de cada proyecto: los nombres pueden cambiar.</li>
        <li>Cada descarga trae todo desde el principio, así que sustituye a la anterior.</li>
        <li>Horas en horas decimales; MD = horas ÷ H del proyecto; fechas AAAA-MM-DD.</li>
        <li>Solo lo descargan los Admins y cada descarga queda en el historial. Contiene datos personales (nombres, horas y ausencias): guárdalo solo donde corresponda.</li>
      </ul>`,
  },
];

ruta('/ayuda', (ctx) => {
  const u = ctx.user ;
  const v        = { u, lead: veEquipo(u), manager: esManager(u), admin: esAdmin(u), cross: esLeadCross(u), imputa: get                    ('SELECT imputa FROM personas WHERE id = ?', u.id)?.imputa !== 0 };
  const visibles = SECCIONES.filter((s) => aplica(u, s.para));
  const cuerpo = html`
    <h1>Ayuda</h1>
    <p class="sub">Lo que aplica a tu tipo de usuario: <strong>${NOMBRE_ROL[u.rol]}${v.cross ? ' cross' : ''}${v.admin ? ' · Admin' : ''}</strong>. <a href="/tutorial/empezar">Ver el tutorial</a></p>
    <div class="tarjeta"><ul style="margin:4px 0;padding-left:18px;columns:2 260px">${visibles.map((s) => html`<li><a href="#${s.id}">${s.titulo}</a></li>`)}</ul></div>
    ${visibles.map(
      (s) => html`<section class="tarjeta ayuda" id="${s.id}">
        <h2>${s.titulo}</h2>
        ${s.cuerpo(v)}
      </section>`,
    )}`;
  return htmlResp(pagina(ctx, 'Ayuda', cuerpo, { activo: 'ayuda' }));
});


};
fabricas["paginas/config.js"] = async function (__cargar, __exports) {
  const db = (await __cargar("db.js"))["db"];
  const all = (await __cargar("db.js"))["all"];
  const auditar = (await __cargar("db.js"))["auditar"];
  const config = (await __cargar("db.js"))["config"];
  const get = (await __cargar("db.js"))["get"];
  const modoReplica = (await __cargar("db.js"))["modoReplica"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
  const ruta = (await __cargar("http.js"))["get"];
  const post = (await __cargar("http.js"))["post"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const redirigir = (await __cargar("http.js"))["redirigir"];
  const conAviso = (await __cargar("http.js"))["conAviso"];
  const descarga = (await __cargar("http.js"))["descarga"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const noEncontrado = (await __cargar("http.js"))["noEncontrado"];
  const prohibido = (await __cargar("http.js"))["prohibido"];
  const exigir = (await __cargar("auth.js"))["exigir"];
  const puede = (await __cargar("auth.js"))["puede"];
  const NOMBRE_ROL = (await __cargar("auth.js"))["NOMBRE_ROL"];
  const html = (await __cargar("html.js"))["html"];
  const opciones = (await __cargar("html.js"))["opciones"];
  const chip = (await __cargar("html.js"))["chip"];
  const fecha = (await __cargar("html.js"))["fecha"];
  const numInput = (await __cargar("html.js"))["numInput"];
  const parseNumero = (await __cargar("html.js"))["parseNumero"];
  const raw = (await __cargar("html.js"))["raw"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const tabs = (await __cargar("vistas/layout.js"))["tabs"];
  const esFechaValida = (await __cargar("domain/fechas.js"))["esFechaValida"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const sumarDias = (await __cargar("domain/fechas.js"))["sumarDias"];
  const formatFecha = (await __cargar("domain/fechas.js"))["formatFecha"];
  const horasAMh = (await __cargar("domain/horas.js"))["horasAMh"];
  const mhAHoras = (await __cargar("domain/horas.js"))["mhAHoras"];
  const invalidarCaches = (await __cargar("servicios/cumplimiento.js"))["invalidarCaches"];
  const dedicacionEn = (await __cargar("servicios/dedicacion.js"))["dedicacionEn"];
  const dedicacionesDe = (await __cargar("servicios/dedicacion.js"))["dedicacionesDe"];
  const textoDedicacion = (await __cargar("servicios/dedicacion.js"))["textoDedicacion"];
  const sembrar = (await __cargar("seed.js"))["sembrar"];
  const COLUMNAS_EXPORTACION = (await __cargar("servicios/exportacion.js"))["COLUMNAS_EXPORTACION"];
  const ficheroExportacion = (await __cargar("servicios/exportacion.js"))["ficheroExportacion"];
  const nombreExportacion = (await __cargar("servicios/exportacion.js"))["nombreExportacion"];
  const VERSION_EXPORTACION = (await __cargar("servicios/exportacion.js"))["VERSION_EXPORTACION"];
  const estadosAcceso = (await __cargar("servicios/acceso.js"))["estadosAcceso"];
  const generarEnlace = (await __cargar("servicios/acceso.js"))["generarEnlace"];
  const modoDemo = (await __cargar("servicios/acceso.js"))["modoDemo"];
  const solicitudesPendientes = (await __cargar("servicios/acceso.js"))["solicitudesPendientes"];
  const TEXTO_ACCESO = (await __cargar("servicios/acceso.js"))["TEXTO_ACCESO"];
  const usuarioPropuesto = (await __cargar("servicios/acceso.js"))["usuarioPropuesto"];
  const usuarioValido = (await __cargar("servicios/acceso.js"))["usuarioValido"];
// Configuración (solo Admin): personas, su acceso y sus vigencias, catálogos, jornadas, calendarios,
// parámetros generales y copia de seguridad.

















// Administración: solo los Managers marcados como Admin.
function exigirConfig(u                )                       {
  if (!puede(u, 'admin')) throw prohibido('La configuración la gestiona un Admin');
}

function marco(ctx     , activo        , titulo        , cuerpo     )      {
  const u = ctx.user ;
  const items                              = [];
  if (puede(u, 'admin'))
    items.push(
      ['/config/personas', 'Personas', activo === 'personas'],
      ['/config/catalogos', 'Catálogos', activo === 'catalogos'],
      ['/config/jornadas', 'Jornadas', activo === 'jornadas'],
      ['/config/calendarios', 'Calendarios', activo === 'calendarios'],
      ['/config/general', 'General', activo === 'general'],
      ['/config/exportacion', 'Exportación', activo === 'exportacion'],
    );
  return pagina(ctx, titulo, html`<h1>Configuración</h1>${tabs(items)}${cuerpo}`, { activo: 'config', ancho: true });
}

const texto = (ctx     , k        ) => (ctx.form.get(k) ?? '').trim();
const fechaO = (ctx     , k        ) => (esFechaValida(texto(ctx, k)) ? texto(ctx, k) : null);

ruta('/config', (ctx) => {
  exigirConfig(ctx.user);
  return redirigir('/config/personas');
});

// ── Vigencias ───────────────────────────────────────────────────────────────

                                                               

// Añade un periodo que empieza en `desde` y cierra el periodo abierto anterior el día previo.
// No admite solapes con periodos que empiecen después.
function nuevaVigencia(tabla        , campoPersona        , personaId        , desde        , hasta               , valores                         ) {
  const previos = all     (`SELECT id, desde, hasta FROM ${tabla} WHERE ${campoPersona} = ? ORDER BY desde`, personaId);
  if (previos.some((p) => p.desde >= desde)) throw peticionInvalida('Ya hay un periodo que empieza en esa fecha o después: no pueden solaparse');
  for (const p of previos) {
    if (p.hasta === null || p.hasta >= desde) run(`UPDATE ${tabla} SET hasta = ? WHERE id = ?`, sumarDias(desde, -1), p.id);
  }
  const campos = Object.keys(valores);
  return run(
    `INSERT INTO ${tabla} (${campoPersona}, desde, hasta, ${campos.join(', ')}) VALUES (?, ?, ?, ${campos.map(() => '?').join(', ')})`,
    personaId,
    desde,
    hasta,
    ...(Object.values(valores)                              ),
  );
}

function tablaVigencias(filas                                   , titulo        )      {
  return html`<table><thead><tr><th>${titulo}</th><th>Desde</th><th>Hasta</th></tr></thead><tbody>
    ${filas.length ? filas.map((f) => html`<tr><td>${f.valor}</td><td>${fecha(f.desde)}</td><td>${f.hasta ? fecha(f.hasta) : html`<span class="muted">vigente</span>`}</td></tr>`) : html`<tr><td colspan="3" class="muted">Sin datos</td></tr>`}
  </tbody></table>`;
}

// ── Personas ────────────────────────────────────────────────────────────────

ruta('/config/personas', (ctx) => {
  const u = ctx.user;
  exigirConfig(u);
  const hoy = hoyMadrid();
  const q = (ctx.query.get('q') ?? '').toLowerCase();
  const personas = all                                                                                                                                                                                 (
    `SELECT p.id, p.nombre, p.usuario, p.rol, p.admin, p.baja,
       (SELECT GROUP_CONCAT(s.nombre, ', ') FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id WHERE ps.persona_id = p.id AND ps.desde <= ?1 AND (ps.hasta IS NULL OR ps.hasta >= ?1)) AS squads,
       (SELECT o.nombre FROM persona_oficinas x JOIN oficinas o ON o.id = x.oficina_id WHERE x.persona_id = p.id AND x.desde <= ?1 AND (x.hasta IS NULL OR x.hasta >= ?1)) AS oficina,
       (SELECT j.nombre FROM persona_jornadas x JOIN jornadas j ON j.id = x.jornada_id WHERE x.persona_id = p.id AND x.desde <= ?1 AND (x.hasta IS NULL OR x.hasta >= ?1)) AS jornada
     FROM personas p ORDER BY p.nombre`,
    hoy,
  ).filter((p) => !q || `${p.nombre} ${p.usuario}`.toLowerCase().includes(q));
  const acceso = estadosAcceso();
  const solicitudes = solicitudesPendientes();
  const sinClave = personas.filter((p) => (!p.baja || p.baja >= hoy) && acceso.get(p.id) === 'sin_clave').length;
  const cuerpo = html`
    ${solicitudes.length
      ? html`<div class="aviso aviso-aviso" role="status">Han pedido una contraseña nueva: ${solicitudes.map((x, i) => html`${i ? ', ' : ''}<a href="/config/personas/${x.persona_id}#acceso">${x.nombre}</a>`)}. Genera su enlace desde su ficha y pásaselo.</div>`
      : ''}
    <div class="entre"><form class="filtros" method="get"><div class="texto"><label>Buscar</label><input type="search" name="q" value="${ctx.query.get('q') ?? ''}"></div><div><button class="boton sec">Buscar</button></div></form>
      <div class="acciones">
        ${sinClave ? html`<form method="post" action="/config/personas/enlaces" data-confirmar="Se generará un enlace de un solo uso para cada una de las ${sinClave} personas sin contraseña. ¿Continuar?"><button class="boton sec">Enlaces para quien no tiene contraseña (${sinClave})</button></form>` : ''}
        <a class="boton" href="/config/personas/nueva">Nueva persona</a></div></div>
    <div class="tabla-envoltura"><table><thead><tr><th>Nombre</th><th>Oficina</th><th>Jornada</th><th>Tipo de usuario</th><th>Acceso</th><th>Squad</th></tr></thead>
    <tbody>${personas.map((p) => {
      return html`<tr><td><a href="/config/personas/${p.id}">${p.nombre}</a>${p.baja && p.baja < hoy ? html` ${chip('Dada de baja', 'neutro')}` : ''}<div class="muted peq">${p.usuario}</div></td>
        <td>${p.oficina ?? chip('Falta', 'aviso')}</td><td class="peq">${p.jornada ?? chip('Falta', 'aviso')}</td>
        <td>${NOMBRE_ROL[p.rol]}${p.admin ? html` ${chip('Admin', 'info')}` : ''}</td><td>${chipAcceso(acceso.get(p.id) ?? 'sin_clave')}</td><td class="peq">${p.squads ?? chip('Sin squad', 'aviso')}</td></tr>`;
    })}</tbody></table></div>`;
  return htmlResp(marco(ctx, 'personas', 'Personas', cuerpo));
});

const chipAcceso = (e              ) => chip(TEXTO_ACCESO[e], e === 'activo' ? 'ok' : e === 'enlace' ? 'info' : 'neutro');

// Enlace completo para crear o cambiar la contraseña. En la versión publicada, con su dirección fija
// (TEMPO_URL), para no depender de la cabecera Host de la petición.
function urlEnlace(ctx     , token        )         {
  if (process.env.TEMPO_URL) return `${process.env.TEMPO_URL.replace(/\/$/, '')}/clave/${token}`;
  const proto = String(ctx.req.headers['x-forwarded-proto'] ?? 'http').split(',')[0];
  return `${proto}://${ctx.req.headers.host ?? 'localhost:3000'}/clave/${token}`;
}

// Campo con el enlace y botón para copiarlo (app.js: .enlace-copiable).
const copiable = (url        ) =>
  html`<div class="enlace-copiable"><input type="text" value="${url}" readonly aria-label="Enlace"><button type="button" class="boton sec peq" data-copiar>Copiar</button></div>`;

// Enlace de una persona: se muestra una sola vez para copiarlo y pasárselo (no se envía ningún correo).
post('/config/personas/:id/enlace', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const p = get                                                                      ('SELECT id, nombre, usuario, baja FROM personas WHERE id = ?', Number(ctx.params.id));
  if (!p) throw noEncontrado();
  if (p.baja && p.baja < hoyMadrid()) throw peticionInvalida('Esta persona está dada de baja');
  const { token, expira } = generarEnlace(p.id, u.id);
  const cuerpo = html`<p class="muted peq"><a href="/config/personas">Personas</a> › <a href="/config/personas/${p.id}">${p.nombre}</a> ›</p>
    <div class="tarjeta" style="max-width:720px"><h2 style="margin-top:0">Enlace para ${p.nombre}</h2>
      <p>Cópialo y pásaselo por Teams o en persona. Con él crea su contraseña (o una nueva si la ha olvidado) y entra con el usuario <strong>${p.usuario}</strong>.</p>
      <p class="peq muted">Pásaselo solo a esa persona, por un canal en el que sepas que es ella: quien tenga el enlace puede poner la contraseña.</p>
      ${copiable(urlEnlace(ctx, token))}
      <p class="peq muted">Sirve una sola vez y caduca el ${expira.slice(0, 16)} (UTC). Si generas otro, este deja de valer. Por seguridad no se vuelve a mostrar.</p>
      <p><a class="boton sec" href="/config/personas/${p.id}">Volver a la ficha</a></p></div>`;
  return htmlResp(marco(ctx, 'personas', `Enlace para ${p.nombre}`, cuerpo));
});

// Enlaces en bloque para todas las personas en activo que aún no tienen contraseña ni enlace vigente.
post('/config/personas/enlaces', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const acceso = estadosAcceso();
  const personas = all                                                 ("SELECT id, nombre, usuario FROM personas WHERE baja IS NULL OR baja >= date('now') ORDER BY nombre").filter(
    (p) => acceso.get(p.id) === 'sin_clave',
  );
  const filas = personas.map((p) => ({ ...p, url: urlEnlace(ctx, generarEnlace(p.id, u.id).token) }));
  const cuerpo = html`<p class="muted peq"><a href="/config/personas">Personas</a> ›</p>
    <div class="tarjeta"><h2 style="margin-top:0">Enlaces para crear la contraseña (${filas.length})</h2>
      <p>Pásale a cada persona el suyo, por Teams o en persona. Sirven una sola vez y caducan en 72 horas. Por seguridad no se vuelven a mostrar: si alguien lo pierde, genera otro desde su ficha.</p>
      <div class="tabla-envoltura"><table><thead><tr><th>Persona</th><th>Usuario</th><th>Enlace</th></tr></thead>
        <tbody>${filas.map((f) => html`<tr><td>${f.nombre}</td><td class="peq">${f.usuario}</td><td style="min-width:420px">${copiable(f.url)}</td></tr>`)}</tbody></table></div></div>`;
  return htmlResp(marco(ctx, 'personas', 'Enlaces de acceso', cuerpo));
});

function formPersona(ctx     , p                                ) {
  const oficinas = all                                ('SELECT id, nombre FROM oficinas WHERE activo = 1 ORDER BY nombre');
  const jornadas = all                                ('SELECT id, nombre FROM jornadas WHERE activo = 1 ORDER BY nombre');
  const perfiles = all                                ("SELECT id, nombre FROM catalogo WHERE tipo = 'perfil' AND activo = 1 ORDER BY orden");
  const propia = p?.id === ctx.user .id;
  return html`<form method="post" class="campos">
    <div><label>Nombre y apellidos</label><input type="text" name="nombre" required value="${p?.nombre ?? ''}"></div>
    <div><label>Usuario</label><input type="text" name="usuario" ${p ? '' : raw('placeholder="Vacío: nombre.apellido"')} value="${p?.usuario ?? ''}" autocapitalize="none" spellcheck="false" pattern="[a-z0-9][a-z0-9._\-]{1,39}">
      <div class="ayuda">Con el que entra, del tipo nombre.apellido: minúsculas, sin tildes ni espacios.${p ? '' : ' Si lo dejas vacío, se propone a partir del nombre.'}</div></div>
    <div><label>Alta</label><input type="date" name="alta" required value="${p?.alta ?? hoyMadrid()}"></div>
    <div><label>Baja</label><input type="date" name="baja" value="${p?.baja ?? ''}"></div>
    <div><label>Perfil profesional</label><select name="perfil_id">${opciones(perfiles.map((r) => ({ valor: r.id, texto: r.nombre })), p?.perfil_id          , '—')}</select>
      <div class="ayuda">Se aplica a todas sus horas; no lo elige al imputar.</div></div>
    <div><label>Tipo de usuario</label><select name="rol" ${propia ? raw('disabled') : ''}>${opciones(Object.entries(NOMBRE_ROL).map(([valor, texto]) => ({ valor, texto })), (p?.rol          ) ?? 'normal')}</select>
      <div class="ayuda">Equipo: imputa sus horas y registra sus ausencias. Lead: además ve las horas de su squad y sus proyectos y pone el avance semanal. Manager: proyectos, squads, avance y desvío.</div>
      ${propia ? html`<div class="ayuda">No puedes cambiar tu propio tipo de usuario.</div>` : ''}</div>
    <div><label>Administración</label><select name="admin" ${propia ? raw('disabled') : ''}>${opciones([{ valor: 0, texto: 'No' }, { valor: 1, texto: 'Sí: Admin' }], (p?.admin          ) ?? 0)}</select>
      <div class="ayuda">Solo para Managers: personas y sus accesos, catálogos, jornadas, calendarios y configuración.</div>
      ${propia ? html`<div class="ayuda">No puedes quitarte la administración a ti mismo.</div>` : ''}</div>
    <div><label>Imputación de horas</label><select name="imputa">${opciones([{ valor: 1, texto: 'Imputa horas' }, { valor: 0, texto: 'No imputa horas' }], (p?.imputa          ) ?? 1)}</select>
      <div class="ayuda">Quien no imputa (p. ej. SM o Managers sin proyecto) no tiene horas exigibles ni avisos de horas pendientes.</div></div>
    ${!p
      ? html`<div><label>Oficina</label><select name="oficina_id" required>${opciones(oficinas.map((o) => ({ valor: o.id, texto: o.nombre })), null, 'Elige…')}</select></div>
          <div><label>Jornada</label><select name="jornada_id" required>${opciones(jornadas.map((j) => ({ valor: j.id, texto: j.nombre })), null, 'Elige…')}</select></div>`
      : ''}
    <div class="campo-ancho"><button class="boton">${p ? 'Guardar datos' : 'Crear persona'}</button></div>
  </form>`;
}

function leerPersona(ctx     , actual                                                     ) {
  const u = ctx.user ;
  const propia = actual?.id === u.id;
  const rol = propia ? actual .rol : texto(ctx, 'rol');
  if (!['manager', 'lead', 'normal'].includes(rol)) throw peticionInvalida('Rol no válido');
  // Admin solo para Managers; nadie se quita la administración a sí mismo (siempre queda al menos uno).
  const admin = propia ? Number(actual .admin ?? 0) : texto(ctx, 'admin') === '1' ? 1 : 0;
  if (admin && rol !== 'manager') throw peticionInvalida('La administración solo es para Managers');
  const nombre = texto(ctx, 'nombre');
  const datos = {
    nombre,
    usuario: (texto(ctx, 'usuario') || usuarioPropuesto(nombre)).toLowerCase(),
    alta: fechaO(ctx, 'alta'),
    baja: fechaO(ctx, 'baja'),
    perfil_id: Number(ctx.form.get('perfil_id')) || null,
    rol,
    imputa: texto(ctx, 'imputa') === '0' ? 0 : 1,
    admin,
  };
  if (!datos.nombre || !datos.alta) throw peticionInvalida('Nombre y alta son obligatorios');
  if (!usuarioValido(datos.usuario)) throw peticionInvalida('El usuario va en minúsculas, sin tildes ni espacios, del tipo nombre.apellido');
  if (datos.baja && datos.baja < datos.alta) throw peticionInvalida('La baja es anterior al alta');
  return datos;
}

ruta('/config/personas/nueva', (ctx) => {
  exigir(ctx.user, 'admin');
  return htmlResp(marco(ctx, 'personas', 'Nueva persona', html`<div class="tarjeta"><h2 style="margin-top:0">Nueva persona</h2>${formPersona(ctx, null)}</div>`));
});

post('/config/personas/nueva', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const d = leerPersona(ctx, null);
  if (get('SELECT id FROM personas WHERE usuario = ?', d.usuario)) throw peticionInvalida(`Ya existe el usuario ${d.usuario}: pon otro (p. ej. con el segundo apellido)`);
  const oficina = Number(ctx.form.get('oficina_id'));
  const jornada = Number(ctx.form.get('jornada_id'));
  if (!oficina || !jornada) throw peticionInvalida('Indica oficina y jornada');
  const id = tx(() => {
    const id = run(
      'INSERT INTO personas (nombre, usuario, alta, baja, perfil_id, rol, imputa, admin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      d.nombre, d.usuario, d.alta, d.baja, d.perfil_id, d.rol, d.imputa, d.admin,
    );
    run('INSERT INTO persona_oficinas (persona_id, oficina_id, desde) VALUES (?, ?, ?)', id, oficina, d.alta);
    run('INSERT INTO persona_jornadas (persona_id, jornada_id, desde) VALUES (?, ?, ?)', id, jornada, d.alta);
    auditar({ autorId: u.id, entidad: 'persona', entidadId: id, accion: 'crear', despues: d });
    return id;
  });
  return redirigir(conAviso(`/config/personas/${id}`, 'ok', `Persona creada con el usuario ${d.usuario}. Genera su enlace de acceso para que ponga su contraseña.`));
});

// Dedicación por cliente (% por periodos): limita lo que imputa cada semana en cada cliente.
// Debería sumar 100 %.
function tarjetaDedicacion(personaId        , admin         , hoy        )      {
  const deds = dedicacionesDe(personaId);
  const { total, horasFijas } = dedicacionEn(personaId, hoy);
  const clientesActivos = all                                ("SELECT id, nombre FROM catalogo WHERE tipo = 'cliente' AND activo = 1 ORDER BY orden, nombre");
  return html`<div class="tarjeta"><h3>Dedicación por cliente ${deds.length ? (Math.abs(total - 100) < 0.01 ? chip(`100 %${horasFijas ? ` + ${String(horasFijas).replace('.', ',')} h/semana` : ''}`, 'ok') : chip(`suma ${total} %`, 'aviso')) : chip('Sin configurar', 'aviso')}</h3>
    <table><thead><tr><th>Cliente</th><th class="n">Dedicación</th><th>Periodo</th><th></th></tr></thead>
    <tbody>${deds.length ? deds.map((d) => {
      const vigente = d.desde <= hoy && (!d.hasta || d.hasta >= hoy);
      return html`<tr class="${vigente || d.desde > hoy ? '' : 'muted'}"><td>${d.cliente}</td><td class="n">${textoDedicacion(d)}</td><td>${fecha(d.desde)}${d.hasta ? html` → ${fecha(d.hasta)}` : ''}</td>
        <td>${admin && (!d.hasta || d.hasta >= hoy) ? html`<form method="post" action="/config/personas/${personaId}/dedicacion/${d.id}/fin" data-confirmar="¿Terminar la dedicación a ${d.cliente} hoy?"><button class="enlace">Terminar hoy</button></form>` : ''}</td></tr>`;
    }) : html`<tr><td colspan="4" class="muted">Sin dedicación: puede imputar en cualquier cliente sin límite.</td></tr>`}</tbody></table>
    ${admin
      ? html`<form method="post" action="/config/personas/${personaId}/dedicacion" class="campos" style="margin-top:8px">
          <div><label>Cliente</label><select name="cliente_id" required>${opciones(clientesActivos.map((c) => ({ valor: c.id, texto: c.nombre })), null, 'Elige…')}</select></div>
          <div><label>% de dedicación</label><input type="text" name="pct" inputmode="decimal" placeholder="50"></div>
          <div><label>o horas fijas por semana</label><input type="text" name="horas_semana" inputmode="decimal" placeholder="13"></div>
          <div><label>Desde</label><input type="date" name="desde" required value="${hoy}"></div>
          <div style="align-self:end"><button class="boton sec">Guardar dedicación</button></div></form>`
      : ''}
    <p class="ayuda">En % o en horas fijas por semana: las horas fijas se descuentan primero y los % se reparten lo que queda de su jornada (deben sumar 100 %). Cada semana solo puede imputar en proyectos de un cliente hasta lo que le corresponde. Si cambia la dedicación a un cliente, se cierra el periodo anterior.</p></div>`;
}

post('/config/personas/:id/dedicacion', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const personaId = Number(ctx.params.id);
  if (!get('SELECT id FROM personas WHERE id = ?', personaId)) throw noEncontrado();
  const cliente = get                                ("SELECT id, nombre FROM catalogo WHERE id = ? AND tipo = 'cliente'", Number(ctx.form.get('cliente_id')));
  if (!cliente) throw peticionInvalida('Elige un cliente de la lista');
  // En % o en horas fijas por semana, una de las dos.
  const pct = texto(ctx, 'pct') ? parseNumero(texto(ctx, 'pct').replace('%', '')) : null;
  const horasSemana = texto(ctx, 'horas_semana') ? parseNumero(texto(ctx, 'horas_semana').replace(/h/i, '')) : null;
  if ((pct === null) === (horasSemana === null)) throw peticionInvalida('Indica el % de dedicación o las horas fijas por semana (una de las dos)');
  if (pct !== null && (pct <= 0 || pct > 100)) throw peticionInvalida('El % de dedicación va de 1 a 100');
  if (horasSemana !== null && (horasSemana <= 0 || horasSemana > 60)) throw peticionInvalida('Las horas fijas por semana van de 1 a 60');
  const desde = fechaO(ctx, 'desde');
  if (!desde) throw peticionInvalida('Indica desde cuándo');
  tx(() => {
    // Un nuevo % para el mismo cliente cierra el periodo anterior el día antes.
    run('UPDATE persona_clientes SET hasta = ? WHERE persona_id = ? AND cliente_id = ? AND desde < ? AND (hasta IS NULL OR hasta >= ?)', sumarDias(desde, -1), personaId, cliente.id, desde, desde);
    run('DELETE FROM persona_clientes WHERE persona_id = ? AND cliente_id = ? AND desde >= ?', personaId, cliente.id, desde);
    const id = run('INSERT INTO persona_clientes (persona_id, cliente_id, pct, horas_semana, desde) VALUES (?, ?, ?, ?, ?)', personaId, cliente.id, pct, horasSemana, desde);
    auditar({ autorId: u.id, entidad: 'dedicacion', entidadId: id, accion: 'nueva vigencia', despues: { persona: personaId, cliente: cliente.nombre, pct, horas_semana: horasSemana, desde } });
  });
  const { total } = dedicacionEn(personaId, desde);
  return redirigir(conAviso(`/config/personas/${personaId}`, Math.abs(total - 100) < 0.01 ? 'ok' : 'aviso', `Dedicación a ${cliente.nombre}: ${pct !== null ? `${pct} %` : `${String(horasSemana).replace('.', ',')} h por semana`} desde el ${formatFecha(desde)}.${Math.abs(total - 100) < 0.01 ? '' : ` Ojo: ese día la dedicación suma ${total} %, no 100 %.`}`));
});

post('/config/personas/:id/dedicacion/:did/fin', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const personaId = Number(ctx.params.id);
  const d = get                               ('SELECT id, desde FROM persona_clientes WHERE id = ? AND persona_id = ?', Number(ctx.params.did), personaId);
  if (!d) throw noEncontrado();
  const hoy = hoyMadrid();
  tx(() => {
    if (d.desde > hoy) run('DELETE FROM persona_clientes WHERE id = ?', d.id);
    else run('UPDATE persona_clientes SET hasta = ? WHERE id = ?', hoy, d.id);
    auditar({ autorId: u.id, entidad: 'dedicacion', entidadId: d.id, accion: 'terminar', despues: { hasta: hoy } });
  });
  return redirigir(conAviso(`/config/personas/${personaId}`, 'ok', 'Dedicación terminada'));
});

// Squads de una persona: puede estar en varios a la vez. Se gestionan aquí o desde cada squad.
function tarjetaSquads(personaId        , admin         , hoy        )      {
  const filas = all                                                                                                         (
    `SELECT ps.id, s.id AS squad_id, s.nombre, s.es_cross, ps.desde, ps.hasta FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id
     WHERE ps.persona_id = ? ORDER BY (ps.hasta IS NOT NULL AND ps.hasta < ?), s.nombre, ps.desde`,
    personaId,
    hoy,
  );
  const actuales = filas.filter((f) => !f.hasta || f.hasta >= hoy);
  const libres = all                                ('SELECT id, nombre FROM squads WHERE activo = 1 ORDER BY nombre').filter((x) => !actuales.some((f) => f.squad_id === x.id));
  return html`<div class="tarjeta"><h3>Squads</h3>
    <table><thead><tr><th>Squad</th><th>Periodo</th><th></th></tr></thead>
    <tbody>${filas.length ? filas.map((f) => {
      const vigente = !f.hasta || f.hasta >= hoy;
      return html`<tr class="${vigente ? '' : 'muted'}"><td><a href="/squads/${f.squad_id}">${f.nombre}</a> ${f.es_cross ? chip('Cross', 'info') : ''}</td>
        <td>${fecha(f.desde)}${f.hasta ? html` → ${fecha(f.hasta)}` : ''}</td>
        <td>${admin && vigente ? html`<form method="post" action="/squads/${f.squad_id}/miembros/quitar" data-confirmar="¿Sacar a esta persona de ${f.nombre} hoy?">
          <input type="hidden" name="mid" value="${f.id}"><input type="hidden" name="volver" value="/config/personas/${personaId}"><button class="enlace">Sacar hoy</button></form>` : ''}</td></tr>`;
    }) : html`<tr><td colspan="3">${chip('Sin squad', 'aviso')}</td></tr>`}</tbody></table>
    ${admin && libres.length
      ? html`<form method="post" action="/config/personas/${personaId}/squad" class="campos" style="margin-top:8px">
          <div><label>Squad</label><select name="squad_id" required>${opciones(libres.map((x) => ({ valor: x.id, texto: x.nombre })), null, 'Elige…')}</select></div>
          <div><label>Desde</label><input type="date" name="desde" required value="${hoy}"></div>
          <div style="align-self:end"><button class="boton sec">Añadir a squad</button></div></form>`
      : ''}
    <p class="ayuda">Puede estar en varios squads a la vez: ve e imputa en los proyectos de todos ellos.</p></div>`;
}

post('/config/personas/:id/squad', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const personaId = Number(ctx.params.id);
  if (!get('SELECT id FROM personas WHERE id = ?', personaId)) throw noEncontrado();
  const sq = get                                ('SELECT id, nombre FROM squads WHERE id = ? AND activo = 1', Number(ctx.form.get('squad_id')));
  if (!sq) throw peticionInvalida('Squad no válido');
  const desde = esFechaValida(ctx.form.get('desde') ?? '') ? ctx.form.get('desde')  : hoyMadrid();
  if (get('SELECT id FROM persona_squads WHERE persona_id = ? AND squad_id = ? AND (hasta IS NULL OR hasta >= ?)', personaId, sq.id, desde)) {
    throw peticionInvalida('Ya es miembro de ese squad en esa fecha');
  }
  tx(() => {
    const id = run('INSERT INTO persona_squads (persona_id, squad_id, desde) VALUES (?, ?, ?)', personaId, sq.id, desde);
    auditar({ autorId: u.id, entidad: 'squad_miembro', entidadId: id, accion: 'añadir', despues: { squad: sq.nombre, persona: personaId, desde } });
  });
  return redirigir(conAviso(`/config/personas/${personaId}`, 'ok', `Añadida a ${sq.nombre} desde el ${formatFecha(desde)}`));
});

// Acceso de la persona: si tiene contraseña, si tiene un enlace vigente o si lo ha pedido.
function tarjetaAcceso(personaId        )      {
  const estado = estadosAcceso().get(personaId) ?? 'sin_clave';
  const pedido = solicitudesPendientes().find((x) => x.persona_id === personaId);
  const ultimo = get                                                          ('SELECT creado, expira, usado FROM enlaces_clave WHERE persona_id = ? ORDER BY id DESC LIMIT 1', personaId);
  return html`<div class="tarjeta" id="acceso"><h3>Acceso ${chipAcceso(estado)}</h3>
    ${pedido ? html`<div class="aviso aviso-aviso">Ha pedido una contraseña nueva (${pedido.creado.slice(0, 16)} UTC).</div>` : ''}
    <p class="peq muted">${estado === 'activo'
      ? 'Entra con su usuario y su contraseña.'
      : estado === 'enlace'
        ? `Tiene un enlace sin usar que caduca el ${ultimo?.expira.slice(0, 16)} (UTC).`
        : 'Aún no tiene contraseña: genera un enlace para que la cree.'}${ultimo ? ` Último enlace generado el ${ultimo.creado.slice(0, 16)} (UTC).` : ''}</p>
    <form method="post" action="/config/personas/${personaId}/enlace" ${estado === 'enlace' ? raw('data-confirmar="El enlace anterior dejará de valer. ¿Generar otro?"') : ''}>
      <button class="boton sec">${estado === 'activo' ? 'Generar enlace para cambiar la contraseña' : 'Generar enlace para crear la contraseña'}</button></form>
    <p class="ayuda">Para dar de alta a alguien o resetear su contraseña: el enlace se muestra una vez para que lo copies y se lo pases por Teams; la aplicación no envía correos. Sirve una sola vez, caduca en 72 horas y, al usarlo, se cierran sus sesiones abiertas.</p></div>`;
}

ruta('/config/personas/:id', (ctx) => {
  const u = ctx.user;
  exigirConfig(u);
  const p = get                                                          ('SELECT id, nombre, usuario, alta, baja, perfil_id, rol, imputa, admin FROM personas WHERE id = ?', Number(ctx.params.id));
  if (!p) throw noEncontrado();
  const admin = puede(u, 'admin');
  const oficinas = all                          ('SELECT x.id, x.desde, x.hasta, o.nombre FROM persona_oficinas x JOIN oficinas o ON o.id = x.oficina_id WHERE persona_id = ? ORDER BY desde', p.id);
  const jornadas = all                          ('SELECT x.id, x.desde, x.hasta, j.nombre FROM persona_jornadas x JOIN jornadas j ON j.id = x.jornada_id WHERE persona_id = ? ORDER BY desde', p.id);
  const hoy = hoyMadrid();
  const formVig = (accion        , campo     ) => html`<form method="post" action="/config/personas/${p.id}/${accion}" class="campos" style="margin-top:8px">
    ${campo}<div><label>Desde</label><input type="date" name="desde" required value="${hoy}"></div><div style="align-self:end"><button class="boton sec">Añadir periodo</button></div></form>`;
  const cuerpo = html`<p class="muted peq"><a href="/config/personas">Personas</a> ›</p><h2>${p.nombre}</h2>
    ${admin ? html`<div class="tarjeta"><h3>Datos y tipo de usuario</h3>${formPersona(ctx, p)}</div>` : ''}
    ${admin ? tarjetaAcceso(p.id) : ''}
    <div class="rejilla">
      <div class="tarjeta"><h3>Oficina (calendario)</h3>${tablaVigencias(oficinas.map((o) => ({ ...o, valor: o.nombre })), 'Oficina')}
        ${admin ? formVig('oficina', html`<div><label>Oficina</label><select name="oficina_id" required>${opciones(all                                ('SELECT id, nombre FROM oficinas WHERE activo = 1').map((o) => ({ valor: o.id, texto: o.nombre })), null, 'Elige…')}</select></div>`) : ''}
        <p class="ayuda">Se asigna expresamente; no se deduce de la ubicación de conexión.</p></div>
      <div class="tarjeta"><h3>Jornada</h3>${tablaVigencias(jornadas.map((j) => ({ ...j, valor: j.nombre })), 'Jornada')}
        ${admin ? formVig('jornada', html`<div><label>Jornada</label><select name="jornada_id" required>${opciones(all                                ('SELECT id, nombre FROM jornadas WHERE activo = 1').map((o) => ({ valor: o.id, texto: o.nombre })), null, 'Elige…')}</select></div>`) : ''}
        <p class="ayuda">La persona no puede cambiar su propia jornada. Las horas exigibles no dependen de la equivalencia MD.</p></div>
    </div>
    ${tarjetaDedicacion(p.id, admin, hoy)}
    ${tarjetaSquads(p.id, admin, hoy)}`;
  return htmlResp(marco(ctx, 'personas', p.nombre, cuerpo));
});

post('/config/personas/:id', (ctx) => {
  const u = ctx.user;
  exigir(u, 'admin');
  const actual = get                                                                        ('SELECT id, nombre, usuario, alta, baja, perfil_id, rol, imputa, admin FROM personas WHERE id = ?', Number(ctx.params.id));
  if (!actual) throw noEncontrado();
  const d = leerPersona(ctx, actual);
  if (d.usuario !== actual.usuario && get('SELECT id FROM personas WHERE usuario = ? AND id <> ?', d.usuario, actual.id)) throw peticionInvalida(`Ya existe el usuario ${d.usuario}`);
  tx(() => {
    run(
      'UPDATE personas SET nombre = ?, usuario = ?, alta = ?, baja = ?, perfil_id = ?, rol = ?, imputa = ?, admin = ? WHERE id = ?',
      d.nombre, d.usuario, d.alta, d.baja, d.perfil_id, d.rol, d.imputa, d.admin, actual.id,
    );
    auditar({ autorId: u.id, entidad: 'persona', entidadId: actual.id, accion: 'modificar', antes: actual, despues: d });
  });
  return redirigir(conAviso(`/config/personas/${actual.id}`, 'ok', 'Datos guardados'));
});

for (const [accion, tabla, campo] of [['oficina', 'persona_oficinas', 'oficina_id'], ['jornada', 'persona_jornadas', 'jornada_id']]         ) {
  post(`/config/personas/:id/${accion}`, (ctx) => {
    const u = ctx.user;
    exigir(u, 'admin');
    const personaId = Number(ctx.params.id);
    const desde = fechaO(ctx, 'desde');
    const valor = Number(ctx.form.get(campo));
    if (!desde || !valor) throw peticionInvalida('Faltan datos');
    tx(() => {
      const id = nuevaVigencia(tabla, 'persona_id', personaId, desde, null, { [campo]: valor });
      auditar({ autorId: u.id, entidad: accion, entidadId: id, accion: 'nueva vigencia', despues: { persona: personaId, [campo]: valor, desde } });
    });
    invalidarCaches();
    return redirigir(conAviso(`/config/personas/${personaId}`, 'ok', `Nueva ${accion} desde el ${formatFecha(desde)}`));
  });
}

// ── Catálogos ───────────────────────────────────────────────────────────────

const TIPOS_CATALOGO                             = [
  ['cliente', 'Clientes', 'Lista cerrada de clientes que se eligen en cada proyecto y en la dedicación de cada persona.'],
  ['perfil', 'Perfiles', 'Para estimar y analizar el esfuerzo.'],
  ['fase', 'Fases', 'Para localizar consumo y desvíos.'],
  ['actividad', 'Actividades', 'Para saber en qué se emplea el tiempo.'],
];

ruta('/config/catalogos', (ctx) => {
  exigir(ctx.user, 'admin');
  const usos = new Map(
    all                           (
      `SELECT id, CASE WHEN tipo = 'cliente' THEN (SELECT COUNT(*) FROM proyectos p WHERE p.cliente = c.nombre)
         ELSE (SELECT COUNT(*) FROM imputaciones i WHERE i.fase_id = c.id OR i.actividad_id = c.id OR i.perfil_id = c.id) END AS n FROM catalogo c`,
    ).map((r) => [r.id, r.n]),
  );
  const unidad = (tipo        , n        ) => (tipo === 'cliente' ? (n === 1 ? 'proyecto' : 'proyectos') : n === 1 ? 'registro' : 'registros');
  const cuerpo = html`<div class="rejilla">${TIPOS_CATALOGO.map(([tipo, titulo, desc]) => {
    const items = all                                                ('SELECT id, nombre, activo FROM catalogo WHERE tipo = ? ORDER BY orden, nombre', tipo);
    return html`<div class="tarjeta"><h3>${titulo}</h3><p class="muted peq">${desc}</p>
      <table><tbody>${items.map((i) => html`<tr><td>
        <form method="post" action="/config/catalogos/${i.id}" class="fila" style="flex-wrap:nowrap">
          <input type="text" name="nombre" value="${i.nombre}">
          <select name="activo" style="width:auto">${opciones([{ valor: 1, texto: 'Activo' }, { valor: 0, texto: 'Inactivo' }], i.activo)}</select>
          <button class="boton sec peq">Guardar</button></form></td><td class="n muted peq" title="${tipo === 'cliente' ? 'Proyectos de este cliente' : 'Registros de horas que usan este valor'}">${(usos.get(i.id) ?? 0).toLocaleString('es-ES')} ${unidad(tipo, usos.get(i.id) ?? 0)}</td></tr>`)}</tbody></table>
      <form method="post" action="/config/catalogos" class="fila" style="margin-top:8px"><input type="hidden" name="tipo" value="${tipo}">
        <input type="text" name="nombre" required placeholder="Nuevo valor" style="max-width:220px"><button class="boton sec">Añadir</button></form></div>`;
  })}</div><p class="muted peq">La cifra de la derecha es cuántos registros de horas usan cada valor (en clientes, cuántos proyectos). Los valores no se borran: al desactivarlos dejan de ofrecerse, pero lo que ya los usa los conserva. Renombrar un cliente lo cambia también en sus proyectos.</p>`;
  return htmlResp(marco(ctx, 'catalogos', 'Catálogos', cuerpo));
});

post('/config/catalogos', (ctx) => {
  exigir(ctx.user, 'admin');
  const tipo = texto(ctx, 'tipo');
  const nombre = texto(ctx, 'nombre');
  if (!TIPOS_CATALOGO.some(([t]) => t === tipo) || !nombre) throw peticionInvalida('Datos no válidos');
  if (get('SELECT id FROM catalogo WHERE tipo = ? AND nombre = ?', tipo, nombre)) throw peticionInvalida('Ese valor ya existe');
  tx(() => {
    const orden = get               ('SELECT COALESCE(MAX(orden), 0) + 1 AS n FROM catalogo WHERE tipo = ?', tipo) .n;
    const id = run('INSERT INTO catalogo (tipo, nombre, orden) VALUES (?, ?, ?)', tipo, nombre, orden);
    auditar({ autorId: ctx.user .id, entidad: 'catalogo', entidadId: id, accion: 'crear', despues: { tipo, nombre } });
  });
  return redirigir(conAviso('/config/catalogos', 'ok', 'Valor añadido'));
});

post('/config/catalogos/:id', (ctx) => {
  exigir(ctx.user, 'admin');
  const c = get                                                              ('SELECT id, tipo, nombre, activo FROM catalogo WHERE id = ?', Number(ctx.params.id));
  if (!c) throw noEncontrado();
  const nombre = texto(ctx, 'nombre') || c.nombre;
  const activo = texto(ctx, 'activo') === '0' ? 0 : 1;
  if (nombre !== c.nombre && get('SELECT id FROM catalogo WHERE tipo = ? AND nombre = ? AND id <> ?', c.tipo, nombre, c.id)) throw peticionInvalida('Ese valor ya existe');
  tx(() => {
    run('UPDATE catalogo SET nombre = ?, activo = ? WHERE id = ?', nombre, activo, c.id);
    // Los proyectos guardan el nombre del cliente: al renombrarlo, se cambia en ellos.
    if (c.tipo === 'cliente' && nombre !== c.nombre) run('UPDATE proyectos SET cliente = ? WHERE cliente = ?', nombre, c.nombre);
    auditar({ autorId: ctx.user .id, entidad: 'catalogo', entidadId: c.id, accion: 'modificar', antes: c, despues: { nombre, activo } });
  });
  return redirigir(conAviso('/config/catalogos', 'ok', 'Guardado'));
});

// ── Jornadas ────────────────────────────────────────────────────────────────

const DIAS = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];

ruta('/config/jornadas', (ctx) => {
  exigir(ctx.user, 'admin');
  const jornadas = all                                                  (
    `SELECT j.id, j.nombre, (SELECT COUNT(DISTINCT persona_id) FROM persona_jornadas x WHERE x.jornada_id = j.id AND (x.hasta IS NULL OR x.hasta >= ?)) AS personas
     FROM jornadas j ORDER BY j.nombre`,
    hoyMadrid(),
  );
  const cuerpo = html`
    <div class="aviso aviso-aviso">Cambiar las horas de una plantilla afecta a todas las fechas, también pasadas. Para cambiar la jornada de alguien a partir de una fecha, crea otra plantilla y asígnala con vigencia en su ficha.</div>
    ${jornadas.map((j) => {
      const periodos = all                                                                                                        ('SELECT * FROM jornada_periodos WHERE jornada_id = ? ORDER BY desde_mmdd IS NOT NULL, desde_mmdd', j.id);
      return html`<div class="tarjeta"><h3>${j.nombre} <span class="muted peq">· ${j.personas} personas</span></h3>
        <table><thead><tr><th>Periodo</th><th>Desde (MM-DD)</th><th>Hasta (MM-DD)</th>${DIAS.map((d) => html`<th class="c">${d}</th>`)}<th></th></tr></thead><tbody>
        ${periodos.map((p) => {
          const hs = JSON.parse(p.horas_mh)            ;
          return html`<tr><td colspan="11"><form method="post" action="/config/jornadas/periodo/${p.id}" class="fila" style="flex-wrap:nowrap">
            <input type="text" name="nombre" value="${p.nombre}" style="width:120px">
            <input type="text" name="desde" value="${p.desde_mmdd ?? ''}" placeholder="ordinaria" style="width:90px">
            <input type="text" name="hasta" value="${p.hasta_mmdd ?? ''}" style="width:90px">
            ${hs.map((h, i) => html`<input type="text" name="h${i}" value="${numInput(mhAHoras(h))}" style="width:48px;text-align:right" inputmode="decimal">`)}
            <button class="boton sec peq">Guardar</button></form></td></tr>`;
        })}</tbody></table>
        <form method="post" action="/config/jornadas/${j.id}/periodo" class="fila" style="margin-top:8px">
          <input type="text" name="nombre" placeholder="Periodo especial" style="width:140px" required>
          <input type="text" name="desde" placeholder="07-16" style="width:80px" required><input type="text" name="hasta" placeholder="09-15" style="width:80px" required>
          ${DIAS.map((d, i) => html`<input type="text" name="h${i}" placeholder="${d}" style="width:44px" inputmode="decimal" value="${i < 5 ? '' : '0'}">`)}
          <button class="boton sec peq">Añadir periodo</button></form>
        <p class="ayuda">Un periodo con fechas (ambos extremos incluidos) tiene prioridad sobre la ordinaria.</p></div>`;
    })}
    <form method="post" action="/config/jornadas" class="tarjeta campos">
      <div><label>Nueva plantilla</label><input type="text" name="nombre" required></div>
      ${DIAS.map((d, i) => html`<div><label>${d} (h)</label><input type="text" name="h${i}" value="${i < 5 ? '8' : '0'}" inputmode="decimal"></div>`)}
      <div style="align-self:end"><button class="boton sec">Crear plantilla</button></div></form>`;
  return htmlResp(marco(ctx, 'jornadas', 'Jornadas', cuerpo));
});

function horasSemana(ctx     )         {
  const hs = DIAS.map((_, i) => {
    const n = parseNumero(texto(ctx, `h${i}`)) ?? 0;
    if (n < 0 || n > 24) throw peticionInvalida('Horas diarias no válidas');
    return horasAMh(n);
  });
  return JSON.stringify(hs);
}

function mmdd(t        )                {
  if (!t) return null;
  if (!/^\d{2}-\d{2}$/.test(t) || !esFechaValida(`2024-${t}`)) throw peticionInvalida(`"${t}" no es una fecha MM-DD válida`);
  return t;
}

post('/config/jornadas', (ctx) => {
  exigir(ctx.user, 'admin');
  const nombre = texto(ctx, 'nombre');
  if (!nombre || get('SELECT id FROM jornadas WHERE nombre = ?', nombre)) throw peticionInvalida('Nombre vacío o repetido');
  tx(() => {
    const id = run('INSERT INTO jornadas (nombre) VALUES (?)', nombre);
    run("INSERT INTO jornada_periodos (jornada_id, nombre, horas_mh) VALUES (?, 'Ordinaria', ?)", id, horasSemana(ctx));
    auditar({ autorId: ctx.user .id, entidad: 'jornada', entidadId: id, accion: 'crear', despues: { nombre } });
  });
  invalidarCaches();
  return redirigir(conAviso('/config/jornadas', 'ok', 'Plantilla creada'));
});

post('/config/jornadas/:id/periodo', (ctx) => {
  exigir(ctx.user, 'admin');
  const desde = mmdd(texto(ctx, 'desde'));
  const hasta = mmdd(texto(ctx, 'hasta'));
  if (!desde || !hasta) throw peticionInvalida('Un periodo especial necesita fechas de inicio y fin');
  tx(() => {
    const id = run('INSERT INTO jornada_periodos (jornada_id, nombre, desde_mmdd, hasta_mmdd, horas_mh) VALUES (?, ?, ?, ?, ?)', Number(ctx.params.id), texto(ctx, 'nombre'), desde, hasta, horasSemana(ctx));
    auditar({ autorId: ctx.user .id, entidad: 'jornada_periodo', entidadId: id, accion: 'crear', despues: { desde, hasta } });
  });
  invalidarCaches();
  return redirigir(conAviso('/config/jornadas', 'ok', 'Periodo añadido'));
});

post('/config/jornadas/periodo/:id', (ctx) => {
  exigir(ctx.user, 'admin');
  const p = get                                          ('SELECT * FROM jornada_periodos WHERE id = ?', Number(ctx.params.id));
  if (!p) throw noEncontrado();
  const desde = mmdd(texto(ctx, 'desde'));
  const hasta = mmdd(texto(ctx, 'hasta'));
  if ((desde === null) !== (hasta === null)) throw peticionInvalida('Indica las dos fechas o ninguna');
  const horasMh = horasSemana(ctx);
  tx(() => {
    run('UPDATE jornada_periodos SET nombre = ?, desde_mmdd = ?, hasta_mmdd = ?, horas_mh = ? WHERE id = ?', texto(ctx, 'nombre'), desde, hasta, horasMh, p.id);
    auditar({ autorId: ctx.user .id, entidad: 'jornada_periodo', entidadId: p.id, accion: 'modificar', antes: p, despues: { desde, hasta, horasMh } });
  });
  invalidarCaches();
  return redirigir(conAviso('/config/jornadas', 'ok', 'Periodo guardado'));
});

// ── Calendarios ─────────────────────────────────────────────────────────────

ruta('/config/calendarios', (ctx) => {
  exigir(ctx.user, 'admin');
  const oficinas = all                                ('SELECT id, nombre FROM oficinas ORDER BY nombre');
  const anioActual = Number(hoyMadrid().slice(0, 4));
  const oficina = Number(ctx.query.get('oficina')) || oficinas[0]?.id;
  const anio = Number(ctx.query.get('anio')) || anioActual;
  const cal = get                                                  ('SELECT id, fuente, revisado FROM calendarios WHERE oficina_id = ? AND anio = ?', oficina, anio);
  const festivos = cal ? all                                                               ('SELECT id, fecha, nombre, ambito FROM festivos WHERE calendario_id = ? ORDER BY fecha', cal.id) : [];
  const resumen = all                                                                (
    'SELECT o.nombre AS oficina, c.anio, c.revisado, (SELECT COUNT(*) FROM festivos f WHERE f.calendario_id = c.id) AS n FROM calendarios c JOIN oficinas o ON o.id = c.oficina_id ORDER BY c.anio DESC, o.nombre',
  );
  const cuerpo = html`
    <form class="filtros auto" method="get">
      <div><label>Oficina</label><select name="oficina">${opciones(oficinas.map((o) => ({ valor: o.id, texto: o.nombre })), oficina)}</select></div>
      <div><label>Año</label><select name="anio">${opciones([anioActual - 1, anioActual, anioActual + 1].map((a) => ({ valor: a, texto: String(a) })), anio)}</select></div>
    </form>
    ${cal
      ? html`<div class="tarjeta"><h3>Calendario ${anio} ${cal.revisado ? chip('Revisado', 'ok') : chip('Sin revisar: los días salen como configuración pendiente', 'aviso')}</h3>
          <form method="post" action="/config/calendarios/${cal.id}" class="campos">
            <div class="campo-ancho"><label>Fuente</label><input type="text" name="fuente" value="${cal.fuente}" placeholder="BOE, boletín autonómico, ayuntamiento…"></div>
            <div><label>Estado</label><select name="revisado">${opciones([{ valor: 1, texto: 'Revisado' }, { valor: 0, texto: 'Sin revisar' }], cal.revisado)}</select></div>
            <div style="align-self:end"><button class="boton sec">Guardar</button></div></form>
          <table><thead><tr><th>Fecha</th><th>Festivo</th><th>Ámbito</th><th></th></tr></thead><tbody>
            ${festivos.map((f) => html`<tr><td>${fecha(f.fecha)}</td><td>${f.nombre}</td><td>${f.ambito}</td><td><form method="post" action="/config/festivos/${f.id}/borrar"><button class="enlace">Quitar</button></form></td></tr>`)}
          </tbody></table>
          <form method="post" action="/config/calendarios/${cal.id}/festivos" class="fila" style="margin-top:8px">
            <input type="date" name="fecha" required style="width:auto" min="${anio}-01-01" max="${anio}-12-31"><input type="text" name="nombre" required placeholder="Nombre" style="max-width:240px">
            <select name="ambito" style="width:auto">${opciones(['nacional', 'autonomico', 'local', 'empresa'].map((a) => ({ valor: a, texto: a })), 'local')}</select>
            <button class="boton sec">Añadir festivo</button></form></div>`
      : html`<div class="tarjeta"><p>No hay calendario de ${anio} para esta oficina: sus días aparecerán como configuración pendiente.</p>
          <form method="post" action="/config/calendarios" class="fila"><input type="hidden" name="oficina_id" value="${oficina}"><input type="hidden" name="anio" value="${anio}">
            <button class="boton">Crear calendario ${anio}</button></form></div>`}
    <div class="tarjeta"><h3>Todos los calendarios</h3><table><thead><tr><th>Oficina</th><th>Año</th><th class="n">Festivos</th><th>Estado</th></tr></thead>
      <tbody>${resumen.map((r) => html`<tr><td>${r.oficina}</td><td>${r.anio}</td><td class="n">${r.n}</td><td>${r.revisado ? chip('Revisado', 'ok') : chip('Sin revisar', 'aviso')}</td></tr>`)}</tbody></table>
      <form method="post" action="/config/oficinas" class="fila" style="margin-top:8px"><input type="text" name="nombre" required placeholder="Nueva oficina" style="max-width:220px"><button class="boton sec">Añadir oficina</button></form></div>
    <p class="muted peq">Referencias oficiales: Comunidad de Madrid y municipios, Ayuntamiento de Barcelona y Ayuntamiento de Málaga. Revisa la carga de cada año antes de usarla para exigir horas. Las fechas se tratan en horario de Europe/Madrid.</p>`;
  return htmlResp(marco(ctx, 'calendarios', 'Calendarios', cuerpo));
});

post('/config/calendarios', (ctx) => {
  exigir(ctx.user, 'admin');
  const oficina = Number(ctx.form.get('oficina_id'));
  const anio = Number(ctx.form.get('anio'));
  if (!oficina || !(anio > 2000)) throw peticionInvalida('Datos no válidos');
  tx(() => {
    const id = run('INSERT INTO calendarios (oficina_id, anio) VALUES (?, ?)', oficina, anio);
    auditar({ autorId: ctx.user .id, entidad: 'calendario', entidadId: id, accion: 'crear', despues: { oficina, anio } });
  });
  return redirigir(conAviso(`/config/calendarios?oficina=${oficina}&anio=${anio}`, 'ok', 'Calendario creado sin revisar: añade sus festivos y márcalo como revisado'));
});

post('/config/calendarios/:id', (ctx) => {
  exigir(ctx.user, 'admin');
  const c = get                                                                                    ('SELECT * FROM calendarios WHERE id = ?', Number(ctx.params.id));
  if (!c) throw noEncontrado();
  const revisado = texto(ctx, 'revisado') === '1' ? 1 : 0;
  tx(() => {
    run('UPDATE calendarios SET fuente = ?, revisado = ? WHERE id = ?', texto(ctx, 'fuente'), revisado, c.id);
    auditar({ autorId: ctx.user .id, entidad: 'calendario', entidadId: c.id, accion: 'modificar', antes: c, despues: { fuente: texto(ctx, 'fuente'), revisado } });
  });
  return redirigir(conAviso(`/config/calendarios?oficina=${c.oficina_id}&anio=${c.anio}`, 'ok', 'Calendario guardado'));
});

post('/config/calendarios/:id/festivos', (ctx) => {
  exigir(ctx.user, 'admin');
  const c = get                                                  ('SELECT * FROM calendarios WHERE id = ?', Number(ctx.params.id));
  if (!c) throw noEncontrado();
  const f = fechaO(ctx, 'fecha');
  if (!f || Number(f.slice(0, 4)) !== c.anio) throw peticionInvalida('La fecha debe ser del año del calendario');
  // Un festivo coincidente se aplica una sola vez: la fecha es única en cada calendario.
  if (get('SELECT id FROM festivos WHERE calendario_id = ? AND fecha = ?', c.id, f)) throw peticionInvalida('Ese día ya es festivo en este calendario');
  const ambito = ['nacional', 'autonomico', 'local', 'empresa'].includes(texto(ctx, 'ambito')) ? texto(ctx, 'ambito') : 'local';
  tx(() => {
    const id = run('INSERT INTO festivos (calendario_id, fecha, nombre, ambito) VALUES (?, ?, ?, ?)', c.id, f, texto(ctx, 'nombre'), ambito);
    auditar({ autorId: ctx.user .id, entidad: 'festivo', entidadId: id, accion: 'crear', despues: { fecha: f, nombre: texto(ctx, 'nombre') } });
  });
  return redirigir(conAviso(`/config/calendarios?oficina=${c.oficina_id}&anio=${c.anio}`, 'ok', 'Festivo añadido'));
});

post('/config/festivos/:id/borrar', (ctx) => {
  exigir(ctx.user, 'admin');
  const f = get                                                                      ('SELECT * FROM festivos WHERE id = ?', Number(ctx.params.id));
  if (!f) throw noEncontrado();
  const c = get                                      ('SELECT oficina_id, anio FROM calendarios WHERE id = ?', f.calendario_id) ;
  tx(() => {
    run('DELETE FROM festivos WHERE id = ?', f.id);
    auditar({ autorId: ctx.user .id, entidad: 'festivo', entidadId: f.id, accion: 'eliminar', antes: f });
  });
  return redirigir(conAviso(`/config/calendarios?oficina=${c.oficina_id}&anio=${c.anio}`, 'ok', 'Festivo quitado'));
});

post('/config/oficinas', (ctx) => {
  exigir(ctx.user, 'admin');
  const nombre = texto(ctx, 'nombre');
  if (!nombre || get('SELECT id FROM oficinas WHERE nombre = ?', nombre)) throw peticionInvalida('Nombre vacío o repetido');
  const id = run('INSERT INTO oficinas (nombre) VALUES (?)', nombre);
  auditar({ autorId: ctx.user .id, entidad: 'oficina', entidadId: id, accion: 'crear', despues: { nombre } });
  return redirigir(conAviso(`/config/calendarios?oficina=${id}`, 'ok', 'Oficina añadida'));
});

// ── General ─────────────────────────────────────────────────────────────────

const PARAMETROS                             = [
  ['horas_por_md', 'Horas por MD (valor general)', 'Se aplica a los proyectos nuevos; cada proyecto guarda la suya.'],
  ['plazo_imputacion_dias', 'Plazo de imputación (días)', 'Días tras los que se avisa de horas pendientes.'],
  ['total_diario_inusual_h', 'Total diario inusual (h)', 'Al superarlo se avisa al guardar horas.'],
  ['alerta_consumo_pct', 'Aviso de consumo de bolsa (%)', 'Avisa cuando una bolsa llega a este % consumido. Por defecto, 80.'],
  ['alerta_desvio_pct', 'Aviso de sobreconsumo (%)', 'Avisa cuando un entregable ha consumido más de lo que justifica su % done, en % de su Planned. Por defecto, 10.'],
  ['tolerancia_desvio_md', 'Tolerancia del desvío (MD)', 'Diferencia entre Remaining y ETC a partir de la cual se propone un desvío. Por defecto, 0.'],
  ['alerta_avance_dias', 'Avance desactualizado tras (días)', ''],
];

ruta('/config/general', (ctx) => {
  exigir(ctx.user, 'admin');
  const cuerpo = html`
    <form method="post" class="tarjeta"><h3>Parámetros</h3><div class="campos">
      ${PARAMETROS.map(([k, t, ayuda]) => html`<div><label>${t}</label><input type="text" name="${k}" value="${(config(k) ?? (k === 'tolerancia_desvio_md' ? '0' : '')).replace('.', ',')}" inputmode="decimal">${ayuda ? html`<div class="ayuda">${ayuda}</div>` : ''}</div>`)}
    </div><button class="boton">Guardar</button></form>
    <div class="rejilla">
      <div class="tarjeta"><h3>Copia de seguridad</h3><p>Descarga una copia completa de la base de datos (fichero SQLite), con los nombres y las horas de todos: guárdala en un sitio seguro. ${modoReplica() ? html`Para restaurarla, quien administra la instalación usa <code>npm run subir-db</code> (ver <code>docs/publicar.md</code>).` : html`Para restaurarla, sustituye <code>data/tempo.db</code> con la aplicación parada.`}</p>
        <a class="boton sec" href="/config/copia">Descargar copia</a></div>
      ${modoDemo()
        ? html`<div class="tarjeta"><h3>Datos de demostración</h3><p>Borra todo y vuelve a cargar los datos ficticios iniciales. Solo existe en el modo demo.</p>
            <form method="post" action="/config/restaurar-demo" data-confirmar="Se borrarán TODOS los datos y se cargarán los de demostración. ¿Continuar?"><button class="boton peligro">Restaurar datos de demostración</button></form></div>`
        : ''}
    </div>`;
  return htmlResp(marco(ctx, 'general', 'General', cuerpo));
});

post('/config/general', (ctx) => {
  exigir(ctx.user, 'admin');
  const cambios                         = {};
  for (const [k] of PARAMETROS) {
    const n = parseNumero(texto(ctx, k));
    if (n === null || n < 0 || (k === 'horas_por_md' && n === 0)) throw peticionInvalida(`Valor no válido en ${k}`);
    cambios[k] = n;
  }
  tx(() => {
    for (const [k, v] of Object.entries(cambios)) run('INSERT INTO config (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor', k, String(v));
    auditar({ autorId: ctx.user .id, entidad: 'config', entidadId: null, accion: 'modificar', despues: cambios });
  });
  return redirigir(conAviso('/config/general', 'ok', 'Parámetros guardados'));
});

ruta('/config/copia', (ctx) => {
  exigir(ctx.user, 'admin');
  const ruta = join(tmpdir(), `tempo-copia-${Date.now()}.db`);
  db.exec(`VACUUM INTO '${ruta.replace(/'/g, "''")}'`);
  const contenido = readFileSync(ruta);
  rmSync(ruta, { force: true });
  auditar({ autorId: ctx.user .id, entidad: 'sistema', entidadId: null, accion: 'copia de seguridad' });
  return descarga(`tempo-${hoyMadrid()}.db`, 'application/octet-stream', contenido);
});

// ── Exportación ─────────────────────────────────────────────────────────────
// Todo el histórico en un .xlsx, para la parte económica que vive fuera de Tempo (docs/exportacion.md).

const DESCRIPCION_HOJAS                         = {
  info: 'Versión del formato, fecha de generación y periodo que cubre.',
  personas: 'Una fila por persona: su usuario (la clave), oficina, squads actuales, tipo de usuario y fechas de alta y baja.',
  proyectos: 'Una fila por proyecto: su código (la clave), cliente, estado, fechas, horas por MD y squads.',
  lineas: 'El seguimiento de cada línea a hoy: Planned, consumido, % done, desvío, Actual y Remaining.',
  horas: 'Cada imputación: fecha, persona, proyecto, línea, fase, actividad, perfil y horas.',
  ajustes: 'Correcciones, traslados, repartos y saldos iniciales, con su signo.',
  ausencias: 'Vacaciones, ausencias legales y justificadas, sin motivo.',
  avances: 'El historial del % de avance, con quién lo puso y quién lo validó.',
  desvios: 'Los desvíos aprobados, en MD.',
  capacidad: 'Por persona y mes: horas de su jornada, de ausencia, exigibles e imputadas.',
};

ruta('/config/exportacion', (ctx) => {
  exigirConfig(ctx.user);
  const cuerpo = html`<div class="tarjeta">
      <h3>Exportar para la parte económica</h3>
      <p>Descarga un Excel con todo el histórico de Tempo, una hoja por tipo de dato. Es lo único que sale de Tempo hacia la parte económica: en Tempo no hay importes, tarifas ni empresas, así que el fichero tampoco los tiene.</p>
      <p>Para cruzarlo con otros ficheros, usa el <strong>usuario</strong> de cada persona y el <strong>código</strong> de cada proyecto: los nombres pueden cambiar. Cada descarga trae todo desde el principio, así que sustituye a la anterior.</p>
      <p><a class="boton" href="/config/exportacion.xlsx">Descargar exportación</a> <span class="peq muted">Formato versión ${VERSION_EXPORTACION}</span></p>
    </div>
    <div class="tarjeta"><h3>Qué hojas trae</h3>
      <table><thead><tr><th>Hoja</th><th>Qué contiene</th><th>Columnas</th></tr></thead>
      <tbody>${Object.entries(COLUMNAS_EXPORTACION).map(([hoja, cols]) => html`<tr><td><strong>${hoja}</strong></td><td>${DESCRIPCION_HOJAS[hoja]}</td><td class="peq">${cols.join(', ')}</td></tr>`)}</tbody></table>
      <p class="ayuda">Horas en horas decimales; MD = horas ÷ horas por MD del proyecto; fechas AAAA-MM-DD. Cada descarga queda en el historial.</p></div>`;
  return htmlResp(marco(ctx, 'exportacion', 'Exportación', cuerpo));
});

ruta('/config/exportacion.xlsx', (ctx) => {
  exigirConfig(ctx.user);
  const contenido = ficheroExportacion();
  auditar({ autorId: ctx.user .id, entidad: 'sistema', entidadId: null, accion: 'exportación', despues: { version: VERSION_EXPORTACION, bytes: contenido.length } });
  return descarga(nombreExportacion(), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', contenido);
});

post('/config/restaurar-demo', (ctx) => {
  exigir(ctx.user, 'admin');
  if (!modoDemo()) throw noEncontrado();
  sembrar();
  return redirigir('/login');
});


};
fabricas["paginas/equipo.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const ruta = (await __cargar("http.js"))["get"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const descarga = (await __cargar("http.js"))["descarga"];
  const prohibido = (await __cargar("http.js"))["prohibido"];
  const equipoVisible = (await __cargar("auth.js"))["equipoVisible"];
  const html = (await __cargar("html.js"))["html"];
  const horas = (await __cargar("html.js"))["horas"];
  const opciones = (await __cargar("html.js"))["opciones"];
  const chip = (await __cargar("html.js"))["chip"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const diaSemana = (await __cargar("domain/fechas.js"))["diaSemana"];
  const esFechaValida = (await __cargar("domain/fechas.js"))["esFechaValida"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const lunesDe = (await __cargar("domain/fechas.js"))["lunesDe"];
  const rangoFechas = (await __cargar("domain/fechas.js"))["rangoFechas"];
  const sumarDias = (await __cargar("domain/fechas.js"))["sumarDias"];
  const formatFecha = (await __cargar("domain/fechas.js"))["formatFecha"];
  const resumirDias = (await __cargar("domain/jornada.js"))["resumirDias"];
  const diasPersona = (await __cargar("servicios/cumplimiento.js"))["diasPersona"];
  const TEXTO_ESTADO = (await __cargar("servicios/cumplimiento.js"))["TEXTO_ESTADO"];
  const aCsv = (await __cargar("csv.js"))["aCsv"];
// Cumplimiento de horas del equipo (RF37): objetivo, imputado, ausencias y días pendientes.











                                                                                                   

function cargar(ctx     ) {
  const u = ctx.user ;
  const ids = equipoVisible(u);
  if (!ids.length) throw prohibido('Solo los Leads y Managers ven las horas del equipo');
  const hoy = hoyMadrid();
  const q = ctx.query;
  const periodo = PERIODOS.some((x) => x.valor === q.get('periodo')) ? q.get('periodo')  : 'semana';
  let desde        ;
  let hasta        ;
  if (periodo === 'personalizado') {
    hasta = esFechaValida(q.get('hasta') ?? '') ? q.get('hasta')  : hoy;
    desde = esFechaValida(q.get('desde') ?? '') ? q.get('desde')  : lunesDe(hasta);
  } else [desde, hasta] = rangoPeriodo(periodo, hoy);
  if (desde > hasta) desde = hasta;
  if (rangoFechas(desde, hasta).length > 62) desde = sumarDias(hasta, -61);
  // Solo cuentan los días ya pasados: hoy y los futuros se muestran, pero no generan pendientes.
  const ultimoContado = hasta < hoy ? hasta : sumarDias(hoy, -1);
  const oficina = Number(q.get('oficina')) || null;
  const soloPendientes = q.get('pendientes') === '1';
  const personas = all           (
    `SELECT p.id, p.nombre,
       (SELECT o.nombre FROM persona_oficinas po JOIN oficinas o ON o.id = po.oficina_id WHERE po.persona_id = p.id AND po.desde <= ? AND (po.hasta IS NULL OR po.hasta >= ?) LIMIT 1) AS oficina,
       (SELECT po.oficina_id FROM persona_oficinas po WHERE po.persona_id = p.id AND po.desde <= ? AND (po.hasta IS NULL OR po.hasta >= ?) LIMIT 1) AS oficina_id
     FROM personas p
     WHERE p.id IN (${ids.map(() => '?').join(',')}) ORDER BY p.nombre`,
    hasta, hasta, hasta, hasta, ...ids,
  ).filter((p) => !oficina || p.oficina_id === oficina);
  const filas = personas
    .map((p) => {
      const dias = diasPersona(p.id, desde, hasta);
      return { p, dias, r: resumirDias(dias.filter((d) => d.fecha <= ultimoContado)) };
    })
    .filter((f) => !soloPendientes || f.r.diasPendientes > 0 || f.r.diasSinConfigurar > 0);
  return { periodo, desde, hasta, hoy, oficina, soloPendientes, filas };
}

const PERIODOS = [
  { valor: 'semana', texto: 'Esta semana' },
  { valor: 'semana_anterior', texto: 'Semana anterior' },
  { valor: 'mes', texto: 'Este mes' },
  { valor: 'mes_anterior', texto: 'Mes anterior' },
  { valor: '4_semanas', texto: 'Últimas 4 semanas' },
  { valor: 'personalizado', texto: 'Personalizado' },
];

function rangoPeriodo(periodo        , hoy        )                   {
  const lunes = lunesDe(hoy);
  const inicioMes = `${hoy.slice(0, 7)}-01`;
  switch (periodo) {
    case 'semana_anterior': return [sumarDias(lunes, -7), sumarDias(lunes, -1)];
    case 'mes': return [inicioMes, sumarDias(`${sumarDias(inicioMes, 32).slice(0, 7)}-01`, -1)];
    case 'mes_anterior': return [`${sumarDias(inicioMes, -1).slice(0, 7)}-01`, sumarDias(inicioMes, -1)];
    case '4_semanas': return [sumarDias(lunes, -21), sumarDias(lunes, 6)];
    default: return [lunes, sumarDias(lunes, 6)];
  }
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const fechaLarga = (f        ) => `${Number(f.slice(8))} de ${MESES[Number(f.slice(5, 7)) - 1]} de ${f.slice(0, 4)}`;

// Cabecera de meses sobre los días: [nombre del mes, nº de columnas].
function agruparMeses(fechas          )                     {
  const out                     = [];
  for (const f of fechas) {
    const nombre = `${MESES[Number(f.slice(5, 7)) - 1]} ${f.slice(0, 4)}`;
    if (out.length && out[out.length - 1][0] === nombre) out[out.length - 1][1]++;
    else out.push([nombre, 1]);
  }
  return out;
}

ruta('/equipo', (ctx) => {
  const { periodo, desde, hasta, hoy, oficina, soloPendientes, filas } = cargar(ctx);
  const enlacePeriodo = (valor        ) => {
    const q = new URLSearchParams(ctx.query);
    q.set('periodo', valor);
    q.delete('desde');
    q.delete('hasta');
    if (valor === 'personalizado') q.set('desde', desde), q.set('hasta', hasta);
    return `/equipo?${q}`;
  };
  const fechas = rangoFechas(desde, hasta);
  const oficinas = all                                ('SELECT id, nombre FROM oficinas ORDER BY nombre');
  const tot = filas.reduce(
    (s, f) => ({ obj: s.obj + f.r.objetivoMh, imp: s.imp + f.r.imputadoMh, pend: s.pend + f.r.pendienteMh, personas: s.personas + (f.r.diasPendientes ? 1 : 0), sinConf: s.sinConf + f.r.diasSinConfigurar }),
    { obj: 0, imp: 0, pend: 0, personas: 0, sinConf: 0 },
  );
  const cuerpo = html`
    <div class="entre"><div><h1>Cumplimiento del equipo</h1>
      <p class="sub"><strong>Del ${fechaLarga(desde)} al ${fechaLarga(hasta)}</strong> · ${filas.length} personas.
        ${hasta >= hoy ? 'Los totales cuentan hasta ayer; hoy y los días siguientes se muestran pero aún no generan pendientes.' : ''}</p></div>
      <a class="boton sec" href="/equipo.csv${ctx.url.search}">Exportar CSV</a></div>
    <div class="tabs" style="margin-top:0">${PERIODOS.map((x) => html`<a href="${enlacePeriodo(x.valor)}" class="${x.valor === periodo ? 'activo' : ''}">${x.texto}</a>`)}</div>
    <form class="filtros auto" method="get">
      <input type="hidden" name="periodo" value="${periodo}">
      ${periodo === 'personalizado'
        ? html`<div><label>Desde</label><input type="date" name="desde" value="${desde}"></div>
            <div><label>Hasta (incluido)</label><input type="date" name="hasta" value="${hasta}"></div>`
        : ''}
      <div><label>Oficina</label><select name="oficina">${opciones(oficinas.map((o) => ({ valor: o.id, texto: o.nombre })), oficina, 'Todas')}</select></div>
      <div><label>Mostrar</label><select name="pendientes">${opciones([{ valor: '1', texto: 'Solo con incidencias' }], soloPendientes ? '1' : '', 'Todas las personas')}</select></div>
    </form>
    <div class="kpis">
      <div class="kpi"><div class="kpi-etq">Objetivo</div><div class="kpi-val">${horas(tot.obj)} h</div></div>
      <div class="kpi"><div class="kpi-etq">Imputado</div><div class="kpi-val">${horas(tot.imp)} h</div></div>
      <div class="kpi ${tot.pend ? 'mal' : 'ok'}"><div class="kpi-etq">Horas pendientes</div><div class="kpi-val">${horas(tot.pend)} h</div><div class="kpi-nota">${tot.personas} personas con días pendientes</div></div>
      ${tot.sinConf ? html`<div class="kpi aviso"><div class="kpi-etq">Días sin configurar</div><div class="kpi-val">${tot.sinConf}</div><div class="kpi-nota">Falta jornada, oficina o calendario</div></div>` : ''}
    </div>
    <div class="tabla-envoltura"><table class="matriz">
      <thead><tr><th></th>${agruparMeses(fechas).map(([mes, n]) => html`<th class="c mes-cab" colspan="${n}">${mes}</th>`)}<th colspan="3"></th></tr>
        <tr><th>Persona</th>${fechas.map((f) => html`<th class="c ${f === hoy ? 'hoy' : ''}" title="${formatFecha(f)}">${['L', 'M', 'X', 'J', 'V', 'S', 'D'][diaSemana(f)]}<br>${Number(f.slice(8))}</th>`)}
        <th class="n">Objetivo</th><th class="n">Imputado</th><th class="n">Pendiente</th></tr></thead>
      <tbody>${filas.map(({ p, dias, r }) => html`<tr>
        <td style="white-space:nowrap"><a href="/mi-calendario?persona=${p.id}&mes=${hasta.slice(0, 7)}">${p.nombre}</a>
          <div class="muted peq">${p.oficina ?? 'sin oficina'}</div></td>
        ${dias.map((d) => html`<td class="d ${d.fecha >= hoy ? 'futuro' : `e-${d.estado}`}" title="${formatFecha(d.fecha)} · ${TEXTO_ESTADO[d.estado]}${d.festivoNombre ? ` · ${d.festivoNombre}` : ''}${d.ausencias.length ? ' · ausencia' : ''}${d.avisos.length ? ` · ${d.avisos.join(' · ')}` : ''}">
          <a href="/mis-horas?persona=${p.id}&semana=${lunesDe(d.fecha)}" style="color:inherit">${d.estado === 'exento' ? (d.ausencias.length ? 'A' : d.festivoNombre ? 'F' : '') : horas(d.imputadoMh)}</a></td>`)}
        <td class="n">${horas(r.objetivoMh)}</td><td class="n">${horas(r.imputadoMh)}</td>
        <td class="n">${r.pendienteMh ? chip(horas(r.pendienteMh).toString(), 'mal') : '0'}</td></tr>`)}</tbody>
    </table></div>
    <p class="muted peq">A = ausencia o vacaciones · F = festivo · Verde completo · Rojo pendiente · Ámbar sin configurar · Sin color: hoy y días futuros. Pulsa una celda para ver la hoja de horas de esa semana.</p>`;
  return htmlResp(pagina(ctx, 'Equipo', cuerpo, { activo: 'equipo', ancho: true }));
});

ruta('/equipo.csv', (ctx) => {
  const { desde, hasta, filas } = cargar(ctx);
  const datos = filas.flatMap(({ p, dias }) =>
    dias.map((d) => [p.nombre, p.oficina, d.fecha, TEXTO_ESTADO[d.estado], (d.objetivoMh ?? 0) / 1000, d.imputadoMh / 1000, d.ausenciaMh / 1000, d.pendienteMh / 1000, d.excesoMh / 1000, d.avisos.join(' · ')]),
  );
  return descarga(
    `cumplimiento-${desde}-${hasta}.csv`,
    'text/csv; charset=utf-8',
    aCsv([['Persona', 'Oficina', 'Fecha', 'Estado', 'Objetivo h', 'Imputado h', 'Ausencia h', 'Pendiente h', 'Exceso h', 'Avisos'], ...datos], [
      ['Cumplimiento de horas', `${desde} a ${hasta}`],
      ['Unidad', 'horas'],
    ]),
  );
});


};
fabricas["paginas/mi-calendario.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const auditar = (await __cargar("db.js"))["auditar"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
  const ruta = (await __cargar("http.js"))["get"];
  const post = (await __cargar("http.js"))["post"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const redirigir = (await __cargar("http.js"))["redirigir"];
  const conAviso = (await __cargar("http.js"))["conAviso"];
  const prohibido = (await __cargar("http.js"))["prohibido"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const equipoVisible = (await __cargar("auth.js"))["equipoVisible"];
  const html = (await __cargar("html.js"))["html"];
  const horas = (await __cargar("html.js"))["horas"];
  const opciones = (await __cargar("html.js"))["opciones"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const diaSemana = (await __cargar("domain/fechas.js"))["diaSemana"];
  const esFechaValida = (await __cargar("domain/fechas.js"))["esFechaValida"];
  const formatFecha = (await __cargar("domain/fechas.js"))["formatFecha"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const rangoFechas = (await __cargar("domain/fechas.js"))["rangoFechas"];
  const sumarDias = (await __cargar("domain/fechas.js"))["sumarDias"];
  const parseDuracion = (await __cargar("domain/horas.js"))["parseDuracion"];
  const resumirDias = (await __cargar("domain/jornada.js"))["resumirDias"];
  const diasPersona = (await __cargar("servicios/cumplimiento.js"))["diasPersona"];
  const enlaceSemana = (await __cargar("paginas/mis-horas.js"))["enlaceSemana"];
// Calendario mensual de la persona: cumplimiento por día, vacaciones y ausencias (RF34).












const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const nombreMes = (mes        ) => `${MESES[Number(mes.slice(5, 7)) - 1]} de ${mes.slice(0, 4)}`;

function mesValido(t               )         {
  return t && /^\d{4}-\d{2}$/.test(t) ? t : hoyMadrid().slice(0, 7);
}

const capital = (t        ) => t[0].toUpperCase() + t.slice(1);

// Tipo visual de cada día del calendario (lo que se ve primero: festivo, vacaciones, etc.).
                                                                                                                                                                

const ETIQUETA_DIA                          = {
  completo: 'Imputado completo',
  pendiente: 'Faltan horas',
  vacaciones: 'Vacaciones',
  ausencia: 'Ausencia legal',
  justificada: 'Ausencia justificada',
  festivo: 'Festivo',
  finde: 'Fin de semana',
  futuro: 'Por venir',
  sin_configurar: 'Sin configurar',
  fuera: 'Fuera de alta',
  no_imputa: 'No imputa horas',
};

function tipoDia(d            , futuro         )          {
  if (d.motivoExento === 'fuera_de_alta') return 'fuera';
  if (d.motivoExento === 'no_imputa') return 'no_imputa';
  if (d.festivoNombre) return 'festivo';
  if (d.motivoExento === 'no_laborable') return 'finde';
  if (d.estado === 'sin_configurar') return 'sin_configurar';
  // Ausencia de día completo (o que deja el objetivo en cero).
  if (d.motivoExento === 'ausencia') return d.ausencias.some((a) => a.tipo === 'justificada') ? 'justificada' : d.ausencias.some((a) => a.tipo === 'vacaciones') ? 'vacaciones' : 'ausencia';
  if (futuro) return 'futuro';
  return d.estado === 'pendiente' ? 'pendiente' : 'completo';
}

function finDeMes(mes        )         {
  const [y, m] = mes.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function mesRelativo(mes        , n        )         {
  const [y, m] = mes.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

function persona(ctx     , campo                 ) {
  const u = ctx.user ;
  const id = Number(campo.get('persona') ?? u.id);
  if (id !== u.id && !equipoVisible(u).includes(id)) throw prohibido('Solo puedes ver el calendario de tu equipo');
  const p = get                                ('SELECT id, nombre FROM personas WHERE id = ?', id);
  if (!p) throw peticionInvalida('Persona no encontrada');
  return { ...p, propia: id === u.id };
}

ruta('/mi-calendario', (ctx) => {
  const p = persona(ctx, ctx.query);
  const mes = mesValido(ctx.query.get('mes'));
  const inicio = `${mes}-01`;
  const fin = finDeMes(mes);
  const hoy = hoyMadrid();
  const dias = diasPersona(p.id, inicio, fin);
  const pasados = dias.filter((d) => d.fecha < hoy);
  const r = resumirDias(pasados);
  // Horas de vacaciones y de ausencia legal registradas en el mes (un día completo cuenta su jornada).
  const horasDe = (tipo                                                 ) =>
    dias.reduce((t, d) => t + d.ausencias.filter((a) => a.tipo === tipo).reduce((x, a) => x + (a.mh ?? d.baseMh ?? 0), 0), 0);
  const diasDe = (tipo                                                 ) => dias.filter((d) => d.ausencias.some((a) => a.tipo === tipo)).length;
  const sufijo = p.propia ? '' : `&persona=${p.id}`;
  // Festivos de su calendario en los próximos meses, para marcarlos en el selector de fechas.
  const festivosProximos = p.propia ? diasPersona(p.id, sumarDias(hoy, -60), sumarDias(hoy, 400)).filter((d) => d.festivoNombre).map((d) => d.fecha) : [];

  const huecos = diaSemana(inicio);
  const celdas = [
    ...Array.from({ length: huecos }, () => html`<div class="dia fuera"></div>`),
    ...dias.map((d) => {
      const futuro = d.fecha > hoy;
      const tipo = tipoDia(d, futuro);
      const vac = d.ausencias.find((a) => a.tipo === 'vacaciones');
      const legal = d.ausencias.find((a) => a.tipo === 'ausencia_legal');
      const justificada = d.ausencias.find((a) => a.tipo === 'justificada');
      return html`<a class="dia t-${tipo} ${d.fecha === hoy ? 'hoy' : ''}" href="${enlaceSemana(p.propia ? null : p.id, d.fecha)}" title="${ETIQUETA_DIA[tipo]}${d.festivoNombre ? ` · ${d.festivoNombre}` : ''}">
        <div class="entre"><span class="num">${Number(d.fecha.slice(8))}</span>
          ${d.imputadoMh || (!futuro && d.objetivoMh) ? html`<span class="horas-dia">${horas(d.imputadoMh)}${d.objetivoMh ? html` / ${horas(d.objetivoMh)}` : ''} h</span>` : ''}</div>
        ${d.festivoNombre ? html`<div class="etq">${d.festivoNombre}</div>` : ''}
        ${vac ? html`<div class="etq">Vacaciones${vac.mh ? ` · ${horas(vac.mh)} h` : ''}</div>` : ''}
        ${legal ? html`<div class="etq">Ausencia legal${legal.mh ? ` · ${horas(legal.mh)} h` : ''}</div>` : ''}
        ${justificada ? html`<div class="etq">Ausencia justificada${justificada.mh ? ` · ${horas(justificada.mh)} h` : ''}</div>` : ''}
        ${tipo === 'pendiente' ? html`<div class="etq">Faltan ${horas(d.pendienteMh)} h</div>` : ''}
        ${tipo === 'sin_configurar' ? html`<div class="etq">Sin configurar</div>` : ''}
        ${d.avisos.length && tipo !== 'sin_configurar' ? html`<div class="etq" title="${d.avisos.join(' · ')}">⚠ Revisar</div>` : ''}
      </a>`;
    }),
  ];
  const leyenda = html`<div class="leyenda" aria-label="Leyenda">${(['completo', 'pendiente', 'vacaciones', 'ausencia', 'justificada', 'festivo', 'finde', 'futuro', 'sin_configurar']         ).map(
    (t) => html`<span><i class="muestra t-${t}"></i>${ETIQUETA_DIA[t]}</span>`,
  )}<span><i class="muestra hoy"></i>Hoy</span></div>`;

  const ausencias = all                                                                (
    'SELECT id, fecha, tipo, mh FROM ausencias WHERE persona_id = ? AND fecha BETWEEN ? AND ? ORDER BY fecha',
    p.id,
    inicio,
    fin,
  );

  const cuerpo = html`
    <div class="entre">
      <div>
        <h1>${p.propia ? 'Mi calendario' : `Calendario de ${p.nombre}`}</h1>
        <p class="sub">Objetivo según tu jornada, el calendario de tu oficina y tus ausencias.</p>
      </div>
    </div>
    ${p.propia
      ? html`<form method="post" action="/mi-calendario/ausencias" class="tarjeta registrar-ausencia">
          <h3>Registrar vacaciones o ausencia</h3>
          <input type="hidden" name="mes" value="${mes}">
          <div class="campos">
            <div><label>Tipo</label><select name="tipo">${opciones([{ valor: 'vacaciones', texto: 'Vacaciones' }, { valor: 'ausencia_legal', texto: 'Ausencia legal' }, { valor: 'justificada', texto: 'Ausencia justificada' }], 'vacaciones')}</select></div>
            <div class="rango-campo" data-rango data-festivos="${JSON.stringify(festivosProximos)}"><label>Fechas</label>
              <div class="rango-nativo"><input type="date" name="desde" required value="${hoy}" aria-label="Desde"><span>→</span><input type="date" name="hasta" required value="${hoy}" aria-label="Hasta"></div></div>
            <div><label>Horas (opcional)</label><input type="text" name="horas" placeholder="Día completo"></div>
            <div style="align-self:end"><button class="boton">Registrar</button></div>
          </div>
          <p class="ayuda">Deja las horas vacías para un día completo, o indícalas para una ausencia parcial (p. ej. 3). Los fines de semana y festivos se omiten. Las vacaciones se aprueban fuera de esta herramienta: aquí solo se registran. No se guarda el motivo de ninguna ausencia.</p>
        </form>`
      : ''}
    <div class="mes-nav">
      <a class="boton sec" href="/mi-calendario?mes=${mesRelativo(mes, -1)}${sufijo}">← ${capital(nombreMes(mesRelativo(mes, -1)).split(' de ')[0])}</a>
      <div class="mes-titulo">${capital(nombreMes(mes).replace(' de ', ' '))}
        ${mes !== hoy.slice(0, 7) ? html`<a class="peq" href="/mi-calendario?${p.propia ? '' : `persona=${p.id}`}">Ir al mes actual</a>` : ''}</div>
      <a class="boton sec" href="/mi-calendario?mes=${mesRelativo(mes, 1)}${sufijo}">${capital(nombreMes(mesRelativo(mes, 1)).split(' de ')[0])} →</a>
    </div>

    <div class="kpis">
      <div class="kpi ${r.pendienteMh ? 'mal' : 'ok'}"><div class="kpi-etq">Horas que faltan este mes</div><div class="kpi-val">${horas(r.pendienteMh)} h</div>
        <div class="kpi-nota">${r.diasPendientes ? `${r.diasPendientes} ${r.diasPendientes === 1 ? 'día pendiente' : 'días pendientes'}` : 'Todo imputado hasta ayer'}</div></div>
      <div class="kpi"><div class="kpi-etq">Vacaciones este mes</div><div class="kpi-val">${horas(horasDe('vacaciones'))} h</div>
        <div class="kpi-nota">${diasDe('vacaciones') === 1 ? '1 día' : `${diasDe('vacaciones')} días`}</div></div>
      <div class="kpi"><div class="kpi-etq">Ausencias este mes</div><div class="kpi-val">${horas(horasDe('ausencia_legal'))} h</div>
        <div class="kpi-nota">${diasDe('ausencia_legal') === 1 ? '1 día' : `${diasDe('ausencia_legal')} días`} · ausencia legal</div></div>
      ${diasDe('justificada') ? html`<div class="kpi"><div class="kpi-etq">Ausencia justificada este mes</div><div class="kpi-val">${horas(horasDe('justificada'))} h</div>
        <div class="kpi-nota">${diasDe('justificada') === 1 ? '1 día' : `${diasDe('justificada')} días`}</div></div>` : ''}
    </div>

    ${leyenda}
    <div class="mes">
      ${['lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'].map((d) => html`<div class="cab">${d}</div>`)}
      ${celdas}
    </div>
    <p class="muted peq">Pulsa un día para ir a su semana en ${p.propia ? 'Mis horas' : 'la hoja de horas'}.</p>

    <div class="tarjeta" style="margin-top:18px">
      <h3>Vacaciones y ausencias de ${nombreMes(mes)}</h3>
      ${ausencias.length
        ? html`<table><thead><tr><th>Fecha</th><th>Tipo</th><th class="n">Horas</th><th></th></tr></thead><tbody>
            ${ausencias.map(
              (a) => html`<tr><td>${formatFecha(a.fecha)}</td><td>${a.tipo === 'vacaciones' ? 'Vacaciones' : a.tipo === 'justificada' ? 'Ausencia justificada' : 'Ausencia legal'}</td>
                <td class="n">${a.mh ? horas(a.mh) : 'Día completo'}</td>
                <td>${p.propia ? html`<form method="post" action="/mi-calendario/ausencias/${a.id}/borrar"><button class="enlace">Quitar</button></form>` : ''}</td></tr>`,
            )}</tbody></table>`
        : html`<p class="muted">Sin vacaciones ni ausencias este mes.</p>`}
    </div>`;
  return htmlResp(pagina(ctx, 'Mi calendario', cuerpo, { activo: p.propia ? 'calendario' : 'equipo' }));
});

post('/mi-calendario/ausencias', (ctx) => {
  const u = ctx.user ;
  const desde = ctx.form.get('desde') ?? '';
  const hasta = ctx.form.get('hasta') ?? '';
  const tipo = ctx.form.get('tipo') === 'ausencia_legal' ? 'ausencia_legal' : ctx.form.get('tipo') === 'justificada' ? 'justificada' : 'vacaciones';
  const textoHoras = (ctx.form.get('horas') ?? '').trim();
  const volver = `/mi-calendario?mes=${desde.slice(0, 7)}`;
  if (!esFechaValida(desde) || !esFechaValida(hasta) || hasta < desde) throw peticionInvalida('Fechas no válidas');
  if (rangoFechas(desde, hasta).length > 62) throw peticionInvalida('Registra como máximo dos meses de una vez');
  const mh = textoHoras ? parseDuracion(textoHoras) : null;
  if (textoHoras && (mh === null || mh <= 0)) throw peticionInvalida('Horas no válidas');

  const dias = diasPersona(u.id, desde, hasta);
  // Una ausencia no puede dejar el día con más horas imputadas que su nuevo objetivo.
  const conflictos = dias
    .filter((d) => d.baseMh)
    .filter((d) => {
      const otras = d.ausencias.filter((a) => a.tipo !== tipo).reduce((s, a) => s + (a.mh ?? d.baseMh ), 0);
      const objetivo = Math.max(0, d.baseMh  - Math.min(d.baseMh , otras + (mh ?? d.baseMh )));
      return d.imputadoMh > objetivo;
    });
  if (conflictos.length) {
    return redirigir(conAviso(volver, 'error', `No se ha registrado nada: ${conflictos.map((d) => formatFecha(d.fecha)).join(', ')} ya tienen horas imputadas que superarían el objetivo del día. Quita antes esas horas.`));
  }
  let n = 0;
  tx(() => {
    for (const d of dias) {
      if (!d.baseMh) continue; // fin de semana, festivo, fuera de alta o sin configurar
      const previa = get                                   ('SELECT id, mh FROM ausencias WHERE persona_id = ? AND fecha = ? AND tipo = ?', u.id, d.fecha, tipo);
      if (previa) run('UPDATE ausencias SET mh = ? WHERE id = ?', mh, previa.id);
      else run('INSERT INTO ausencias (persona_id, fecha, tipo, mh) VALUES (?, ?, ?, ?)', u.id, d.fecha, tipo, mh);
      auditar({ autorId: u.id, entidad: 'ausencia', entidadId: previa?.id ?? null, accion: previa ? 'modificar' : 'crear', antes: previa ?? undefined, despues: { fecha: d.fecha, tipo, mh } });
      n++;
    }
  });
  if (n === 0) return redirigir(conAviso(volver, 'error', 'No hay días laborables en ese intervalo'));
  return redirigir(conAviso(volver, 'ok', `Registrados ${n} ${n === 1 ? 'día' : 'días'}.`));
});

post('/mi-calendario/ausencias/:id/borrar', (ctx) => {
  const u = ctx.user ;
  const a = get                                                                                    ('SELECT * FROM ausencias WHERE id = ?', Number(ctx.params.id));
  if (!a || a.persona_id !== u.id) throw prohibido();
  tx(() => {
    run('DELETE FROM ausencias WHERE id = ?', a.id);
    auditar({ autorId: u.id, entidad: 'ausencia', entidadId: a.id, accion: 'eliminar', antes: a });
  });
  return redirigir(conAviso(`/mi-calendario?mes=${a.fecha.slice(0, 7)}`, 'ok', 'Ausencia quitada'));
});

  Object.defineProperty(__exports, "nombreMes", { enumerable: true, get: () => nombreMes });
  Object.defineProperty(__exports, "finDeMes", { enumerable: true, get: () => finDeMes });
};
fabricas["paginas/mis-horas.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const auditar = (await __cargar("db.js"))["auditar"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
  const ruta = (await __cargar("http.js"))["get"];
  const post = (await __cargar("http.js"))["post"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const redirigir = (await __cargar("http.js"))["redirigir"];
  const conAviso = (await __cargar("http.js"))["conAviso"];
  const prohibido = (await __cargar("http.js"))["prohibido"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const equipoVisible = (await __cargar("auth.js"))["equipoVisible"];
  const leadsDe = (await __cargar("auth.js"))["leadsDe"];
  const html = (await __cargar("html.js"))["html"];
  const horas = (await __cargar("html.js"))["horas"];
  const raw = (await __cargar("html.js"))["raw"];
  const opciones = (await __cargar("html.js"))["opciones"];
  const chip = (await __cargar("html.js"))["chip"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const esFechaValida = (await __cargar("domain/fechas.js"))["esFechaValida"];
  const formatDiaCorto = (await __cargar("domain/fechas.js"))["formatDiaCorto"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const lunesDe = (await __cargar("domain/fechas.js"))["lunesDe"];
  const rangoFechas = (await __cargar("domain/fechas.js"))["rangoFechas"];
  const sumarDias = (await __cargar("domain/fechas.js"))["sumarDias"];
  const diaSemana = (await __cargar("domain/fechas.js"))["diaSemana"];
  const formatFecha = (await __cargar("domain/fechas.js"))["formatFecha"];
  const formatHoras = (await __cargar("domain/horas.js"))["formatHoras"];
  const parseDuracion = (await __cargar("domain/horas.js"))["parseDuracion"];
  const resumirDias = (await __cargar("domain/jornada.js"))["resumirDias"];
  const diasPersona = (await __cargar("servicios/cumplimiento.js"))["diasPersona"];
  const TEXTO_ESTADO = (await __cargar("servicios/cumplimiento.js"))["TEXTO_ESTADO"];
  const TONO_ESTADO = (await __cargar("servicios/cumplimiento.js"))["TONO_ESTADO"];
  const limitesSemana = (await __cargar("servicios/dedicacion.js"))["limitesSemana"];
  const catalogo = (await __cargar("servicios/catalogos.js"))["catalogo"];
  const lineasImputables = (await __cargar("servicios/catalogos.js"))["lineasImputables"];
  const nombreLinea = (await __cargar("servicios/catalogos.js"))["nombreLinea"];
  const nombres = (await __cargar("servicios/catalogos.js"))["nombres"];
// Registro semanal de horas (RF07–RF09) con el objetivo diario de la persona (RF35–RF37).













                                                                                                     

// Filas de ausencia en la hoja: no son proyectos, se guardan en «ausencias» (como en Mi calendario).
const TIPOS_AUSENCIA = [
  { tipo: 'vacaciones', texto: 'Vacaciones' },
  { tipo: 'ausencia_legal', texto: 'Ausencia legal' },
  { tipo: 'justificada', texto: 'Ausencia justificada' },
]         ;

const claveTexto = (c       ) => `${c.linea}.${c.fase ?? 0}.${c.actividad ?? 0}.${c.perfil ?? 0}`;
function parseClave(t        )               {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(t);
  if (!m) return null;
  const n = (s        ) => (Number(s) === 0 ? null : Number(s));
  return { linea: Number(m[1]), fase: n(m[2]), actividad: n(m[3]), perfil: n(m[4]) };
}

                                                                                                                                                                    

function personaObjetivo(ctx     )                                                  {
  const u = ctx.user ;
  const pedido = Number(ctx.query.get('persona') ?? ctx.form.get('persona') ?? u.id);
  if (pedido !== u.id && !equipoVisible(u).includes(pedido)) throw prohibido('Solo puedes ver las horas de tu equipo');
  const p = get                                ('SELECT id, nombre FROM personas WHERE id = ?', pedido);
  if (!p) throw peticionInvalida('Persona no encontrada');
  return { ...p, propia: p.id === u.id };
}

function lunesPedido(t               )         {
  return lunesDe(t && esFechaValida(t) ? t : hoyMadrid());
}

ruta('/mis-horas', (ctx) => {
  const persona = personaObjetivo(ctx);
  // El formulario "Añadir fila" llega con linea/fase/actividad/perfil: se convierte en una fila más.
  // Vacaciones y ausencia legal se añaden como una fila más (no son proyectos: se guardan como ausencias).
  if (TIPOS_AUSENCIA.some((t) => ctx.query.get('linea') === `aus.${t.tipo}`)) {
    const p = new URLSearchParams(ctx.query);
    const fila = p.get('linea') ;
    for (const k of ['linea', 'fase', 'actividad', 'perfil']) p.delete(k);
    p.append('fila', fila);
    return redirigir('/mis-horas?' + p.toString());
  }
  if (ctx.query.get('linea')) {
    const p = new URLSearchParams(ctx.query);
    const linea = Number(p.get('linea'));
    // El perfil es nominal: siempre el configurado en la ficha de la persona.
    const perfil = get                              ('SELECT perfil_id FROM personas WHERE id = ?', persona.id)?.perfil_id ?? null;
    const clave        = {
      linea,
      fase: Number(p.get('fase')) || null,
      actividad: Number(p.get('actividad')) || null,
      perfil,
    };
    for (const k of ['linea', 'fase', 'actividad', 'perfil']) p.delete(k);
    p.append('fila', claveTexto(clave));
    return redirigir('/mis-horas?' + p.toString());
  }
  const lunes = lunesPedido(ctx.query.get('semana'));
  const domingo = sumarDias(lunes, 6);
  const fechas = rangoFechas(lunes, domingo);
  const hoy = hoyMadrid();
  const dias = diasPersona(persona.id, lunes, domingo);
  const nom = nombres();

  const imps = all     (
    'SELECT id, fecha, linea_id, fase_id, actividad_id, perfil_id, mh, nota FROM imputaciones WHERE persona_id = ? AND fecha BETWEEN ? AND ? ORDER BY id',
    persona.id,
    lunes,
    domingo,
  );

  // Filas: combinaciones con horas esta semana, las añadidas y, si se pide, las de la semana anterior.
  const filas = new Map                                                                     ();
  const anadir = (c       ) => {
    const k = claveTexto(c);
    if (!filas.has(k)) filas.set(k, { clave: c, celdas: new Map(), nota: '' });
    return filas.get(k) ;
  };
  for (const i of imps) {
    const f = anadir({ linea: i.linea_id, fase: i.fase_id, actividad: i.actividad_id, perfil: i.perfil_id });
    f.celdas.set(i.fecha, (f.celdas.get(i.fecha) ?? 0) + i.mh);
    if (i.nota && !f.nota) f.nota = i.nota;
  }
  for (const t of ctx.query.getAll('fila')) {
    const c = parseClave(t);
    if (c) anadir(c);
  }
  if (ctx.query.get('repetir')) {
    for (const r of all                                                                                                     (
      `SELECT DISTINCT linea_id, fase_id, actividad_id, perfil_id FROM imputaciones
       WHERE persona_id = ? AND fecha BETWEEN ? AND ?`,
      persona.id,
      sumarDias(lunes, -7),
      sumarDias(lunes, -1),
    )) anadir({ linea: r.linea_id, fase: r.fase_id, actividad: r.actividad_id, perfil: r.perfil_id });
  }

  const imputables = lineasImputables(persona.id, lunes, domingo);
  const imputablesPorId = new Map(imputables.map((l) => [l.linea_id, l]));
  const infoLineas = new Map(
    all                                                                                                (
      `SELECT l.id, l.nombre AS linea, p.codigo, p.nombre AS proyecto, p.estado,
         (SELECT COUNT(*) FROM lineas l2 WHERE l2.proyecto_id = p.id) AS multi
       FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id`,
    ).map((l) => [l.id, l]),
  );
  // Solo se imputa en la semana en curso (y siguientes): las anteriores quedan bloqueadas.
  // Las semanas anteriores se pueden corregir, pero solo tras pulsar «Editar semana» y
  // confirmar que se avisará al Lead del squad.
  const semanaPasada = lunes < lunesDe(hoy);
  const corrigiendo = semanaPasada && persona.propia && ctx.query.get('editar') === '1';
  const editable = persona.propia && (!semanaPasada || corrigiendo);
  const leads = leadsDe(persona.id).map((l) => l.nombre);
  const responsable = leads.length ? leads.join(' y ') : null;
  const maximo = new Map(dias.map((d) => [d.fecha, d.objetivoMh ?? 0]));
  // Lo que cabe en el día entre horas y ausencias: su jornada (sin festivos).
  const jornadaDia = new Map(dias.map((d) => [d.fecha, d.estado === 'sin_configurar' ? 0 : (d.baseMh ?? 0)]));
  // Filas de ausencia: las que hay esta semana y las añadidas.
  const filasAusencia = TIPOS_AUSENCIA.filter(
    (t) => dias.some((d) => d.ausencias.some((a) => a.tipo === t.tipo)) || ctx.query.getAll('fila').includes(`aus.${t.tipo}`),
  );

  const filasOrden = [...filas.values()].sort((a, b) =>
    nombreLinea(infoLineas.get(a.clave.linea) ).localeCompare(nombreLinea(infoLineas.get(b.clave.linea) )),
  );

  const totalDia = (f        ) => dias.find((d) => d.fecha === f) .imputadoMh;
  const qs = (extra                        ) => {
    const p = new URLSearchParams();
    if (!persona.propia) p.set('persona', String(persona.id));
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
    return '/mis-horas?' + p.toString();
  };
  const filasActuales = [...filas.keys()];
  const urlConFilas = (extra          ) => {
    const p = new URLSearchParams();
    if (!persona.propia) p.set('persona', String(persona.id));
    p.set('semana', lunes);
    if (corrigiendo) p.set('editar', '1');
    for (const f of [...filasActuales, ...extra]) p.append('fila', f);
    return '/mis-horas?' + p.toString();
  };

  const semanaResumen = dias.reduce(
    (s, d) => ({ obj: s.obj + (d.objetivoMh ?? 0), imp: s.imp + d.imputadoMh, pend: s.pend + d.pendienteMh }),
    { obj: 0, imp: 0, pend: 0 },
  );

  const recientes = diasPersona(persona.id, sumarDias(hoy, -45), sumarDias(hoy, -1)).filter(
    (d) => d.estado === 'pendiente' || d.estado === 'sin_configurar',
  );

  const cabeceraDias = fechas.map((f) => {
    const d = dias.find((x) => x.fecha === f) ;
    const finde = diaSemana(f) >= 5;
    return html`<th class="dia ${finde ? 'fin-semana' : ''} ${f === hoy ? 'hoy' : ''}">${formatDiaCorto(f)}</th>`;
  });
  const filaObjetivo = fechas.map((f) => {
    const d = dias.find((x) => x.fecha === f) ;
    const finde = diaSemana(f) >= 5;
    const futuro = f > hoy;
    const texto =
      d.estado === 'sin_configurar'
        ? chip('Sin config.', 'aviso', d.avisos.join(' · '))
        : d.objetivoMh === 0
          ? html`<span title="${d.festivoNombre ?? (d.ausencias.length ? 'Ausencia' : '')}">${d.festivoNombre ? 'Festivo' : d.ausencias.length ? 'Ausencia' : '—'}</span>`
          : html`Obj. ${horas(d.objetivoMh)}${d.ausenciaMh ? html` <span title="Ausencia computada">(−${horas(d.ausenciaMh)})</span>` : ''}`;
    return html`<td class="${finde ? 'fin-semana' : ''}">${texto}${!futuro && d.estado !== 'exento' && d.estado !== 'sin_configurar' ? html`<br>${chip(TEXTO_ESTADO[d.estado], TONO_ESTADO[d.estado])}` : ''}</td>`;
  });

  const cuerpoFilas = filasOrden.map((fila, i) => {
    const info = infoLineas.get(fila.clave.linea) ;
    const imputable = imputablesPorId.has(fila.clave.linea);
    const det = [fila.clave.fase, fila.clave.actividad].map((id) => (id ? nom.get(id) : null));
    const totalFila = [...fila.celdas.values()].reduce((s, x) => s + x, 0);
    // Fila añadida en esta visita y sin horas guardadas: se pierde si se sale sin guardar.
    return html`<tr ${fila.celdas.size === 0 && editable ? raw('data-nueva="1"') : ''}>
      <td class="linea-desc">
        <input type="hidden" name="k_${i}" value="${claveTexto(fila.clave)}">
        <div class="proy">${nombreLinea(info)}</div>
        <div class="det">${det[0] ?? 'Sin fase'} · ${det[1] ?? 'Sin actividad'}
          ${!imputable ? chip(info.estado === 'cerrado' || info.estado === 'cancelado' ? 'Proyecto cerrado' : 'Sin asignación', 'aviso') : ''}</div>
        ${editable ? html`<input type="text" name="nota_${i}" value="${fila.nota}" placeholder="Nota (opcional)" class="peq" style="margin-top:4px;padding:2px 6px;font-size:12px">` : fila.nota ? html`<div class="det">${fila.nota}</div>` : ''}
      </td>
      ${fechas.map((f) => {
        const mh = fila.celdas.get(f);
        // Un día sin horas exigibles (fin de semana, festivo, vacaciones, sin configurar) no admite horas nuevas.
        const bloqueado = !editable || (!imputable && !mh) || (!maximo.get(f) && !mh);
        return html`<td class="celda ${diaSemana(f) >= 5 ? 'fin-semana' : ''}">
          <input class="h" type="text" inputmode="decimal" name="h_${i}_${f}" value="${mh ? formatHoras(mh) : ''}"
            data-fecha="${f}" data-orig="${mh ? formatHoras(mh) : ''}" ${bloqueado ? raw('disabled') : ''} aria-label="${nombreLinea(info)} ${formatFecha(f)}">
        </td>`;
      })}
      <td class="n total-fila">${horas(totalFila)}</td>
    </tr>`;
  });

  const formAnadir = editable
    ? html`<form method="get" action="/mis-horas" class="barra-fila" id="form-fila">
          <input type="hidden" name="semana" value="${lunes}">
          ${corrigiendo ? html`<input type="hidden" name="editar" value="1">` : ''}
          ${filasActuales.map((f) => html`<input type="hidden" name="fila" value="${f}">`)}
          <div class="proyecto"><label>Proyecto</label>
            <select name="linea" required>${opciones(
              [
                ...imputables.map((l) => ({ valor: String(l.linea_id), texto: nombreLinea(l) })),
                ...TIPOS_AUSENCIA.filter((t) => !filasAusencia.includes(t)).map((t) => ({ valor: `aus.${t.tipo}`, texto: `${t.texto} (ausencia)` })),
              ],
              null,
              'Elige proyecto…',
            )}</select></div>
          <div><label>Fase</label><select name="fase">${opciones(catalogo('fase').map((c) => ({ valor: c.id, texto: c.nombre })), null, 'Sin fase')}</select></div>
          <div><label>Actividad</label><select name="actividad">${opciones(catalogo('actividad').map((c) => ({ valor: c.id, texto: c.nombre })), catalogo('actividad')[0]?.id)}</select></div>
          <div><button class="boton">+ Añadir fila</button></div>
        </form>`
    : '';

  // Las combinaciones frecuentes de las últimas semanas se ofrecen con un clic.
  const frecuentes = editable
    ? all                                                                                                                (
        `SELECT linea_id, fase_id, actividad_id, perfil_id, COUNT(*) AS n FROM imputaciones
         WHERE persona_id = ? AND fecha BETWEEN ? AND ? GROUP BY 1, 2, 3, 4 ORDER BY n DESC LIMIT 8`,
        persona.id,
        sumarDias(lunes, -28),
        sumarDias(lunes, -1),
      )
        .map((r) => ({ clave: { linea: r.linea_id, fase: r.fase_id, actividad: r.actividad_id, perfil: r.perfil_id } }))
        .filter((r) => !filas.has(claveTexto(r.clave)) && imputablesPorId.has(r.clave.linea))
    : [];

  // Dedicación por cliente: máximo de la semana en proyectos de cada cliente.
  const limites = limitesSemana(persona.id, lunes);
  const noImputa = get                    ('SELECT imputa FROM personas WHERE id = ?', persona.id)?.imputa === 0;
  const cuerpo = html`
    <div class="entre">
      <div>
        <h1>${persona.propia ? 'Mis horas' : `Horas de ${persona.nombre}`}</h1>
        <p class="sub">Semana del ${formatFecha(lunes)} al ${formatFecha(domingo)}. Escribe horas decimales (4,5) u horas y minutos (4:30).</p>
      </div>
      <div class="semana-nav">
        <a class="boton sec" href="${qs({ semana: sumarDias(lunes, -7) })}">← Anterior</a>
        <a class="boton sec" href="${qs({})}">Esta semana</a>
        <a class="boton sec" href="${qs({ semana: sumarDias(lunes, 7) })}">Siguiente →</a>
      </div>
    </div>

    ${noImputa ? html`<div class="aviso aviso-ok">${persona.propia ? 'No imputas horas' : `${persona.nombre} no imputa horas`}: no se exigen horas ni hay avisos de horas pendientes.</div>` : ''}
    <div class="kpis">
      <div class="kpi"><div class="kpi-etq">Objetivo de la semana</div><div class="kpi-val">${horas(semanaResumen.obj)} h</div></div>
      <div class="kpi"><div class="kpi-etq">Imputado</div><div class="kpi-val">${horas(semanaResumen.imp)} h</div></div>
      <div class="kpi ${semanaResumen.pend > 0 ? 'mal' : 'ok'}"><div class="kpi-etq">Te faltan</div><div class="kpi-val">${horas(semanaResumen.pend)} h</div>
        <div class="kpi-nota">Cada día admite como máximo su objetivo</div></div>
      ${recientes.length
        ? html`<div class="kpi aviso"><div class="kpi-etq">Días pendientes (45 días)</div><div class="kpi-val">${recientes.length}</div>
            <div class="kpi-nota">${recientes.slice(0, 4).map((d, i) => html`${i ? ', ' : ''}<a href="${qs({ semana: lunesDe(d.fecha) })}">${formatDiaCorto(d.fecha)}</a>`)}${recientes.length > 4 ? '…' : ''}</div></div>`
        : ''}
      ${limites.map((l) => {
        const queda = l.maxMh - l.imputadoMh;
        return html`<div class="kpi ${queda < 0 ? 'mal' : ''}"><div class="kpi-etq">${l.cliente} · ${l.horasSemana !== null ? `${String(l.horasSemana).replace('.', ',')} h/semana` : `${l.pct ?? 0} %`} de dedicación</div><div class="kpi-val">${horas(l.imputadoMh)} / ${horas(l.maxMh)} h</div>
          <div class="kpi-nota">${queda >= 0 ? html`Te quedan ${horas(queda)} h esta semana` : html`Te pasas ${horas(-queda)} h`}</div></div>`;
      })}
    </div>

    ${semanaPasada && persona.propia && !corrigiendo
      ? html`<div class="aviso aviso-info">
          <strong>Semana pasada.</strong> Para corregirla pulsa «Editar semana».
          <form method="get" action="/mis-horas" class="fila" style="margin-top:8px">
            <input type="hidden" name="semana" value="${lunes}"><input type="hidden" name="editar" value="1">
            <label style="display:flex;gap:6px;align-items:center;margin:0;font-size:13px;color:inherit">
              <input type="checkbox" required> Avisaré a ${responsable ? html`${leads.length > 1 ? 'los Leads de mi squad' : 'el Lead de mi squad'}, <strong>${responsable}</strong>,` : 'el Lead de mi squad'} de los cambios que voy a hacer
            </label>
            <button class="boton sec">Editar semana</button>
          </form></div>`
      : ''}
    ${corrigiendo
      ? html`<div class="aviso aviso-aviso"><strong>Estás corrigiendo una semana pasada.</strong>
          Recuerda avisar a ${responsable ? html`<strong>${responsable}</strong>` : 'el Lead de tu squad'} de estos cambios. Indica el motivo al guardar; quedará en el historial y los Leads de tu squad lo verán en sus avisos.
          <a href="/mis-horas?semana=${lunes}">Cancelar</a></div>`
      : ''}
    ${editable
      ? html`<div class="tarjeta anadir">
          ${formAnadir}
          <div class="acciones">
            <a class="boton sec peq mantiene-filas" href="${urlConFilas([]) + '&repetir=1'}">↺ Repetir filas de la semana anterior</a>
            ${frecuentes.length
              ? html`<span class="muted peq">Frecuentes:</span>${frecuentes.map((f) => {
                  const info = infoLineas.get(f.clave.linea) ;
                  const act = f.clave.actividad ? nom.get(f.clave.actividad) : '';
                  const fase = f.clave.fase ? nom.get(f.clave.fase) : '';
                  return html`<a class="boton sec peq mantiene-filas" href="${urlConFilas([claveTexto(f.clave)])}">+ ${info.proyecto}${info.multi > 1 ? ` ${info.linea}` : ''} · ${[fase, act].filter(Boolean).join(' · ')}</a>`;
                })}`
              : ''}
          </div>
        </div>`
      : ''}
    <form method="post" action="/mis-horas" id="hoja">
      <input type="hidden" name="semana" value="${lunes}">
      <input type="hidden" name="n" value="${filasOrden.length}">
      ${filasAusencia.map((t) => html`<input type="hidden" name="aus" value="${t.tipo}">`)}
      ${corrigiendo ? html`<input type="hidden" name="correccion" value="1">` : ''}
      <div class="tabla-envoltura">
        <table class="hoja">
          <thead>
            <tr><th>Proyecto · fase · actividad</th>${cabeceraDias}<th class="n">Total</th></tr>
            <tr class="fila-objetivo"><td></td>${filaObjetivo}<td></td></tr>
          </thead>
          <tbody>
            ${filasOrden.length ? cuerpoFilas : html`<tr><td colspan="9" class="muted">No hay horas esta semana. ${editable ? 'Añade una fila arriba o repite las de la semana anterior.' : ''}</td></tr>`}
            ${filasAusencia.map((t) => {
              const horasDe = (f        ) => {
                const d = dias.find((x) => x.fecha === f) ;
                const a = d.ausencias.find((x) => x.tipo === t.tipo);
                return a ? (a.mh ?? d.baseMh ?? 0) : 0;
              };
              const total = fechas.reduce((x, f) => x + horasDe(f), 0);
              return html`<tr class="fila-ausencia" ${total === 0 && editable ? raw('data-nueva="1"') : ''}>
                <td class="linea-desc"><div class="proy">${t.texto}</div><div class="det">No es trabajo: reduce las horas exigibles del día</div></td>
                ${fechas.map((f) => {
                  const mh = horasDe(f);
                  const bloqueado = !editable || (!jornadaDia.get(f) && !mh);
                  return html`<td class="celda ${diaSemana(f) >= 5 ? 'fin-semana' : ''}">
                    <input class="h" type="text" inputmode="decimal" name="aus_${t.tipo}_${f}" value="${mh ? formatHoras(mh) : ''}"
                      data-fecha="${f}" data-orig="${mh ? formatHoras(mh) : ''}" ${bloqueado ? raw('disabled') : ''} aria-label="${t.texto} ${formatFecha(f)}" title="Vacío: sin ${t.texto.toLowerCase()} · ${formatHoras(jornadaDia.get(f) ?? 0)} h: día completo">
                  </td>`;
                })}
                <td class="n total-fila">${horas(total)}</td></tr>`;
            })}
          </tbody>
          <tfoot>
            <tr><td>Total del día</td>${fechas.map((f) => html`<td class="c total-dia" data-fecha="${f}" data-max="${(jornadaDia.get(f) ?? 0) / 1000}">${horas(totalDia(f))}</td>`)}<td class="n">${horas(semanaResumen.imp)}</td></tr>
          </tfoot>
        </table>
      </div>
      ${editable && (filasOrden.length || filasAusencia.length)
        ? html`<div class="acciones">
            <button class="boton" id="guardar-horas">Guardar horas</button>
            <span class="aviso-exceso chip chip-mal" hidden></span>
            <input type="text" name="motivo" ${corrigiendo ? raw('required') : ''} placeholder="${corrigiendo ? 'Motivo de la corrección (obligatorio)' : 'Motivo si corriges horas ya guardadas (opcional)'}" style="max-width:380px">
          </div>`
        : ''}
    </form>

    ${!editable && !persona.propia ? html`<p class="muted">Vista de solo lectura: cada persona registra sus propias horas.</p>` : ''}
  `;
  return htmlResp(pagina(ctx, persona.propia ? 'Mis horas' : 'Horas', cuerpo, { activo: persona.propia ? 'horas' : 'equipo', ancho: true }));
});

post('/mis-horas', (ctx) => {
  const u = ctx.user ;
  const lunes = lunesPedido(ctx.form.get('semana'));
  const fechas = rangoFechas(lunes, sumarDias(lunes, 6));
  const volver = `/mis-horas?semana=${lunes}`;
  const n = Number(ctx.form.get('n') ?? 0);
  const motivo = (ctx.form.get('motivo') ?? '').trim();
  const pasada = lunes < lunesDe(hoyMadrid());
  if (pasada && ctx.form.get('correccion') !== '1') {
    return redirigir(conAviso(volver, 'error', 'Para corregir una semana anterior pulsa «Editar semana» y avisa al Lead de tu squad'));
  }
  if (pasada && !motivo) return redirigir(conAviso(`${volver}&editar=1`, 'error', 'Indica el motivo de la corrección'));
  const imputables = new Set(lineasImputables(u.id, lunes, sumarDias(lunes, 6)).map((l) => l.linea_id));
  const estadoProyecto = (lineaId        ) =>
    get                    ('SELECT p.estado FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id WHERE l.id = ?', lineaId)?.estado;

  let cambios = 0;
  const errores           = [];
  // Todo o nada: si algo no es válido no se guarda ningún cambio de la semana.
  const DESHACER = new Error('deshacer');
  try {
  tx(() => {
    // Ausencias escritas en la hoja: vacío o 0 la quita; la jornada entera es «día completo».
    const diasAntes = new Map(diasPersona(u.id, lunes, sumarDias(lunes, 6)).map((d) => [d.fecha, d]));
    for (const tipo of ctx.form.getAll('aus').filter((t) => TIPOS_AUSENCIA.some((x) => x.tipo === t))) {
      const texto = TIPOS_AUSENCIA.find((x) => x.tipo === tipo) .texto;
      for (const fecha of fechas) {
        const valor = ctx.form.get(`aus_${tipo}_${fecha}`);
        if (valor === null) continue; // celda deshabilitada
        const nuevo = valor.trim() === '' ? 0 : parseDuracion(valor);
        if (nuevo === null || nuevo < 0) {
          errores.push(`"${valor}" no es una duración válida (${texto}, ${formatFecha(fecha)})`);
          continue;
        }
        const d = diasAntes.get(fecha) ;
        const base = d.estado === 'sin_configurar' ? 0 : (d.baseMh ?? 0);
        const previa = get                                   ('SELECT id, mh FROM ausencias WHERE persona_id = ? AND fecha = ? AND tipo = ?', u.id, fecha, tipo);
        const actual = previa ? (previa.mh ?? base) : 0;
        if (nuevo === actual) continue;
        if (nuevo === 0) {
          run('DELETE FROM ausencias WHERE id = ?', previa .id);
          auditar({ autorId: u.id, entidad: 'ausencia', entidadId: previa .id, accion: 'eliminar', antes: { fecha, tipo, mh: previa .mh }, motivo: 'Desde Mis horas' });
        } else if (!base) {
          errores.push(`${formatDiaCorto(fecha)} no es laborable: no admite ${texto.toLowerCase()}`);
          continue;
        } else if (nuevo > base) {
          errores.push(`${formatDiaCorto(fecha)}: ${texto.toLowerCase()} de ${formatHoras(nuevo)} h y la jornada es de ${formatHoras(base)} h`);
          continue;
        } else {
          const mh = nuevo === base ? null : nuevo; // la jornada entera es día completo
          if (previa) run('UPDATE ausencias SET mh = ? WHERE id = ?', mh, previa.id);
          else run('INSERT INTO ausencias (persona_id, fecha, tipo, mh) VALUES (?, ?, ?, ?)', u.id, fecha, tipo, mh);
          auditar({ autorId: u.id, entidad: 'ausencia', entidadId: previa?.id ?? null, accion: previa ? 'modificar' : 'crear', antes: previa ?? undefined, despues: { fecha, tipo, mh }, motivo: 'Desde Mis horas' });
        }
        cambios++;
      }
    }
    for (let i = 0; i < n; i++) {
      const clave = parseClave(ctx.form.get(`k_${i}`) ?? '');
      if (!clave) continue;
      const nota = (ctx.form.get(`nota_${i}`) ?? '').trim();
      for (const fecha of fechas) {
        const texto = ctx.form.get(`h_${i}_${fecha}`);
        if (texto === null) continue; // celda deshabilitada
        const nuevo = texto.trim() === '' ? 0 : parseDuracion(texto);
        if (nuevo === null || nuevo < 0) {
          errores.push(`"${texto}" no es una duración válida (${formatFecha(fecha)})`);
          continue;
        }
        const existentes = all     (
          `SELECT id, mh, nota FROM imputaciones WHERE persona_id = ? AND fecha = ? AND linea_id = ?
           AND fase_id IS ? AND actividad_id IS ? AND perfil_id IS ?`,
          u.id, fecha, clave.linea, clave.fase, clave.actividad, clave.perfil,
        );
        const actual = existentes.reduce((s, e) => s + e.mh, 0);
        if (nuevo === actual) {
          if (nuevo > 0 && existentes.some((e) => e.nota !== nota)) {
            run(
              `UPDATE imputaciones SET nota = ?, actualizado = datetime('now') WHERE id IN (${existentes.map(() => '?').join(',')})`,
              nota,
              ...existentes.map((e) => e.id),
            );
          }
          continue;
        }
        const estado = estadoProyecto(clave.linea);
        if (estado === 'cerrado' || estado === 'cancelado') {
          errores.push('El proyecto está cerrado: hace falta reabrirlo para imputar');
          continue;
        }
        if (nuevo > actual && !imputables.has(clave.linea)) {
          errores.push('No tienes asignación vigente en ese proyecto');
          continue;
        }
        for (const e of existentes) run('DELETE FROM imputaciones WHERE id = ?', e.id);
        let nuevoId                = null;
        if (nuevo > 0) {
          nuevoId = run(
            `INSERT INTO imputaciones (persona_id, fecha, linea_id, fase_id, actividad_id, perfil_id, mh, nota)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            u.id, fecha, clave.linea, clave.fase, clave.actividad, clave.perfil, nuevo, nota,
          );
        }
        auditar({
          autorId: u.id,
          entidad: 'imputacion',
          entidadId: nuevoId ?? existentes[0]?.id ?? null,
          accion: actual === 0 ? 'crear' : nuevo === 0 ? 'eliminar' : 'corregir',
          antes: actual ? { fecha, linea_id: clave.linea, mh: actual } : undefined,
          despues: nuevo ? { fecha, linea_id: clave.linea, mh: nuevo } : undefined,
          motivo: actual || pasada ? motivo : '',
        });
        cambios++;
      }
    }
    // Nunca más horas que el objetivo del día: sin horas extra ni horas en días exentos.
    for (const d of diasPersona(u.id, lunes, sumarDias(lunes, 6))) {
      const max = d.objetivoMh ?? 0;
      if (d.imputadoMh > max) {
        errores.push(
          max === 0
            ? `${formatDiaCorto(d.fecha)} no admite horas (${d.motivoExento === 'no_imputa' ? 'no imputas horas' : d.estado === 'sin_configurar' ? 'sin jornada o calendario' : d.festivoNombre ? 'festivo' : d.ausencias.length ? 'ausencia' : 'día no laborable'})`
            : `${formatDiaCorto(d.fecha)} quedaría con ${formatHoras(d.imputadoMh)} h y el máximo es ${formatHoras(max)} h`,
        );
      }
    }
    // Dedicación por cliente: en la semana, como mucho lo que le corresponde (horas fijas o objetivo × %).
    for (const l of limitesSemana(u.id, lunes)) {
      if (l.imputadoMh > l.maxMh) {
        errores.push(
          l.pct || l.horasSemana
            ? `En ${l.cliente} tienes ${l.horasSemana !== null ? `${String(l.horasSemana).replace('.', ',')} h por semana` : `un ${l.pct} %`} de dedicación: como mucho ${formatHoras(l.maxMh)} h esta semana y quedarían ${formatHoras(l.imputadoMh)} h`
            : `No tienes dedicación a ${l.cliente}: no puedes imputar en sus proyectos`,
        );
      }
    }
    if (errores.length) throw DESHACER;
    // Resumen de la corrección: es lo que ven los Leads del squad en sus avisos.
    if (pasada && cambios) {
      auditar({ autorId: u.id, entidad: 'semana', entidadId: u.id, accion: 'correccion_semana_pasada', despues: { semana: lunes, cambios }, motivo });
    }
  });
  } catch (e) {
    if (e !== DESHACER) throw e;
    return redirigir(conAviso(volver, 'error', `No se ha guardado nada. ${[...new Set(errores)].join('. ')}.`));
  }

  if (!cambios) return redirigir(conAviso(volver, 'ok', 'No había cambios.'));
  if (pasada) return redirigir(conAviso(volver, 'aviso', `Corrección guardada (${cambios} ${cambios === 1 ? 'cambio' : 'cambios'}). Acuérdate de avisar al Lead de tu squad.`));
  const semana = resumirDias(diasPersona(u.id, lunes, sumarDias(lunes, 6)));
  const guardado = `Horas guardadas (${cambios} ${cambios === 1 ? 'cambio' : 'cambios'}).`;
  if (semana.pendienteMh > 0) {
    return redirigir(conAviso(volver, 'aviso', `${guardado} Te faltan ${formatHoras(semana.pendienteMh)} h para completar las ${formatHoras(semana.objetivoMh)} h de la semana.`));
  }
  return redirigir(conAviso(volver, 'ok', `${guardado} Semana completa.`));
});

function enlaceSemana(personaId               , fecha        )         {
  return `/mis-horas?semana=${lunesDe(fecha)}${personaId ? `&persona=${personaId}` : ''}`;
}

  Object.defineProperty(__exports, "enlaceSemana", { enumerable: true, get: () => enlaceSemana });
};
fabricas["paginas/preferencias.js"] = async function (__cargar, __exports) {
  const destinoInterno = (await __cargar("http.js"))["destinoInterno"];
  const post = (await __cargar("http.js"))["post"];
  const redirigir = (await __cargar("http.js"))["redirigir"];
  const conAviso = (await __cargar("http.js"))["conAviso"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const guardarPreferencia = (await __cargar("servicios/preferencias.js"))["guardarPreferencia"];
  const ordenManual = (await __cargar("servicios/preferencias.js"))["ordenManual"];
  const preferencia = (await __cargar("servicios/preferencias.js"))["preferencia"];
  const tablaRegistrada = (await __cargar("servicios/preferencias.js"))["tablaRegistrada"];
  const PREF_ORIENTACION = (await __cargar("vistas/estimacion.js"))["PREF_ORIENTACION"];
// Preferencias personales: columnas visibles de las tablas, menú lateral plegado y orientación de la
// tabla de estimación por fase y perfil.





const rutaSegura = (v                           , porDefecto        ) => destinoInterno(v, porDefecto);

post('/preferencias/columnas', (ctx) => {
  const u = ctx.user ;
  const tabla = ctx.form.get('tabla') ?? '';
  const t = tablaRegistrada(tabla);
  if (!t) throw peticionInvalida('Tabla no válida');
  const volver = rutaSegura(ctx.form.get('volver'), t.ruta);
  if (ctx.form.get('accion') === 'restablecer') {
    guardarPreferencia(u.id, `columnas:${tabla}`, null);
    return redirigir(conAviso(volver, 'ok', 'Columnas restablecidas'));
  }
  const validas = new Set(t.columnas.filter((c) => !c.fija).map((c) => c.clave));
  const elegidas = ctx.form.getAll('col').filter((c) => validas.has(c));
  guardarPreferencia(u.id, `columnas:${tabla}`, JSON.stringify(elegidas));
  return redirigir(conAviso(volver, 'ok', 'Columnas guardadas'));
});

post('/preferencias/menu', (ctx) => {
  const u = ctx.user ;
  const plegado = preferencia(u.id, 'menu_plegado') === '1';
  guardarPreferencia(u.id, 'menu_plegado', plegado ? null : '1');
  return redirigir(rutaSegura(ctx.form.get('volver'), '/'));
});

// Tabla de estimación: fases en filas (por defecto) o perfiles en filas. Sin valor, la cambia.
post('/preferencias/estimacion', (ctx) => {
  const u = ctx.user ;
  const pedida = ctx.form.get('orientacion');
  const actual = preferencia(u.id, PREF_ORIENTACION) === 'perfiles' ? 'perfiles' : 'fases';
  const nueva = pedida === 'fases' || pedida === 'perfiles' ? pedida : actual === 'fases' ? 'perfiles' : 'fases';
  guardarPreferencia(u.id, PREF_ORIENTACION, nueva === 'fases' ? null : nueva);
  return redirigir(rutaSegura(ctx.form.get('volver'), '/proyectos'));
});

// Orden manual de las filas: la lista completa (al arrastrar) o mover una fila arriba o abajo.
post('/preferencias/filas', (ctx) => {
  const u = ctx.user ;
  const tabla = ctx.form.get('tabla') ?? '';
  const t = tablaRegistrada(tabla);
  if (!t) throw peticionInvalida('Tabla no válida');
  const volver = rutaSegura(ctx.form.get('volver'), t.ruta);
  // ids: el orden visible actual de la tabla (lo envía la página).
  let ids = [...new Set(ctx.form.getAll('id').map(Number).filter((x) => x > 0))];
  // mover: «id:arriba» o «id:abajo» (botones ↑ ↓ de cada fila).
  const [moverTexto, dir] = (ctx.form.get('mover') ?? '').split(':');
  const mover = Number(moverTexto);
  if (mover && (dir === 'arriba' || dir === 'abajo')) {
    const i = ids.indexOf(mover);
    const j = dir === 'arriba' ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < ids.length) [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  // Conserva al final los que la persona ya había ordenado y no están en esta vista (p. ej. filtrados).
  ids = [...ids, ...ordenManual(u.id, tabla).filter((x) => !ids.includes(x))];
  guardarPreferencia(u.id, `filas:${tabla}`, JSON.stringify(ids));
  guardarPreferencia(u.id, `orden:${tabla}`, JSON.stringify({ modo: 'manual' }));
  return redirigir(volver);
});


};
fabricas["paginas/proyecto-acciones.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const auditar = (await __cargar("db.js"))["auditar"];
  const config = (await __cargar("db.js"))["config"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
  const ruta = (await __cargar("http.js"))["get"];
  const post = (await __cargar("http.js"))["post"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const redirigir = (await __cargar("http.js"))["redirigir"];
  const conAviso = (await __cargar("http.js"))["conAviso"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const noEncontrado = (await __cargar("http.js"))["noEncontrado"];
  const prohibido = (await __cargar("http.js"))["prohibido"];
  const esManager = (await __cargar("auth.js"))["esManager"];
  const exigir = (await __cargar("auth.js"))["exigir"];
  const exigirProyecto = (await __cargar("auth.js"))["exigirProyecto"];
  const puede = (await __cargar("auth.js"))["puede"];
  const puedeAvance = (await __cargar("auth.js"))["puedeAvance"];
  const veProyecto = (await __cargar("auth.js"))["veProyecto"];
  const html = (await __cargar("html.js"))["html"];
  const opciones = (await __cargar("html.js"))["opciones"];
  const numInput = (await __cargar("html.js"))["numInput"];
  const parseNumero = (await __cargar("html.js"))["parseNumero"];
  const md = (await __cargar("html.js"))["md"];
  const raw = (await __cargar("html.js"))["raw"];
  const fmtHoras = (await __cargar("html.js"))["horas"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const esFechaValida = (await __cargar("domain/fechas.js"))["esFechaValida"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const horasAMh = (await __cargar("domain/horas.js"))["horasAMh"];
  const mdDesdeMh = (await __cargar("domain/horas.js"))["mdDesdeMh"];
  const mhDesdeMd = (await __cargar("domain/horas.js"))["mhDesdeMd"];
  const parseDuracion = (await __cargar("domain/horas.js"))["parseDuracion"];
  const repartir = (await __cargar("domain/horas.js"))["repartir"];
  const decidirAvance = (await __cargar("servicios/avances.js"))["decidirAvance"];
  const registrarAvance = (await __cargar("servicios/avances.js"))["registrarAvance"];
  const confirmarBajadas = (await __cargar("vistas/bajada.js"))["confirmarBajadas"];
  const leerRejilla = (await __cargar("vistas/estimacion.js"))["leerRejilla"];
  const rejillaEstimacion = (await __cargar("vistas/estimacion.js"))["rejillaEstimacion"];
  const resolverRejilla = (await __cargar("vistas/estimacion.js"))["resolverRejilla"];
  const totalRejillaMd = (await __cargar("vistas/estimacion.js"))["totalRejillaMd"];
  const clientes = (await __cargar("servicios/catalogos.js"))["clientes"];
  const esCliente = (await __cargar("servicios/catalogos.js"))["esCliente"];
  const esLeadOManagerId = (await __cargar("servicios/catalogos.js"))["esLeadOManagerId"];
  const esManagerId = (await __cargar("servicios/catalogos.js"))["esManagerId"];
  const responsables = (await __cargar("servicios/catalogos.js"))["responsables"];
  const responsablesAvance = (await __cargar("servicios/catalogos.js"))["responsablesAvance"];
  const cargarLineas = (await __cargar("servicios/proyectos.js"))["cargarLineas"];
  const cargarProyecto = (await __cargar("servicios/proyectos.js"))["cargarProyecto"];
  const ESTADOS = (await __cargar("servicios/proyectos.js"))["ESTADOS"];
  const siguienteCodigo = (await __cargar("servicios/proyectos.js"))["siguienteCodigo"];
  const textoModalidad = (await __cargar("servicios/proyectos.js"))["textoModalidad"];
// Altas y cambios de proyectos: ficha, líneas, versiones, desglose, ajustes, traslados, repartos,
// avance y asignaciones. Todo queda en el historial.















function proyectoGestionable(ctx     )           {
  const id = Number(ctx.params.id);
  const p = cargarProyecto(id);
  if (!p) throw noEncontrado('Proyecto no encontrado');
  exigirProyecto(ctx.user , id, true);
  return p;
}

// El desglose no puede superar la estimación interna; sin ella, la estimación es su suma.
function comprobarRejilla(filas             , est               , H        )         {
  const total = totalRejillaMd(filas, H);
  if (est !== null && total > est + 0.001) throw peticionInvalida(`El desglose (${md(total)} MD) supera la estimación interna (${md(est)} MD)`);
  return est ?? Math.round(total * 100) / 100;
}

function lineaDe(p          , lineaId        ) {
  const l = get                                                                   (
    'SELECT id, nombre, modalidad, activo FROM lineas WHERE id = ? AND proyecto_id = ?',
    lineaId,
    p.id,
  );
  if (!l) throw peticionInvalida('Línea no válida');
  return l;
}

const texto = (ctx     , k        ) => (ctx.form.get(k) ?? '').trim();
const fechaForm = (ctx     , k = 'fecha') => {
  const f = texto(ctx, k);
  return esFechaValida(f) ? f : hoyMadrid();
};
const idOpcional = (ctx     , k        ) => Number(ctx.form.get(k)) || null;

function horasConSigno(t        )                {
  const s = t.replace(/[−–]/g, '-').replace(/^\+/, '').trim();
  return parseDuracion(s);
}

const volver = (p          , tab        , tipo                , msg        ) =>
  redirigir(conAviso(`/proyectos/${p.id}${tab ? `?tab=${tab}` : ''}`, tipo, msg));

// ── Ficha y líneas ──────────────────────────────────────────────────────────

function formulario(ctx     , p                          , lineas                                                                     ) {
  const nuevo = !p?.id;
  const consumo = p?.id
    ? (get                ('SELECT COALESCE(SUM(mh), 0) AS mh FROM imputaciones i JOIN lineas l ON l.id = i.linea_id WHERE l.proyecto_id = ?', p.id)?.mh ?? 0)
    : 0;
  const H = p?.horas_por_md ?? Number(config('horas_por_md') ?? 8.4);
  const squads = all                                ('SELECT id, nombre FROM squads WHERE activo = 1 AND es_cross = 0 ORDER BY nombre');
  const vinculados = new Set(p?.id ? all                      ('SELECT squad_id FROM proyecto_squads WHERE proyecto_id = ?', p.id).map((r) => r.squad_id) : []);
  return html`
    <form method="post" class="tarjeta">
      <h3>Ficha</h3>
      <div class="campos">
        <div class="campo-ancho"><label>Nombre del proyecto</label><input type="text" name="nombre" required value="${p?.nombre ?? ''}"></div>
        <div><label>Cliente</label><select name="cliente">${opciones(clientes(p?.cliente), p?.cliente || null, 'Pendiente')}</select>
          <div class="ayuda">Lista cerrada: se mantiene en Configuración › Catálogos.</div></div>
        <div><label>Responsable</label><select name="responsable_id">${opciones(responsables(p?.responsable_id), p?.responsable_id ?? ctx.user .id)}</select>
          <div class="ayuda">Solo un Manager.</div></div>
        <div><label>Estado</label><select name="estado">${opciones(ESTADOS, p?.estado ?? 'planificacion')}</select></div>
        <div><label>Inicio</label><input type="date" name="inicio" value="${p?.inicio ?? ''}"></div>
        <div><label>Fin</label><input type="date" name="fin" value="${p?.fin ?? ''}"></div>
        <div><label>Avance semanal</label><select name="avance_semanal">${opciones([{ valor: 0, texto: 'No' }, { valor: 1, texto: 'Sí: el Lead actualiza el % cada jueves' }], p?.avance_semanal ?? 0)}</select>
          <div class="ayuda">Solo afecta a las líneas de tipo entregable. Plazo: jueves a las 12:00.</div></div>
        <div><label>Responsable del avance</label><select name="responsable_avance_id">${opciones(responsablesAvance(p?.responsable_avance_id), p?.responsable_avance_id ?? null, 'Sin asignar: los Leads de sus squads')}</select>
          <div class="ayuda">Quien pone el % de avance cada semana y recibe el aviso (normalmente el PO). Los Managers pueden ponerlo siempre.</div></div>
        <div><label>Horas por MD (H)</label><input type="text" name="horas_por_md" value="${numInput(H)}" inputmode="decimal">
          <div class="ayuda">${nuevo ? 'Valor general por defecto; se guarda en el proyecto.' : 'Cambiarlo afecta a cómo se expresan en MD las horas ya consumidas.'}</div></div>
        <div class="campo-ancho"><label>Descripción</label><textarea name="descripcion">${p?.descripcion ?? ''}</textarea></div>
        ${nuevo
          ? html`<div><label>Línea de trabajo inicial</label><input type="text" name="linea" value="General" required>
                <div class="ayuda">Un proyecto puede dividirse en líneas (p. ej. iOS y Android), cada una con su modalidad, presupuesto y avance. Si no hace falta, deja «General»; se pueden añadir más después.</div></div>
              <div><label>Modalidad</label><select name="modalidad">${opciones([{ valor: 'entregable', texto: 'Entregable (alcance cerrado)' }, { valor: 'bolsa', texto: 'Bolsa de MD' }], 'entregable')}</select></div>
              <details class="campo-ancho" open><summary><strong>Estimación inicial (opcional)</strong></summary>
                <div class="campos" style="margin-top:8px">
                  <div><label>MD contratados</label><input type="text" name="md_contratados" inputmode="decimal" placeholder="Los contratados"></div>
                  <div><label>Estimación interna (MD)</label><input type="text" name="estimacion_interna_md" inputmode="decimal" placeholder="Suma del desglose">
                    <div class="ayuda">Vacía: la suma del desglose.</div></div>
                  <div class="campo-ancho"><label>Estimación por fase y perfil (MD)</label>${rejillaEstimacion(H, { personaId: ctx.user .id, volver: '/proyectos/nuevo' })}
                    <div class="ayuda">Cuántos MD de cada perfil (FE, BE, PO, QA…) hacen falta en cada fase. Se guarda como la versión inicial del presupuesto de la línea; se puede completar o cambiar después en la pestaña Presupuesto.</div></div>
                </div></details>`
          : consumo
            ? html`<div class="campo-ancho"><label>Si cambias H, indica el motivo (se revisa el impacto)</label><input type="text" name="motivo_h" placeholder="Solo si cambias la equivalencia">
                <div class="ayuda">Hoy: ${fmtHoras(consumo)} h = ${md(mdDesdeMh(consumo, H))} MD. Las versiones de presupuesto y los cortes guardados conservan sus valores.</div></div>`
            : ''}
        <div class="campo-ancho"><label>Squads</label><div class="fila">${squads.map(
          (sq) => html`<label style="display:flex;gap:6px;align-items:center;margin:0;font-size:13px;color:var(--texto)"><input type="checkbox" name="squad" value="${sq.id}" ${vinculados.has(sq.id) ? raw('checked') : ''}> ${sq.nombre}</label>`,
        )}</div><div class="ayuda">Los miembros de estos squads verán el proyecto y podrán imputar en él.</div></div>
        ${!nuevo ? html`<div class="campo-ancho"><label>Motivo del cambio (si cierras, reabres o cancelas)</label><input type="text" name="motivo"></div>` : ''}
      </div>
      <p class="ayuda">El código del proyecto (PRJ-…) lo pone Tempo al crearlo: es el que se usa para cruzar la exportación.</p>
      <button class="boton">${nuevo ? 'Crear proyecto' : 'Guardar ficha'}</button>
    </form>
    ${!nuevo
      ? html`<div class="tarjeta"><h3>Líneas de trabajo</h3>
          <table><thead><tr><th>Nombre</th><th>Modalidad</th><th>Estado</th><th></th></tr></thead><tbody>
          ${lineas.map((l) => html`<tr><td colspan="4">
            <form method="post" action="/proyectos/${p .id}/lineas/${l.id}" class="fila">
              <input type="text" name="nombre" value="${l.nombre}" style="max-width:220px">
              <select name="modalidad" style="max-width:200px">${opciones([{ valor: 'entregable', texto: 'Entregable' }, { valor: 'bolsa', texto: 'Bolsa de MD' }], l.modalidad)}</select>
              <select name="activo" style="max-width:140px">${opciones([{ valor: 1, texto: 'Activa' }, { valor: 0, texto: 'Inactiva' }], l.activo)}</select>
              <button class="boton sec peq">Guardar</button>
            </form></td></tr>`)}
          </tbody></table>
          <form method="post" action="/proyectos/${p .id}/lineas" class="campos" style="margin-top:12px">
            <div><label>Nueva línea</label><input type="text" name="nombre" required placeholder="App, lote 2, ampliación…"></div>
            <div><label>Modalidad</label><select name="modalidad">${opciones([{ valor: 'entregable', texto: 'Entregable' }, { valor: 'bolsa', texto: 'Bolsa de MD' }], 'entregable')}</select></div>
            <div style="align-self:end"><button class="boton sec">Añadir línea</button></div>
          </form>
          <p class="ayuda">El total del proyecto suma sus líneas. Una línea inactiva conserva su histórico pero no admite nuevas horas.</p></div>`
      : ''}`;
}

// Sustituye los squads del proyecto por los marcados en el formulario.
function guardarSquads(proyectoId        , ctx     ) {
  const ids = ctx.form.getAll('squad').map(Number).filter((x) => x > 0);
  run('DELETE FROM proyecto_squads WHERE proyecto_id = ?', proyectoId);
  for (const id of ids) {
    if (get('SELECT 1 FROM squads WHERE id = ? AND es_cross = 0', id)) run('INSERT INTO proyecto_squads (proyecto_id, squad_id) VALUES (?, ?)', proyectoId, id);
  }
}

function leerFicha(ctx     ) {
  const H = parseNumero(texto(ctx, 'horas_por_md'));
  if (H === null || !(H > 0)) throw peticionInvalida('La equivalencia MD debe ser mayor que cero');
  const estado = texto(ctx, 'estado');
  if (!ESTADOS.some((e) => e.valor === estado)) throw peticionInvalida('Estado no válido');
  const f = (k        ) => (esFechaValida(texto(ctx, k)) ? texto(ctx, k) : null);
  const datos = {
    nombre: texto(ctx, 'nombre'),
    descripcion: texto(ctx, 'descripcion'),
    cliente: texto(ctx, 'cliente'),
    responsable_id: idOpcional(ctx, 'responsable_id'),
    estado,
    inicio: f('inicio'),
    fin: f('fin'),
    horas_por_md: H,
    avance_semanal: texto(ctx, 'avance_semanal') === '1' ? 1 : 0,
    responsable_avance_id: idOpcional(ctx, 'responsable_avance_id'),
  };
  if (!datos.nombre) throw peticionInvalida('El nombre del proyecto es obligatorio');
  if (!esCliente(datos.cliente)) throw peticionInvalida('Elige un cliente de la lista (se mantiene en Configuración › Catálogos)');
  if (!esManagerId(datos.responsable_id)) throw peticionInvalida('El responsable del proyecto tiene que ser un Manager');
  if (datos.responsable_avance_id && !esLeadOManagerId(datos.responsable_avance_id)) throw peticionInvalida('El responsable del avance tiene que ser un Lead o un Manager');
  if (datos.inicio && datos.fin && datos.fin < datos.inicio) throw peticionInvalida('La fecha de fin es anterior al inicio');
  return datos;
}

ruta('/proyectos/nuevo', (ctx) => {
  exigir(ctx.user, 'gestion');
  return htmlResp(pagina(ctx, 'Nuevo proyecto', html`<p class="muted peq"><a href="/proyectos">Proyectos</a> ›</p><h1>Nuevo proyecto</h1>${formulario(ctx, null, [])}`, { activo: 'proyectos' }));
});

post('/proyectos/nuevo', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const d = leerFicha(ctx);
  const codigo = siguienteCodigo();
  const modalidad = texto(ctx, 'modalidad') === 'bolsa' ? 'bolsa' : 'entregable';
  const ini = estimacionInicial(ctx, d.horas_por_md);
  const id = tx(() => {
    const id = run(
      `INSERT INTO proyectos (codigo, nombre, descripcion, cliente, responsable_id, estado, inicio, fin, horas_por_md, avance_semanal, responsable_avance_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      codigo, d.nombre, d.descripcion, d.cliente, d.responsable_id, d.estado, d.inicio, d.fin, d.horas_por_md, d.avance_semanal, d.responsable_avance_id,
    );
    const lineaId = run('INSERT INTO lineas (proyecto_id, nombre, modalidad) VALUES (?, ?, ?)', id, texto(ctx, 'linea') || 'General', modalidad);
    // Estimación inicial (opcional): versión 1 del presupuesto con su desglose por fase y perfil.
    if (ini) {
      const v = run(
        "INSERT INTO esfuerzo_versiones (linea_id, numero, tipo, fecha, autor_id, motivo, md_contratados, estimacion_interna_md) VALUES (?, 1, 'inicial', ?, ?, 'Estimación inicial', ?, ?)",
        lineaId, hoyMadrid(), u.id, ini.mdC, ini.est,
      );
      for (const f of resolverRejilla(ini.rejilla, u.id)) run('INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh) VALUES (?, ?, ?, ?)', v, f.fase, f.perfil, f.mh);
      auditar({ autorId: u.id, entidad: 'version', entidadId: v, proyectoId: id, accion: 'inicial', despues: { linea: texto(ctx, 'linea') || 'General', numero: 1, md_contratados: ini.mdC, estimacion_interna_md: ini.est, desglose: ini.rejilla } });
    }
    if (d.responsable_id) {
      const perfil = get                              ('SELECT perfil_id FROM personas WHERE id = ?', d.responsable_id)?.perfil_id ?? null;
      run('INSERT INTO asignaciones (persona_id, proyecto_id, perfil_id, desde) VALUES (?, ?, ?, ?)', d.responsable_id, id, perfil, d.inicio ?? hoyMadrid());
    }
    guardarSquads(id, ctx);
    auditar({ autorId: u.id, entidad: 'proyecto', entidadId: id, proyectoId: id, accion: 'crear', despues: { ...d, squads: ctx.form.getAll('squad') } });
    return id;
  });
  return redirigir(conAviso(`/proyectos/${id}?tab=presupuesto`, 'ok', ini ? 'Proyecto creado con su estimación inicial. Ya se puede imputar en cuanto asignes al equipo.' : 'Proyecto creado. Ya se puede imputar en cuanto asignes al equipo; añade aquí su presupuesto.'));
});

// Estimación inicial del formulario de alta: null si no se ha rellenado nada.
function estimacionInicial(ctx     , H        )                                                                          {
  const mdC = parseNumero(texto(ctx, 'md_contratados'));
  let est = parseNumero(texto(ctx, 'estimacion_interna_md'));
  if ((mdC !== null && mdC < 0) || (est !== null && est < 0)) throw peticionInvalida('Los MD no pueden ser negativos');
  const rejilla = leerRejilla(ctx.form, H) ?? [];
  if (rejilla.length) est = comprobarRejilla(rejilla, est, H);
  if (mdC === null && est === null && !rejilla.length) return null;
  return { mdC, est, rejilla };
}

ruta('/proyectos/:id/editar', (ctx) => {
  const p = proyectoGestionable(ctx);
  const lineas = all                                                                   ('SELECT id, nombre, modalidad, activo FROM lineas WHERE proyecto_id = ? ORDER BY orden, id', p.id);
  return htmlResp(
    pagina(ctx, `Editar ${p.nombre}`, html`<p class="muted peq"><a href="/proyectos">Proyectos</a> › <a href="/proyectos/${p.id}">${p.nombre}</a> ›</p>
      <h1>Editar ficha</h1>${formulario(ctx, p, lineas)}`, { activo: 'proyectos' }),
  );
});

post('/proyectos/:id/editar', (ctx) => {
  const u = ctx.user ;
  const p = proyectoGestionable(ctx);
  const d = leerFicha(ctx);
  const motivo = texto(ctx, 'motivo');
  const motivoH = texto(ctx, 'motivo_h');

  if (d.horas_por_md !== p.horas_por_md) {
    const hayConsumo = get('SELECT 1 FROM imputaciones i JOIN lineas l ON l.id = i.linea_id WHERE l.proyecto_id = ? LIMIT 1', p.id);
    if (hayConsumo && !motivoH) throw peticionInvalida('Cambiar H en un proyecto con horas exige indicar el motivo tras revisar el impacto');
  }
  const cambiaEstado = d.estado !== p.estado;
  if (cambiaEstado && (['cerrado', 'cancelado'].includes(d.estado) || ['cerrado', 'cancelado'].includes(p.estado)) && !motivo) {
    throw peticionInvalida('Indica el motivo para cerrar, cancelar o reabrir el proyecto');
  }
  tx(() => {
    run(
      `UPDATE proyectos SET nombre = ?, descripcion = ?, cliente = ?, responsable_id = ?, estado = ?, inicio = ?, fin = ?,
         horas_por_md = ?, avance_semanal = ?, responsable_avance_id = ? WHERE id = ?`,
      d.nombre, d.descripcion, d.cliente, d.responsable_id, d.estado, d.inicio, d.fin, d.horas_por_md, d.avance_semanal, d.responsable_avance_id, p.id,
    );
    guardarSquads(p.id, ctx);
    const antes = Object.fromEntries(Object.keys(d).map((k) => [k, p[k                  ]]));
    auditar({ autorId: u.id, entidad: 'proyecto', entidadId: p.id, proyectoId: p.id, accion: cambiaEstado ? `estado: ${d.estado}` : 'modificar', antes, despues: d, motivo: [motivo, motivoH].filter(Boolean).join(' · ') });
  });
  return volver(p, '', 'ok', 'Ficha guardada');
});

post('/proyectos/:id/lineas', (ctx) => {
  const p = proyectoGestionable(ctx);
  const nombre = texto(ctx, 'nombre');
  if (!nombre) throw peticionInvalida('Indica el nombre de la línea');
  if (get('SELECT id FROM lineas WHERE proyecto_id = ? AND nombre = ?', p.id, nombre)) throw peticionInvalida('Ya hay una línea con ese nombre');
  const modalidad = texto(ctx, 'modalidad') === 'bolsa' ? 'bolsa' : 'entregable';
  tx(() => {
    const orden = get               ('SELECT COALESCE(MAX(orden), 0) + 1 AS n FROM lineas WHERE proyecto_id = ?', p.id) .n;
    const id = run('INSERT INTO lineas (proyecto_id, nombre, modalidad, orden) VALUES (?, ?, ?, ?)', p.id, nombre, modalidad, orden);
    auditar({ autorId: ctx.user .id, entidad: 'linea', entidadId: id, proyectoId: p.id, accion: 'crear', despues: { nombre, modalidad } });
  });
  return redirigir(conAviso(`/proyectos/${p.id}/editar`, 'ok', 'Línea añadida'));
});

post('/proyectos/:id/lineas/:lid', (ctx) => {
  const p = proyectoGestionable(ctx);
  const l = lineaDe(p, Number(ctx.params.lid));
  const nombre = texto(ctx, 'nombre') || l.nombre;
  const modalidad = texto(ctx, 'modalidad') === 'bolsa' ? 'bolsa' : 'entregable';
  const activo = texto(ctx, 'activo') === '0' ? 0 : 1;
  tx(() => {
    run('UPDATE lineas SET nombre = ?, modalidad = ?, activo = ? WHERE id = ?', nombre, modalidad, activo, l.id);
    auditar({ autorId: ctx.user .id, entidad: 'linea', entidadId: l.id, proyectoId: p.id, accion: 'modificar', antes: l, despues: { nombre, modalidad, activo } });
  });
  const aviso = modalidad !== l.modalidad ? ` Modalidad cambiada a ${textoModalidad(modalidad).toLowerCase()}: los cortes guardados conservan el método anterior.` : '';
  return redirigir(conAviso(`/proyectos/${p.id}/editar`, 'ok', `Línea guardada.${aviso}`));
});

// ── Presupuesto ─────────────────────────────────────────────────────────────

post('/proyectos/:id/versiones', (ctx) => {
  const u = ctx.user ;
  const p = proyectoGestionable(ctx);
  const l = lineaDe(p, Number(ctx.form.get('linea_id')));
  const previa = get                                                                                         (
    'SELECT numero, md_contratados, estimacion_interna_md FROM esfuerzo_versiones WHERE linea_id = ? ORDER BY numero DESC LIMIT 1',
    l.id,
  );
  let tipo = texto(ctx, 'tipo');
  if (!previa) tipo = 'inicial';
  else if (tipo !== 'ampliacion' && tipo !== 'reestimacion') throw peticionInvalida('Tipo de versión no válido');
  let mdC = parseNumero(texto(ctx, 'md_contratados'));
  let est = parseNumero(texto(ctx, 'estimacion_interna_md'));
  if ((mdC !== null && mdC < 0) || (est !== null && est < 0)) throw peticionInvalida('Los MD no pueden ser negativos');
  // Una reestimación técnica no modifica los MD contratados.
  if (tipo === 'reestimacion') mdC = previa .md_contratados;
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('Indica el motivo');
  // Estimación por fase y perfil del formulario; sin estimación interna, es su suma.
  const rejilla = leerRejilla(ctx.form, p.horas_por_md);
  if (rejilla?.length) est = comprobarRejilla(rejilla, est, p.horas_por_md);
  const numero = (previa?.numero ?? 0) + 1;
  const fecha = fechaForm(ctx);
  tx(() => {
    const id = run(
      `INSERT INTO esfuerzo_versiones (linea_id, numero, tipo, fecha, autor_id, motivo, md_contratados, estimacion_interna_md) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      l.id, numero, tipo, fecha, u.id, motivo, mdC, est,
    );
    if (rejilla) {
      for (const f of resolverRejilla(rejilla, u.id)) run('INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh) VALUES (?, ?, ?, ?)', id, f.fase, f.perfil, f.mh);
    } else if (previa) {
      // Sin rejilla en el formulario, la versión nueva parte del desglose de la anterior.
      run(
        `INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh)
         SELECT ?, d.fase_id, d.perfil_id, d.mh FROM estimacion_detalle d JOIN esfuerzo_versiones v ON v.id = d.version_id
         WHERE v.linea_id = ? AND v.numero = ?`,
        id, l.id, previa.numero,
      );
    }
    auditar({ autorId: u.id, entidad: 'version', entidadId: id, proyectoId: p.id, accion: tipo, antes: previa ?? undefined, despues: { linea: l.nombre, numero, md_contratados: mdC, estimacion_interna_md: est, desglose: rejilla ?? undefined }, motivo });
  });
  return volver(p, 'presupuesto', 'ok', previa ? `Versión ${numero} guardada.` : rejilla?.length ? 'Presupuesto inicial guardado con su estimación por fase y perfil.' : 'Presupuesto inicial guardado. Puedes desglosar la estimación por fase y perfil.');
});

post('/proyectos/:id/desglose', (ctx) => {
  const u = ctx.user ;
  const p = proyectoGestionable(ctx);
  const versionId = Number(ctx.form.get('version_id'));
  const v = get                                                                        (
    'SELECT v.id, v.linea_id, v.estimacion_interna_md FROM esfuerzo_versiones v JOIN lineas l ON l.id = v.linea_id WHERE v.id = ? AND l.proyecto_id = ?',
    versionId,
    p.id,
  );
  if (!v) throw peticionInvalida('Versión no válida');
  const filas = leerRejilla(ctx.form, p.horas_por_md) ?? [];
  comprobarRejilla(filas, v.estimacion_interna_md, p.horas_por_md);
  tx(() => {
    const antes = all('SELECT fase_id, perfil_id, mh FROM estimacion_detalle WHERE version_id = ?', v.id);
    run('DELETE FROM estimacion_detalle WHERE version_id = ?', v.id);
    for (const f of resolverRejilla(filas, u.id)) run('INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh) VALUES (?, ?, ?, ?)', v.id, f.fase, f.perfil, f.mh);
    auditar({ autorId: u.id, entidad: 'desglose', entidadId: v.id, proyectoId: p.id, accion: 'modificar', antes, despues: filas });
  });
  return volver(p, 'presupuesto', 'ok', 'Desglose guardado');
});

// ── Ajustes ─────────────────────────────────────────────────────────────────

post('/proyectos/:id/ajustes', (ctx) => {
  const u = ctx.user ;
  const p = proyectoGestionable(ctx);
  const l = lineaDe(p, Number(ctx.form.get('linea_id')));
  const mh = horasConSigno(texto(ctx, 'horas'));
  if (mh === null || mh === 0) throw peticionInvalida('Indica las horas con su signo, por ejemplo +10 o −8,5');
  const tipo = texto(ctx, 'tipo');
  if (!['correccion', 'sin_registro', 'saldo_inicial'].includes(tipo)) throw peticionInvalida('Tipo no válido');
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('Indica el motivo');
  tx(() => {
    const id = run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, fase_id, perfil_id, persona_id, origen, motivo, autor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      l.id, fechaForm(ctx), mh, tipo, idOpcional(ctx, 'fase_id'), idOpcional(ctx, 'perfil_id'), idOpcional(ctx, 'persona_id'), texto(ctx, 'origen'), motivo, u.id,
    );
    auditar({ autorId: u.id, entidad: 'ajuste', entidadId: id, proyectoId: p.id, accion: 'crear', despues: { linea: l.nombre, tipo, horas: mh / 1000 }, motivo });
  });
  return volver(p, 'horas', 'ok', 'Ajuste registrado');
});

post('/proyectos/:id/traslado', (ctx) => {
  const u = ctx.user ;
  const p = proyectoGestionable(ctx);
  const origen = lineaDe(p, Number(ctx.form.get('origen_id')));
  const destino = get                                                     (
    `SELECT l.id, l.proyecto_id, l.nombre FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id
     WHERE l.id = ? AND l.activo = 1 AND p.estado NOT IN ('cerrado', 'cancelado')`,
    Number(ctx.form.get('destino_id')),
  );
  if (!destino || destino.id === origen.id) throw peticionInvalida('Destino no válido');
  if (!veProyecto(u, destino.proyecto_id)) throw prohibido('No tienes acceso al proyecto de destino');
  const mh = parseDuracion(texto(ctx, 'horas'));
  if (mh === null || mh <= 0) throw peticionInvalida('Indica las horas a trasladar');
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('Indica el motivo');
  const grupo = 'T-' + randomBytes(4).toString('hex');
  const fecha = fechaForm(ctx);
  tx(() => {
    run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, grupo, origen, motivo, autor_id) VALUES (?, ?, ?, 'traslado', ?, ?, ?, ?)`,
      origen.id, fecha, -mh, grupo, `Traslado a la línea ${destino.id}`, motivo, u.id,
    );
    run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, grupo, origen, motivo, autor_id) VALUES (?, ?, ?, 'traslado', ?, ?, ?, ?)`,
      destino.id, fecha, mh, grupo, `Traslado desde ${p.nombre} · ${origen.nombre}`, motivo, u.id,
    );
    auditar({ autorId: u.id, entidad: 'ajuste', entidadId: null, proyectoId: p.id, accion: 'traslado', despues: { grupo, desde: origen.id, hacia: destino.id, horas: mh / 1000 }, motivo });
    if (destino.proyecto_id !== p.id) {
      auditar({ autorId: u.id, entidad: 'ajuste', entidadId: null, proyectoId: destino.proyecto_id, accion: 'traslado recibido', despues: { grupo, desde: origen.id, horas: mh / 1000 }, motivo });
    }
  });
  return volver(p, 'horas', 'ok', `Trasladadas ${fmtHoras(mh)} h`);
});

post('/proyectos/:id/reparto', (ctx) => {
  const u = ctx.user ;
  const p = proyectoGestionable(ctx);
  const totalH = parseNumero(texto(ctx, 'horas'));
  if (totalH === null || totalH <= 0) throw peticionInvalida('Indica el total a repartir');
  const total = horasAMh(totalH);
  const partes                                   = [];
  for (const [k, v] of ctx.form) {
    const m = /^pct_(\d+)$/.exec(k);
    if (!m || !v.trim()) continue;
    const n = parseNumero(v);
    if (n === null || n < 0) throw peticionInvalida('Porcentaje no válido');
    if (n > 0) partes.push({ linea: lineaDe(p, Number(m[1])).id, pct: n });
  }
  if (partes.length < 2) throw peticionInvalida('Reparte entre al menos dos líneas');
  let importes          ;
  try {
    importes = repartir(total, partes.map((x) => ({ porcentaje: x.pct })));
  } catch (e) {
    throw peticionInvalida((e         ).message);
  }
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('Indica el motivo');
  const grupo = 'R-' + randomBytes(4).toString('hex');
  tx(() => {
    partes.forEach((x, i) =>
      run(
        `INSERT INTO ajustes (linea_id, fecha, mh, tipo, grupo, origen, motivo, autor_id) VALUES (?, ?, ?, 'reparto', ?, ?, ?, ?)`,
        x.linea, fechaForm(ctx), importes[i], grupo, texto(ctx, 'origen'), `${motivo} (${x.pct} %)`, u.id,
      ),
    );
    auditar({ autorId: u.id, entidad: 'ajuste', entidadId: null, proyectoId: p.id, accion: 'reparto', despues: { grupo, total: total / 1000, partes: partes.map((x, i) => ({ ...x, horas: importes[i] / 1000 })) }, motivo });
  });
  return volver(p, 'horas', 'ok', `Repartidas ${fmtHoras(total)} h: ${importes.map((x) => fmtHoras(x)).join(' + ')} h`);
});

// ── Avance ───────────────────────────────────────────────────────────────────

post('/proyectos/:id/avance', (ctx) => {
  const u = ctx.user ;
  const p = cargarProyecto(Number(ctx.params.id));
  if (!p) throw noEncontrado('Proyecto no encontrado');
  // El Manager siempre; el Lead, en proyectos de su squad con avance semanal.
  if (!puedeAvance(u, p.id)) throw prohibido('Solo puedes actualizar el avance de los proyectos de tu squad con avance semanal');
  const l = lineaDe(p, Number(ctx.form.get('linea_id')));
  if (l.modalidad !== 'entregable') throw peticionInvalida('El avance real solo se registra en entregables');
  const v = parseNumero(texto(ctx, 'pct'));
  if (v === null || v < 0 || v > 100) throw peticionInvalida('El avance debe estar entre 0 y 100');
  const nota = texto(ctx, 'nota');
  if (!nota) throw peticionInvalida('Añade una nota explicativa');
  // Bajar un % ya guardado pide confirmación.
  const ultimo = get                 ("SELECT pct FROM avances WHERE linea_id = ? AND estado <> 'rechazado' ORDER BY fecha DESC, id DESC LIMIT 1", l.id);
  const confirmar = ultimo && v < ultimo.pct ? confirmarBajadas(ctx, [{ nombre: `${p.nombre}${l.nombre !== 'General' ? ` · ${l.nombre}` : ''}`, antes: ultimo.pct, despues: v }]) : null;
  if (confirmar) return confirmar;
  // El avance del Manager nace validado; el del Lead queda pendiente de validar (pero ya cuenta).
  // Si quien lo registra ya puso el último esta semana, se corrige ese.
  const manager = esManager(u);
  const { corregido } = registrarAvance(u, { id: l.id, nombre: l.nombre, proyecto_id: p.id }, v, nota, fechaForm(ctx));
  const hecho = corregido ? 'Avance corregido' : manager ? 'Avance actualizado' : 'Avance enviado';
  return volver(p, 'avance', 'ok', manager ? hecho : `${hecho}: ya cuenta, y queda pendiente de que un Manager lo valide.`);
});

// Validación de un avance introducido por un Lead: aprobar, corregir (guarda el valor original)
// o rechazar con motivo (deja de contar y el Lead debe volver a introducirlo). Cualquier Manager.
post('/proyectos/:id/avances/:aid/validar', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const p = proyectoGestionable(ctx);
  const a = get                                                            (
    'SELECT a.id, a.pct, a.estado, l.nombre AS linea FROM avances a JOIN lineas l ON l.id = a.linea_id WHERE a.id = ? AND l.proyecto_id = ?',
    Number(ctx.params.aid),
    p.id,
  );
  if (!a) throw peticionInvalida('Avance no válido');
  if (a.estado !== 'pendiente') throw peticionInvalida('Ese avance ya está validado o rechazado');
  const accion = texto(ctx, 'accion');
  const nuevoPct = parseNumero(texto(ctx, 'pct'));
  if (accion === 'corregir' && nuevoPct !== null && nuevoPct < a.pct) {
    const confirmar = confirmarBajadas(ctx, [{ nombre: `${p.nombre}${a.linea !== 'General' ? ` · ${a.linea}` : ''}`, antes: a.pct, despues: nuevoPct }]);
    if (confirmar) return confirmar;
  }
  const mensaje = decidirAvance(u, a.id, accion === 'rechazar' || accion === 'corregir' ? accion : 'validar', { pct: parseNumero(texto(ctx, 'pct')), motivo: texto(ctx, 'motivo') });
  return volver(p, 'avance', 'ok', mensaje);
});

// ── Desvío ──────────────────────────────────────────────────────────────────

// MD con signo («-10», «−10,5», «+3»).
const mdConSigno = (t        ) => parseNumero(t.replace('−', '-').replace(/^\+/, ''));

// Desvío manual del Manager, también en bolsas (por ejemplo, para dejar margen de horas).
// Desvío de una línea: manual, o decidiendo la propuesta calculada con su último avance validado
// (aplicarla, con la cifra que se quiera, o descartarla). Una propuesta decidida ya no se vuelve a proponer.
post('/proyectos/:id/desvio', (ctx) => {
  const u = ctx.user ;
  const p = proyectoGestionable(ctx);
  const l = lineaDe(p, Number(ctx.form.get('linea_id')));
  const avanceId = Number(ctx.form.get('avance_id')) || null;
  if (avanceId) {
    const linea = cargarLineas({ proyectos: 'todos', proyectoId: p.id }).find((x) => x.id === l.id);
    if (!linea?.propuestaPendiente || linea.avanceValidado?.id !== avanceId) throw peticionInvalida('Esa propuesta ya no está vigente: recarga la página');
    const propuesto = linea.desvio.propuestaMh ;
    const descartar = texto(ctx, 'accion') === 'descartar';
    const mdElegidos = descartar ? 0 : mdConSigno(texto(ctx, 'md'));
    if (mdElegidos === null) throw peticionInvalida('Indica los MD de desvío, con signo');
    const mh = descartar ? 0 : mhDesdeMd(mdElegidos, p.horas_por_md);
    const motivo = texto(ctx, 'motivo') || (descartar ? 'Propuesta descartada' : mh === propuesto ? 'Propuesta aplicada' : 'Propuesta ajustada');
    tx(() => {
      const id = run(
        'INSERT INTO desvios (linea_id, fecha, mh, tipo, avance_id, propuesto_mh, motivo, autor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        l.id, fechaForm(ctx), mh, descartar ? 'descartada' : 'propuesta', avanceId, propuesto, motivo, u.id,
      );
      auditar({ autorId: u.id, entidad: 'desvio', entidadId: id, proyectoId: p.id, accion: descartar ? 'descartar propuesta' : 'aplicar propuesta', despues: { linea: l.nombre, mh, propuesto_mh: propuesto }, motivo });
    });
    return volver(p, 'avance', 'ok', descartar ? 'Propuesta descartada' : `Desvío de ${md(mdElegidos)} MD aplicado`);
  }
  const v = mdConSigno(texto(ctx, 'md'));
  if (v === null || v === 0) throw peticionInvalida('Indica los MD de desvío, con signo');
  const motivo = texto(ctx, 'motivo');
  if (!motivo) throw peticionInvalida('El motivo es obligatorio');
  const mh = mhDesdeMd(v, p.horas_por_md);
  tx(() => {
    const id = run('INSERT INTO desvios (linea_id, fecha, mh, tipo, motivo, autor_id) VALUES (?, ?, ?, ?, ?, ?)', l.id, fechaForm(ctx), mh, 'manual', motivo, u.id);
    auditar({ autorId: u.id, entidad: 'desvio', entidadId: id, proyectoId: p.id, accion: 'añadir', despues: { linea: l.nombre, mh }, motivo });
  });
  return volver(p, 'avance', 'ok', `Desvío de ${md(v)} MD añadido`);
});

// ── Equipo ──────────────────────────────────────────────────────────────────

post('/proyectos/:id/asignaciones', (ctx) => {
  const u = ctx.user ;
  const p = proyectoGestionable(ctx);
  const persona = get                                                          ('SELECT id, nombre, perfil_id FROM personas WHERE id = ?', Number(ctx.form.get('persona_id')));
  if (!persona) throw peticionInvalida('Persona no válida');
  const perfil = persona.perfil_id;
  const desde = fechaForm(ctx, 'desde');
  const hasta = esFechaValida(texto(ctx, 'hasta')) ? texto(ctx, 'hasta') : null;
  if (hasta && hasta < desde) throw peticionInvalida('La fecha de fin es anterior al inicio');
  tx(() => {
    const id = run('INSERT INTO asignaciones (persona_id, proyecto_id, perfil_id, desde, hasta) VALUES (?, ?, ?, ?, ?)', persona.id, p.id, perfil, desde, hasta);
    auditar({ autorId: u.id, entidad: 'asignacion', entidadId: id, proyectoId: p.id, accion: 'crear', despues: { persona: persona.nombre, perfil, desde, hasta } });
  });
  return volver(p, 'equipo', 'ok', `Asignación creada para ${persona.nombre}`);
});

post('/proyectos/:id/asignaciones/:aid/fin', (ctx) => {
  const u = ctx.user ;
  const p = proyectoGestionable(ctx);
  const a = get                                                     ('SELECT id, desde, hasta FROM asignaciones WHERE id = ? AND proyecto_id = ?', Number(ctx.params.aid), p.id);
  if (!a) throw peticionInvalida('Asignación no válida');
  const hasta = fechaForm(ctx, 'hasta');
  if (hasta < a.desde) throw peticionInvalida('La fecha de fin es anterior al inicio');
  tx(() => {
    run('UPDATE asignaciones SET hasta = ? WHERE id = ?', hasta, a.id);
    auditar({ autorId: u.id, entidad: 'asignacion', entidadId: a.id, proyectoId: p.id, accion: 'finalizar', antes: a, despues: { hasta } });
  });
  return volver(p, 'equipo', 'ok', 'Asignación finalizada');
});




};
fabricas["paginas/proyecto.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const ruta = (await __cargar("http.js"))["get"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const descarga = (await __cargar("http.js"))["descarga"];
  const noEncontrado = (await __cargar("http.js"))["noEncontrado"];
  const prohibido = (await __cargar("http.js"))["prohibido"];
  const exigirProyecto = (await __cargar("auth.js"))["exigirProyecto"];
  const puede = (await __cargar("auth.js"))["puede"];
  const puedeAvance = (await __cargar("auth.js"))["puedeAvance"];
  const veEquipo = (await __cargar("auth.js"))["veEquipo"];
  const veProyecto = (await __cargar("auth.js"))["veProyecto"];
  const squadsDeProyectos = (await __cargar("paginas/squads.js"))["squadsDeProyectos"];
  const html = (await __cargar("html.js"))["html"];
  const md = (await __cargar("html.js"))["md"];
  const pct = (await __cargar("html.js"))["pct"];
  const horas = (await __cargar("html.js"))["horas"];
  const chip = (await __cargar("html.js"))["chip"];
  const fecha = (await __cargar("html.js"))["fecha"];
  const opciones = (await __cargar("html.js"))["opciones"];
  const numInput = (await __cargar("html.js"))["numInput"];
  const raw = (await __cargar("html.js"))["raw"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const tabs = (await __cargar("vistas/layout.js"))["tabs"];
  const barra = (await __cargar("vistas/layout.js"))["barra"];
  const esFechaValida = (await __cargar("domain/fechas.js"))["esFechaValida"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const mdDesdeMh = (await __cargar("domain/horas.js"))["mdDesdeMh"];
  const rejillaEstimacion = (await __cargar("vistas/estimacion.js"))["rejillaEstimacion"];
  const aCsv = (await __cargar("csv.js"))["aCsv"];
  const cargarLineas = (await __cargar("servicios/proyectos.js"))["cargarLineas"];
  const cargarProyecto = (await __cargar("servicios/proyectos.js"))["cargarProyecto"];
  const textoEstado = (await __cargar("servicios/proyectos.js"))["textoEstado"];
  const textoModalidad = (await __cargar("servicios/proyectos.js"))["textoModalidad"];
  const versionesEsfuerzo = (await __cargar("servicios/proyectos.js"))["versionesEsfuerzo"];
  const catalogo = (await __cargar("servicios/catalogos.js"))["catalogo"];
  const nombres = (await __cargar("servicios/catalogos.js"))["nombres"];
  await __cargar("paginas/proyecto-acciones.js");
// Detalle del proyecto en cuatro pestañas: Resumen (seguimiento: Planned, consumido, % done y,
// para los Managers, desvío, Actual, ETC y Remaining), Presupuesto, Horas (consumo, registros y ajustes)
// y Avance (% de avance y desvíos). Equipo e Historial, con un enlace al final.















function cargarDetalle(ctx     ) {
  const id = Number(ctx.params.id);
  const p = cargarProyecto(id);
  if (!p) throw noEncontrado('Proyecto no encontrado');
  exigirProyecto(ctx.user , id);
  const lineas = cargarLineas({ proyectos: 'todos', proyectoId: id, incluirInactivas: true });
  return { p, lineas };
}

const TIPOS_VERSION                         = { inicial: 'Inicial', ampliacion: 'Ampliación comercial', reestimacion: 'Reestimación técnica' };
const TIPOS_AJUSTE                         = {
  correccion: 'Corrección',
  traslado: 'Traslado',
  reparto: 'Reparto',
  sin_registro: 'Horas sin registro detallado',
  saldo_inicial: 'Saldo inicial',
};

function kpi(etq        , val              , nota               = '', tono = '')      {
  return html`<div class="kpi ${tono}"><div class="kpi-etq">${etq}</div><div class="kpi-val">${val}</div>${nota ? html`<div class="kpi-nota">${nota}</div>` : ''}</div>`;
}

// Seguimiento de una línea con un solo lenguaje. Todos ven Planned, consumido, % consumido y % done; los
// Managers, además, el desvío, Actual = consumido + desvío, ETC y Remaining (lo que se presenta al cliente).
function tarjetaLinea(l       , varias         , gestion         )      {
  const v = l.vigente;
  const g = l.seg;
  const d = l.desvio;
  const cuadra = d.diferenciaMd !== null && d.diferenciaMd > -0.05 && d.diferenciaMd < 0.05;
  return html`<div class="tarjeta">
    <div class="entre"><h3 style="margin:0">${varias ? l.nombre : 'Seguimiento'} ${chip(textoModalidad(l.modalidad), 'info')} ${l.activo ? '' : chip('Inactiva', 'neutro')}</h3>
      <span class="muted peq">H = ${md(l.proyecto.horas_por_md)} h/MD · versión ${v?.numero ?? '—'} del presupuesto</span></div>
    <div class="kpis">
      ${kpi('Planned', html`${md(g.plannedMd)} MD`, 'MD contratados')}
      ${kpi('Consumido', html`${md(g.everhourMd)} MD`, html`${pct(g.consumoPct, 0)} consumido${barra(g.consumoPct)}`, g.consumoPct !== null && g.consumoPct > 100 ? 'mal' : '')}
      ${l.modalidad === 'entregable' ? kpi('% done', pct(g.avancePct, 0), l.avance ? html`a ${fecha(l.avance.fecha)}${l.avance.estado === 'pendiente' ? html` · ${chip('pendiente de validar', 'aviso')}` : ''}` : 'Sin actualizar') : ''}
      ${gestion
        ? html`${kpi('Desvío', html`${d.desvioMd > 0 ? '+' : ''}${md(d.desvioMd)} MD`, 'Aprobado por el Manager', d.desvioMd < 0 ? 'mal' : '')}
            ${kpi('Actual', html`${md(d.actualMd)} MD`, 'Consumido + desvío')}
            ${l.modalidad === 'entregable' ? kpi('ETC', html`${md(d.etcMd)} MD`, l.avanceValidado ? html`Planned × (1 − ${pct(l.avanceValidado.pct, 0)} validado)` : 'Falta un avance validado') : ''}
            ${kpi('Remaining', html`${md(d.remainingMd)} MD`, d.diferenciaMd === null ? 'Planned − Actual' : cuadra ? 'Cuadra con el ETC' : html`${d.diferenciaMd > 0 ? '+' : ''}${md(d.diferenciaMd)} MD respecto al ETC`, d.diferenciaMd === null || cuadra ? '' : 'aviso')}`
        : ''}
    </div>
    ${g.avisos.length ? html`<ul class="avisos">${g.avisos.map((a) => html`<li>${a}</li>`)}</ul>` : ''}
  </div>`;
}

function ficha(p          )      {
  const dato = (k        , v         ) => html`<div><div class="kpi-etq">${k}</div><div>${v === '' || v === null ? raw('<span class="vacio">Pendiente</span>') : v}</div></div>`;
  return html`<div class="tarjeta"><div class="campos" style="margin:0">
    ${dato('Código', p.codigo)}${dato('Cliente', p.cliente)}${dato('Responsable', p.responsable)}
    ${p.avance_semanal ? dato('Responsable del avance', p.responsable_avance ?? html`<span class="muted">Los Leads de sus squads</span>`) : ''}
    ${dato('Inicio', fecha(p.inicio))}${dato('Fin', fecha(p.fin))}${dato('Equivalencia', `${numInput(p.horas_por_md)} h por MD`)}
    ${p.descripcion ? html`<div class="campo-ancho"><div class="kpi-etq">Descripción</div><div>${p.descripcion}</div></div>` : ''}
  </div></div>`;
}

                                                                                 

// Consumo agregado por fase y perfil (imputaciones + ajustes) frente a la estimación interna vigente.
function matrizFasePerfil(lineas         , nom                     )      {
  const ids = lineas.map((l) => l.id);
  const marcas = ids.map(() => '?').join(',');
  const consumo = [
    ...all          (`SELECT fase_id, perfil_id, SUM(mh) AS mh FROM imputaciones WHERE linea_id IN (${marcas}) GROUP BY 1, 2`, ...ids),
    ...all          (`SELECT fase_id, perfil_id, SUM(mh) AS mh FROM ajustes WHERE linea_id IN (${marcas}) GROUP BY 1, 2`, ...ids),
  ];
  const vigentes = lineas.map((l) => l.vigente?.id).filter((x)              => !!x);
  const estim = vigentes.length
    ? all          (`SELECT fase_id, perfil_id, SUM(mh) AS mh FROM estimacion_detalle WHERE version_id IN (${vigentes.map(() => '?').join(',')}) GROUP BY 1, 2`, ...vigentes)
    : [];
  const H = lineas[0].proyecto.horas_por_md;
  const clave = (a          ) => `${a.fase_id ?? 0}|${a.perfil_id ?? 0}`;
  const mapa = new Map                                                                                        ();
  for (const [lista, campo] of [[estim, 'est'], [consumo, 'con']]         ) {
    for (const a of lista) {
      const k = clave(a);
      if (!mapa.has(k)) mapa.set(k, { fase_id: a.fase_id, perfil_id: a.perfil_id, est: 0, con: 0 });
      mapa.get(k) [campo] += a.mh;
    }
  }
  const totalInterno = lineas.reduce((s, l) => s + (l.vigente?.estimacion_interna_md ?? 0), 0);
  const asignado = estim.reduce((s, e) => s + e.mh, 0);
  const filas = [...mapa.values()].sort(
    (a, b) => (a.fase_id ?? 1e9) - (b.fase_id ?? 1e9) || (a.perfil_id ?? 1e9) - (b.perfil_id ?? 1e9),
  );
  const totCon = filas.reduce((s, f) => s + f.con, 0);
  return html`<div class="tabla-envoltura"><table>
    <thead><tr><th>Fase</th><th>Perfil</th><th class="n">Estimación MD</th><th class="n">Estimación h</th><th class="n">Consumo MD</th><th class="n">Consumo h</th><th class="n">Diferencia MD</th><th class="n">% consumido</th></tr></thead>
    <tbody>${filas.map((f) => {
      const est = mdDesdeMh(f.est, H);
      const con = mdDesdeMh(f.con, H);
      return html`<tr><td>${f.fase_id ? nom.get(f.fase_id) : html`<span class="muted">Sin clasificar</span>`}</td>
        <td>${f.perfil_id ? nom.get(f.perfil_id) : html`<span class="muted">Sin clasificar</span>`}</td>
        <td class="n">${f.est ? md(est) : ''}</td><td class="n peq muted">${f.est ? horas(f.est) : ''}</td><td class="n">${md(con)}</td><td class="n peq muted">${horas(f.con)}</td>
        <td class="n">${f.est ? chip(md(con - est).toString(), con > est ? 'aviso' : 'ok') : ''}</td>
        <td class="n">${f.est ? html`${pct((con / est) * 100, 0)}${barra((con / est) * 100)}` : ''}</td></tr>`;
    })}
    ${totalInterno ? html`<tr><td colspan="2" class="muted">Pendiente de asignación en la estimación</td><td class="n">${md(totalInterno - mdDesdeMh(asignado, H))}</td><td colspan="5"></td></tr>` : ''}
    </tbody>
    <tfoot><tr><td colspan="2">Total</td><td class="n">${md(totalInterno || null)}</td><td class="n peq">${totalInterno ? horas(Math.round(totalInterno * H * 1000)) : ''}</td><td class="n">${md(mdDesdeMh(totCon, H))}</td><td class="n peq">${horas(totCon)}</td><td colspan="2"></td></tr></tfoot>
  </table></div>`;
}

ruta('/proyectos/:id', (ctx) => {
  const u = ctx.user ;
  const { p, lineas } = cargarDetalle(ctx);
  const gestion = puede(u, 'gestion');
  // Pestañas antiguas (consumo, registros, ajustes) llevan a Horas.
  const pedida = ctx.query.get('tab') ?? 'resumen';
  const tab = ['consumo', 'registros', 'ajustes'].includes(pedida) ? 'horas' : pedida;
  const varias = lineas.length > 1;
  const nom = nombres();
  const base = `/proyectos/${p.id}`;
  const pestañas                              = [
    [`${base}`, 'Resumen', tab === 'resumen'],
    [`${base}?tab=presupuesto`, 'Presupuesto', tab === 'presupuesto'],
    [`${base}?tab=horas`, 'Horas', tab === 'horas'],
    [`${base}?tab=avance`, 'Avance', tab === 'avance'],
  ];
  // Equipo e Historial, solo para gestores, en un enlace discreto al final de la página.
  if (gestion && (tab === 'equipo' || tab === 'historial')) pestañas.push([`${base}?tab=${tab}`, tab === 'equipo' ? 'Equipo' : 'Historial', true]);

  let contenido     ;
  if (tab === 'presupuesto') contenido = tabPresupuesto(ctx, p, lineas, nom);
  else if (tab === 'horas') contenido = tabHoras(ctx, p, lineas, nom, pedida);
  else if (tab === 'avance') contenido = tabAvance(ctx, p, lineas);
  else if (tab === 'equipo' && gestion) contenido = tabEquipo(ctx, p);
  else if (tab === 'historial' && gestion) contenido = tabHistorial(ctx, p);
  else {
    contenido = html`${ficha(p)}${lineas.map((l) => tarjetaLinea(l, varias, gestion))}`;
  }

  const cuerpo = html`
    <p class="muted peq"><a href="/proyectos">Proyectos</a> ›</p>
    <div class="entre">
      <div><h1>${p.nombre}</h1>
        <p class="sub">${chip(textoEstado(p.estado), p.estado === 'en_curso' ? 'info' : 'neutro')} ${p.cliente ? `· ${p.cliente}` : ''} ${p.transversal ? '· Trabajo transversal' : ''}
          ${(squadsDeProyectos().get(p.id) ?? []).map((s) => html` ${chip(s.nombre, 'neutro')}`)}
          ${p.avance_semanal ? html` ${chip('Avance semanal', 'info', 'El % de avance se actualiza cada semana antes del jueves a las 12:00')}` : ''}</p></div>
      <div class="acciones">
        ${gestion ? html`<a class="boton sec" href="${base}/editar">Editar ficha y líneas</a>` : ''}
      </div>
    </div>
    ${tabs(pestañas)}
    ${contenido}
    ${gestion ? html`<p class="peq muted" style="margin-top:24px"><a href="${base}?tab=equipo">Equipo y asignaciones</a> · <a href="${base}?tab=historial">Historial de cambios</a></p>` : ''}`;
  return htmlResp(pagina(ctx, p.nombre, cuerpo, { activo: 'proyectos', ancho: true }));
});

function selectLinea(lineas         , nombre = 'linea_id')      {
  return html`<select name="${nombre}" required>${opciones(lineas.filter((l) => l.activo).map((l) => ({ valor: l.id, texto: l.nombre })), lineas.length === 1 ? lineas[0].id : null, lineas.length > 1 ? 'Elige línea…' : undefined)}</select>`;
}

function tabPresupuesto(ctx     , p          , lineas         , nom                     )      {
  const u = ctx.user ;
  const gestion = puede(u, 'gestion');
  const versiones = versionesEsfuerzo(lineas.map((l) => l.id));
  return html`${lineas.map((l) => {
    const vs = versiones.filter((v) => v.linea_id === l.id);
    const det = l.vigente
      ? new Map(all                                                    ('SELECT fase_id, perfil_id, mh FROM estimacion_detalle WHERE version_id = ?', l.vigente.id).map((d) => [`${d.fase_id}|${d.perfil_id}`, d.mh]))
      : new Map                ();
    const H = p.horas_por_md;
    return html`<div class="tarjeta">
      <h3>${lineas.length > 1 ? `${l.nombre} · ` : ''}Versiones del presupuesto de esfuerzo</h3>
      <div class="tabla-envoltura"><table>
        <thead><tr><th>Nº</th><th>Tipo</th><th>Fecha</th><th>Autor</th><th>Motivo</th><th class="n">MD contratados</th><th class="n">Estimación interna MD</th></tr></thead>
        <tbody>${vs.length ? vs.map((v) => html`<tr><td>${v.numero}${v.id === l.vigente?.id ? html` ${chip('Vigente', 'ok')}` : ''}</td><td>${TIPOS_VERSION[v.tipo]}</td><td>${fecha(v.fecha)}</td><td>${v.autor ?? ''}</td><td>${v.motivo}</td><td class="n">${md(v.md_contratados)}</td><td class="n">${md(v.estimacion_interna_md)}</td></tr>`) : html`<tr><td colspan="7" class="muted">Sin presupuesto todavía.</td></tr>`}</tbody>
      </table></div>
      ${gestion && l.activo
        ? html`<details><summary>${vs.length ? 'Nueva versión (ampliación o reestimación)' : 'Crear presupuesto inicial'}</summary>
            <form method="post" action="/proyectos/${p.id}/versiones" class="campos">
              <input type="hidden" name="linea_id" value="${l.id}">
              ${vs.length ? html`<div><label>Tipo</label><select name="tipo">${opciones([{ valor: 'ampliacion', texto: 'Ampliación (cambia los MD contratados)' }, { valor: 'reestimacion', texto: 'Reestimación técnica (no cambia los MD contratados)' }], 'reestimacion')}</select></div>` : html`<input type="hidden" name="tipo" value="inicial">`}
              <div><label>MD contratados</label><input type="text" name="md_contratados" value="${numInput(l.vigente?.md_contratados)}" inputmode="decimal"></div>
              <div><label>Estimación interna (MD)</label><input type="text" name="estimacion_interna_md" value="${numInput(l.vigente?.estimacion_interna_md)}" inputmode="decimal" placeholder="Suma del desglose">
                <div class="ayuda">Vacía: la suma del desglose de abajo.</div></div>
              <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
              <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required></div>
              <div class="campo-ancho"><label>Estimación por fase y perfil (MD)</label>${rejillaEstimacion(H, { det, personaId: u.id, volver: `/proyectos/${p.id}?tab=presupuesto` })}
                <div class="ayuda">Cuántos MD de cada perfil (FE, BE, PO, QA…) hacen falta en cada fase. ${vs.length ? 'Parte del desglose de la versión vigente: cámbialo si cambia el reparto.' : 'Opcional: también se puede rellenar después.'}</div></div>
              <div><button class="boton">Guardar versión</button></div>
            </form>
            <p class="ayuda">Una reestimación técnica conserva los MD contratados de la versión anterior aunque cambies el campo.</p>
          </details>`
        : ''}

      ${l.vigente
        ? html`<h3>Desglose de la estimación interna (versión ${l.vigente.numero}) en MD</h3>
          <form method="post" action="/proyectos/${p.id}/desglose">
            <input type="hidden" name="version_id" value="${l.vigente.id}">
            ${rejillaEstimacion(H, { det, editable: gestion, pie: ` de ${md(l.vigente.estimacion_interna_md)}`, personaId: u.id, volver: `/proyectos/${p.id}?tab=presupuesto` })}
            ${gestion ? html`<div class="acciones"><button class="boton sec">Guardar desglose</button><span class="muted peq">Lo no repartido figura como pendiente de asignación; repartir no aumenta el total.</span></div>` : ''}
          </form>`
        : ''}

    </div>`;
  })}`;
}

// Horas: consumo de la línea (horas imputadas y ajustes), por fase y perfil frente a la estimación, y en secciones
// plegables el detalle por persona y los registros (Leads y Managers), los ajustes (Managers) y la
// distribución por actividad y meses.
function tabHoras(ctx     , p          , lineas         , nom                     , pedida        )      {
  const gestion = puede(ctx.user, 'gestion');
  const lead = veEquipo(ctx.user);
  const conFiltros = ['persona', 'linea', 'fase', 'desde', 'hasta'].some((k) => ctx.query.get(k));
  const seccion = (titulo        , abierta         , cuerpo     ) =>
    html`<details class="tarjeta seccion-horas" ${abierta ? raw('open') : ''}><summary><strong>${titulo}</strong></summary>${cuerpo}</details>`;
  return html`${tabConsumo(ctx, p, lineas, nom)}
    ${lead ? seccion('Registros', pedida === 'registros' || conFiltros, tabRegistros(ctx, p, lineas, nom)) : ''}
    ${gestion ? seccion('Ajustes, traslados y repartos', pedida === 'ajustes', tabAjustes(ctx, p, lineas, nom)) : ''}`;
}

function tabConsumo(ctx     , p          , lineas         , nom                     )      {
  const u = ctx.user ;
  const gestion = puede(u, 'gestion');
  const ids = lineas.map((l) => l.id);
  const marcas = ids.map(() => '?').join(',');
  const H = p.horas_por_md;
  const porActividad = all                                             (
    `SELECT actividad_id, SUM(mh) AS mh FROM imputaciones WHERE linea_id IN (${marcas}) GROUP BY 1 ORDER BY 2 DESC`,
    ...ids,
  );
  const totAct = porActividad.reduce((s, a) => s + a.mh, 0);
  const porMes = all                                          (
    `SELECT mes, SUM(imp) AS imp, SUM(aj) AS aj FROM (
       SELECT substr(fecha, 1, 7) AS mes, mh AS imp, 0 AS aj FROM imputaciones WHERE linea_id IN (${marcas})
       UNION ALL SELECT substr(fecha, 1, 7), 0, mh FROM ajustes WHERE linea_id IN (${marcas})
     ) GROUP BY mes ORDER BY mes`,
    ...ids,
    ...ids,
  );
  let acumulado = 0;
  const porPersona = gestion
    ? all                                                    (
        `SELECT i.persona_id, p.nombre, SUM(i.mh) AS mh FROM imputaciones i
         JOIN personas p ON p.id = i.persona_id
         WHERE i.linea_id IN (${marcas}) GROUP BY 1 ORDER BY mh DESC`,
        ...ids,
      )
    : [];
  return html`
    <div class="tarjeta"><h3>Consumido: horas imputadas y ajustes</h3>
      <div class="tabla-envoltura"><table>
        <thead><tr><th>Línea</th><th class="n">Horas imputadas</th><th class="n">Ajustes</th><th class="n">Consumido (h)</th><th class="n">Consumido MD</th></tr></thead>
        <tbody>${lineas.map((l) => html`<tr><td>${l.nombre}</td><td class="n">${horas(l.imputadoMh)}</td><td class="n">${l.ajustesMh ? (l.ajustesMh > 0 ? '+' : '') + horas(l.ajustesMh) : '0'}</td><td class="n">${horas(l.seg.everhourMh)}</td><td class="n">${md(l.seg.everhourMd)}</td></tr>`)}</tbody>
        ${lineas.length > 1 ? html`<tfoot><tr><td>Total</td><td class="n">${horas(lineas.reduce((s, l) => s + l.imputadoMh, 0))}</td><td class="n">${horas(lineas.reduce((s, l) => s + l.ajustesMh, 0))}</td><td class="n">${horas(lineas.reduce((s, l) => s + l.seg.everhourMh, 0))}</td><td class="n">${md(lineas.reduce((s, l) => s + l.seg.everhourMd, 0))}</td></tr></tfoot>` : ''}
      </table></div></div>

    <div class="tarjeta"><h3>Consumo por fase y perfil frente a la estimación</h3>
      ${matrizFasePerfil(lineas, nom)}
      <p class="muted peq">Las horas sin fase o sin perfil (por ejemplo, saldos históricos sin desglose) se muestran como no clasificadas: no se inventa el detalle.</p></div>

    <details class="tarjeta seccion-horas"><summary><strong>Por actividad y por mes</strong></summary><div class="rejilla">
      <div><h3>Por actividad</h3><table>
        <thead><tr><th>Actividad</th><th class="n">Horas</th><th class="n">%</th></tr></thead>
        <tbody>${porActividad.map((a) => html`<tr><td>${a.actividad_id ? nom.get(a.actividad_id) : 'Sin actividad'}</td><td class="n">${horas(a.mh)}</td><td class="n">${pct((a.mh / totAct) * 100, 0)}</td></tr>`)}</tbody></table></div>
      <div><h3>Evolución mensual</h3><table>
        <thead><tr><th>Mes</th><th class="n">Imputado (h)</th><th class="n">Ajustes (h)</th><th class="n">Acumulado h</th><th class="n">Acumulado MD</th></tr></thead>
        <tbody>${porMes.map((m) => {
          acumulado += m.imp + m.aj;
          return html`<tr><td>${m.mes}</td><td class="n">${horas(m.imp)}</td><td class="n">${m.aj ? horas(m.aj) : ''}</td><td class="n">${horas(acumulado)}</td><td class="n">${md(mdDesdeMh(acumulado, H))}</td></tr>`;
        })}</tbody></table></div>
    </div></details>

    ${gestion
      ? html`<details class="tarjeta seccion-horas"><summary><strong>Por persona</strong></summary><div class="tabla-envoltura"><table>
          <thead><tr><th>Persona</th><th class="n">Horas</th><th class="n">MD</th><th></th></tr></thead>
          <tbody>${porPersona.map((r) => {
            return html`<tr><td>${r.nombre}</td><td class="n">${horas(r.mh)}</td><td class="n">${md(mdDesdeMh(r.mh, H))}</td>
              <td><a href="/proyectos/${p.id}?tab=horas&persona=${r.persona_id}">Registros</a></td></tr>`;
          })}</tbody></table></div></details>`
      : html`<p class="muted">Como colaborador ves el consumo agregado del proyecto; el detalle por persona lo ven los gestores.</p>`}`;
}

function filtrosRegistros(ctx     ) {
  const q = ctx.query;
  return {
    persona: Number(q.get('persona')) || null,
    linea: Number(q.get('linea')) || null,
    fase: Number(q.get('fase')) || null,
    desde: esFechaValida(q.get('desde') ?? '') ? q.get('desde')  : '',
    hasta: esFechaValida(q.get('hasta') ?? '') ? q.get('hasta')  : '',
  };
}

function consultaRegistros(lineas         , f                                     ) {
  const cond = [`i.linea_id IN (${lineas.map(() => '?').join(',')})`];
  const params                      = lineas.map((l) => l.id);
  if (f.persona) (cond.push('i.persona_id = ?'), params.push(f.persona));
  if (f.linea) (cond.push('i.linea_id = ?'), params.push(f.linea));
  if (f.fase) (cond.push('i.fase_id = ?'), params.push(f.fase));
  if (f.desde) (cond.push('i.fecha >= ?'), params.push(f.desde));
  if (f.hasta) (cond.push('i.fecha <= ?'), params.push(f.hasta));
  return all                                                                                                                                                                        (
    `SELECT i.id, i.fecha, p.nombre AS persona, l.nombre AS linea, i.fase_id, i.actividad_id, i.perfil_id, i.mh, i.nota
     FROM imputaciones i JOIN personas p ON p.id = i.persona_id JOIN lineas l ON l.id = i.linea_id
     WHERE ${cond.join(' AND ')} ORDER BY i.fecha DESC, p.nombre`,
    ...params,
  );
}

function tabRegistros(ctx     , p          , lineas         , nom                     )      {
  const f = filtrosRegistros(ctx);
  const filas = consultaRegistros(lineas, f);
  const personas = all                                (
    `SELECT DISTINCT p.id, p.nombre FROM imputaciones i JOIN personas p ON p.id = i.persona_id WHERE i.linea_id IN (${lineas.map(() => '?').join(',')}) ORDER BY p.nombre`,
    ...lineas.map((l) => l.id),
  );
  const total = filas.reduce((s, r) => s + r.mh, 0);
  const qs = new URLSearchParams(ctx.query);
  qs.delete('tab');
  return html`
    <form class="filtros auto" method="get">
      <input type="hidden" name="tab" value="horas">
      <div><label>Persona</label><select name="persona">${opciones(personas.map((x) => ({ valor: x.id, texto: x.nombre })), f.persona, 'Todas')}</select></div>
      ${lineas.length > 1 ? html`<div><label>Línea</label><select name="linea">${opciones(lineas.map((l) => ({ valor: l.id, texto: l.nombre })), f.linea, 'Todas')}</select></div>` : ''}
      <div><label>Fase</label><select name="fase">${opciones(catalogo('fase', false).map((c) => ({ valor: c.id, texto: c.nombre })), f.fase, 'Todas')}</select></div>
      <div><label>Desde</label><input type="date" name="desde" value="${f.desde}"></div>
      <div><label>Hasta</label><input type="date" name="hasta" value="${f.hasta}"></div>
      <div><a class="boton sec" href="/proyectos/${p.id}/registros.csv?${qs.toString()}">Exportar CSV</a></div>
    </form>
    <p class="muted">${filas.length} registros · ${horas(total)} h · ${md(mdDesdeMh(total, p.horas_por_md))} MD${filas.length > 500 ? ' · se muestran los 500 más recientes' : ''}</p>
    <div class="tabla-envoltura"><table>
      <thead><tr><th>Fecha</th><th>Persona</th>${lineas.length > 1 ? html`<th>Línea</th>` : ''}<th>Fase</th><th>Actividad</th><th>Perfil</th><th class="n">Horas</th><th>Nota</th></tr></thead>
      <tbody>${filas.slice(0, 500).map((r) => html`<tr><td>${fecha(r.fecha)}</td><td>${r.persona}</td>${lineas.length > 1 ? html`<td>${r.linea}</td>` : ''}
        <td>${r.fase_id ? nom.get(r.fase_id) : ''}</td><td>${r.actividad_id ? nom.get(r.actividad_id) : ''}</td><td>${r.perfil_id ? nom.get(r.perfil_id) : ''}</td>
        <td class="n">${horas(r.mh)}</td><td class="peq">${r.nota}</td></tr>`)}</tbody>
    </table></div>`;
}

ruta('/proyectos/:id/registros.csv', (ctx) => {
  if (!veEquipo(ctx.user)) throw prohibido();
  const { p, lineas } = cargarDetalle(ctx);
  const nom = nombres();
  const f = filtrosRegistros(ctx);
  const filas = consultaRegistros(lineas, f).map((r) => [
    r.fecha, r.persona, r.linea, r.fase_id ? nom.get(r.fase_id) : '', r.actividad_id ? nom.get(r.actividad_id) : '', r.perfil_id ? nom.get(r.perfil_id) : '', r.mh / 1000, r.nota,
  ]);
  return descarga(
    `registros-${p.nombre.normalize('NFD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase()}.csv`,
    'text/csv; charset=utf-8',
    aCsv([['Fecha', 'Persona', 'Línea', 'Fase', 'Actividad', 'Perfil', 'Horas', 'Nota'], ...filas], [
      ['Proyecto', p.nombre],
      ['Filtros', Object.entries(f).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(', ') || 'ninguno'],
      ['Unidad', 'horas'],
    ]),
  );
});

function tabAjustes(ctx     , p          , lineas         , nom                     )      {
  const ajustes = all                                                                                                                                                                                                                              (
    `SELECT a.id, a.fecha, l.nombre AS linea, a.mh, a.tipo, a.fase_id, a.perfil_id, pe.nombre AS persona, a.grupo, a.origen, a.motivo, au.nombre AS autor
     FROM ajustes a JOIN lineas l ON l.id = a.linea_id LEFT JOIN personas pe ON pe.id = a.persona_id LEFT JOIN personas au ON au.id = a.autor_id
     WHERE l.proyecto_id = ? ORDER BY a.fecha DESC, a.id DESC`,
    p.id,
  );
  // Destinos de traslado: líneas activas de cualquier proyecto abierto.
  const destinos = all                               (
    `SELECT l.id, p.nombre || ' · ' || l.nombre AS texto FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id
     WHERE l.activo = 1 AND p.estado NOT IN ('cerrado', 'cancelado') ORDER BY p.nombre, l.orden`,
  );
  const personas = all                                ('SELECT id, nombre FROM personas ORDER BY nombre');
  const fases = catalogo('fase').map((c) => ({ valor: c.id, texto: c.nombre }));
  const perfiles = catalogo('perfil').map((c) => ({ valor: c.id, texto: c.nombre }));
  return html`
    <div class="tabla-envoltura"><table>
      <thead><tr><th>Fecha</th>${lineas.length > 1 ? html`<th>Línea</th>` : ''}<th>Tipo</th><th class="n">Horas</th><th>Fase / perfil</th><th>Persona</th><th>Origen</th><th>Motivo</th><th>Autor</th></tr></thead>
      <tbody>${ajustes.length ? ajustes.map((a) => html`<tr><td>${fecha(a.fecha)}</td>${lineas.length > 1 ? html`<td>${a.linea}</td>` : ''}
        <td>${TIPOS_AJUSTE[a.tipo]}${a.grupo ? html` <span class="muted peq" title="Movimientos enlazados">#${a.grupo.slice(-4)}</span>` : ''}</td>
        <td class="n">${chip((a.mh > 0 ? '+' : '') + horas(a.mh), a.mh > 0 ? 'info' : 'aviso')}</td>
        <td>${[a.fase_id && nom.get(a.fase_id), a.perfil_id && nom.get(a.perfil_id)].filter(Boolean).join(' · ') || html`<span class="muted">Sin clasificar</span>`}</td>
        <td>${a.persona ?? ''}</td><td>${a.origen}</td><td>${a.motivo}</td><td>${a.autor ?? ''}</td></tr>`)
        : html`<tr><td colspan="9" class="muted">Sin ajustes.</td></tr>`}</tbody>
    </table></div>
    <p class="muted peq">Los ajustes se guardan aparte de las imputaciones originales. Consumo = horas imputadas + ajustes de trabajo ya realizado.</p>

    <div class="rejilla" style="margin-top:12px">
      <div class="tarjeta"><h3>Ajuste de horas</h3>
        <form method="post" action="/proyectos/${p.id}/ajustes" class="campos">
          <div><label>Línea</label>${selectLinea(lineas)}</div>
          <div><label>Tipo</label><select name="tipo">${opciones([
            { valor: 'correccion', texto: 'Corrección neta' },
            { valor: 'sin_registro', texto: 'Horas sin registro detallado' },
            { valor: 'saldo_inicial', texto: 'Saldo inicial (migración)' },
          ], 'correccion')}</select></div>
          <div><label>Horas (con signo)</label><input type="text" name="horas" required placeholder="+10 o −8,5" inputmode="decimal"></div>
          <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
          <div><label>Fase</label><select name="fase_id">${opciones(fases, null, 'Sin clasificar')}</select></div>
          <div><label>Perfil</label><select name="perfil_id">${opciones(perfiles, null, 'Sin clasificar')}</select></div>
          <div><label>Persona (si se conoce)</label><select name="persona_id">${opciones(personas.map((x) => ({ valor: x.id, texto: x.nombre })), null, '—')}</select></div>
          <div><label>Origen</label><input type="text" name="origen" placeholder="Revisión, Excel…"></div>
          <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required></div>
          <div><button class="boton">Registrar ajuste</button></div>
        </form></div>

      <div class="tarjeta"><h3>Traslado a otra línea o proyecto</h3>
        <form method="post" action="/proyectos/${p.id}/traslado" class="campos">
          <div><label>Desde la línea</label>${selectLinea(lineas, 'origen_id')}</div>
          <div class="campo-ancho"><label>Hacia</label><select name="destino_id" required>${opciones(destinos.map((d) => ({ valor: d.id, texto: d.texto })), null, 'Elige destino…')}</select></div>
          <div><label>Horas a trasladar</label><input type="text" name="horas" required inputmode="decimal"></div>
          <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
          <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required></div>
          <div><button class="boton">Trasladar</button></div>
        </form>
        <p class="ayuda">Retira las horas del origen y añade las mismas al destino, enlazadas entre sí.</p></div>

      ${lineas.filter((l) => l.activo).length > 1
        ? html`<div class="tarjeta"><h3>Reparto entre líneas</h3>
          <form method="post" action="/proyectos/${p.id}/reparto" id="form-reparto" class="campos">
            <div><label>Total a repartir (h)</label><input type="text" name="horas" required inputmode="decimal" placeholder="1.032,5"></div>
            <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
            ${lineas.filter((l) => l.activo).map((l) => html`<div><label>% a ${l.nombre}</label><input type="text" class="pct" name="pct_${l.id}" inputmode="decimal"></div>`)}
            <div><label>Suma</label><span class="suma-reparto chip">0 %</span></div>
            <div class="campo-ancho"><label>Origen</label><input type="text" name="origen" placeholder="Hoja de horas, revisión…"></div>
            <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required></div>
            <div><button class="boton">Repartir</button></div>
          </form>
          <p class="ayuda">Distribuye un total (por ejemplo, horas sin desglose) conservándolo exactamente.</p></div>`
        : ''}
    </div>`;
}

const TIPO_DESVIO                         = { propuesta: 'Propuesta aprobada', descartada: 'Propuesta descartada', manual: 'Manual' };

// Desvío de la línea (solo Manager): desvío manual e historial.
function bloqueDesvio(p          , l       , gestion         )      {
  const H = p.horas_por_md;
  // Propuesta del último avance validado aún sin decidir (aplicar o descartar).
  const propuesta = gestion && l.activo && l.propuestaPendiente && l.desvio.propuestaMh !== null && l.avanceValidado ? mdDesdeMh(l.desvio.propuestaMh, H) : null;
  const historial = all                                                                                                                                       (
    `SELECT d.fecha, d.mh, d.tipo, d.propuesto_mh, d.motivo, p.nombre AS autor, a.pct AS avance FROM desvios d
     LEFT JOIN personas p ON p.id = d.autor_id LEFT JOIN avances a ON a.id = d.avance_id WHERE d.linea_id = ? ORDER BY d.fecha DESC, d.id DESC`,
    l.id,
  );
  return html`<div style="border-top:1px solid var(--borde);margin-top:12px;padding-top:4px">
    <h3 style="margin-bottom:4px">Desvío ${l.desvio.desvioMd ? html`<span class="peq muted">· acumulado ${l.desvio.desvioMd > 0 ? '+' : ''}${md(l.desvio.desvioMd)} MD</span>` : ''}</h3>
    ${propuesta !== null
      ? html`<div class="aviso aviso-aviso"><strong>Propuesta de desvío: ${propuesta > 0 ? '+' : ''}${md(propuesta)} MD</strong>, la que iguala el Remaining y el ETC con el avance validado del ${pct(l.avanceValidado .pct, 0)}. Aplícala (puedes cambiar la cifra) o descártala.
          <form method="post" action="/proyectos/${p.id}/desvio" class="campos" style="margin:8px 0 0">
            <input type="hidden" name="linea_id" value="${l.id}"><input type="hidden" name="avance_id" value="${l.avanceValidado .id}">
            <div><label>MD de desvío</label><input type="text" name="md" inputmode="decimal" value="${numInput(propuesta)}"></div>
            <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
            <div class="campo-ancho"><label>Motivo (opcional)</label><input type="text" name="motivo"></div>
            <div style="align-self:end" class="fila"><button class="boton" name="accion" value="aplicar">Aplicar</button><button class="boton sec" name="accion" value="descartar">Descartar</button></div>
          </form></div>`
      : html`<p class="peq muted" style="margin-top:0">${l.modalidad === 'entregable' ? 'Cuando haya un avance validado que no cuadre con el consumo, aquí saldrá la propuesta de desvío. También' : 'En las bolsas el desvío solo se añade a mano. Además,'} puedes añadir uno manual.</p>`}
    ${gestion && l.activo
      ? html`<details><summary>Añadir desvío manual</summary>
          <form method="post" action="/proyectos/${p.id}/desvio" class="campos">
            <input type="hidden" name="linea_id" value="${l.id}">
            <div><label>MD de desvío (con signo)</label><input type="text" name="md" required inputmode="decimal" placeholder="+5 o -3"></div>
            <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
            <div class="campo-ancho"><label>Motivo</label><input type="text" name="motivo" required placeholder="Compensar el desvío de otro proyecto…"></div>
            <div style="align-self:end"><button class="boton sec">Añadir desvío</button></div>
          </form>
          <p class="ayuda">Positivo: sube el Actual MD y baja el Remaining (el equipo ve que quedan menos MD). Negativo: al revés.</p></details>`
      : ''}
    ${historial.length
      ? html`<h3>Historial de desvíos</h3><div class="tabla-envoltura"><table><thead><tr><th>Fecha</th><th>Tipo</th><th class="n">Desvío MD</th><th class="n">Propuesto MD</th><th>Motivo</th><th>Manager</th></tr></thead>
          <tbody>${historial.map((d) => html`<tr class="${d.tipo === 'descartada' ? 'muted' : ''}"><td>${fecha(d.fecha)}</td>
            <td>${TIPO_DESVIO[d.tipo]}${d.avance !== null ? html` <span class="peq muted">(avance ${pct(d.avance, 0)})</span>` : ''}</td>
            <td class="n">${d.tipo === 'descartada' ? '' : md(mdDesdeMh(d.mh, H))}</td><td class="n">${d.propuesto_mh !== null ? md(mdDesdeMh(d.propuesto_mh, H)) : ''}</td>
            <td>${d.motivo}</td><td>${d.autor ?? ''}</td></tr>`)}</tbody></table></div>`
      : ''}
  </div>`;
}

// Avance: el % done de cada entregable (actualizarlo, historial y validación) y, para los Managers, el
// desvío (añadir uno manual e historial).
function tabAvance(ctx     , p          , lineas         )      {
  const gestion = puede(ctx.user, 'gestion');
  // El Lead actualiza el % de avance de los proyectos de su squad con avance semanal.
  const avance = puedeAvance(ctx.user , p.id);
  return html`${lineas.map((l) => {
    const avances = all                                                                                                                                                                                  (
      `SELECT a.id, a.fecha, a.pct, a.nota, p.nombre AS autor, a.estado, a.pct_original, v.nombre AS validador, a.motivo_validacion
       FROM avances a LEFT JOIN personas p ON p.id = a.autor_id LEFT JOIN personas v ON v.id = a.validador_id
       WHERE linea_id = ? ORDER BY fecha DESC, a.id DESC`,
      l.id,
    );
    const entregable = l.modalidad === 'entregable';
    return html`<div class="tarjeta">
      <h3>${lineas.length > 1 ? `${l.nombre} · ` : ''}${textoModalidad(l.modalidad)}</h3>
      ${entregable
        ? html`<div class="kpis">${kpi('% done', pct(l.seg.avancePct, 0), l.avance ? html`a ${fecha(l.avance.fecha)}${l.avance.estado === 'pendiente' ? html` · ${chip('pendiente de validar', 'aviso')}` : ''}` : 'Sin dato')}</div>`
        : html`<p class="muted">En las bolsas no hay % de avance: el seguimiento es lo consumido (${pct(l.seg.consumoPct, 0)} de la bolsa).</p>`}
      ${entregable && avance && l.activo
        ? html`<form method="post" action="/proyectos/${p.id}/avance" class="campos">
            <input type="hidden" name="linea_id" value="${l.id}">
            <div><label>% done</label><input type="text" name="pct" required inputmode="decimal" value="${numInput(l.avance?.pct, 0)}" data-antes="${l.avance?.pct ?? ''}" data-nombre="${l.nombre}"></div>
            <div><label>Fecha</label><input type="date" name="fecha" value="${hoyMadrid()}"></div>
            <div class="campo-ancho"><label>Nota explicativa</label><input type="text" name="nota" required></div>
            <div style="align-self:end"><button class="boton">Actualizar avance</button></div>
          </form>`
        : ''}
      ${entregable && avances.length
        ? html`<h3>Historial de avance</h3><div class="tabla-envoltura"><table><thead><tr><th>Fecha</th><th class="n">% done</th><th>Nota</th><th>Autor</th><th>Validación</th></tr></thead>
            <tbody>${avances.map((a) => html`<tr class="${a.estado === 'rechazado' ? 'muted' : ''}"><td>${fecha(a.fecha)}</td>
              <td class="n">${a.estado === 'rechazado' ? html`<s>${pct(a.pct, 0)}</s>` : pct(a.pct, 0)}${a.pct_original !== null ? html`<div class="peq muted">antes ${pct(a.pct_original, 0)}</div>` : ''}</td>
              <td>${a.nota}</td><td>${a.autor ?? ''}</td>
              <td>${a.estado === 'pendiente'
                ? html`${chip('Pendiente de validar', 'aviso')}
                    ${gestion
                      ? html`<form method="post" action="/proyectos/${p.id}/avances/${a.id}/validar" class="fila" style="margin-top:6px;flex-wrap:wrap;gap:6px">
                          <input type="text" name="pct" value="${numInput(a.pct, 0)}" inputmode="decimal" style="width:64px" title="% correcto si lo ajustas" data-antes="${a.pct}" data-nombre="${l.nombre}">
                          <input type="text" name="motivo" placeholder="Comentario para el Lead (opcional)" style="width:220px">
                          <button class="boton peq" name="accion" value="aprobar">✓ Validar</button>
                          <button class="boton sec peq" name="accion" value="corregir">✎ Ajustar y validar</button>
                        </form>`
                      : ''}`
                : a.estado === 'rechazado'
                  ? html`${chip('Rechazado', 'mal')} <span class="peq">${a.validador ?? ''}${a.motivo_validacion ? ` · ${a.motivo_validacion}` : ''}</span>`
                  : html`${chip(a.pct_original !== null ? 'Ajustado y validado' : 'Validado', 'ok')} <span class="peq muted">${a.validador ?? ''}${a.motivo_validacion ? ` · ${a.motivo_validacion}` : ''}</span>`}</td></tr>`)}</tbody></table></div>`
        : ''}
      ${gestion ? bloqueDesvio(p, l, gestion) : ''}
    </div>`;
  })}`;
}

function tabEquipo(ctx     , p          )      {
  const asign = all                                                                                                                (
    `SELECT a.id, a.persona_id, pe.nombre, c.nombre AS perfil, a.desde, a.hasta
     FROM asignaciones a JOIN personas pe ON pe.id = a.persona_id LEFT JOIN catalogo c ON c.id = pe.perfil_id
     WHERE a.proyecto_id = ? ORDER BY (a.hasta IS NOT NULL), pe.nombre`,
    p.id,
  );
  const personas = all                                ('SELECT id, nombre FROM personas WHERE baja IS NULL ORDER BY nombre');
  const hoy = hoyMadrid();
  return html`
    ${p.transversal ? html`<p class="aviso aviso-info">Proyecto transversal: todas las personas pueden imputar en él sin asignación.</p>` : ''}
    <div class="tabla-envoltura"><table>
      <thead><tr><th>Persona</th><th>Perfil</th><th>Desde</th><th>Hasta</th><th></th></tr></thead>
      <tbody>${asign.map((a) => html`<tr><td>${a.nombre}</td><td>${a.perfil ?? ''}</td><td>${fecha(a.desde)}</td><td>${fecha(a.hasta)}</td>
        <td>${!a.hasta || a.hasta >= hoy ? html`<form method="post" action="/proyectos/${p.id}/asignaciones/${a.id}/fin" class="fila"><input type="date" name="hasta" value="${hoy}" style="width:auto"><button class="enlace">Finalizar</button></form>` : chip('Finalizada', 'neutro')}</td></tr>`)}</tbody>
    </table></div>
    <div class="tarjeta" style="margin-top:12px"><h3>Asignar persona</h3>
      <form method="post" action="/proyectos/${p.id}/asignaciones" class="campos">
        <div><label>Persona</label><select name="persona_id" required>${opciones(personas.map((x) => ({ valor: x.id, texto: x.nombre })), null, 'Elige…')}</select></div>
        <div><label>Desde</label><input type="date" name="desde" value="${hoy}"></div>
        <div><label>Hasta (opcional)</label><input type="date" name="hasta"></div>
        <div><button class="boton">Asignar</button></div>
      </form>
      <p class="ayuda">La asignación da acceso al proyecto. Las personas de los squads del proyecto ya lo tienen sin asignarlas. El perfil es el de la ficha de cada persona.</p></div>`;
}

function tabHistorial(ctx     , p          )      {
  const filas = all                                                                                                                                     (
    `SELECT a.ts, pe.nombre AS autor, a.entidad, a.accion, a.antes, a.despues, a.motivo FROM auditoria a LEFT JOIN personas pe ON pe.id = a.autor_id
     WHERE a.proyecto_id = ? ORDER BY a.id DESC LIMIT 300`,
    p.id,
  );
  return html`<div class="tabla-envoltura"><table>
    <thead><tr><th>Cuándo</th><th>Quién</th><th>Qué</th><th>Antes</th><th>Después</th><th>Motivo</th></tr></thead>
    <tbody>${filas.length ? filas.map((f) => html`<tr><td class="peq">${f.ts}</td><td>${f.autor ?? ''}</td><td>${f.entidad} · ${f.accion}</td>
      <td class="peq"><code>${f.antes ?? ''}</code></td><td class="peq"><code>${f.despues ?? ''}</code></td><td>${f.motivo}</td></tr>`)
      : html`<tr><td colspan="6" class="muted">Sin cambios registrados desde la carga de datos.</td></tr>`}</tbody>
  </table></div>`;
}

  Object.defineProperty(__exports, "cargarDetalle", { enumerable: true, get: () => cargarDetalle });
  Object.defineProperty(__exports, "TIPOS_AJUSTE", { enumerable: true, get: () => TIPOS_AJUSTE });
};
fabricas["paginas/proyectos.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const ruta = (await __cargar("http.js"))["get"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const descarga = (await __cargar("http.js"))["descarga"];
  const proyectosVisibles = (await __cargar("auth.js"))["proyectosVisibles"];
  const puede = (await __cargar("auth.js"))["puede"];
  const exigirVerProyectos = (await __cargar("auth.js"))["exigirVerProyectos"];
  const squadsDeProyectos = (await __cargar("paginas/squads.js"))["squadsDeProyectos"];
  const html = (await __cargar("html.js"))["html"];
  const md = (await __cargar("html.js"))["md"];
  const pct = (await __cargar("html.js"))["pct"];
  const chip = (await __cargar("html.js"))["chip"];
  const horas = (await __cargar("html.js"))["horas"];
  const opciones = (await __cargar("html.js"))["opciones"];
  const raw = (await __cargar("html.js"))["raw"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const barra = (await __cargar("vistas/layout.js"))["barra"];
  const esFechaValida = (await __cargar("domain/fechas.js"))["esFechaValida"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const mdDesdeMh = (await __cargar("domain/horas.js"))["mdDesdeMh"];
  const aCsv = (await __cargar("csv.js"))["aCsv"];
  const cargarLineas = (await __cargar("servicios/proyectos.js"))["cargarLineas"];
  const resumirProyectos = (await __cargar("servicios/proyectos.js"))["resumirProyectos"];
  const ESTADOS = (await __cargar("servicios/proyectos.js"))["ESTADOS"];
  const textoEstado = (await __cargar("servicios/proyectos.js"))["textoEstado"];
  const textoModalidad = (await __cargar("servicios/proyectos.js"))["textoModalidad"];
  const totalizar = (await __cargar("servicios/proyectos.js"))["totalizar"];
  const aplicarOrdenManual = (await __cargar("servicios/preferencias.js"))["aplicarOrdenManual"];
  const columnasPermitidas = (await __cargar("servicios/preferencias.js"))["columnasPermitidas"];
  const columnasVisibles = (await __cargar("servicios/preferencias.js"))["columnasVisibles"];
  const comparar = (await __cargar("servicios/preferencias.js"))["comparar"];
  const ordenFilas = (await __cargar("servicios/preferencias.js"))["ordenFilas"];
  const registrarTabla = (await __cargar("servicios/preferencias.js"))["registrarTabla"];
  const cabeceraOrdenable = (await __cargar("vistas/columnas.js"))["cabeceraOrdenable"];
  const selectorColumnas = (await __cargar("vistas/columnas.js"))["selectorColumnas"];
  const desglosePorProyecto = (await __cargar("servicios/desglose.js"))["desglosePorProyecto"];
  const nombres = (await __cargar("servicios/catalogos.js"))["nombres"];
// Vista de cartera y exportación, con el lenguaje del seguimiento: Planned, consumido (horas imputadas
// y ajustes; en el código, «everhour»), % done y, para los Managers, desvío, Actual, ETC y Remaining.
















                
            
                    
                 
                  
                      
                
                
                
  

function leerFiltros(q                 )          {
  const f = (k        ) => (q.get(k) ?? '').trim();
  return {
    q: f('q'),
    modalidad: f('modalidad'),
    estado: q.has('estado') ? f('estado') : 'activos',
    cliente: f('cliente'),
    responsable: f('responsable'),
    squad: f('squad'),
    desde: esFechaValida(f('desde')) ? f('desde') : '',
    hasta: esFechaValida(f('hasta')) ? f('hasta') : '',
  };
}

                                                 

function datosCartera(ctx     , f         )                {
  const u = ctx.user ;
  const lineas = cargarLineas({ proyectos: proyectosVisibles(u) });
  const squadsProy = squadsDeProyectos();
  const texto = f.q.toLowerCase();
  let resumenes = resumirProyectos(lineas).filter(({ proyecto: p, lineas: ls }) => {
    if (f.estado === 'activos' && (p.estado === 'cerrado' || p.estado === 'cancelado')) return false;
    if (f.estado && f.estado !== 'activos' && p.estado !== f.estado) return false;
    if (f.modalidad && !ls.some((l) => l.modalidad === f.modalidad)) return false;
    if (f.cliente && p.cliente !== f.cliente) return false;
    if (f.responsable && String(p.responsable_id) !== f.responsable) return false;
    if (f.squad && !(squadsProy.get(p.id) ?? []).some((s) => String(s.id) === f.squad)) return false;
    if (f.desde && (p.fin ?? '9999') < f.desde) return false;
    if (f.hasta && (p.inicio ?? '0000') > f.hasta) return false;
    if (texto) {
      const campos = [p.codigo, p.nombre, p.cliente, ...ls.map((l) => l.nombre)];
      if (!campos.some((c) => c.toLowerCase().includes(texto))) return false;
    }
    return true;
  });
  resumenes = resumenes.sort((a, b) => a.proyecto.transversal - b.proyecto.transversal || a.proyecto.nombre.localeCompare(b.proyecto.nombre, 'es'));
  return resumenes.map((r) => ({ r }));
}

// Desglose de un proyecto por fase y perfil, agrupado por fase con su subtotal.
function tablaDesglose(filas                , H        , nom                     , proyectoId        )      {
  const nombre = (id               ) => (id ? (nom.get(id) ?? '—') : 'Sin clasificar');
  const fases = [...new Set(filas.map((f) => f.fase_id))];
  const celdas = (est        , con        , tieneEst         ) => {
    const e = mdDesdeMh(est, H);
    const c = mdDesdeMh(con, H);
    const dif = c - e;
    return html`<td class="n">${tieneEst ? md(e) : html`<span class="muted">—</span>`}</td><td class="n peq muted">${tieneEst ? horas(est) : ''}</td><td class="n">${md(c)}</td><td class="n peq muted">${horas(con)}</td>
      <td class="n">${tieneEst ? md(Math.max(0, e - c)) : ''}</td>
      <td class="n">${tieneEst ? chip(`${dif > 0 ? '+' : ''}${md(dif)}`, dif > 0.05 ? 'mal' : 'ok', 'Consumido − estimado: positivo = se ha pasado') : html`<span class="peq muted">sin estimar</span>`}</td>
      <td class="n">${tieneEst && e > 0 ? html`${pct((c / e) * 100, 0)}${barra((c / e) * 100)}` : ''}</td>`;
  };
  const totEst = filas.reduce((s, f) => s + f.estMh, 0);
  const totCon = filas.reduce((s, f) => s + f.conMh, 0);
  return html`<table class="tabla-desglose">
    <thead><tr><th>Fase · perfil</th><th class="n">Estimado MD</th><th class="n">Estimado h</th><th class="n">Consumido MD</th><th class="n">Consumido h</th><th class="n">Restante MD</th><th class="n" title="Consumido − estimado">Diferencia MD</th><th class="n">% consumido</th></tr></thead>
    <tbody>${fases.map((fase) => {
      // Dentro de cada fase, primero los perfiles en los que más se ha consumido.
      const de = filas.filter((f) => f.fase_id === fase).sort((a, b) => b.conMh - a.conMh);
      const est = de.reduce((s, f) => s + f.estMh, 0);
      const con = de.reduce((s, f) => s + f.conMh, 0);
      return html`<tr class="desglose-fase"><td><strong>${nombre(fase)}</strong></td>${celdas(est, con, est > 0)}</tr>
        ${de.map((f) => html`<tr><td class="desglose-perfil">${nombre(fase)} · ${nombre(f.perfil_id)}</td>${celdas(f.estMh, f.conMh, f.estMh > 0)}</tr>`)}`;
    })}</tbody>
    <tfoot><tr><td>Total</td>${celdas(totEst, totCon, totEst > 0)}</tr></tfoot>
  </table>
  <p class="peq muted" style="margin:6px 0 0">Estimado: la estimación interna por fase y perfil de la versión vigente (pestaña Presupuesto). <a href="/proyectos/${proyectoId}?tab=horas">Ver las horas del proyecto</a></p>`;
}

// Fila de la tabla: un proyecto (todas sus líneas) o una de sus líneas, debajo.
                  
                     
              
             
                   
                   
  
// valor: con qué se ordenan las filas al pulsar la cabecera.
                                                                                                                                                 

// MD → horas con la H del proyecto (milihoras, para formatearlas con horas()). El consumido se suma
// exacto desde las horas de sus líneas.
const enHoras = (f           , md               ) => (md === null ? null : Math.round(md * f.r.proyecto.horas_por_md * 1000));
const everhourMh = (f           ) => f.ls.reduce((s, l) => s + l.seg.everhourMh, 0);

// Columnas de la cartera. Proyecto es fija; el resto, cada persona elige cuáles ver. Por defecto: los
// Managers ven Planned, Actual, Remaining, % done y desvío; el resto, Planned, consumido, % consumido y % done.
const COLUMNAS               = [
  {
    clave: 'proyecto', valor: (f) => f.r.proyecto.nombre, titulo: 'Proyecto', fija: true,
    celda: (f) => {
      if (f.esLinea) return html`<span class="peq">↳ ${f.ls[0].nombre}</span>`;
      const p = f.r.proyecto;
      return html`<a href="/proyectos/${p.id}">${p.nombre}</a><div class="muted peq">${[p.cliente, ...f.squads, f.r.lineas.length > 1 ? `${f.r.lineas.length} líneas` : ''].filter(Boolean).join(' · ')}</div>
        ${f.r.avisos.length ? html`<div class="peq" style="color:var(--aviso)" title="${f.r.avisos.join(' · ')}">⚠ ${f.r.avisos[0]}${f.r.avisos.length > 1 ? ` (+${f.r.avisos.length - 1})` : ''}</div>` : ''}`;
    },
  },
  { clave: 'estado', valor: (f) => textoEstado(f.r.proyecto.estado), titulo: 'Estado', celda: (f) => (f.esLinea ? '' : chip(textoEstado(f.r.proyecto.estado), f.r.proyecto.estado === 'en_curso' ? 'info' : 'neutro')) },
  { clave: 'responsable', valor: (f) => f.r.proyecto.responsable ?? null, titulo: 'Responsable', oculta: true, celda: (f) => (f.esLinea ? '' : html`<span class="peq">${f.r.proyecto.responsable ?? ''}</span>`) },
  { clave: 'resp_avance', valor: (f) => f.r.proyecto.responsable_avance ?? null, titulo: 'Resp. avance', th: 'Quien pone el % de avance cada semana', oculta: true, celda: (f) => (f.esLinea || !f.r.proyecto.avance_semanal ? '' : html`<span class="peq">${f.r.proyecto.responsable_avance ?? html`<span class="muted">Leads del squad</span>`}</span>`) },
  { clave: 'modalidad', valor: (f) => [...new Set(f.ls.map((l) => textoModalidad(l.modalidad)))].join(' + '), titulo: 'Modalidad', oculta: true, celda: (f) => [...new Set(f.ls.map((l) => textoModalidad(l.modalidad)))].join(' + ') },
  { clave: 'planned', valor: (f) => f.i.plannedMd, titulo: 'Planned MD', th: 'MD contratados (versión vigente del presupuesto)', n: true, celda: (f) => md(f.i.plannedMd) },
  { clave: 'planned_h', valor: (f) => enHoras(f, f.i.plannedMd), titulo: 'Planned h', th: 'MD contratados en horas (MD × H del proyecto)', n: true, oculta: true, celda: (f) => horas(enHoras(f, f.i.plannedMd)) },
  { clave: 'consumido', valor: (f) => f.i.everhourMd, titulo: 'Consumido MD', th: 'Consumido: horas imputadas y ajustes', n: true, ocultaSiGestion: true, celda: (f) => md(f.i.everhourMd) },
  { clave: 'consumido_h', valor: (f) => everhourMh(f), titulo: 'Consumido h', th: 'Horas consumidas: imputadas y ajustes', n: true, oculta: true, celda: (f) => horas(everhourMh(f)) },
  { clave: 'consumo_pct', valor: (f) => f.i.consumoPct, titulo: '% consumido', th: 'Consumido / Planned', n: true, ocultaSiGestion: true, celda: (f) => html`${pct(f.i.consumoPct, 0)}${barra(f.i.consumoPct)}` },
  { clave: 'actual', valor: (f) => f.i.actualMd, titulo: 'Actual MD', th: 'Consumido + desvío', n: true, gestion: true, celda: (f) => md(f.i.actualMd) },
  { clave: 'actual_h', valor: (f) => enHoras(f, f.i.actualMd), titulo: 'Actual h', th: 'Consumido + desvío, en horas', n: true, gestion: true, oculta: true, celda: (f) => horas(enHoras(f, f.i.actualMd)) },
  { clave: 'remaining', valor: (f) => f.i.remainingMd, titulo: 'Remaining MD', th: 'Planned − Actual', n: true, gestion: true, celda: (f) => (f.i.remainingMd !== null && f.i.remainingMd < -0.05 ? html`<span class="chip chip-mal" title="Actual por encima de Planned">${md(f.i.remainingMd)}</span>` : md(f.i.remainingMd)) },
  { clave: 'remaining_h', valor: (f) => enHoras(f, f.i.remainingMd), titulo: 'Remaining h', th: 'Planned − Actual, en horas', n: true, gestion: true, oculta: true, celda: (f) => horas(enHoras(f, f.i.remainingMd)) },
  { clave: 'avance', valor: (f) => f.i.avancePct, titulo: '% done', th: 'Avance real de los entregables', n: true, celda: (f) => (f.ls.some((l) => l.modalidad === 'entregable') ? pct(f.i.avancePct, 0) : '') },
  { clave: 'etc', valor: (f) => f.i.etcMd, titulo: 'ETC MD', th: 'Planned × (1 − % done validado)', n: true, gestion: true, oculta: true, celda: (f) => md(f.i.etcMd) },
  { clave: 'etc_h', valor: (f) => enHoras(f, f.i.etcMd), titulo: 'ETC h', th: 'ETC en horas', n: true, gestion: true, oculta: true, celda: (f) => horas(enHoras(f, f.i.etcMd)) },
  {
    clave: 'desvio', valor: (f) => f.i.desvioMd, titulo: 'Desvío MD', th: 'Desvío aprobado por el Manager (Actual = consumido + desvío)', n: true, gestion: true,
    celda: (f) => (f.i.desvioMd ? html`<span style="color:var(${f.i.desvioMd < 0 ? '--mal' : '--texto'})">${f.i.desvioMd > 0 ? '+' : ''}${md(f.i.desvioMd)}</span>` : ''),
  },
  { clave: 'desvio_h', valor: (f) => enHoras(f, f.i.desvioMd), titulo: 'Desvío h', th: 'Desvío aprobado, en horas', n: true, gestion: true, oculta: true, celda: (f) => (f.i.desvioMd ? horas(enHoras(f, f.i.desvioMd)) : '') },
];
registrarTabla('proyectos', '/proyectos', COLUMNAS);

ruta('/proyectos', (ctx) => {
  const u = ctx.user ;
  exigirVerProyectos(u);
  const f = leerFiltros(ctx.query);
  const datos = datosCartera(ctx, f);
  const todos = datosCartera(ctx, { ...f, q: '', modalidad: '', estado: '', cliente: '', responsable: '', squad: '', desde: '', hasta: '' });
  const squadsProy = squadsDeProyectos();
  const squads = all                                ('SELECT id, nombre FROM squads WHERE activo = 1 AND es_cross = 0 ORDER BY nombre');
  const valores = (fn                                ) => [...new Set(todos.map((d) => fn(d.r)).filter(Boolean))].sort();
  const responsables = new Map(todos.filter((d) => d.r.proyecto.responsable_id).map((d) => [String(d.r.proyecto.responsable_id), d.r.proyecto.responsable ]));

  const columnas = columnasVisibles(u, 'proyectos', COLUMNAS);
  // Orden de las filas: el de por defecto, por una columna (pulsando su cabecera) o manual.
  const orden = ordenFilas(u, 'proyectos', columnasPermitidas(u, COLUMNAS).map((c) => c.clave), ctx.query);
  let grupos = datos.map(({ r }) => {
    const squads = (squadsProy.get(r.proyecto.id) ?? []).map((s) => s.nombre);
    return { r, squads, f: { r, ls: r.lineas, i: totalizar(r.lineas), esLinea: false, squads }              };
  });
  if (orden.modo === 'columna') {
    const col = COLUMNAS.find((c) => c.clave === orden.clave) ;
    grupos.sort((a, b) => comparar(col.valor(a.f), col.valor(b.f), orden.dir));
  } else if (orden.modo === 'manual') grupos = aplicarOrdenManual(u.id, 'proyectos', grupos, (g) => g.r.proyecto.id);
  const manual = orden.modo === 'manual';
  const claseCelda = (c            ) => (c.n ? 'n' : '');
  // lineaDe: las líneas de un proyecto con varias van plegadas debajo de él (se despliegan con ▸).
  const fila = (f           , clase        , grupo        , controles               = '', lineaDe         ) =>
    html`<tr class="${clase}" data-grupo="${grupo}" ${controles ? raw('draggable="true"') : ''} ${lineaDe ? raw(`data-linea-de="${lineaDe}" hidden`) : ''}>${columnas.map((c, k) => html`<td class="${claseCelda(c)}">${k === 0 ? html`<div class="celda-proyecto"><span class="celda-controles">${controles}</span><div class="celda-texto">${c.celda(f)}</div></div>` : c.celda(f)}</td>`)}</tr>`;
  // Con ▸ se despliegan las líneas del proyecto (si tiene varias) y su desglose por fase y perfil.
  const desglose = desglosePorProyecto(grupos.flatMap((g) => g.r.lineas));
  const nom = nombres();
  const filas = grupos.map(({ r, squads, f }, k) => {
    const varias = r.lineas.length > 1;
    const id = r.proyecto.id;
    const mover = manual
      ? html`<span class="mover-fila"><span class="asa" title="Arrastra para mover">⠿</span>${k > 0 ? html`<button class="enlace" form="orden-filas" name="mover" value="${id}:arriba" aria-label="Subir ${r.proyecto.nombre}">↑</button>` : ''}${k < grupos.length - 1 ? html`<button class="enlace" form="orden-filas" name="mover" value="${id}:abajo" aria-label="Bajar ${r.proyecto.nombre}">↓</button>` : ''}</span>`
      : '';
    const filasDesglose = desglose.get(id) ?? [];
    const plegable = varias || filasDesglose.length > 0;
    const titulo = varias ? `Ver sus ${r.lineas.length} líneas${filasDesglose.length ? ' y el desglose por fase y perfil' : ''}` : 'Ver el desglose por fase y perfil';
    const boton = plegable
      ? html`<button type="button" class="enlace desplegar" data-desplegar="${id}" aria-expanded="false" title="${titulo}" aria-label="${titulo}">▸</button>`
      : html`<span class="desplegar-hueco"></span>`;
    return html`${fila(f, varias ? 'grupo' : '', id, html`${mover}${boton}`)}
      ${varias ? r.lineas.map((l) => fila({ r, ls: [l], i: totalizar([l]), esLinea: true, squads }, 'linea', id, '', id)) : ''}
      ${plegable ? html`<tr class="desglose" data-desglose="${id}" data-grupo="${id}" hidden><td colspan="${columnas.length}">${tablaDesglose(filasDesglose, r.proyecto.horas_por_md, nom, id)}</td></tr>` : ''}`;
  });
  const enlaceOrden = (modo        ) => {
    const q = new URLSearchParams(ctx.url.search);
    for (const x of ['ok', 'error', 'aviso', 'dir']) q.delete(x);
    q.set('orden', modo);
    return `?${q}`;
  };
  const volverSinOrden = (() => {
    const q = new URLSearchParams(ctx.url.search);
    for (const x of ['ok', 'error', 'aviso', 'orden', 'dir']) q.delete(x);
    return ctx.url.pathname + (q.size ? `?${q}` : '');
  })();

  // Totales de la cartera (sin el trabajo transversal).
  const todasLineas = datos.flatMap((d) => d.r.lineas).filter((l) => !l.proyecto.transversal);
  const total = totalizar(todasLineas);
  const gestion = puede(u, 'gestion');
  const masFiltros = !!(f.modalidad || f.cliente || f.responsable || f.desde || f.hasta);

  const params = ctx.url.search;
  const kpi = (etq        , val              , nota               = '') => html`<div class="kpi"><div class="kpi-etq">${etq}</div><div class="kpi-val">${val}</div>${nota ? html`<div class="kpi-nota">${nota}</div>` : ''}</div>`;
  const cuerpo = html`
    <div class="entre">
      <div><h1>Proyectos</h1>
        <p class="sub">${datos.length} proyectos.</p></div>
      <div class="acciones">
        ${puede(u, 'gestion') ? html`<a class="boton" href="/proyectos/nuevo">Nuevo proyecto</a>` : ''}
        ${selectorColumnas(ctx, 'proyectos', COLUMNAS, columnas)}
        <a class="boton sec" href="/proyectos.csv${params}">Exportar CSV</a>
      </div>
    </div>

    <form class="filtros auto" method="get">
      <div class="texto"><label>Buscar</label><input type="search" name="q" value="${f.q}" placeholder="Nombre, código o cliente…"></div>
      <div><label>Estado</label><select name="estado">${opciones([{ valor: 'activos', texto: 'Activos' }, ...ESTADOS], f.estado, 'Todos')}</select></div>
      <div><label>Squad</label><select name="squad">${opciones(squads.map((s) => ({ valor: String(s.id), texto: s.nombre })), f.squad, 'Todos')}</select></div>
      <div><button class="boton sec">Filtrar</button></div>
      <details class="mas-filtros" ${masFiltros ? raw('open') : ''}><summary class="peq">Más filtros${masFiltros ? ' (activos)' : ''}</summary>
        <div class="filtros">
          <div><label>Modalidad</label><select name="modalidad">${opciones([{ valor: 'bolsa', texto: 'Bolsa de MD' }, { valor: 'entregable', texto: 'Entregable' }], f.modalidad, 'Todas')}</select></div>
          <div><label>Cliente</label><select name="cliente">${opciones(valores((r) => r.proyecto.cliente).map((v) => ({ valor: v, texto: v })), f.cliente, 'Todos')}</select></div>
          <div><label>Responsable</label><select name="responsable">${opciones([...responsables].map(([v, t]) => ({ valor: v, texto: t })), f.responsable, 'Todos')}</select></div>
          <div><label>Activos desde</label><input type="date" name="desde" value="${f.desde}"></div>
          <div><label>Activos hasta</label><input type="date" name="hasta" value="${f.hasta}"></div>
        </div></details>
    </form>

    <div class="kpis">
      ${kpi('Planned', `${md(total.plannedMd)} MD`, total.lineasSinPlanned ? `${total.lineasSinPlanned} líneas sin MD contratados` : '')}
      ${gestion
        ? html`${kpi('Actual', `${md(total.actualMd)} MD`, `Consumido ${md(total.everhourMd)} + desvío ${md(total.desvioMd)}`)}
            ${kpi('Remaining', `${md(total.remainingMd)} MD`, 'Planned − Actual')}`
        : html`${kpi('Consumido', `${md(total.everhourMd)} MD`, 'Horas imputadas y ajustes')}${kpi('% consumido', pct(total.consumoPct, 0), 'Consumido / Planned')}`}
    </div>

    <div class="orden-filas fila peq">
      <span class="muted">Orden:</span>
      <a href="${enlaceOrden('defecto')}" class="${orden.modo === 'defecto' ? 'activo' : ''}">Por nombre</a>
      <a href="${enlaceOrden('manual')}" class="${manual ? 'activo' : ''}" title="Mueve los proyectos arrastrándolos o con ↑ ↓">Manual</a>
      ${orden.modo === 'columna' ? html`<span class="activo">Por ${COLUMNAS.find((c) => c.clave === orden.clave) .titulo.toLowerCase()} ${orden.dir === 'asc' ? '▲' : '▼'}</span>` : ''}
      <span class="muted">· Pulsa una cabecera para ordenar por esa columna${manual ? '; arrastra las filas (o usa ↑ ↓) para moverlas' : ''}.</span>
    </div>
    ${manual
      ? html`<form method="post" action="/preferencias/filas" id="orden-filas"><input type="hidden" name="tabla" value="proyectos"><input type="hidden" name="volver" value="${volverSinOrden}">
          ${grupos.map((g) => html`<input type="hidden" name="id" value="${g.r.proyecto.id}">`)}</form>`
      : ''}
    <div class="fila peq" style="justify-content:flex-end;margin:-4px 0 6px"><button type="button" class="enlace" data-desplegar-todo>▸ Desplegar todos</button><button type="button" class="enlace" data-plegar-todo>▾ Plegar todos</button></div>
    <div class="tabla-envoltura">
      <table class="${manual ? 'filas-movibles' : ''}">
        <thead><tr>${columnas.map((c) => cabeceraOrdenable(ctx, c, orden, c.n ? 'n' : ''))}</tr></thead>
        <tbody>${filas.length ? filas : html`<tr><td colspan="${columnas.length}" class="muted">Ningún proyecto con estos filtros.</td></tr>`}</tbody>
      </table>
    </div>
  `;
  return htmlResp(pagina(ctx, 'Proyectos', cuerpo, { activo: 'proyectos', ancho: true }));
});

ruta('/proyectos.csv', (ctx) => {
  exigirVerProyectos(ctx.user);
  const f = leerFiltros(ctx.query);
  const datos = datosCartera(ctx, f);
  const cab          = [
    'Código', 'Proyecto', 'Línea', 'Cliente', 'Estado', 'Responsable', 'Modalidad',
    'H por MD', 'Planned MD', 'Versión vigente', 'Horas imputadas', 'Ajustes horas', 'Consumido MD', '% consumido', '% done', 'Fecha avance',
  ];
  // El seguimiento para el cliente (desvío, Actual, ETC, Remaining) solo lo ve el Manager.
  const seguimiento = puede(ctx.user, 'gestion');
  if (seguimiento) cab.push('Desvío MD', 'Actual MD', 'ETC MD', 'Remaining MD');
  const filas            = [cab];
  for (const { r } of datos) {
    r.lineas.forEach((l) => {
      const p = l.proyecto;
      const fila          = [
        p.codigo, p.nombre, l.nombre, p.cliente, textoEstado(p.estado), p.responsable, textoModalidad(l.modalidad),
        p.horas_por_md, l.seg.plannedMd, l.vigente?.numero, l.imputadoMh / 1000, l.ajustesMh / 1000, l.seg.everhourMd, l.seg.consumoPct, l.seg.avancePct, l.avance?.fecha,
        ...(seguimiento ? [l.desvio.desvioMd, l.desvio.actualMd, l.desvio.etcMd, l.desvio.remainingMd] : []),
      ];
      filas.push(fila);
    });
  }
  const meta                    = [
    ['Tempo · cartera de proyectos', ''],
    ['Fecha', hoyMadrid()],
    ['Unidad', 'MD (horas / H por MD del proyecto)'],
    ['Planned', 'MD contratados, versión vigente'],
    ['Filtros', Object.entries(f).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(', ') || 'ninguno'],
  ];
  return descarga(`cartera-${hoyMadrid()}.csv`, 'text/csv; charset=utf-8', aCsv(filas, meta));
});

function proyectosParaSelect(ctx     ) {
  const v = proyectosVisibles(ctx.user );
  return all                                                ('SELECT id, codigo, nombre FROM proyectos ORDER BY transversal, nombre').filter(
    (p) => v === 'todos' || v.has(p.id),
  );
}

  Object.defineProperty(__exports, "datosCartera", { enumerable: true, get: () => datosCartera });
  Object.defineProperty(__exports, "proyectosParaSelect", { enumerable: true, get: () => proyectosParaSelect });
};
fabricas["paginas/sesion.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const get = (await __cargar("db.js"))["get"];
  const ruta = (await __cargar("http.js"))["get"];
  const post = (await __cargar("http.js"))["post"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const redirigir = (await __cargar("http.js"))["redirigir"];
  const conAviso = (await __cargar("http.js"))["conAviso"];
  const destinoInterno = (await __cargar("http.js"))["destinoInterno"];
  const noEncontrado = (await __cargar("http.js"))["noEncontrado"];
  const crearSesion = (await __cargar("auth.js"))["crearSesion"];
  const cerrarSesion = (await __cargar("auth.js"))["cerrarSesion"];
  const NOMBRE_ROL = (await __cargar("auth.js"))["NOMBRE_ROL"];
  const html = (await __cargar("html.js"))["html"];
  const opciones = (await __cargar("html.js"))["opciones"];
  const raw = (await __cargar("html.js"))["raw"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const cambiarClave = (await __cargar("servicios/acceso.js"))["cambiarClave"];
  const comprobarLogin = (await __cargar("servicios/acceso.js"))["comprobarLogin"];
  const enlaceValido = (await __cargar("servicios/acceso.js"))["enlaceValido"];
  const ipDePeticion = (await __cargar("servicios/acceso.js"))["ipDePeticion"];
  const LONGITUD_MINIMA = (await __cargar("servicios/acceso.js"))["LONGITUD_MINIMA"];
  const modoDemo = (await __cargar("servicios/acceso.js"))["modoDemo"];
  const solicitarClave = (await __cargar("servicios/acceso.js"))["solicitarClave"];
  const usarEnlace = (await __cargar("servicios/acceso.js"))["usarEnlace"];
// Entrada: usuario (nombre.apellido) y contraseña. Con TEMPO_DEMO=1, además «Entrar en modo demo»
// (elegir la persona sin contraseña). «¿Has olvidado tu contraseña?» avisa a los Admins, que generan
// un enlace de un solo uso para crearla de nuevo (no se envían correos desde la aplicación).








                                                                                                                                     

const destinoSeguro = (v                           ) => destinoInterno(v);
// Con HTTPS (la versión publicada, detrás de su proxy) la cookie solo viaja cifrada.
const seguro = (ctx     ) => (ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
const cookieSesion = (ctx     , token        ) => `sesion=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${seguro(ctx)}`;

// Tarjeta centrada para las pantallas de entrada y contraseña.
function tarjetaAcceso(ctx     , titulo        , cuerpo     )      {
  return pagina(ctx, titulo, html`<div class="acceso"><div class="tarjeta acceso-tarjeta">${cuerpo}</div></div>`);
}

const campoClave = (nombre        , etiqueta        , autocompletar        ) =>
  html`<div><label for="${nombre}">${etiqueta}</label><input type="password" id="${nombre}" name="${nombre}" required autocomplete="${autocompletar}" ${nombre === 'clave' ? '' : raw(`minlength="${LONGITUD_MINIMA}"`)}></div>`;

function paginaLogin(ctx     ) {
  const volver = destinoSeguro(ctx.query.get('volver'));
  const usuario = ctx.query.get('usuario') ?? '';
  return htmlResp(
    tarjetaAcceso(
      ctx,
      'Entrar',
      html`<h1>Entrar</h1>
          <p class="sub">Registro de horas</p>
          <form method="post" action="/login" class="campos-apilados">
            <input type="hidden" name="volver" value="${volver}">
            <div><label for="usuario">Usuario</label><input type="text" id="usuario" name="usuario" required autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="nombre.apellido" value="${usuario}" ${usuario ? '' : raw('autofocus')}></div>
            <div><label for="clave">Contraseña</label><input type="password" id="clave" name="clave" required autocomplete="current-password" ${usuario ? raw('autofocus') : ''}></div>
            <button class="boton">Entrar</button>
          </form>
          <p class="peq"><a href="/clave/olvidada${usuario ? `?usuario=${encodeURIComponent(usuario)}` : ''}">¿Has olvidado tu contraseña?</a></p>
          ${modoDemo() ? html`<p class="acceso-demo peq"><a href="/login/demo?volver=${encodeURIComponent(volver)}">Entrar en modo demo</a> <span class="muted">· eligiendo la persona, sin contraseña</span></p>` : ''}`,
    ),
  );
}

ruta('/login', (ctx) => paginaLogin(ctx), true);

// Modo demo: se elige con qué persona entrar para ver la aplicación con su tipo de usuario.
ruta(
  '/login/demo',
  (ctx) => {
    if (!modoDemo()) throw noEncontrado('El modo demo está desactivado');
    const personas = all      (
      `SELECT p.id, p.nombre, p.rol, p.admin,
         (SELECT COUNT(*) FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id WHERE ps.persona_id = p.id AND s.es_cross = 1 AND ps.hasta IS NULL) AS cross,
         (SELECT o.nombre FROM persona_oficinas po JOIN oficinas o ON o.id = po.oficina_id
          WHERE po.persona_id = p.id ORDER BY po.desde DESC LIMIT 1) AS oficina
       FROM personas p ORDER BY p.nombre`,
    );
    const volver = destinoSeguro(ctx.query.get('volver'));
    const boton = (p      ) => html`
      <button class="usuario-btn" name="persona_id" value="${p.id}">
        <span class="nombre">${p.nombre}</span>
        <span class="detalle">${NOMBRE_ROL[p.rol]}${p.cross && p.rol === 'lead' ? ' cross' : ''}${p.admin && p.rol === 'manager' ? ' · Admin' : ''} · ${p.oficina ?? ''}</span>
      </button>`;
    const grupo = (titulo        , ps        ) =>
      ps.length ? html`<h3>${titulo}</h3><div class="grupo-usuarios">${ps.map(boton)}</div>` : '';
    const normales = personas.filter((p) => p.rol === 'normal');
    return htmlResp(
      pagina(
        ctx,
        'Modo demo',
        html`<div class="login">
          <p class="peq"><a href="/login">← Entrar con usuario y contraseña</a></p>
          <h1>Modo demo</h1>
          <p class="sub">Datos ficticios para probar Tempo: horas, vacaciones, ausencias, proyectos y avance.</p>
          <p class="sub">Sin contraseña: elige con qué persona quieres entrar para ver la aplicación con su tipo de usuario.</p>
          <form method="post" action="/login">
            <input type="hidden" name="volver" value="${volver}">
            ${grupo('Manager', personas.filter((p) => p.rol === 'manager'))}
            ${grupo('Lead', personas.filter((p) => p.rol === 'lead'))}
            ${grupo('Equipo (algunos)', normales.slice(0, 8))}
          </form>
          <form method="post" action="/login" class="tarjeta">
            <input type="hidden" name="volver" value="${volver}">
            <label for="persona">Cualquier otra persona</label>
            <div class="fila">
              <div style="flex:1"><select id="persona" name="persona_id">${opciones(
                personas.map((p) => ({ valor: p.id, texto: `${p.nombre} · ${NOMBRE_ROL[p.rol]}` })),
                null,
              )}</select></div>
              <button class="boton">Entrar</button>
            </div>
          </form>
        </div>`,
      ),
    );
  },
  true,
);

// Entrar: con usuario y contraseña o, en modo demo, con la persona elegida.
post(
  '/login',
  (ctx) => {
    const volver = destinoSeguro(ctx.form.get('volver'));
    let personaId        ;
    if (ctx.form.has('usuario')) {
      const usuario = (ctx.form.get('usuario') ?? '').trim().toLowerCase();
      const r = comprobarLogin(usuario, ctx.form.get('clave') ?? '', ipDePeticion(ctx.req));
      if (!r.ok) return redirigir(conAviso(`/login?usuario=${encodeURIComponent(usuario)}&volver=${encodeURIComponent(volver)}`, 'error', r.motivo));
      personaId = r.personaId;
    } else {
      if (!modoDemo()) return redirigir(conAviso('/login', 'error', 'Entra con tu usuario y contraseña'));
      personaId = Number(ctx.form.get('persona_id'));
      if (!get("SELECT id FROM personas WHERE id = ? AND (baja IS NULL OR baja >= date('now'))", personaId)) return redirigir('/login/demo');
    }
    return redirigir(volver, { 'set-cookie': cookieSesion(ctx, crearSesion(personaId)) });
  },
  true,
);

post(
  '/logout',
  (ctx) => {
    cerrarSesion(ctx.cookies.sesion);
    return redirigir('/login', { 'set-cookie': `sesion=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${seguro(ctx)}` });
  },
  true,
);

// ── «¿Has olvidado tu contraseña?» ─────────────────────────────────────────

ruta(
  '/clave/olvidada',
  (ctx) =>
    htmlResp(
      tarjetaAcceso(
        ctx,
        'Contraseña olvidada',
        html`<h1>¿Has olvidado tu contraseña?</h1>
          <p class="sub">Escribe tu usuario. Un Admin recibirá el aviso y te pasará un enlace para crear una nueva.</p>
          <form method="post" action="/clave/olvidada" class="campos-apilados">
            <div><label for="usuario">Usuario</label><input type="text" id="usuario" name="usuario" required autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="nombre.apellido" value="${ctx.query.get('usuario') ?? ''}" autofocus></div>
            <button class="boton">Pedir un enlace</button>
          </form>
          <p class="peq"><a href="/login">← Volver a entrar</a></p>`,
      ),
    ),
  true,
);

post(
  '/clave/olvidada',
  (ctx) => {
    solicitarClave(ctx.form.get('usuario') ?? '');
    // Siempre la misma respuesta, exista o no el usuario.
    return redirigir(conAviso('/login', 'ok', 'Si el usuario existe, un Admin ya tiene el aviso y te pasará un enlace para crear una contraseña nueva.'));
  },
  true,
);

// ── Crear o cambiar la contraseña con un enlace de un solo uso ─────────────

function formularioEnlace(ctx     , token        , error = '')      {
  const e = enlaceValido(token);
  if (!e) {
    return tarjetaAcceso(
      ctx,
      'Enlace no válido',
      html`<h1>Enlace no válido</h1><p>El enlace ya se ha usado, ha caducado o no es correcto. Pide otro a un Admin.</p><p class="peq"><a href="/login">← Volver a entrar</a></p>`,
    );
  }
  return tarjetaAcceso(
    ctx,
    'Crear contraseña',
    html`<h1>Crea tu contraseña</h1>
      <p class="sub">${e.nombre} · usuario <strong>${e.usuario}</strong></p>
      ${error ? html`<div class="aviso aviso-error" role="alert">${error}</div>` : ''}
      <form method="post" action="/clave/${token}" class="campos-apilados">
        <input type="text" name="usuario" value="${e.usuario}" autocomplete="username" hidden>
        ${campoClave('nueva', `Contraseña nueva (mínimo ${LONGITUD_MINIMA} caracteres)`, 'new-password')}
        ${campoClave('repetida', 'Repite la contraseña', 'new-password')}
        <button class="boton">Guardar contraseña</button>
      </form>
      <p class="peq muted">El enlace sirve una sola vez. Al guardar se cierran las sesiones abiertas con tu usuario.</p>`,
  );
}

ruta('/clave/:token', (ctx) => htmlResp(formularioEnlace(ctx, ctx.params.token)), true);

post(
  '/clave/:token',
  (ctx) => {
    const r = usarEnlace(ctx.params.token, ctx.form.get('nueva') ?? '', ctx.form.get('repetida') ?? '');
    if (!r.ok) return htmlResp(formularioEnlace(ctx, ctx.params.token, r.motivo), 400);
    return redirigir(conAviso(`/login?usuario=${encodeURIComponent(r.usuario)}`, 'ok', 'Contraseña guardada: ya puedes entrar'));
  },
  true,
);

// ── Cambiar la propia contraseña ───────────────────────────────────────────

ruta('/mi-clave', (ctx) => {
  const tiene = !!get                               ('SELECT clave_hash FROM personas WHERE id = ?', ctx.user .id)?.clave_hash;
  return htmlResp(
    pagina(
      ctx,
      'Mi contraseña',
      html`<h1>Mi contraseña</h1>
        <form method="post" action="/mi-clave" class="tarjeta campos-apilados" style="max-width:420px">
          <input type="text" name="usuario" value="${ctx.user .usuario}" autocomplete="username" hidden>
          ${tiene ? campoClave('actual', 'Contraseña actual', 'current-password') : html`<p class="muted peq">Aún no tienes contraseña: crea una para poder entrar con tu usuario.</p>`}
          ${campoClave('nueva', `Contraseña nueva (mínimo ${LONGITUD_MINIMA} caracteres)`, 'new-password')}
          ${campoClave('repetida', 'Repite la contraseña', 'new-password')}
          <button class="boton">Guardar</button>
        </form>`,
    ),
  );
});

post('/mi-clave', (ctx) => {
  const error = cambiarClave(ctx.user .id, ctx.form.get('actual') ?? '', ctx.form.get('nueva') ?? '', ctx.form.get('repetida') ?? '', ctx.cookies.sesion ?? '');
  return redirigir(conAviso('/mi-clave', error ? 'error' : 'ok', error ?? 'Contraseña guardada'));
});

// La dirección de Tempo tiene que responder con una página: sin sesión, la de entrar.
ruta('/', (ctx) => (ctx.user ? redirigir('/mis-horas') : paginaLogin(ctx)), true);

// Preferencia de tema visual (claro, oscuro o el del sistema), guardada en una cookie.
ruta(
  '/tema',
  (ctx) => {
    const valor = ctx.query.get('valor');
    const tema = valor === 'claro' || valor === 'oscuro' ? valor : 'sistema';
    const volver = ctx.query.get('volver') ?? '/';
    return redirigir(destinoSeguro(volver), {
      'set-cookie': `tema=${tema}; SameSite=Lax; Path=/; Max-Age=31536000`,
    });
  },
  true,
);


};
fabricas["paginas/squads.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const auditar = (await __cargar("db.js"))["auditar"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
  const ruta = (await __cargar("http.js"))["get"];
  const post = (await __cargar("http.js"))["post"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const redirigir = (await __cargar("http.js"))["redirigir"];
  const conAviso = (await __cargar("http.js"))["conAviso"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const noEncontrado = (await __cargar("http.js"))["noEncontrado"];
  const prohibido = (await __cargar("http.js"))["prohibido"];
  const esManager = (await __cargar("auth.js"))["esManager"];
  const exigir = (await __cargar("auth.js"))["exigir"];
  const puede = (await __cargar("auth.js"))["puede"];
  const squadsDe = (await __cargar("auth.js"))["squadsDe"];
  const html = (await __cargar("html.js"))["html"];
  const md = (await __cargar("html.js"))["md"];
  const pct = (await __cargar("html.js"))["pct"];
  const horas = (await __cargar("html.js"))["horas"];
  const chip = (await __cargar("html.js"))["chip"];
  const fecha = (await __cargar("html.js"))["fecha"];
  const opciones = (await __cargar("html.js"))["opciones"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
  const barra = (await __cargar("vistas/layout.js"))["barra"];
  const esFechaValida = (await __cargar("domain/fechas.js"))["esFechaValida"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const sumarDias = (await __cargar("domain/fechas.js"))["sumarDias"];
  const formatFecha = (await __cargar("domain/fechas.js"))["formatFecha"];
  const mdDesdeMh = (await __cargar("domain/horas.js"))["mdDesdeMh"];
  const cargarLineas = (await __cargar("servicios/proyectos.js"))["cargarLineas"];
  const resumirProyectos = (await __cargar("servicios/proyectos.js"))["resumirProyectos"];
  const textoEstado = (await __cargar("servicios/proyectos.js"))["textoEstado"];
  const textoModalidad = (await __cargar("servicios/proyectos.js"))["textoModalidad"];
// Squads: equipos de trabajo con sus proyectos. Qué consume cada squad, en qué proyectos
// imputan sus miembros y gestión de miembros y proyectos vinculados.










                                                                                                                              

function squadsDeProyectos()                                                {
  const m = new Map                                          ();
  for (const r of all                                                     (
    'SELECT pq.proyecto_id, s.id, s.nombre FROM proyecto_squads pq JOIN squads s ON s.id = pq.squad_id WHERE s.activo = 1 ORDER BY s.nombre',
  )) m.set(r.proyecto_id, [...(m.get(r.proyecto_id) ?? []), { id: r.id, nombre: r.nombre }]);
  return m;
}

// Los squads solo los consultan (y gestionan) los Managers.
const SOLO_MANAGERS = 'Los squads solo los consultan los Managers';

function squadVisible(ctx     )        {
  const u = ctx.user ;
  const s = get       ('SELECT * FROM squads WHERE id = ?', Number(ctx.params.id));
  if (!s) throw noEncontrado('Squad no encontrado');
  if (!esManager(u)) throw prohibido(SOLO_MANAGERS);
  return s;
}

// Lista de casillas con buscador (el buscador filtra con JavaScript; sin él se ve la lista entera).
function listaCheck(nombre        , buscar        , items                                                  )      {
  return html`<input type="search" class="filtro-lista" placeholder="${buscar}" aria-label="${buscar}">
    <div class="lista-check">${items.map((i) => html`<label><input type="checkbox" name="${nombre}" value="${i.valor}"> <span>${i.texto}${i.detalle ? html` <span class="muted peq">${i.detalle}</span>` : ''}</span></label>`)}</div>`;
}

const PERIODOS = [
  { valor: 'mes', texto: 'Este mes' },
  { valor: 'mes_anterior', texto: 'Mes anterior' },
  { valor: '3_meses', texto: 'Últimos 3 meses' },
  { valor: 'anio', texto: 'Este año' },
];

function rango(periodo        , hoy        )                   {
  const inicioMes = `${hoy.slice(0, 7)}-01`;
  if (periodo === 'mes_anterior') return [`${sumarDias(inicioMes, -1).slice(0, 7)}-01`, sumarDias(inicioMes, -1)];
  if (periodo === '3_meses') return [sumarDias(hoy, -90), hoy];
  if (periodo === 'anio') return [`${hoy.slice(0, 4)}-01-01`, hoy];
  return [inicioMes, hoy];
}

ruta('/squads', (ctx) => {
  const u = ctx.user ;
  if (!esManager(u)) throw prohibido(SOLO_MANAGERS);
  const hoy = hoyMadrid();
  const [desde, hasta] = rango('mes', hoy);
  const mios = new Set(squadsDe(u.id).map((s) => s.id));
  const squads = all                                                                                            (
    `SELECT s.*, (SELECT nombre FROM personas WHERE id = s.manager_id) AS manager,
       (SELECT COUNT(DISTINCT ps.persona_id) FROM persona_squads ps WHERE ps.squad_id = s.id AND ps.desde <= ?1 AND (ps.hasta IS NULL OR ps.hasta >= ?1)) AS miembros,
       (SELECT COUNT(*) FROM proyecto_squads pq WHERE pq.squad_id = s.id) AS proyectos,
       (SELECT SUM(i.mh) FROM imputaciones i JOIN persona_squads ps ON ps.persona_id = i.persona_id AND ps.squad_id = s.id
          AND i.fecha >= ps.desde AND (ps.hasta IS NULL OR i.fecha <= ps.hasta) WHERE i.fecha BETWEEN ?2 AND ?3) AS mh
     FROM squads s ORDER BY s.activo DESC, s.es_cross, s.nombre`,
    hoy,
    desde,
    hasta,
  );
  const cuerpo = html`
    <h1>Squads</h1>
    <p class="sub">Equipos de trabajo y sus proyectos. Horas del mes en curso imputadas por los miembros de cada squad.</p>
    <div class="rejilla">${squads.map(
      (s) => html`<a class="tarjeta" href="/squads/${s.id}" style="color:inherit;text-decoration:none">
        <h3>${s.nombre} ${s.es_cross ? chip('Cross', 'info') : ''} ${mios.has(s.id) ? chip('Mi squad', 'ok') : ''} ${s.activo ? '' : chip('Inactivo', 'neutro')}</h3>
        <p class="muted peq">${s.descripcion}${s.manager ? html`<br>Manager: ${s.manager}` : ''}</p>
        <div class="kpis" style="margin:8px 0 0">
          <div class="kpi"><div class="kpi-etq">Miembros</div><div class="kpi-val">${s.miembros}</div></div>
          <div class="kpi"><div class="kpi-etq">Proyectos</div><div class="kpi-val">${s.es_cross ? 'Todos' : s.proyectos}</div></div>
          <div class="kpi"><div class="kpi-etq">Horas este mes</div><div class="kpi-val">${horas(s.mh ?? 0)}</div></div>
        </div></a>`,
    )}</div>
    ${squads.length ? '' : html`<p class="muted">No perteneces a ningún squad.</p>`}
    ${puede(u, 'gestion')
      ? html`<form method="post" action="/squads" class="tarjeta campos">
          <div><label>Nuevo squad</label><input type="text" name="nombre" required></div>
          <div class="campo-ancho"><label>Descripción</label><input type="text" name="descripcion"></div>
          <div><label>Tipo</label><select name="es_cross">${opciones([{ valor: 0, texto: 'Squad de proyectos' }, { valor: 1, texto: 'Cross: ve todos los proyectos' }], 0)}</select></div>
          <div style="align-self:end"><button class="boton sec">Crear squad</button></div>
        </form>`
      : ''}`;
  return htmlResp(pagina(ctx, 'Squads', cuerpo, { activo: 'squads' }));
});

post('/squads', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const nombre = (ctx.form.get('nombre') ?? '').trim();
  if (!nombre || get('SELECT id FROM squads WHERE nombre = ?', nombre)) throw peticionInvalida('Nombre vacío o repetido');
  const esCross = ctx.form.get('es_cross') === '1' ? 1 : 0;
  const id = tx(() => {
    const id = run('INSERT INTO squads (nombre, descripcion, es_cross) VALUES (?, ?, ?)', nombre, (ctx.form.get('descripcion') ?? '').trim(), esCross);
    auditar({ autorId: u.id, entidad: 'squad', entidadId: id, accion: 'crear', despues: { nombre, esCross } });
    return id;
  });
  return redirigir(conAviso(`/squads/${id}`, 'ok', 'Squad creado: añade sus miembros y proyectos'));
});

ruta('/squads/:id', (ctx) => {
  const u = ctx.user ;
  const s = squadVisible(ctx);
  const hoy = hoyMadrid();
  const periodo = PERIODOS.some((p) => p.valor === ctx.query.get('periodo')) ? ctx.query.get('periodo')  : 'mes';
  const [desde, hasta] = rango(periodo, hoy);
  const gestion = puede(u, 'gestion'); // vincular y desvincular proyectos
  const admin = puede(u, 'gestion');

  const miembros = all                                                                                                                                     (
    `SELECT ps.id, p.id AS persona_id, p.nombre, c.nombre AS perfil, p.rol, ps.desde, ps.hasta FROM persona_squads ps
     JOIN personas p ON p.id = ps.persona_id LEFT JOIN catalogo c ON c.id = p.perfil_id
     WHERE ps.squad_id = ? ORDER BY (ps.hasta IS NOT NULL AND ps.hasta < ?), p.nombre`,
    s.id,
    hoy,
  );
  const vigentes = miembros.filter((m) => !m.hasta || m.hasta >= hoy);
  const proyectosSquad = all                         ('SELECT proyecto_id FROM proyecto_squads WHERE squad_id = ?', s.id).map((r) => r.proyecto_id);
  const enSquad = new Set(proyectosSquad);

  // Horas del periodo imputadas por quien era miembro del squad en la fecha de cada registro.
  const regs = all                                                                                                                                          (
    `SELECT i.persona_id, i.fecha, p.id AS proyecto_id, p.codigo, p.nombre AS proyecto, p.transversal, p.horas_por_md AS H, i.mh
     FROM imputaciones i JOIN persona_squads ps ON ps.persona_id = i.persona_id AND ps.squad_id = ?
       AND i.fecha >= ps.desde AND (ps.hasta IS NULL OR i.fecha <= ps.hasta)
     JOIN lineas l ON l.id = i.linea_id JOIN proyectos p ON p.id = l.proyecto_id
     WHERE i.fecha BETWEEN ? AND ?`,
    s.id,
    desde,
    hasta,
  );
                                                                                                                                           
  const destinos = new Map                 ();
  const porPersona = new Map                ();
  let total = 0;
  let totalMd = 0;
  for (const r of regs) {
    let d = destinos.get(r.proyecto_id);
    if (!d) destinos.set(r.proyecto_id, (d = { codigo: r.codigo, proyecto: r.proyecto, proyecto_id: r.proyecto_id, tipo: r.transversal ? 'transversal' : enSquad.has(r.proyecto_id) || s.es_cross ? 'squad' : 'otro', mh: 0, md: 0 }));
    d.mh += r.mh;
    d.md += mdDesdeMh(r.mh, r.H);
    total += r.mh;
    totalMd += mdDesdeMh(r.mh, r.H);
    porPersona.set(r.persona_id, (porPersona.get(r.persona_id) ?? 0) + r.mh);
  }
  const lista = [...destinos.values()].sort((a, b) => b.mh - a.mh);
  const enPropios = lista.filter((d) => d.tipo === 'squad').reduce((x, d) => x + d.mh, 0);

  // Proyectos del squad (si es cross, los proyectos en los que imputan sus miembros) con sus indicadores.
  const idsTabla = new Set(s.es_cross ? lista.filter((d) => d.tipo !== 'transversal').map((d) => d.proyecto_id) : proyectosSquad);
  const resumenes = resumirProyectos(cargarLineas({ proyectos: idsTabla }));
  const horasPeriodoProyecto = new Map(
    all                                     (
      `SELECT l.proyecto_id, SUM(i.mh) AS mh FROM imputaciones i JOIN lineas l ON l.id = i.linea_id WHERE i.fecha BETWEEN ? AND ? GROUP BY 1`,
      desde,
      hasta,
    ).map((r) => [r.proyecto_id, r.mh]),
  );
  // Otros squads (activos) de cada persona hoy y de cada proyecto: una persona y un proyecto pueden estar en varios.
  const squadsPersona = new Map                                          ();
  for (const r of all                                                    (
    `SELECT ps.persona_id, s.id, s.nombre FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id
     WHERE s.activo = 1 AND ps.desde <= ?1 AND (ps.hasta IS NULL OR ps.hasta >= ?1) ORDER BY s.nombre`,
    hoy,
  )) squadsPersona.set(r.persona_id, [...(squadsPersona.get(r.persona_id) ?? []), { id: r.id, nombre: r.nombre }]);
  const squadsProyecto = squadsDeProyectos();
  const otros = (lista                                              ) => (lista ?? []).filter((x) => x.id !== s.id);
  const enlacesSquads = (lista                                  ) => lista.map((x) => html` <a href="/squads/${x.id}">${chip(x.nombre, 'neutro')}</a>`);
  const vinculables = gestion
    ? all                                                                ('SELECT id, codigo, nombre, estado FROM proyectos WHERE transversal = 0 ORDER BY nombre').filter((p) => !enSquad.has(p.id))
    : [];
  const personas = admin
    ? all                                                       (
        'SELECT p.id, p.nombre, c.nombre AS perfil FROM personas p LEFT JOIN catalogo c ON c.id = p.perfil_id WHERE p.baja IS NULL OR p.baja >= ? ORDER BY p.nombre',
        hoy,
      ).filter((p) => !vigentes.some((m) => m.persona_id === p.id))
    : [];
  const antiguos = miembros.filter((m) => m.hasta && m.hasta < hoy);
  const gestionProyectos = gestion && !s.es_cross;

  const cuerpo = html`
    <p class="muted peq"><a href="/squads">Squads</a> ›</p>
    <div class="entre"><div><h1>${s.nombre} ${s.es_cross ? chip('Cross', 'info') : ''}</h1>
      <p class="sub">${s.descripcion}${s.descripcion ? ' · ' : ''}Manager: <strong>${get                    ('SELECT nombre FROM personas WHERE id = ?', s.manager_id ?? 0)?.nombre ?? 'sin asignar'}</strong> (valida los avances de sus proyectos)</p></div></div>
    <div class="tabs" style="margin-top:0">${PERIODOS.map((p) => html`<a href="/squads/${s.id}?periodo=${p.valor}" class="${p.valor === periodo ? 'activo' : ''}">${p.texto}</a>`)}</div>
    <p class="muted">Del ${formatFecha(desde)} al ${formatFecha(hasta)} · horas imputadas por quien era miembro del squad en cada fecha.</p>
    <div class="kpis">
      <div class="kpi"><div class="kpi-etq">Miembros</div><div class="kpi-val">${vigentes.length}</div></div>
      <div class="kpi"><div class="kpi-etq">Horas del periodo</div><div class="kpi-val">${horas(total)} h</div><div class="kpi-nota">${md(totalMd)} MD</div></div>
      ${!s.es_cross ? html`<div class="kpi"><div class="kpi-etq">En proyectos del squad</div><div class="kpi-val">${pct(total ? (enPropios / total) * 100 : null, 0)}</div><div class="kpi-nota">${horas(total - enPropios)} h fuera</div></div>` : ''}
    </div>

    <h2>${s.es_cross ? 'Proyectos en los que imputan sus miembros' : 'Proyectos del squad'}</h2>
    <div class="tabla-envoltura"><table>
      <thead><tr>${gestionProyectos ? html`<th></th>` : ''}<th>Proyecto</th><th>Estado</th><th>Modalidad</th><th class="n">Planned MD</th><th class="n">Consumido MD</th><th class="n">% consumido</th><th class="n">% done</th>${gestion ? html`<th class="n">Desvío MD</th><th class="n">Actual MD</th><th class="n">Remaining MD</th>` : ''}<th class="n">Horas del periodo</th></tr></thead>
      <tbody>${resumenes.length ? resumenes.map((r) => {
        const p = r.proyecto;
        const t = r.total;
        const tambien = otros(squadsProyecto.get(p.id));
        return html`<tr>${gestionProyectos ? html`<td><input type="checkbox" name="proyecto_id" value="${p.id}" form="quitar-proyectos" aria-label="Seleccionar ${p.nombre}"></td>` : ''}
          <td><a href="/proyectos/${p.id}">${p.nombre}</a>${tambien.length ? html`<div class="peq muted">También en${enlacesSquads(tambien)}</div>` : ''}</td><td>${textoEstado(p.estado)}</td>
          <td>${[...new Set(r.lineas.map((l) => textoModalidad(l.modalidad)))].join(' + ')}</td>
          <td class="n">${md(t.plannedMd)}</td><td class="n">${md(t.everhourMd)}</td><td class="n">${pct(t.consumoPct, 0)}${barra(t.consumoPct)}</td>
          <td class="n">${t.avancePct !== null ? pct(t.avancePct, 0) : ''}</td>
          ${gestion ? html`<td class="n">${t.desvioMd ? `${t.desvioMd > 0 ? '+' : ''}${md(t.desvioMd)}` : ''}</td><td class="n">${md(t.actualMd)}</td><td class="n">${md(t.remainingMd)}</td>` : ''}
          <td class="n">${horas(horasPeriodoProyecto.get(p.id) ?? 0)}</td></tr>`;
      }) : html`<tr><td colspan="12" class="muted">${s.es_cross ? 'Sus miembros no han imputado en este periodo.' : 'Sin proyectos vinculados.'}</td></tr>`}</tbody>
    </table></div>
    ${gestionProyectos
      ? html`<div class="gestion-squad">
          ${resumenes.length
            ? html`<form method="post" action="/squads/${s.id}/proyectos/quitar" id="quitar-proyectos" data-confirmar="¿Desvincular los proyectos marcados? Los miembros del squad dejarán de verlos si no los tienen asignados o por otro squad.">
                <button class="boton sec">Desvincular los marcados</button></form>`
            : ''}
          ${vinculables.length
            ? html`<details><summary>Vincular proyectos</summary>
                <form method="post" action="/squads/${s.id}/proyectos" class="tarjeta">
                  ${listaCheck('proyecto_id', 'Buscar proyecto…', vinculables.map((p) => ({
                    valor: p.id,
                    texto: html`${p.nombre}`,
                    detalle: [textoEstado(p.estado), ...(squadsProyecto.get(p.id) ?? []).map((x) => x.nombre)].join(' · '),
                  })))}
                  <div class="fila" style="margin-top:10px"><button class="boton">Vincular los marcados</button>
                    <span class="ayuda">Un proyecto puede estar en varios squads; los miembros de todos ellos lo ven e imputan en él.</span></div>
                </form></details>`
            : ''}
        </div>`
      : ''}

    <div class="tarjeta" style="margin-top:16px"><h3>Miembros (${vigentes.length})</h3>
      <div class="tabla-envoltura"><table><thead><tr>${admin ? html`<th></th>` : ''}<th>Persona</th><th>Perfil</th><th>Tipo de usuario</th><th>También en</th><th>Desde</th><th class="n">Horas del periodo</th></tr></thead>
      <tbody>${vigentes.length ? vigentes.map((m) => html`<tr>${admin ? html`<td><input type="checkbox" name="mid" value="${m.id}" form="quitar-miembros" aria-label="Seleccionar ${m.nombre}"></td>` : ''}
          <td>${admin ? html`<a href="/config/personas/${m.persona_id}">${m.nombre}</a>` : m.nombre}</td><td>${m.perfil ?? ''}</td><td>${m.rol === 'lead' ? chip('Lead', 'info') : m.rol === 'manager' ? 'Manager' : ''}</td>
          <td>${enlacesSquads(otros(squadsPersona.get(m.persona_id)))}</td>
          <td>${fecha(m.desde)}${m.hasta ? html` → ${fecha(m.hasta)}` : ''}</td><td class="n">${horas(porPersona.get(m.persona_id) ?? 0)}</td></tr>`)
        : html`<tr><td colspan="7" class="muted">Sin miembros.</td></tr>`}</tbody></table></div>
      ${admin
        ? html`<div class="gestion-squad">
            ${vigentes.length
              ? html`<form method="post" action="/squads/${s.id}/miembros/quitar" id="quitar-miembros" class="fila" data-confirmar="¿Sacar del squad a las personas marcadas? Dejarán de ver sus proyectos si no los tienen asignados o por otro squad.">
                  <label style="margin:0">Salen el</label><input type="date" name="hasta" value="${hoy}" style="width:auto">
                  <button class="boton sec">Sacar a los marcados</button></form>`
              : ''}
            ${personas.length
              ? html`<details><summary>Añadir personas</summary>
                  <form method="post" action="/squads/${s.id}/miembros" class="tarjeta">
                    ${listaCheck('persona_id', 'Buscar persona…', personas.map((p) => ({
                      valor: p.id,
                      texto: html`${p.nombre}`,
                      detalle: [p.perfil ?? '', ...(squadsPersona.get(p.id) ?? []).map((x) => x.nombre)].filter(Boolean).join(' · '),
                    })))}
                    <div class="fila" style="margin-top:10px"><label style="margin:0">Entran el</label><input type="date" name="desde" value="${hoy}" style="width:auto">
                      <button class="boton">Añadir las marcadas</button></div>
                  </form></details>`
              : ''}
            <p class="ayuda">Una persona puede estar en varios squads a la vez: ve e imputa en los proyectos de todos ellos. Sacarla no borra su historial: las fechas conservan a qué squads pertenecía cada hora.</p>
          </div>`
        : ''}
      ${antiguos.length
        ? html`<details><summary>Antiguos miembros (${antiguos.length})</summary>
            <table><thead><tr><th>Persona</th><th>Perfil</th><th>Periodo</th><th class="n">Horas del periodo</th></tr></thead>
            <tbody>${antiguos.map((m) => html`<tr class="muted"><td>${m.nombre}</td><td>${m.perfil ?? ''}</td><td>${fecha(m.desde)} → ${fecha(m.hasta)}</td><td class="n">${horas(porPersona.get(m.persona_id) ?? 0)}</td></tr>`)}</tbody></table></details>`
        : ''}
    </div>

    <div class="tarjeta"><h3>En qué imputan sus miembros</h3>
      <table><thead><tr><th>Proyecto</th><th class="n">Horas</th><th class="n">MD</th><th class="n">%</th></tr></thead>
      <tbody>${lista.length ? lista.map((d) => html`<tr><td>${d.proyecto} ${d.tipo === 'otro' ? chip('Fuera del squad', 'aviso') : d.tipo === 'transversal' ? chip('Transversal', 'neutro') : ''}</td>
        <td class="n">${horas(d.mh)}</td><td class="n">${md(d.md)}</td><td class="n">${pct(total ? (d.mh / total) * 100 : null, 0)}</td></tr>`) : html`<tr><td colspan="4" class="muted">Sin horas en este periodo.</td></tr>`}</tbody></table></div>
    ${admin
      ? html`<form method="post" action="/squads/${s.id}" class="tarjeta campos">
          <div><label>Nombre</label><input type="text" name="nombre" value="${s.nombre}" required></div>
          <div class="campo-ancho"><label>Descripción</label><input type="text" name="descripcion" value="${s.descripcion}"></div>
          <div><label>Tipo</label><select name="es_cross">${opciones([{ valor: 0, texto: 'Squad de proyectos' }, { valor: 1, texto: 'Cross: sus Leads ven todo' }], s.es_cross)}</select></div>
          <div><label>Manager asignado</label><select name="manager_id">${opciones(all                                ("SELECT id, nombre FROM personas WHERE rol = 'manager' ORDER BY nombre").map((m) => ({ valor: m.id, texto: m.nombre })), s.manager_id, 'Sin asignar')}</select></div>
          <div><label>Estado</label><select name="activo">${opciones([{ valor: 1, texto: 'Activo' }, { valor: 0, texto: 'Inactivo' }], s.activo)}</select></div>
          <div style="align-self:end"><button class="boton sec">Guardar</button></div></form>`
      : ''}`;
  return htmlResp(pagina(ctx, s.nombre, cuerpo, { activo: 'squads', ancho: true }));
});

post('/squads/:id', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  const nombre = (ctx.form.get('nombre') ?? '').trim() || s.nombre;
  if (nombre !== s.nombre && get('SELECT id FROM squads WHERE nombre = ? AND id <> ?', nombre, s.id)) throw peticionInvalida('Ya hay un squad con ese nombre');
  const managerId = Number(ctx.form.get('manager_id')) || null;
  if (managerId && !get("SELECT 1 FROM personas WHERE id = ? AND rol = 'manager'", managerId)) throw peticionInvalida('El Manager asignado debe tener el tipo de usuario Manager');
  const datos = { nombre, descripcion: (ctx.form.get('descripcion') ?? '').trim(), es_cross: ctx.form.get('es_cross') === '1' ? 1 : 0, activo: ctx.form.get('activo') === '0' ? 0 : 1, manager_id: managerId };
  tx(() => {
    run('UPDATE squads SET nombre = ?, descripcion = ?, es_cross = ?, activo = ?, manager_id = ? WHERE id = ?', datos.nombre, datos.descripcion, datos.es_cross, datos.activo, datos.manager_id, s.id);
    auditar({ autorId: u.id, entidad: 'squad', entidadId: s.id, accion: 'modificar', antes: s, despues: datos });
  });
  return redirigir(conAviso(`/squads/${s.id}`, 'ok', 'Squad guardado'));
});

// Ids marcados en un formulario de casillas.
const marcados = (ctx     , campo        ) => [...new Set(ctx.form.getAll(campo).map(Number).filter((x) => x > 0))];

// Añade a varias personas al squad desde una fecha. Se saltan las que ya son miembros en esa fecha.
post('/squads/:id/miembros', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  const ids = marcados(ctx, 'persona_id');
  const desde = esFechaValida(ctx.form.get('desde') ?? '') ? ctx.form.get('desde')  : hoyMadrid();
  if (!ids.length) throw peticionInvalida('Marca al menos una persona');
  let añadidas = 0;
  tx(() => {
    for (const personaId of ids) {
      if (!get('SELECT id FROM personas WHERE id = ?', personaId)) throw peticionInvalida('Persona no válida');
      if (get('SELECT id FROM persona_squads WHERE persona_id = ? AND squad_id = ? AND (hasta IS NULL OR hasta >= ?)', personaId, s.id, desde)) continue;
      const id = run('INSERT INTO persona_squads (persona_id, squad_id, desde) VALUES (?, ?, ?)', personaId, s.id, desde);
      auditar({ autorId: u.id, entidad: 'squad_miembro', entidadId: id, accion: 'añadir', despues: { squad: s.nombre, persona: personaId, desde } });
      añadidas++;
    }
  });
  const saltadas = ids.length - añadidas;
  return redirigir(conAviso(`/squads/${s.id}`, 'ok', `${añadidas === 1 ? '1 persona añadida' : `${añadidas} personas añadidas`}${saltadas ? ` (${saltadas} ya eran miembros)` : ''}`));
});

// Saca a varios miembros del squad en una fecha (último día como miembro). Si sale el mismo día
// en que entró y ese día aún no ha pasado, se entiende que se añadió por error y se borra.
post('/squads/:id/miembros/quitar', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  const ids = marcados(ctx, 'mid');
  if (!ids.length) throw peticionInvalida('Marca al menos una persona');
  const hoy = hoyMadrid();
  const hasta = esFechaValida(ctx.form.get('hasta') ?? '') ? ctx.form.get('hasta')  : hoy;
  tx(() => {
    for (const mid of ids) {
      const m = get                                                   ('SELECT id, persona_id, desde FROM persona_squads WHERE id = ? AND squad_id = ?', mid, s.id);
      if (!m) throw peticionInvalida('Miembro no válido');
      if (hasta < m.desde) throw peticionInvalida(`La fecha de salida es anterior a la de entrada (${formatFecha(m.desde)})`);
      if (hasta === m.desde && m.desde >= hoy) {
        run('DELETE FROM persona_squads WHERE id = ?', m.id);
        auditar({ autorId: u.id, entidad: 'squad_miembro', entidadId: m.id, accion: 'borrar', antes: { squad: s.nombre, persona: m.persona_id, desde: m.desde } });
      } else {
        run('UPDATE persona_squads SET hasta = ? WHERE id = ?', hasta, m.id);
        auditar({ autorId: u.id, entidad: 'squad_miembro', entidadId: m.id, accion: 'sacar', despues: { squad: s.nombre, persona: m.persona_id, hasta } });
      }
    }
  });
  // Desde la ficha de la persona se vuelve a ella.
  const volver = /^\/config\/personas\/\d+$/.test(ctx.form.get('volver') ?? '') ? ctx.form.get('volver')  : `/squads/${s.id}`;
  return redirigir(conAviso(volver, 'ok', `${ids.length === 1 ? 'Sale 1 persona' : `Salen ${ids.length} personas`} de ${s.nombre} el ${formatFecha(hasta)}`));
});

post('/squads/:id/proyectos', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  if (s.es_cross) throw peticionInvalida('Un squad cross ve todos los proyectos: no se vinculan');
  const ids = marcados(ctx, 'proyecto_id');
  if (!ids.length) throw peticionInvalida('Marca al menos un proyecto');
  tx(() => {
    for (const proyectoId of ids) {
      if (!get('SELECT id FROM proyectos WHERE id = ? AND transversal = 0', proyectoId)) throw peticionInvalida('Proyecto no válido');
      if (get('SELECT 1 FROM proyecto_squads WHERE proyecto_id = ? AND squad_id = ?', proyectoId, s.id)) continue;
      run('INSERT INTO proyecto_squads (proyecto_id, squad_id) VALUES (?, ?)', proyectoId, s.id);
      auditar({ autorId: u.id, entidad: 'proyecto_squad', entidadId: s.id, proyectoId, accion: 'vincular', despues: { squad: s.nombre } });
    }
  });
  return redirigir(conAviso(`/squads/${s.id}`, 'ok', ids.length === 1 ? 'Proyecto vinculado' : `${ids.length} proyectos vinculados`));
});

post('/squads/:id/proyectos/quitar', (ctx) => {
  const u = ctx.user;
  exigir(u, 'gestion');
  const s = squadVisible(ctx);
  const ids = marcados(ctx, 'proyecto_id');
  if (!ids.length) throw peticionInvalida('Marca al menos un proyecto');
  tx(() => {
    for (const proyectoId of ids) {
      if (!get('SELECT 1 FROM proyecto_squads WHERE proyecto_id = ? AND squad_id = ?', proyectoId, s.id)) continue;
      run('DELETE FROM proyecto_squads WHERE proyecto_id = ? AND squad_id = ?', proyectoId, s.id);
      auditar({ autorId: u.id, entidad: 'proyecto_squad', entidadId: s.id, proyectoId, accion: 'desvincular', despues: { squad: s.nombre } });
    }
  });
  return redirigir(conAviso(`/squads/${s.id}`, 'ok', ids.length === 1 ? 'Proyecto desvinculado' : `${ids.length} proyectos desvinculados`));
});

                    

  Object.defineProperty(__exports, "squadsDeProyectos", { enumerable: true, get: () => squadsDeProyectos });
};
fabricas["paginas/tutorial.js"] = async function (__cargar, __exports) {
  const destinoInterno = (await __cargar("http.js"))["destinoInterno"];
  const ruta = (await __cargar("http.js"))["get"];
  const redirigir = (await __cargar("http.js"))["redirigir"];
  const pasosTutorial = (await __cargar("servicios/tutorial.js"))["pasosTutorial"];
// Modo tutorial: empezar, moverse entre pasos y salir. El paso actual va en la cookie «tutorial».




const cookie = (nombre        , valor        , maxAge        ) => `${nombre}=${valor}; SameSite=Lax; Path=/; Max-Age=${maxAge}`;

function irA(n        , ctx                                           ) {
  const pasos = pasosTutorial(ctx.user );
  const i = Math.max(0, Math.min(pasos.length - 1, n));
  return redirigir(pasos[i].ruta, { 'set-cookie': [cookie('tutorial', String(i), 86400), cookie('tutorial_visto', '1', 31536000)] });
}

ruta('/tutorial/empezar', (ctx) => irA(0, ctx));
ruta('/tutorial/paso', (ctx) => irA(Number(ctx.query.get('n')) || 0, ctx));

// Salir (o «Ahora no»): no vuelve a ofrecerse.
ruta('/tutorial/salir', (ctx) => {
  const volver = ctx.query.get('volver') ?? '/';
  return redirigir(destinoInterno(volver), {
    'set-cookie': [cookie('tutorial', '', 0), cookie('tutorial_visto', '1', 31536000)],
  });
});


};
fabricas["seed.js"] = async function (__cargar, __exports) {
  const db = (await __cargar("db.js"))["db"];
  const all = (await __cargar("db.js"))["all"];
  const enUnidad = (await __cargar("db.js"))["enUnidad"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
  const calcularDia = (await __cargar("domain/jornada.js"))["calcularDia"];
  const diaSemana = (await __cargar("domain/fechas.js"))["diaSemana"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const rangoFechas = (await __cargar("domain/fechas.js"))["rangoFechas"];
  const sumarDias = (await __cargar("domain/fechas.js"))["sumarDias"];
  const horasAMh = (await __cargar("domain/horas.js"))["horasAMh"];
  const mdDesdeMh = (await __cargar("domain/horas.js"))["mdDesdeMh"];
  const invalidarCaches = (await __cargar("servicios/cumplimiento.js"))["invalidarCaches"];
  const cargarLineas = (await __cargar("servicios/proyectos.js"))["cargarLineas"];
  const asignarResponsablesAvancePorDefecto = (await __cargar("servicios/avances.js"))["asignarResponsablesAvancePorDefecto"];
  const usuarioPropuesto = (await __cargar("servicios/acceso.js"))["usuarioPropuesto"];
// Datos de demostración (todos ficticios). `npm run seed` borra la base de datos local y la
// vuelve a llenar; en modo demo (TEMPO_DEMO=1) el servidor también la llena al arrancar si está vacía.











// PRNG determinista para que la demo sea reproducible.
function mulberry32(semilla        ) {
  return () => {
    semilla |= 0;
    semilla = (semilla + 0x6d2b79f5) | 0;
    let t = Math.imul(semilla ^ (semilla >>> 15), 1 | semilla);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261015);
const azar =    (xs     )    => xs[Math.floor(rnd() * xs.length)];
const entre = (a        , b        ) => a + Math.floor(rnd() * (b - a + 1));

function domingoPascua(anio        )        {
  const a = anio % 19, b = Math.floor(anio / 100), c = anio % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), dia = ((h + l - 7 * m + 114) % 31) + 1;
  return `${anio}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

                                                                     

function festivosDemo(anio        , oficina        )            {
  const pascua = domingoPascua(anio);
  const d = (mmdd        ) => `${anio}-${mmdd}`;
  const nacionales            = [
    [d('01-01'), 'Año Nuevo', 'nacional'],
    [d('01-06'), 'Epifanía del Señor', 'nacional'],
    [sumarDias(pascua, -2), 'Viernes Santo', 'nacional'],
    [d('05-01'), 'Fiesta del Trabajo', 'nacional'],
    [d('08-15'), 'Asunción de la Virgen', 'nacional'],
    [d('10-12'), 'Fiesta Nacional de España', 'nacional'],
    [d('11-01'), 'Todos los Santos', 'nacional'],
    [d('12-06'), 'Día de la Constitución', 'nacional'],
    [d('12-08'), 'Inmaculada Concepción', 'nacional'],
    [d('12-25'), 'Natividad del Señor', 'nacional'],
  ];
  const propios                            = {
    Madrid: [
      [sumarDias(pascua, -3), 'Jueves Santo', 'autonomico'],
      [d('05-02'), 'Fiesta de la Comunidad de Madrid', 'autonomico'],
      [d('05-15'), 'San Isidro', 'local'],
      [d('11-09'), 'Nuestra Señora de la Almudena', 'local'],
    ],
    Barcelona: [
      [sumarDias(pascua, 1), 'Lunes de Pascua', 'autonomico'],
      [d('06-24'), 'Sant Joan', 'autonomico'],
      [d('09-11'), 'Diada Nacional de Catalunya', 'autonomico'],
      [d('09-24'), 'La Mercè', 'local'],
      [d('12-26'), 'Sant Esteve', 'autonomico'],
    ],
    Málaga: [
      [d('02-28'), 'Día de Andalucía', 'autonomico'],
      [sumarDias(pascua, -3), 'Jueves Santo', 'autonomico'],
      [d('08-19'), 'Incorporación de Málaga a la Corona de Castilla', 'local'],
      [d('09-08'), 'Virgen de la Victoria', 'local'],
    ],
  };
  // Se quitan los que caen en fin de semana: en la demo no se trasladan.
  return [...nacionales, ...propios[oficina]].filter(([f]) => diaSemana(f) < 5);
}


function sembrar()       {
  const hoy = hoyMadrid();
  const anio = Number(hoy.slice(0, 4));
  const inicioDatos = sumarDias(hoy, -150);
  const ayer = sumarDias(hoy, -1);

  db.exec('PRAGMA foreign_keys = OFF');
  tx(() => {
    for (const { name } of all                  ("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
      db.exec(`DELETE FROM "${name}"`);
    }
  });
  db.exec('PRAGMA foreign_keys = ON');
  invalidarCaches();

  tx(() => {
    for (const [k, v] of Object.entries({
      horas_por_md: '8.4',
      plazo_imputacion_dias: '2',
      total_diario_inusual_h: '12',
      alerta_consumo_pct: '85',
      alerta_desvio_pct: '10',
      alerta_avance_dias: '30',
      tolerancia_desvio_md: '0',
    })) run('INSERT INTO config (clave, valor) VALUES (?, ?)', k, v);

    // ── Organización ──────────────────────────────────────────────────────
    const oficinas                         = {};
    for (const o of ['Madrid', 'Barcelona', 'Málaga']) {
      oficinas[o] = run('INSERT INTO oficinas (nombre) VALUES (?)', o);
      for (const a of [anio - 1, anio]) {
        const cal = run(
          'INSERT INTO calendarios (oficina_id, anio, fuente, revisado) VALUES (?, ?, ?, 1)',
          oficinas[o],
          a,
          'Datos de demostración: revisar con la publicación oficial antes de exigir horas',
        );
        for (const [f, nombre, ambito] of festivosDemo(a, o)) {
          run('INSERT OR IGNORE INTO festivos (calendario_id, fecha, nombre, ambito) VALUES (?, ?, ?, ?)', cal, f, nombre, ambito);
        }
      }
    }

    const mh = (xs          ) => JSON.stringify(xs.map(horasAMh));
    const jIntensiva = run('INSERT INTO jornadas (nombre) VALUES (?)', 'Ordinaria e intensiva en verano');
    run("INSERT INTO jornada_periodos (jornada_id, nombre, horas_mh) VALUES (?, 'Ordinaria', ?)", jIntensiva, mh([9, 9, 9, 9, 6, 0, 0]));
    run(
      "INSERT INTO jornada_periodos (jornada_id, nombre, desde_mmdd, hasta_mmdd, horas_mh) VALUES (?, 'Intensiva', '07-16', '09-15', ?)",
      jIntensiva,
      mh([6, 6, 6, 6, 6, 0, 0]),
    );
    const jornadas           = [jIntensiva];
    const jornadaFija = (nombre        , horas          ) => {
      const id = run('INSERT INTO jornadas (nombre) VALUES (?)', nombre);
      run("INSERT INTO jornada_periodos (jornada_id, nombre, horas_mh) VALUES (?, 'Constante', ?)", id, mh(horas));
      jornadas.push(id);
      return id;
    };
    const jOcho = jornadaFija('8 h de lunes a viernes', [8, 8, 8, 8, 8, 0, 0]);
    const jReducida = jornadaFija('Reducción de jornada 9-15 h', [6, 6, 6, 6, 6, 0, 0]);
    // La empresa de cada persona solo decide aquí su jornada y su oficina de ejemplo: Tempo no la guarda.
    const jornadaDe = (empresa        ) => (empresa.startsWith('Interno') ? jIntensiva : jOcho);

    // ── Catálogos ─────────────────────────────────────────────────────────
    const cat = (tipo        , nombres          ) =>
      Object.fromEntries(nombres.map((n, i) => [n, run('INSERT INTO catalogo (tipo, nombre, orden) VALUES (?, ?, ?)', tipo, n, i)]));
    const perfiles = cat('perfil', ['PO', 'FE', 'BE', 'QA', 'iOS', 'Android', 'Content', 'Scrum Master', 'Manager']);
    const clientesCat = cat('cliente', ['Grupo Mirador', 'Brisa Hoteles']); // lista cerrada de clientes
    const fases = cat('fase', ['Definición', 'Desarrollo', 'SIT', 'UAT']);
    const actividades = cat('actividad', ['Ejecución', 'Reuniones', 'Coordinación cross', 'Soporte', 'Retrabajo']);

    // ── Equipo ────────────────────────────────────────────────────────────
    // Squads, miembros y roles de ejemplo. Cada squad no cross tiene un proyecto con su nombre. Las
    // oficinas (Madrid, salvo «Interno Sur», en Málaga) y fechas de alta son valores de ejemplo.
                                                                     
                                                                                                                                                
    const SQUADS             = [
      { nombre: 'Dragons', grupo: 'Projects', sm: 'Eva Morales', manager: 'Marcos Prieto', miembros: [
        ['Sara Herrero', 'Interno', 'PO'], ['Óscar Benítez', 'Bytenorte', 'FE'], ['Raúl Medina', 'Interno', 'FE'], ['Jordi Puig', 'Interno', 'BE'],
        ['Irene Lozano', 'Interno', 'FE'], ['Hugo Castillo', 'Interno', 'QA'], ['Tomás Rey', 'Interno', 'QA'], ['Rohan Mehta', 'Interno', 'BE'], ['Aram Petrosyan', 'Interno', 'BE'],
      ] },
      { nombre: 'Fenix', grupo: 'Projects', sm: 'Eva Morales', manager: 'Marcos Prieto', miembros: [
        ['Silvia Navas', 'Interno', 'PO'], ['Pau Ferrer', 'Interno', 'BE'], ['Lukas Weber', 'Codelia', 'BE'], ['Noelia Vidal', 'Interno', 'QA'],
        ['Ivan Petrov', 'Interno', 'FE'], ['Oriol Mas', 'Interno', 'FE'], ['Bruno Gil', 'Interno', 'FE'],
      ] },
      { nombre: 'Davinci', grupo: 'Projects', sm: 'Marcos Prieto', manager: 'Marcos Prieto', miembros: [
        ['Núria Roca', 'Interno', 'PO'], ['Andrés Molina', 'Interno', 'FE'], ['Víctor Pastor', 'Interno', 'BE'], ['Diego Fuentes', 'Vertix', 'BE'],
        ['Clara Moreno', 'Interno', 'Content'], ['Samuel Iglesias', 'Codelia', 'QA'], ['Marta Rubio', 'Interno', 'FE'], ['Pablo Romero', 'Interno Sur', 'FE'],
        ['Javier Luna', 'Interno Sur', 'QA'], ['Gerard Vila', 'Interno', 'BE'],
      ] },
      { nombre: 'Medusa', grupo: 'Retainer & AM', sm: 'Álex Durán', manager: 'Joan Comas', miembros: [
        ['Manuel Cano', 'Interno Sur', 'QA'], ['Enrique Varela', 'Interno', 'FE'], ['Adrià Font', 'Interno', 'FE'], ['Beatriz Sanz', 'Interno', 'PO'],
        ['Nicolas Bernard', 'Interno', 'BE'], ['Thiago Souza', 'Vertix', 'FE'], ['Ernesto Valls', 'Interno', 'BE'], ['Albert Roig', 'Interno', 'FE'], ['Daniel Correa', 'Interno', 'FE'],
      ] },
      { nombre: 'Content Hub', grupo: 'Retainer & AM', manager: 'Marcos Prieto', miembros: [['Martín Arias', 'Interno', 'Content'], ['Clara Moreno', 'Interno', 'Content']] },
      { nombre: 'DevOps', grupo: 'Retainer & AM', manager: 'Rajesh Thapa', miembros: [['Rajesh Thapa', 'Interno', 'Manager'], ['Víctor Pastor', 'Interno', 'BE']] },
      { nombre: 'Farmers', grupo: 'Retainer & AM', sm: 'Joan Comas', manager: 'Joan Comas', miembros: [['Daniel Correa', 'Interno', 'FE'], ['Youssef Amrani', 'Codelia', 'FE'], ['Javier Luna', 'Interno Sur', 'QA']] },
      { nombre: 'Rintinteam', grupo: 'Movilidad', sm: 'Álex Durán', manager: 'Marcos Prieto', miembros: [
        ['Patricia León', 'Interno', 'PO'], ['Héctor Cuesta', 'Codelia', 'iOS'], ['Iker Salas', 'Codelia', 'iOS'], ['Mario Calvo', 'Bytenorte', 'Android'],
        ['Alicia Prados', 'Bytenorte', 'Android'], ['Dmitri Volkov', 'Bytenorte', 'Android'], ['Toni Bauzà', 'Codelia', 'iOS'], ['Fernando Ruiz', 'Codelia', 'QA'],
        ['Jaime Pardo', 'Interno', 'iOS'], ['Gabriel Nieto', 'Codelia', 'Android'], ['Samuel Iglesias', 'Codelia', 'QA'], ['Lorenzo Marín', 'Interno', 'Android'],
        ['Pol Serra', 'Interno', 'Android'], ['Rafael Domínguez', 'Codelia', 'iOS'],
      ] },
      { nombre: 'Craft Squad', grupo: 'Cross', cross: true, manager: 'Alfonso Peña', descripcion: 'Cross: sus miembros ven todos los squads y proyectos', miembros: [
        ['Alfonso Peña', 'Interno', 'BE'], ['Rodrigo Esteban', 'Interno', 'QA'], ['Inés Galán', 'Interno', 'PO'], ['Joan Comas', 'Interno', 'PO'],
        ['Daniel Correa', 'Interno', 'FE'], ['Jordi Puig', 'Interno', 'BE'], ['Clara Moreno', 'Interno', 'Content'],
      ] },
      { nombre: 'Agility Squad', grupo: 'Cross', cross: true, manager: 'Marcos Prieto', descripcion: 'Scrum Masters', miembros: [['Eva Morales', 'Vertix', 'Scrum Master'], ['Álex Durán', 'Vertix', 'Scrum Master']] },
      { nombre: 'PO Squad', grupo: 'Cross', cross: true, manager: 'Joan Comas', descripcion: 'Product Owners', miembros: [['Cristina Solís', 'Interno', 'PO'], ['Joan Comas', 'Interno', 'PO']] },
    ];
    // Managers sin squad.
    const OTROS            = [['Marcos Prieto', 'Interno', 'Manager'], ['Elena Ortiz', 'Interno', 'Manager'], ['Carmen Ibáñez', 'Interno', 'Manager'], ['Nerea Garmendia', 'Interno', 'Manager']];
    const MANAGERS = new Set(['Marcos Prieto', 'Joan Comas', 'Elena Ortiz', 'Carmen Ibáñez', 'Nerea Garmendia', 'Alfonso Peña', 'Rajesh Thapa']);
    // Administración (personas, accesos, calendarios y configuración): solo algunos Managers.
    const ADMINS = new Set(['Marcos Prieto', 'Joan Comas', 'Elena Ortiz', 'Carmen Ibáñez', 'Rajesh Thapa']);
    // Tech Leads (en verde en el cuadro) y POs: actualizan el % de avance de los proyectos de su squad.
    const TECH_LEADS = new Set(['Jordi Puig', 'Pau Ferrer', 'Bruno Gil', 'Daniel Correa', 'Héctor Cuesta', 'Alicia Prados']);
    const LEADS = new Set([...TECH_LEADS, 'Rodrigo Esteban']);
    const NUEVOS                         = { 'Sara Herrero': 30, 'Aram Petrosyan': 25 }; // incorporaciones recientes (días)
    // No imputan horas: los SM y los Managers sin squad.
    const NO_IMPUTAN = new Set(['Elena Ortiz', 'Carmen Ibáñez', 'Nerea Garmendia', 'Eva Morales', 'Álex Durán', 'Marcos Prieto', 'Joan Comas']);
    // Dedicación a varios clientes («50 % Brisa Hoteles» en el cuadro del equipo).
    const DEDICACION                                     = { 'Hugo Castillo': [['Grupo Mirador', 50], ['Brisa Hoteles', 50]] };

                                                                                                            
    const personas      = [];
    const porNombre = new Map           ();
    const persona = ([nombre, empresa, perfil]         )    => {
      const ya = porNombre.get(nombre);
      if (ya) return ya;
      const oficina = empresa === 'Interno Sur' ? 'Málaga' : 'Madrid';
      const alta = NUEVOS[nombre] ? sumarDias(hoy, -NUEVOS[nombre]) : `${anio - 1 - entre(0, 3)}-${String(entre(1, 12)).padStart(2, '0')}-01`;
      const enCross = SQUADS.some((s) => s.cross && s.miembros.some((m) => m[0] === nombre));
      const rol = MANAGERS.has(nombre) ? 'manager' : LEADS.has(nombre) || enCross || perfil === 'PO' ? 'lead' : 'normal';
      const id = run(
        'INSERT INTO personas (nombre, usuario, alta, rol, perfil_id, imputa, admin) VALUES (?, ?, ?, ?, ?, ?, ?)',
        nombre, usuarioPropuesto(nombre), alta, rol, perfiles[perfil], NO_IMPUTAN.has(nombre) ? 0 : 1, ADMINS.has(nombre) ? 1 : 0,
      );
      // Dedicación por cliente: todos al 100 % en Grupo Mirador salvo quien reparte su tiempo con otro cliente.
      for (const [cliente, pctDed] of DEDICACION[nombre] ?? [['Grupo Mirador', 100]]) {
        run('INSERT INTO persona_clientes (persona_id, cliente_id, pct, desde) VALUES (?, ?, ?, ?)', id, clientesCat[cliente], pctDed, alta);
      }
      run('INSERT INTO persona_oficinas (persona_id, oficina_id, desde) VALUES (?, ?, ?)', id, oficinas[oficina], alta);
      const jornada = nombre === 'Eva Morales' ? jReducida : jornadaDe(empresa);
      run('INSERT INTO persona_jornadas (persona_id, jornada_id, desde) VALUES (?, ?, ?)', id, jornada, alta);
      const p = { id, nombre, jornada, oficina, perfil, alta };
      personas.push(p);
      porNombre.set(nombre, p);
      return p;
    };
    for (const m of OTROS) persona(m);
    for (const s of SQUADS) for (const m of s.miembros) persona(m);
    const id = (nombre        ) => porNombre.get(nombre) .id;
    const ana = id('Marcos Prieto'); // Manager principal de la demo

    // ── Proyectos ─────────────────────────────────────────────────────────
                     
                     
                                        
                                                                          
                           
                      
                                
                                                                                                
                          
                                                                                      
      
                    
                     
                     
                      
                     
                                                
                                                                                        
                     
                         
                                          
                                                            
                            
                              
      
    const smDe = (squad        ) => {
      const s = SQUADS.find((x) => x.nombre === squad) ;
      return id(s.sm ?? s.miembros.find((m) => m[2] === 'PO')?.[0] ?? s.manager);
    };
    const proyecto = (codigo        , squad        , inicio        , lineas            )          => ({
      codigo, nombre: squad, cliente: 'Grupo Mirador', estado: 'en_curso',
      responsable: id(SQUADS.find((x) => x.nombre === squad) .manager), autorAvance: smDe(squad), squad, lineas, inicio, fin: null, avanceSemanal: true,
    });
    const proyectos            = [
      proyecto('PRJ-001', 'Dragons', 150, [{ nombre: 'Dragons', modalidad: 'entregable', ratio: 0.72, avance: 70, estimacionFactor: 0.95 }]),
      proyecto('PRJ-002', 'Fenix', 130, [{ nombre: 'Fenix', modalidad: 'entregable', ratio: 0.92, avance: 60, estimacionFactor: 1, ultimoAvanceDias: 10 }]),
      proyecto('PRJ-003', 'Davinci', 120, [{ nombre: 'Davinci', modalidad: 'entregable', ratio: 0.66, avance: 62, estimacionFactor: 1, ampliacion: 20 }]),
      proyecto('PRJ-004', 'Medusa', 150, [{ nombre: 'Medusa', modalidad: 'entregable', ratio: 0.85, avance: 82, estimacionFactor: 1 }]),
      proyecto('PRJ-005', 'Content Hub', 150, [{ nombre: 'Content Hub', modalidad: 'entregable', ratio: 0.5, avance: 48, estimacionFactor: 1.1 }]),
      proyecto('PRJ-006', 'DevOps', 150, [{ nombre: 'DevOps', modalidad: 'entregable', ratio: 0.45, avance: 42, estimacionFactor: 1 }]),
      proyecto('PRJ-007', 'Farmers', 40, [{ nombre: 'Farmers', modalidad: 'entregable', ratio: 0.3, avance: 28, estimacionFactor: 1 }]),
      proyecto('PRJ-008', 'Rintinteam', 150, [
        { nombre: 'iOS', modalidad: 'entregable', ratio: 0.7, avance: 68, estimacionFactor: 1, perfiles: ['iOS'] },
        { nombre: 'Android', modalidad: 'entregable', ratio: 0.8, avance: 76, estimacionFactor: 0.95, perfiles: ['Android'] },
      ]),
      // Proyecto general de otro cliente, para quien reparte su dedicación (Hugo Castillo, 50 % Brisa Hoteles).
      { codigo: 'PRJ-012', nombre: 'Brisa Hoteles · General', cliente: 'Brisa Hoteles', estado: 'en_curso', responsable: ana, inicio: 150, fin: null,
        lineas: [{ nombre: 'General', modalidad: 'bolsa', ratio: 0.55 }] },
      { codigo: 'INT-001', nombre: 'Trabajo transversal', cliente: '', estado: 'en_curso', responsable: ana, inicio: 400, fin: null, transversal: true,
        lineas: [
          { nombre: 'Reuniones cross', modalidad: 'bolsa', ratio: null },
          { nombre: 'Gestión interna y formación', modalidad: 'bolsa', ratio: null },
        ] },
    ];

    const H = 8.4;
                                                                                  
    const lineasReales              = [];
    const asignacionesDe = new Map                                                                                                      ();
    const proyectoPorCodigo = new Map                ();
    for (const pr of proyectos) {
      const inicio = sumarDias(hoy, -pr.inicio);
      const fin = pr.fin !== null ? sumarDias(hoy, -pr.fin) : null;
      const proyId = run(
        `INSERT INTO proyectos (codigo, nombre, cliente, responsable_id, estado, inicio, fin, horas_por_md, transversal, descripcion, avance_semanal)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        pr.codigo,
        pr.nombre,
        pr.cliente,
        pr.responsable,
        pr.estado,
        inicio,
        fin,
        H,
        pr.transversal ? 1 : 0,
        pr.transversal ? 'Reuniones y formación no asignadas a un proyecto concreto.' : pr.squad ? `Proyecto del squad ${pr.squad}.` : '',
        pr.avanceSemanal ? 1 : 0,
      );
      proyectoPorCodigo.set(pr.codigo, proyId);
      const ls = pr.lineas.map((def, i) => {
        const lid = run('INSERT INTO lineas (proyecto_id, nombre, modalidad, orden) VALUES (?, ?, ?, ?)', proyId, def.nombre, def.modalidad, i);
        const lr = { id: lid, def, proy: pr, proyId };
        lineasReales.push(lr);
        return lr;
      });
      if (!pr.squad) continue;
      // El equipo del squad queda asignado al proyecto; en Rintinteam, cada perfil a su línea.
      const s = SQUADS.find((x) => x.nombre === pr.squad) ;
      const equipo = [...s.miembros.map((m) => porNombre.get(m[0]) ), ...(s.sm ? [porNombre.get(s.sm) ] : [])];
      for (const p of new Set(equipo)) {
        const desde = p.alta > inicio ? p.alta : inicio;
        run('INSERT INTO asignaciones (persona_id, proyecto_id, perfil_id, desde, hasta) VALUES (?, ?, ?, ?, ?)', p.id, proyId, perfiles[p.perfil], desde, fin);
        const propias = ls.filter((l) => l.def.perfiles?.includes(p.perfil));
        if (!asignacionesDe.has(p.id)) asignacionesDe.set(p.id, []);
        asignacionesDe.get(p.id) .push({ proyId, lineas: propias.length ? propias : ls, perfil: p.perfil, desde, hasta: fin });
      }
    }

    // ── Squads ────────────────────────────────────────────────────────────
    for (const s of SQUADS) {
      const sid = run('INSERT INTO squads (nombre, descripcion, es_cross, manager_id) VALUES (?, ?, ?, ?)', s.nombre, s.descripcion ?? `${s.grupo}${s.sm ? ` · SM: ${s.sm}` : ''}`, s.cross ? 1 : 0, id(s.manager));
      const pr = proyectos.find((p) => p.squad === s.nombre);
      if (pr) run('INSERT INTO proyecto_squads (proyecto_id, squad_id) VALUES (?, ?)', proyectoPorCodigo.get(pr.codigo) , sid);
      // El SM vinculado al equipo también es miembro, para recibir los avisos de su gente.
      const miembros = new Set([...s.miembros.map((m) => m[0]), ...(s.sm ? [s.sm] : [])]);
      for (const n of miembros) run('INSERT INTO persona_squads (persona_id, squad_id, desde) VALUES (?, ?, ?)', id(n), sid, porNombre.get(n) .alta);
    }
    // Víctor Pastor tiene una ausencia justificada larga desde el 9 de octubre.
    const ausenciaLarga = { persona: id('Víctor Pastor'), desde: `${anio}-10-09` };

    // ── Horas imputadas ───────────────────────────────────────────────────
    const plantillas = new Map                          ();
    for (const j of jornadas) {
      plantillas.set(j, {
        periodos: all                                                                            (
          'SELECT desde_mmdd, hasta_mmdd, horas_mh FROM jornada_periodos WHERE jornada_id = ?',
          j,
        ).map((r) => ({ desdeMesDia: r.desde_mmdd, hastaMesDia: r.hasta_mmdd, horasMh: JSON.parse(r.horas_mh) })),
      });
    }
    const calendarios = new Map                         ();
    for (const o of Object.keys(oficinas)) {
      for (const a of [anio - 1, anio]) {
        calendarios.set(`${o}-${a}`, {
          revisado: true,
          festivos: new Set(festivosDemo(a, o).map(([f]) => f)),
        });
      }
    }
    const transversal = lineasReales.filter((l) => l.proy.transversal);
    const insImp = db.prepare(
      'INSERT INTO imputaciones (persona_id, fecha, linea_id, fase_id, actividad_id, perfil_id, mh, nota) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insAus = db.prepare('INSERT INTO ausencias (persona_id, fecha, tipo, mh) VALUES (?, ?, ?, ?)');

    const faseSegun = (avance        ) =>
      avance < 0.2 ? fases['Definición'] : avance < 0.65 ? fases['Desarrollo'] : avance < 0.88 ? fases['SIT'] : fases['UAT'];

    // Hugo Castillo también trabaja en el proyecto general de Brisa Hoteles.
    {
      const hot = lineasReales.filter((l) => l.proy.codigo === 'PRJ-012');
      const hugo = porNombre.get('Hugo Castillo') ;
      const desde = sumarDias(hoy, -150) > hugo.alta ? sumarDias(hoy, -150) : hugo.alta;
      run('INSERT INTO asignaciones (persona_id, proyecto_id, perfil_id, desde, hasta) VALUES (?, ?, ?, ?, NULL)', hugo.id, hot[0].proyId, perfiles[hugo.perfil], desde);
      asignacionesDe.get(hugo.id) .push({ proyId: hot[0].proyId, lineas: hot, perfil: hugo.perfil, desde, hasta: null });
    }

    for (const p of personas) {
      if (NO_IMPUTAN.has(p.nombre)) continue; // no imputan horas
      // Vacaciones: un bloque de 5 a 10 días laborables en verano y algún día suelto.
      const vacaciones = new Set       ();
      const inicioVac = sumarDias(`${anio}-07-20`, entre(0, 30));
      let n = entre(5, 10);
      for (let f = inicioVac; n > 0 && f <= ayer; f = sumarDias(f, 1)) {
        if (diaSemana(f) < 5) {
          vacaciones.add(f);
          n--;
        }
      }
      if (rnd() < 0.4) vacaciones.add(sumarDias(hoy, -entre(10, 60)));

      for (const fecha of rangoFechas(inicioDatos, ayer)) {
        const cal = calendarios.get(`${p.oficina}-${fecha.slice(0, 4)}`) ;
        const ausencias                                                                                 = [];
        if (p.id === ausenciaLarga.persona && fecha >= ausenciaLarga.desde && diaSemana(fecha) < 5 && !cal.festivos.has(fecha)) {
          ausencias.push({ tipo: 'justificada', mh: null });
          insAus.run(p.id, fecha, 'justificada', null);
        } else if (vacaciones.has(fecha) && diaSemana(fecha) < 5 && !cal.festivos.has(fecha)) {
          ausencias.push({ tipo: 'vacaciones', mh: null });
          insAus.run(p.id, fecha, 'vacaciones', null);
        } else if (diaSemana(fecha) < 5 && rnd() < 0.006) {
          ausencias.push({ tipo: 'ausencia_legal', mh: horasAMh(3) });
          insAus.run(p.id, fecha, 'ausencia_legal', horasAMh(3));
        }
        const d = calcularDia({
          fecha,
          alta: p.alta,
          baja: null,
          plantilla: plantillas.get(p.jornada) ,
          calendario: cal,
          ausencias,
          imputadoMh: 0,
        });
        let objetivo = d.objetivoMh ?? 0;
        if (objetivo === 0) continue;
        // Los últimos días hay quien todavía no ha imputado.
        const diasAtras = Math.round((Date.parse(hoy) - Date.parse(fecha)) / 86400000);
        if (diasAtras <= 3 && rnd() < 0.18 * (4 - diasAtras)) continue;
        const r = rnd();
        if (r < 0.03) objetivo -= horasAMh(entre(1, 3));

        const activos = (asignacionesDe.get(p.id) ?? []).filter((a) => fecha >= a.desde && (a.hasta === null || fecha <= a.hasta));
        const reparto                                = [];
        // Reuniones transversales de vez en cuando.
        if (rnd() < 0.08 && transversal.length) {
          const t = horasAMh(1);
          reparto.push([transversal[rnd() < 0.7 ? 0 : 1], t, 'Reuniones']);
          objetivo -= t;
        }
        const repartoCliente = DEDICACION[p.nombre];
        if (repartoCliente) {
          // Reparte el día según su dedicación a cada cliente.
          for (const [cliente, pctDed] of repartoCliente) {
            const delCliente = activos.filter((a) => a.lineas[0].proy.cliente === cliente);
            if (delCliente.length) reparto.push([azar(azar(delCliente).lineas), Math.round((objetivo * pctDed) / 100 / 500) * 500, 'Ejecución']);
          }
        } else if (activos.length === 0) {
          reparto.push([transversal[1], objetivo, 'Ejecución']);
        } else if (activos.length === 1 || rnd() < 0.5) {
          const a = azar(activos);
          reparto.push([azar(a.lineas), objetivo, rnd() < 0.1 ? 'Reuniones' : 'Ejecución']);
        } else {
          const [a, b] = [activos[0], activos[1]];
          const parte = Math.round(objetivo * (0.3 + rnd() * 0.4) / 500) * 500;
          reparto.push([azar(a.lineas), parte, 'Ejecución'], [azar(b.lineas), objetivo - parte, rnd() < 0.2 ? 'Coordinación cross' : 'Ejecución']);
        }
        for (const [l, horas, act] of reparto) {
          if (horas <= 0) continue;
          const pr = l.proy;
          const total = pr.inicio - (pr.fin ?? 0);
          const avance = total > 0 ? (pr.inicio - diasAtras) / total : 0.5;
          const asig = activos.find((a) => a.proyId === l.proyId);
          const fase = pr.transversal ? null : act === 'Ejecución' && rnd() < 0.04 ? fases['Desarrollo'] : faseSegun(avance);
          insImp.run(
            p.id,
            fecha,
            l.id,
            fase,
            actividades[act],
            perfiles[p.perfil],
            horas,
            rnd() < 0.05 ? 'Revisión con cliente' : '',
          );
        }
      }
    }

    // ── Presupuestos, avances y ajustes ───────────────────────────────────
    const fechaInicio = (l           ) => sumarDias(hoy, -l.proy.inicio);
    const redondear5 = (x        ) => Math.max(5, Math.round(x / 5) * 5);
    const lauraId = id('Jordi Puig');
    const cons = (lineaId        ) =>
      get                ('SELECT COALESCE(SUM(mh), 0) AS mh FROM imputaciones WHERE linea_id = ?', lineaId) .mh;

    // Ajustes antes de fijar presupuestos, para que entren en el consumo.
    const porCodigo = (c        ) => lineasReales.find((l) => l.proy.codigo === c) ;
    const l3 = porCodigo('PRJ-002');
    const unaPersona = (lineaId        ) =>
      get                        ('SELECT persona_id FROM imputaciones WHERE linea_id = ? LIMIT 1', lineaId)?.persona_id ?? null;
    run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, fase_id, persona_id, origen, motivo, autor_id)
       VALUES (?, ?, ?, 'sin_registro', ?, ?, 'Revisión con el equipo', 'Horas de análisis que no se registraron', ?)`,
      l3.id, sumarDias(hoy, -45), horasAMh(10), fases['Definición'], unaPersona(l3.id), lauraId,
    );
    const l2 = porCodigo('PRJ-004');
    const l7 = porCodigo('PRJ-007');
    const grupo = 'T-' + Date.now().toString(36);
    run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, grupo, origen, motivo, autor_id)
       VALUES (?, ?, ?, 'traslado', ?, 'Reclasificación', 'Horas de Farmers imputadas por error en Medusa', ?)`,
      l2.id, sumarDias(hoy, -20), -horasAMh(16), grupo, lauraId,
    );
    run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, grupo, origen, motivo, autor_id)
       VALUES (?, ?, ?, 'traslado', ?, 'Reclasificación', 'Horas de Farmers imputadas por error en Medusa', ?)`,
      l7.id, sumarDias(hoy, -20), horasAMh(16), grupo, lauraId,
    );
    const l9 = porCodigo('PRJ-008');
    run(
      `INSERT INTO ajustes (linea_id, fecha, mh, tipo, origen, motivo, autor_id)
       VALUES (?, ?, ?, 'saldo_inicial', 'Hoja de seguimiento', 'Saldo previo a Tempo, sin desglose por persona ni fase', ?)`,
      l9.id, sumarDias(hoy, -150), horasAMh(434.2), ana,
    );

    const consTotal = (lineaId        ) =>
      cons(lineaId) + get                ('SELECT COALESCE(SUM(mh), 0) AS mh FROM ajustes WHERE linea_id = ?', lineaId) .mh;

    for (const l of lineasReales) {
      const def = l.def;
      if (l.proy.transversal) continue;
      const consumoMd = mdDesdeMh(consTotal(l.id), H);
      let mdFinal = def.ratio ? redondear5(consumoMd / def.ratio) : 60;
      const mdInicial = def.ampliacion ? mdFinal - def.ampliacion : mdFinal;
      const estim = def.estimacionFactor ? Math.round(mdInicial * def.estimacionFactor) : null;
      const v1 = run(
        `INSERT INTO esfuerzo_versiones (linea_id, numero, tipo, fecha, autor_id, motivo, md_contratados, estimacion_interna_md)
         VALUES (?, 1, 'inicial', ?, ?, 'Presupuesto inicial', ?, ?)`,
        l.id, fechaInicio(l), l.proy.responsable, mdInicial, estim,
      );
      // Desglose de la estimación interna por fase y perfil.
      if (estim) {
        const reparto                             = [
          ['Definición', 'PO', 0.12], ['Definición', 'Content', 0.03],
          ['Desarrollo', 'FE', 0.22], ['Desarrollo', 'BE', 0.22], ['Desarrollo', 'iOS', 0.04], ['Desarrollo', 'Android', 0.04],
          ['SIT', 'QA', 0.13], ['UAT', 'QA', 0.06], ['UAT', 'PO', 0.06],
        ];
        for (const [f, pf, w] of reparto) {
          run('INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh) VALUES (?, ?, ?, ?)', v1, fases[f], perfiles[pf], horasAMh(estim * w * H));
        }
        // El 8 % restante (gestión) queda pendiente de asignación.
      }
      if (def.ampliacion) {
        const f = sumarDias(hoy, -35);
        run(
          `INSERT INTO esfuerzo_versiones (linea_id, numero, tipo, fecha, autor_id, motivo, md_contratados, estimacion_interna_md)
           VALUES (?, 2, 'ampliacion', ?, ?, 'Ampliación: módulo de reservas', ?, ?)`,
          l.id, f, l.proy.responsable, mdFinal, estim !== null ? estim + def.ampliacion : null,
        );
        // Como en la aplicación, la nueva versión parte del desglose de la anterior (escalado a la ampliación).
        const v2 = get                ('SELECT id FROM esfuerzo_versiones WHERE linea_id = ? AND numero = 2', l.id) .id;
        const factor = estim ? (estim + def.ampliacion) / estim : 1;
        run('INSERT INTO estimacion_detalle (version_id, fase_id, perfil_id, mh) SELECT ?, fase_id, perfil_id, CAST(ROUND(mh * ?) AS INTEGER) FROM estimacion_detalle WHERE version_id = ?', v2, factor, v1);
      }
      if (def.avance !== undefined) {
        // Historial de avance: tres actualizaciones hasta el valor actual.
        const pasos = [0.35, 0.7, 1];
        pasos.forEach((k, i) => {
          const f = sumarDias(hoy, -(pasos.length - 1 - i) * 21 - (def.ultimoAvanceDias ?? 3));
          if (f < fechaInicio(l)) return;
          run(
            'INSERT INTO avances (linea_id, fecha, pct, nota, autor_id) VALUES (?, ?, ?, ?, ?)',
            l.id, f, Math.round(def.avance  * k), i === pasos.length - 1 ? 'Revisión quincenal con el equipo' : '', l.proy.autorAvance ?? l.proy.responsable,
          );
        });
      }
    }

    // El historial de avances queda validado por el Manager del squad; el último de PRJ-001 está
    // pendiente de validar, para ver el flujo en la demo.
    run(
      `UPDATE avances SET validador_id = COALESCE((SELECT s.manager_id FROM lineas l JOIN proyecto_squads pq ON pq.proyecto_id = l.proyecto_id
         JOIN squads s ON s.id = pq.squad_id WHERE l.id = avances.linea_id LIMIT 1), ?), validado_ts = datetime('now')`,
      ana,
    );
    for (const l of lineasReales.filter((x) => x.proy.codigo === 'PRJ-001')) {
      run(
        `UPDATE avances SET estado = 'pendiente', validador_id = NULL, validado_ts = NULL
         WHERE id = (SELECT id FROM avances WHERE linea_id = ? ORDER BY fecha DESC, id DESC LIMIT 1)`,
        l.id,
      );
    }

    // Desvíos: el Manager ya aprobó las propuestas salvo la de Fenix, que queda pendiente (y Dragons,
    // cuyo último avance está sin validar); en Davinci la ajustó. En Farmers añadió desvío positivo
    // a mano para compensar el de Fenix.
    const ayerDesvio = sumarDias(hoy, -3);
    for (const l of cargarLineas({ proyectos: 'todos' })) {
      if (!l.propuestaPendiente || l.proyecto.codigo === 'PRJ-002' || l.avance?.estado === 'pendiente') continue;
      const propuesto = l.desvio.propuestaMh ;
      const ajustado = l.proyecto.codigo === 'PRJ-003' ? Math.round((propuesto * 0.8) / 1000) * 1000 : propuesto;
      run(
        'INSERT INTO desvios (linea_id, fecha, mh, tipo, avance_id, propuesto_mh, motivo, autor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        l.id, ayerDesvio, ajustado, 'propuesta', l.avanceValidado .id, propuesto,
        ajustado === propuesto ? '' : 'Parte del exceso es de la ampliación: se ajusta al presentarlo al cliente', l.proyecto.responsable_id ?? ana,
      );
    }
    for (const l of lineasReales.filter((x) => x.proy.codigo === 'PRJ-007')) {
      run(
        'INSERT INTO desvios (linea_id, fecha, mh, tipo, motivo, autor_id) VALUES (?, ?, ?, ?, ?, ?)',
        l.id, ayerDesvio, horasAMh(5 * H), 'manual', 'Dejar margen de horas para compensar el desvío de Fenix', ana,
      );
    }

    // Responsable de avance de cada proyecto: el PO de su squad.
    asignarResponsablesAvancePorDefecto(ana);

    run(
      "INSERT INTO auditoria (autor_id, entidad, accion, motivo) VALUES (?, 'sistema', 'datos_demo', 'Carga de datos de demostración')",
      ana,
    );
  });
  invalidarCaches();
}

function estaVacia()          {
  return (get               ('SELECT COUNT(*) AS n FROM personas')?.n ?? 0) === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const t = Date.now();
  await enUnidad(() => sembrar());
  const n = (t        ) => get               (`SELECT COUNT(*) AS n FROM ${t}`) .n;
  console.log(
    `Datos de demostración cargados en ${Date.now() - t} ms: ${n('personas')} personas, ${n('proyectos')} proyectos, ${n('imputaciones')} imputaciones.`,
  );
}

  Object.defineProperty(__exports, "sembrar", { enumerable: true, get: () => sembrar });
  Object.defineProperty(__exports, "estaVacia", { enumerable: true, get: () => estaVacia });
};
fabricas["server.js"] = async function (__cargar, __exports) {
  const crearApp = (await __cargar("app.js"))["crearApp"];
  const enUnidad = (await __cargar("db.js"))["enUnidad"];
  const estaVacia = (await __cargar("seed.js"))["estaVacia"];
  const sembrar = (await __cargar("seed.js"))["sembrar"];
  const modoDemo = (await __cargar("servicios/acceso.js"))["modoDemo"];







// Por defecto solo se escucha en este equipo. Para probarla desde otros de la misma red:
// TEMPO_HOST=0.0.0.0 con TEMPO_USUARIO y TEMPO_CLAVE. Sin usuario y contraseña de entrada
// solo arranca si se pide expresamente con TEMPO_SIN_CLAVE=1 (por ejemplo, una demo con datos ficticios).
// En Grok Build (CURSOR_APP_ID) el hosting asigna el puerto y HTTPS; Tempo sigue pidiendo su usuario y contraseña.
const publicado = Boolean(process.env.CURSOR_APP_ID) || process.env.NODE_ENV === 'production';
if (publicado && process.env.TEMPO_DEMO === '1') {
  console.error('TEMPO_DEMO no se puede usar en la versión publicada');
  process.exit(1);
}
const host = process.env.TEMPO_HOST ?? (publicado ? '0.0.0.0' : '127.0.0.1');
const acceso = process.env.TEMPO_USUARIO && process.env.TEMPO_CLAVE ? { usuario: process.env.TEMPO_USUARIO, clave: process.env.TEMPO_CLAVE } : undefined;
if (!publicado && !['127.0.0.1', 'localhost', '::1'].includes(host) && !acceso) {
  if (process.env.TEMPO_SIN_CLAVE !== '1') {
    console.error('Para abrirla en la red hace falta TEMPO_USUARIO y TEMPO_CLAVE (o TEMPO_SIN_CLAVE=1 para abrirla sin ellos)');
    process.exit(1);
  }
  console.warn('Atención: abierta en la red sin usuario ni contraseña de entrada. Cualquiera de la red puede entrar.');
}

// El hosting puede invocar este manejador sin tener el resto de ficheros en disco.
const __default = crearApp(acceso);

async function iniciar(puerto        ) {
  // Los datos ficticios solo se cargan en modo demo; la versión real empieza vacía (ver README).
  await enUnidad(() => {
    if (estaVacia() && modoDemo()) {
      console.log('Base de datos vacía: cargando datos de demostración…');
      sembrar();
    }
  });
  const manejador = crearApp(acceso);
  const servidor = createServer(manejador).listen(puerto, host);
  // Los navegadores pueden resolver "localhost" a la dirección IPv6: se escucha también ahí,
  // solo en local. Si el equipo no tiene IPv6 (o el puerto ya está cogido), se ignora.
  servidor.on('listening', () => {
    const real = (servidor.address()                    ).port;
    const v6 = createServer(manejador).listen(real, '::1').on('error', () => {});
    servidor.on('close', () => v6.close());
  });
  return servidor;
}

// En local, arranca si se lanza este fichero o server.js. En Vercel y en Grok Build el hosting
// invoca el manejador exportado: no hay que abrir otro puerto.
const lanzado = process.argv[1] ?? '';
const enHosting = Boolean(process.env.CURSOR_APP_ID) || Boolean(process.env.VERCEL);
const arrancar = !enHosting && (lanzado === fileURLToPath(import.meta.url) || lanzado.endsWith('/server.js') || lanzado.endsWith('/server.ts'));
if (arrancar) {
  const puerto = Number(process.env.PORT ?? 3000);
  (await iniciar(puerto))
    .on('listening', () => console.log(`Tempo en http://localhost:${puerto}`))
    .on('error', (e                       ) => {
      console.error(e.code === 'EADDRINUSE' ? `El puerto ${puerto} está ocupado. Prueba con: PORT=4000 npm start` : e);
      process.exit(1);
    });
}

  Object.defineProperty(__exports, "iniciar", { enumerable: true, get: () => iniciar });
  Object.defineProperty(__exports, "default", { enumerable: true, get: () => __default });
};
fabricas["servicios/acceso.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const auditar = (await __cargar("db.js"))["auditar"];
  const enUnidad = (await __cargar("db.js"))["enUnidad"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
// Acceso con usuario (nombre.apellido) y contraseña, sin servicios de pago ni envío de correos:
// - Nadie se da de alta solo: un Admin crea a la persona y le genera un enlace de un solo uso que
//   caduca para que ponga su contraseña; se lo pasa por Teams o en persona. Igual para cambiarla.
// - Las contraseñas se guardan cifradas con scrypt (node:crypto), con sal propia.
// - Tras 5 intentos fallidos seguidos, el usuario queda bloqueado 15 minutos.
// - Tras 20 intentos fallidos desde la misma dirección de red, esa dirección queda bloqueada 15 minutos.
// - «¿Has olvidado tu contraseña?» deja un aviso a los Admins.
// - El modo demo (elegir la persona sin contraseña) solo existe si se arranca con TEMPO_DEMO=1.


                                                 


const LONGITUD_MINIMA = 10;
const HORAS_ENLACE = 72;
const MAX_FALLOS = 5;
const MAX_FALLOS_IP = 20;
const BLOQUEO_MS = 15 * 60 * 1000;
const publicado = Boolean(process.env.CURSOR_APP_ID) || Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production';

const b64 = (b        ) => b.toString('base64url');

function cifrarClave(clave        )         {
  const sal = randomBytes(16);
  return `scrypt$${b64(sal)}$${b64(scryptSync(clave, sal, 64))}`;
}

function claveCorrecta(clave        , guardada        )          {
  const [alg, sal, hash] = guardada.split('$');
  if (alg !== 'scrypt' || !sal || !hash) return false;
  const esperado = Buffer.from(hash, 'base64url');
  const dado = scryptSync(clave, Buffer.from(sal, 'base64url'), esperado.length);
  return timingSafeEqual(dado, esperado);
}

// Para que un usuario que no existe tarde lo mismo que uno que sí.
const CLAVE_FALSA = cifrarClave(randomBytes(12).toString('hex'));

// Validación de una contraseña nueva. Devuelve el motivo si no vale.
function problemaClave(clave        , repetida        , usuario        )                {
  if (clave !== repetida) return 'Las dos contraseñas no coinciden';
  if (clave.length < LONGITUD_MINIMA) return `La contraseña debe tener al menos ${LONGITUD_MINIMA} caracteres`;
  const c = clave.toLowerCase();
  if (c.includes(usuario.toLowerCase()) || usuario.split(/[._-]/).some((parte) => parte.length >= 3 && c.includes(parte))) return 'La contraseña no puede contener tu usuario ni tu nombre';
  return null;
}

// Usuario propuesto a partir del nombre: la primera palabra y la siguiente que no sea una partícula
// («Ana de la Fuente» → ana.fuente). Es solo una propuesta: el Admin la puede cambiar.
const PARTICULAS = new Set(['de', 'del', 'la', 'las', 'los', 'y']);
function usuarioPropuesto(nombre        )         {
  const partes = nombre
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const apellido = partes.slice(1).find((x) => !PARTICULAS.has(x));
  return apellido ? `${partes[0]}.${apellido}` : partes[0] ?? '';
}

const usuarioValido = (u        ) => /^[a-z0-9][a-z0-9._-]{1,39}$/.test(u);

// ── Entrar ─────────────────────────────────────────────────────────────────

const fallosDe = (usuario        ) => get                              ('SELECT n, hasta FROM intentos_entrada WHERE usuario = ?', usuario);
const fallosIpDe = (ip        ) => get                              ('SELECT n, hasta FROM intentos_entrada_ip WHERE ip = ?', ip);
const olvidarFallo = (usuario        ) => run('DELETE FROM intentos_entrada WHERE usuario = ?', usuario);
const bloqueado = (f                                          , max        ) => Boolean(f && f.n >= max && Date.now() < f.hasta);

const normalizarIp = (ip        ) => ip.replace(/^::ffff:/i, '').trim().slice(0, 80) || 'desconocida';

// Dirección de quien entra. En la versión publicada el hosting pone la IP real al final de
// X-Forwarded-For; en local se usa la de la conexión, para que no se pueda falsear la cabecera.
function ipDePeticion(req                 )         {
  if (publicado) {
    const xf = req.headers['x-forwarded-for'];
    const lista = (Array.isArray(xf) ? xf.join(',') : (xf ?? ''))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (lista.length) return normalizarIp(lista[lista.length - 1] );
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return normalizarIp(real);
  }
  return normalizarIp(req.socket.remoteAddress ?? 'desconocida');
}

function anotarFalloIp(ip        , fi                                          )       {
  const ahora = Date.now();
  const ni = fi && ahora < fi.hasta ? fi.n + 1 : 1;
  run('DELETE FROM intentos_entrada_ip WHERE hasta < ?', ahora);
  run('INSERT INTO intentos_entrada_ip (ip, n, hasta) VALUES (?, ?, ?) ON CONFLICT(ip) DO UPDATE SET n = excluded.n, hasta = excluded.hasta', ip, ni, ahora + BLOQUEO_MS);
}

                                                                                             

function comprobarLogin(usuarioDado        , clave        , ipDada = '')                 {
  const usuario = usuarioDado.trim().toLowerCase();
  const ip = normalizarIp(ipDada);
  const generico = { ok: false         , motivo: 'Usuario o contraseña incorrectos' };
  const demasiados = { ok: false         , motivo: 'Demasiados intentos fallidos: vuelve a probar dentro de 15 minutos' };
  if (!usuario || !clave || usuario.length > 60) return generico;
  const f = fallosDe(usuario);
  const fi = fallosIpDe(ip);
  if (bloqueado(fi, MAX_FALLOS_IP)) return demasiados;
  if (bloqueado(f, MAX_FALLOS)) {
    anotarFalloIp(ip, fi);
    return demasiados;
  }
  const p = get                                           ("SELECT id, clave_hash FROM personas WHERE usuario = ? AND (baja IS NULL OR baja >= date('now'))", usuario);
  const correcta = claveCorrecta(clave, p?.clave_hash ?? CLAVE_FALSA) && !!p?.clave_hash;
  if (!correcta) {
    const ahora = Date.now();
    const n = f && ahora < f.hasta ? f.n + 1 : 1;
    run('DELETE FROM intentos_entrada WHERE hasta < ?', ahora);
    run('INSERT INTO intentos_entrada (usuario, n, hasta) VALUES (?, ?, ?) ON CONFLICT(usuario) DO UPDATE SET n = excluded.n, hasta = excluded.hasta', usuario, n, ahora + BLOQUEO_MS);
    anotarFalloIp(ip, fi);
    return generico;
  }
  if (f) olvidarFallo(usuario);
  return { ok: true, personaId: p .id };
}

// Solo para tests: olvida los intentos fallidos.
const olvidarFallos = () =>
  enUnidad(() => {
    run('DELETE FROM intentos_entrada');
    run('DELETE FROM intentos_entrada_ip');
  });

// ── Enlaces para crear o cambiar la contraseña ─────────────────────────────

const hashToken = (t        ) => createHash('sha256').update(t).digest('hex');

// Genera un enlace nuevo (anula los anteriores sin usar) y marca atendidas sus solicitudes.
function generarEnlace(personaId        , autorId        )                                    {
  const token = randomBytes(32).toString('base64url');
  const expira = new Date(Date.now() + HORAS_ENLACE * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
  tx(() => {
    run("UPDATE enlaces_clave SET usado = datetime('now') WHERE persona_id = ? AND usado IS NULL", personaId);
    const id = run('INSERT INTO enlaces_clave (persona_id, token_hash, expira, autor_id) VALUES (?, ?, ?, ?)', personaId, hashToken(token), expira, autorId);
    run("UPDATE solicitudes_clave SET atendida = datetime('now') WHERE persona_id = ? AND atendida IS NULL", personaId);
    auditar({ autorId, entidad: 'acceso', entidadId: id, accion: 'enlace de contraseña', despues: { persona_id: personaId, expira } });
  });
  return { token, expira };
}

function enlaceValido(token        )                                                                                  {
  return get(
    `SELECT e.id, e.persona_id, p.nombre, p.usuario FROM enlaces_clave e JOIN personas p ON p.id = e.persona_id
     WHERE e.token_hash = ? AND e.usado IS NULL AND e.expira > datetime('now') AND (p.baja IS NULL OR p.baja >= date('now'))`,
    hashToken(token),
  );
}

// Guarda la contraseña nueva con un enlace válido; cierra las sesiones abiertas de esa persona.
function usarEnlace(token        , clave        , repetida        )                                                                {
  const e = enlaceValido(token);
  if (!e) return { ok: false, motivo: 'El enlace no es válido, ya se ha usado o ha caducado. Pide otro a un Admin.' };
  const problema = problemaClave(clave, repetida, e.usuario);
  if (problema) return { ok: false, motivo: problema };
  tx(() => {
    run('UPDATE personas SET clave_hash = ? WHERE id = ?', cifrarClave(clave), e.persona_id);
    run("UPDATE enlaces_clave SET usado = datetime('now') WHERE id = ?", e.id);
    run('DELETE FROM sesiones WHERE persona_id = ?', e.persona_id);
    auditar({ autorId: e.persona_id, entidad: 'acceso', entidadId: e.persona_id, accion: 'contraseña guardada', motivo: 'Con enlace de un solo uso' });
  });
  olvidarFallo(e.usuario);
  return { ok: true, usuario: e.usuario };
}

// Cambio de la propia contraseña, sabiendo la actual.
// Cierra las demás sesiones de la persona (deja la de quien la cambia).
function cambiarClave(personaId        , actual        , nueva        , repetida        , sesionActual = '')                {
  const p = get                                                ('SELECT usuario, clave_hash FROM personas WHERE id = ?', personaId);
  if (!p) return 'Persona no encontrada';
  if (p.clave_hash && !claveCorrecta(actual, p.clave_hash)) return 'La contraseña actual no es correcta';
  const problema = problemaClave(nueva, repetida, p.usuario);
  if (problema) return problema;
  tx(() => {
    run('UPDATE personas SET clave_hash = ? WHERE id = ?', cifrarClave(nueva), personaId);
    run('DELETE FROM sesiones WHERE persona_id = ? AND token <> ?', personaId, sesionActual);
    auditar({ autorId: personaId, entidad: 'acceso', entidadId: personaId, accion: 'contraseña cambiada' });
  });
  return null;
}

// ── «¿Has olvidado tu contraseña?» ─────────────────────────────────────────

// Si el usuario existe, deja una solicitud para los Admins (una pendiente por persona). La respuesta
// a quien la pide es siempre la misma, exista o no el usuario.
function solicitarClave(usuarioDado        )       {
  const p = get                ("SELECT id FROM personas WHERE usuario = ? AND (baja IS NULL OR baja >= date('now'))", usuarioDado.trim().toLowerCase());
  if (!p || get('SELECT 1 FROM solicitudes_clave WHERE persona_id = ? AND atendida IS NULL', p.id)) return;
  tx(() => {
    const id = run('INSERT INTO solicitudes_clave (persona_id) VALUES (?)', p.id);
    auditar({ autorId: null, entidad: 'acceso', entidadId: id, accion: 'solicitud de contraseña', despues: { persona_id: p.id } });
  });
}

function solicitudesPendientes()                                                           {
  return all(
    `SELECT s.persona_id, p.nombre, s.creado FROM solicitudes_clave s JOIN personas p ON p.id = s.persona_id
     WHERE s.atendida IS NULL ORDER BY s.creado`,
  );
}

// ── Estado y modo demo ─────────────────────────────────────────────────────

                                                             

function estadosAcceso()                            {
  return new Map(
    all                                      (
      `SELECT p.id, CASE WHEN p.clave_hash IS NOT NULL THEN 'activo'
         WHEN EXISTS (SELECT 1 FROM enlaces_clave e WHERE e.persona_id = p.id AND e.usado IS NULL AND e.expira > datetime('now')) THEN 'enlace'
         ELSE 'sin_clave' END AS estado FROM personas p`,
    ).map((r) => [r.id, r.estado]),
  );
}

const TEXTO_ACCESO                               = { activo: 'Con contraseña', enlace: 'Enlace enviado', sin_clave: 'Sin contraseña' };

// Entrar eligiendo la persona, sin contraseña: solo para probar con datos ficticios. Nunca se activa
// desde la aplicación, para que no se pueda encender por error en la versión publicada.
const modoDemo = () => process.env.TEMPO_DEMO === '1';

  Object.defineProperty(__exports, "LONGITUD_MINIMA", { enumerable: true, get: () => LONGITUD_MINIMA });
  Object.defineProperty(__exports, "cifrarClave", { enumerable: true, get: () => cifrarClave });
  Object.defineProperty(__exports, "problemaClave", { enumerable: true, get: () => problemaClave });
  Object.defineProperty(__exports, "usuarioPropuesto", { enumerable: true, get: () => usuarioPropuesto });
  Object.defineProperty(__exports, "usuarioValido", { enumerable: true, get: () => usuarioValido });
  Object.defineProperty(__exports, "ipDePeticion", { enumerable: true, get: () => ipDePeticion });
  Object.defineProperty(__exports, "comprobarLogin", { enumerable: true, get: () => comprobarLogin });
  Object.defineProperty(__exports, "olvidarFallos", { enumerable: true, get: () => olvidarFallos });
  Object.defineProperty(__exports, "generarEnlace", { enumerable: true, get: () => generarEnlace });
  Object.defineProperty(__exports, "enlaceValido", { enumerable: true, get: () => enlaceValido });
  Object.defineProperty(__exports, "usarEnlace", { enumerable: true, get: () => usarEnlace });
  Object.defineProperty(__exports, "cambiarClave", { enumerable: true, get: () => cambiarClave });
  Object.defineProperty(__exports, "solicitarClave", { enumerable: true, get: () => solicitarClave });
  Object.defineProperty(__exports, "solicitudesPendientes", { enumerable: true, get: () => solicitudesPendientes });
  Object.defineProperty(__exports, "estadosAcceso", { enumerable: true, get: () => estadosAcceso });
  Object.defineProperty(__exports, "TEXTO_ACCESO", { enumerable: true, get: () => TEXTO_ACCESO });
  Object.defineProperty(__exports, "modoDemo", { enumerable: true, get: () => modoDemo });
};
fabricas["servicios/avances.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const auditar = (await __cargar("db.js"))["auditar"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
  const esManager = (await __cargar("auth.js"))["esManager"];
  const proyectosVisibles = (await __cargar("auth.js"))["proyectosVisibles"];
  const puedeAvance = (await __cargar("auth.js"))["puedeAvance"];
  const veEquipo = (await __cargar("auth.js"))["veEquipo"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const cargarLineas = (await __cargar("servicios/proyectos.js"))["cargarLineas"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const lunesDe = (await __cargar("domain/fechas.js"))["lunesDe"];
// Registro del % de avance real de una línea (entregables). El del Manager nace validado; el del
// Lead queda pendiente de validar (pero ya cuenta). Si quien lo registra puso el último avance de esa
// línea esta misma semana y sigue siendo corregible, se corrige ese en lugar de añadir otro (para
// arreglar un error): el del Lead mientras esté pendiente de validar; el del Manager, siempre.







                                                                                                    

// Último avance de la línea si lo puso esta persona esta semana y aún se puede corregir. Un avance
// del Lead ya validado (o corregido) por un Manager no se toca: cambiarlo crea uno nuevo.
function avanceCorregible(personaId        , lineaId        , manager         )                      {
  const ultimo = get                                     (
    "SELECT id, pct, fecha, nota, estado, autor_id FROM avances WHERE linea_id = ? AND estado <> 'rechazado' ORDER BY fecha DESC, id DESC LIMIT 1",
    lineaId,
  );
  if (!ultimo || ultimo.autor_id !== personaId || ultimo.fecha < lunesDe(hoyMadrid())) return null;
  return manager || ultimo.estado === 'pendiente' ? ultimo : null;
}

function registrarAvance(u         , linea                                                     , pct        , nota        , fecha        = hoyMadrid())                                     {
  const manager = esManager(u);
  const estado = manager ? 'validado' : 'pendiente';
  return tx(() => {
    const previo = avanceCorregible(u.id, linea.id, manager);
    if (previo) {
      run(
        `UPDATE avances SET pct = ?, nota = ?, fecha = ?, estado = ?, pct_original = NULL, validador_id = ?, validado_ts = ${manager ? "datetime('now')" : 'NULL'}, motivo_validacion = '' WHERE id = ?`,
        pct, nota, fecha, estado, manager ? u.id : null, previo.id,
      );
      auditar({ autorId: u.id, entidad: 'avance', entidadId: previo.id, proyectoId: linea.proyecto_id, accion: 'corregir', antes: { pct: previo.pct, estado: previo.estado }, despues: { linea: linea.nombre, pct, estado }, motivo: nota });
      return { id: previo.id, corregido: true };
    }
    const id = run(
      `INSERT INTO avances (linea_id, fecha, pct, nota, autor_id, estado, validador_id, validado_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ${manager ? "datetime('now')" : 'NULL'})`,
      linea.id, fecha, pct, nota, u.id, estado, manager ? u.id : null,
    );
    auditar({ autorId: u.id, entidad: 'avance', entidadId: id, proyectoId: linea.proyecto_id, accion: manager ? 'actualizar' : 'enviar para validar', despues: { linea: linea.nombre, pct }, motivo: nota });
    return { id, corregido: false };
  });
}

// Líneas en las que la persona registra avance: entregables activos de proyectos en curso que puede
// actualizar (el Lead, los de su ámbito con avance semanal; el Manager, todos).
function lineasDeAvance(u         )          {
  return cargarLineas({ proyectos: proyectosVisibles(u) })
    .filter((l) => l.modalidad === 'entregable' && l.activo && l.proyecto.estado === 'en_curso' && !l.proyecto.transversal)
    .filter((l) => puedeAvance(u, l.proyecto_id));
}

// Líneas con avance semanal a las que les falta el % de esta semana (para la bolita del menú).
function avancesQueFaltan(u         )         {
  if (!veEquipo(u)) return 0;
  const lunes = lunesDe(hoyMadrid());
  return lineasDeAvance(u).filter((l) => l.proyecto.avance_semanal && (!l.avance || l.avance.fecha < lunes)).length;
}

// Decisión del Manager sobre un avance pendiente de un Lead: validarlo tal cual o ajustarlo (queda
// validado con el % del Manager, se guarda el original y el Lead lo ve como aviso, sin tener que hacer
// nada). «rechazar» se mantiene para datos antiguos, pero las pantallas ya no lo ofrecen.
function decidirAvance(
  u         ,
  avanceId        ,
  accion                                     ,
  opts                                           = {},
)         {
  const a = get                                                                  (
    'SELECT a.id, a.pct, a.estado, l.proyecto_id FROM avances a JOIN lineas l ON l.id = a.linea_id WHERE a.id = ?',
    avanceId,
  );
  if (!a) throw peticionInvalida('Avance no válido');
  if (a.estado !== 'pendiente') throw peticionInvalida('Ese avance ya está validado o rechazado');
  const motivo = (opts.motivo ?? '').trim();
  return tx(() => {
    if (accion === 'rechazar') {
      if (!motivo) throw peticionInvalida('Indica el motivo del rechazo');
      run("UPDATE avances SET estado = 'rechazado', validador_id = ?, validado_ts = datetime('now'), motivo_validacion = ? WHERE id = ?", u.id, motivo, a.id);
      auditar({ autorId: u.id, entidad: 'avance', entidadId: a.id, proyectoId: a.proyecto_id, accion: 'rechazar', antes: { pct: a.pct }, motivo });
      return `Avance de ${a.pct} % rechazado: deja de contar y el Lead tendrá que volver a introducirlo.`;
    }
    if (accion === 'corregir') {
      const v = opts.pct ?? null;
      if (v === null || v < 0 || v > 100) throw peticionInvalida('El avance debe estar entre 0 y 100');
      run("UPDATE avances SET estado = 'validado', pct_original = pct, pct = ?, validador_id = ?, validado_ts = datetime('now'), motivo_validacion = ? WHERE id = ?", v, u.id, motivo, a.id);
      auditar({ autorId: u.id, entidad: 'avance', entidadId: a.id, proyectoId: a.proyecto_id, accion: 'ajustar y validar', antes: { pct: a.pct }, despues: { pct: v }, motivo });
      return `Avance ajustado de ${a.pct} % a ${v} % y validado. El Lead lo verá en sus avisos.`;
    }
    run("UPDATE avances SET estado = 'validado', validador_id = ?, validado_ts = datetime('now'), motivo_validacion = ? WHERE id = ?", u.id, motivo, a.id);
    auditar({ autorId: u.id, entidad: 'avance', entidadId: a.id, proyectoId: a.proyecto_id, accion: 'validar', despues: { pct: a.pct }, motivo });
    return `Avance de ${a.pct} % validado.`;
  });
}

// Responsable de avance por defecto: el Lead con perfil PO del squad del proyecto (si está en varios
// squads, el del primero que tenga un único PO). Solo para proyectos sin responsable; sin PO, se
// quedan sin asignar (lo ponen los Leads de sus squads). Devuelve las asignaciones hechas.
function asignarResponsablesAvancePorDefecto(autorId               )                                              {
  const hoy = hoyMadrid();
  const hechas                                              = [];
  const proyectos = all                                (
    "SELECT id, nombre FROM proyectos WHERE transversal = 0 AND responsable_avance_id IS NULL AND estado NOT IN ('cerrado', 'cancelado') ORDER BY id",
  );
  for (const p of proyectos) {
    const squads = all                      ('SELECT squad_id FROM proyecto_squads WHERE proyecto_id = ? ORDER BY squad_id', p.id);
    for (const { squad_id } of squads) {
      const pos = all                                (
        `SELECT DISTINCT pe.id, pe.nombre FROM persona_squads ps JOIN personas pe ON pe.id = ps.persona_id JOIN catalogo c ON c.id = pe.perfil_id
         WHERE ps.squad_id = ? AND pe.rol = 'lead' AND c.nombre = 'PO' AND ps.desde <= ?2 AND (ps.hasta IS NULL OR ps.hasta >= ?2)
           AND (pe.baja IS NULL OR pe.baja >= ?2)`,
        squad_id,
        hoy,
      );
      if (pos.length !== 1) continue;
      run('UPDATE proyectos SET responsable_avance_id = ? WHERE id = ?', pos[0].id, p.id);
      auditar({ autorId, entidad: 'proyecto', entidadId: p.id, proyectoId: p.id, accion: 'responsable de avance', despues: { responsable_avance_id: pos[0].id, nombre: pos[0].nombre }, motivo: 'Por defecto: el PO de su squad' });
      hechas.push({ proyecto: p.nombre, responsable: pos[0].nombre });
      break;
    }
  }
  return hechas;
}

  Object.defineProperty(__exports, "avanceCorregible", { enumerable: true, get: () => avanceCorregible });
  Object.defineProperty(__exports, "registrarAvance", { enumerable: true, get: () => registrarAvance });
  Object.defineProperty(__exports, "lineasDeAvance", { enumerable: true, get: () => lineasDeAvance });
  Object.defineProperty(__exports, "avancesQueFaltan", { enumerable: true, get: () => avancesQueFaltan });
  Object.defineProperty(__exports, "decidirAvance", { enumerable: true, get: () => decidirAvance });
  Object.defineProperty(__exports, "asignarResponsablesAvancePorDefecto", { enumerable: true, get: () => asignarResponsablesAvancePorDefecto });
};
fabricas["servicios/avisos.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const config = (await __cargar("db.js"))["config"];
  const equipoVisible = (await __cargar("auth.js"))["equipoVisible"];
  const proyectosVisibles = (await __cargar("auth.js"))["proyectosVisibles"];
  const puede = (await __cargar("auth.js"))["puede"];
  const veEquipo = (await __cargar("auth.js"))["veEquipo"];
  const html = (await __cargar("html.js"))["html"];
  const md = (await __cargar("html.js"))["md"];
  const pct = (await __cargar("html.js"))["pct"];
  const horas = (await __cargar("html.js"))["horas"];
  const fecha = (await __cargar("html.js"))["fecha"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const horaMadrid = (await __cargar("domain/fechas.js"))["horaMadrid"];
  const sumarDias = (await __cargar("domain/fechas.js"))["sumarDias"];
  const lunesDe = (await __cargar("domain/fechas.js"))["lunesDe"];
  const formatFecha = (await __cargar("domain/fechas.js"))["formatFecha"];
  const avanceSemanalVencido = (await __cargar("domain/fechas.js"))["avanceSemanalVencido"];
  const diasPersona = (await __cargar("servicios/cumplimiento.js"))["diasPersona"];
  const cargarLineas = (await __cargar("servicios/proyectos.js"))["cargarLineas"];
  const lineasDeAvance = (await __cargar("servicios/avances.js"))["lineasDeAvance"];
  const solicitudesPendientes = (await __cargar("servicios/acceso.js"))["solicitudesPendientes"];
// Avisos dentro de la aplicación (RF24, RF37). Se calculan al consultarlos, explican su causa
// y solo incluyen lo que la persona tiene permiso para ver. Los usa la página de avisos y el
// contador del menú.


                                          








                                                                                                                         

function calcularAvisos(u         )          {
  const avisos          = [];
  const hoy = hoyMadrid();
  const plazo = Number(config('plazo_imputacion_dias') ?? 2);
  const limite = sumarDias(hoy, -plazo);

  // Horas pendientes propias, pasado el plazo de imputación. No se avisa de días futuros,
  // festivos, vacaciones ni ausencias que cubran toda la jornada (son días exentos).
  const propios = diasPersona(u.id, sumarDias(hoy, -60), limite).filter((d) => d.estado === 'pendiente');
  for (const d of propios.slice(-10).reverse()) {
    avisos.push({
      tono: 'mal',
      tipo: 'Horas pendientes',
      texto: html`Te faltan ${horas(d.pendienteMh)} h el ${formatFecha(d.fecha)}`,
      causa: `Objetivo ${horas(d.objetivoMh)} h según tu jornada y calendario; imputadas ${horas(d.imputadoMh)} h. Plazo de imputación: ${plazo} días.`,
      enlace: `/mis-horas?semana=${lunesDe(d.fecha)}`,
    });
  }
  const sinConfig = diasPersona(u.id, sumarDias(hoy, -14), hoy).filter((d) => d.estado === 'sin_configurar');
  if (sinConfig.length) {
    avisos.push({ tono: 'aviso', tipo: 'Configuración', texto: `${sinConfig.length} días recientes sin configuración laboral`, causa: sinConfig[0].avisos.join(' · '), enlace: '/mi-calendario' });
  }

  // Avance semanal: hay que actualizar el % antes del jueves a las 12:00. A cada Lead solo le avisan
  // los que él puede poner (los suyos como responsable de avance o, sin responsable, los de su squad);
  // al Manager, todos. Es la misma cuenta que la bolita de «Avance semanal» del menú.
  if (veEquipo(u)) {
    const lunes = lunesDe(hoy);
    const vencido = avanceSemanalVencido(hoy, horaMadrid());
    const semanales = lineasDeAvance(u).filter((l) => l.proyecto.avance_semanal && (!l.avance || l.avance.fecha < lunes));
    const nombreDe = (l                            ) => `${l.proyecto.nombre}${l.nombre !== 'General' ? ` · ${l.nombre}` : ''}`;
    // Hasta tres, uno por entregable; si son más, uno solo con el número (la lista está en «Avance semanal»).
    if (semanales.length > 3) {
      avisos.push({
        tono: vencido ? 'mal' : 'aviso',
        tipo: 'Avance semanal',
        texto: `Faltan ${semanales.length} avances de esta semana${vencido ? ': fuera de plazo' : ', antes del jueves a las 12:00'}`,
        causa: `${semanales.slice(0, 5).map(nombreDe).join(', ')}${semanales.length > 5 ? '…' : ''}`,
        enlace: '/avance',
      });
    } else {
      for (const l of semanales) {
        avisos.push({
          tono: vencido ? 'mal' : 'aviso',
          tipo: 'Avance semanal',
          texto: html`${nombreDe(l)}: ${vencido ? 'fuera de plazo, falta el % de avance de esta semana' : 'actualiza el % de avance antes del jueves a las 12:00'}`,
          causa: `Proyecto con avance semanal. Último avance: ${l.avance ? `${formatFecha(l.avance.fecha)} (${l.avance.pct} %)` : 'ninguno'}.`,
          enlace: '/avance',
        });
      }
    }
  }

  // Avances introducidos por Leads pendientes de validar: los ve cualquier Manager, primero los
  // de los squads que tiene asignados.
  if (puede(u, 'gestion')) {
    const pendientesValidar = all                                                                                                                                                         (
      `SELECT p.id AS proyecto_id, p.codigo, p.nombre AS proyecto, l.nombre AS linea, a.pct, a.fecha, au.nombre AS autor,
         (SELECT GROUP_CONCAT(s.nombre, ', ') FROM proyecto_squads pq JOIN squads s ON s.id = pq.squad_id WHERE pq.proyecto_id = p.id) AS squads,
         EXISTS (SELECT 1 FROM proyecto_squads pq JOIN squads s ON s.id = pq.squad_id WHERE pq.proyecto_id = p.id AND s.manager_id = ?) AS mio
       FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id LEFT JOIN personas au ON au.id = a.autor_id
       WHERE a.estado = 'pendiente' ORDER BY mio DESC, a.fecha`,
      u.id,
    );
    for (const v of pendientesValidar) {
      avisos.push({
        tono: v.mio ? 'aviso' : 'info',
        tipo: 'Validar avance',
        texto: html`${v.proyecto}${v.linea !== 'General' ? ` · ${v.linea}` : ''}: ${pct(v.pct, 0)} de ${v.autor} pendiente de validar${v.mio ? ' (tu squad)' : ''}`,
        causa: `Introducido el ${formatFecha(v.fecha)}. Squad: ${v.squads ?? '—'}. Ya cuenta en los indicadores; si lo rechazas, deja de contar. Puedes decidirlo en «Avance semanal».`,
        enlace: '/avance',
      });
    }
  }

  // Avances del Lead que un Manager ajustó en las dos últimas semanas: solo para que lo vea.
  if (veEquipo(u) && !puede(u, 'gestion')) {
    const ajustados = all                                                                                                                                                             (
      `SELECT p.codigo, p.nombre AS proyecto, l.nombre AS linea, (SELECT COUNT(*) FROM lineas l2 WHERE l2.proyecto_id = p.id) AS multi,
         a.pct, a.pct_original AS original, v.nombre AS validador, a.motivo_validacion AS motivo, a.validado_ts AS cuando
       FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id LEFT JOIN personas v ON v.id = a.validador_id
       WHERE a.autor_id = ? AND a.estado = 'validado' AND a.pct_original IS NOT NULL AND a.validado_ts >= datetime('now', '-14 days')
       ORDER BY a.validado_ts DESC`,
      u.id,
    );
    for (const x of ajustados) {
      avisos.push({
        tono: 'info',
        tipo: 'Avance ajustado',
        texto: `Tu ${x.original} % en ${x.proyecto}${x.multi > 1 ? ` · ${x.linea}` : ''} se ajustó a ${x.pct} %${x.validador ? ` (${x.validador})` : ''}`,
        causa: `${x.motivo ? `Comentario: ${x.motivo}. ` : ''}Ya está validado: no tienes que hacer nada.`,
        enlace: '/avance',
      });
    }
  }

  // Avances del Lead rechazados (y sin uno nuevo después): hay que volver a introducirlos.
  if (veEquipo(u) && !puede(u, 'gestion')) {
    const rechazados = all                                                                                                                                 (
      `SELECT p.id AS proyecto_id, p.codigo, p.nombre AS proyecto, l.nombre AS linea, a.pct, a.motivo_validacion AS motivo, v.nombre AS validador
       FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id LEFT JOIN personas v ON v.id = a.validador_id
       WHERE a.estado = 'rechazado' AND a.autor_id = ?
         AND NOT EXISTS (SELECT 1 FROM avances b WHERE b.linea_id = a.linea_id AND (b.fecha > a.fecha OR (b.fecha = a.fecha AND b.id > a.id)))`,
      u.id,
    );
    for (const r of rechazados) {
      avisos.push({
        tono: 'mal',
        tipo: 'Avance rechazado',
        texto: `${r.proyecto}${r.linea !== 'General' ? ` · ${r.linea}` : ''}: tu ${r.pct} % fue rechazado; vuelve a introducirlo`,
        causa: `Rechazado por ${r.validador ?? 'un Manager'}${r.motivo ? `: ${r.motivo}` : ''}.`,
        enlace: `/proyectos/${r.proyecto_id}?tab=avance`,
      });
    }
  }

  if (puede(u, 'gestion')) {
    const diasAvance = Number(config('alerta_avance_dias') ?? 30);
    const lineas = cargarLineas({ proyectos: proyectosVisibles(u) }).filter((l) => !l.proyecto.transversal && l.proyecto.estado === 'en_curso');
    for (const l of lineas) {
      const nombre = `${l.proyecto.nombre}${lineas.filter((x) => x.proyecto_id === l.proyecto_id).length > 1 ? ` · ${l.nombre}` : ''}`;
      const enlace = `/proyectos/${l.proyecto_id}`;
      // Avisos de consumo de la línea (los mismos que salen en la lista de proyectos). La falta de
      // avance va aparte, con su plazo.
      for (const a of l.seg.avisos.filter((a) => a !== 'Falta el % de avance')) {
        avisos.push({
          tono: a.startsWith('Consumido por encima') ? 'mal' : 'aviso',
          tipo: 'Consumo',
          texto: `${nombre}: ${a}`,
          causa: `Planned ${md(l.seg.plannedMd)} MD · Consumido ${md(l.seg.everhourMd)} MD${l.seg.avancePct !== null ? ` · ${pct(l.seg.avancePct, 0)} done` : ''}.`,
          enlace,
        });
      }
      if (l.modalidad === 'entregable' && (!l.avance || l.avance.fecha < sumarDias(hoy, -diasAvance))) {
        avisos.push({
          tono: 'info',
          tipo: 'Avance desactualizado',
          texto: html`${nombre}: ${l.avance ? html`último avance del ${fecha(l.avance.fecha)}` : 'sin avance registrado'}`,
          causa: `Se pide actualizar el avance real al menos cada ${diasAvance} días.`,
          enlace: `${enlace}?tab=avance`,
        });
      }
    }
  }

  const equipo = veEquipo(u) ? equipoVisible(u) : [];
  if (equipo.length) {
    const conPendientes = all                                (`SELECT id, nombre FROM personas WHERE id IN (${equipo.map(() => '?').join(',')})`, ...equipo)
      .map((p) => ({ p, n: diasPersona(p.id, sumarDias(hoy, -14), limite).filter((d) => d.estado === 'pendiente').length }))
      .filter((x) => x.n > 0);
    if (conPendientes.length) {
      avisos.push({
        tono: 'aviso',
        tipo: 'Equipo',
        texto: `${conPendientes.length} personas de tu equipo tienen días pendientes en las dos últimas semanas`,
        causa: conPendientes.slice(0, 6).map((x) => `${x.p.nombre} (${x.n})`).join(', ') + (conPendientes.length > 6 ? '…' : ''),
        enlace: `/equipo?periodo=personalizado&desde=${sumarDias(hoy, -14)}&hasta=${sumarDias(hoy, -1)}&pendientes=1`,
      });
    }
  }

  // Correcciones de semanas pasadas hechas por personas del equipo (últimos 14 días).
  if (equipo.length) {
    const correcciones = all                                                                                     (
      `SELECT a.ts, p.nombre, p.id AS persona_id, a.despues, a.motivo FROM auditoria a JOIN personas p ON p.id = a.autor_id
       WHERE a.accion = 'correccion_semana_pasada' AND a.ts >= ? AND a.autor_id IN (${equipo.map(() => '?').join(',')}) ORDER BY a.id DESC`,
      sumarDias(hoy, -14),
      ...equipo,
    );
    for (const c of correcciones) {
      const { semana, cambios } = JSON.parse(c.despues)                                       ;
      avisos.push({
        tono: 'info',
        tipo: 'Corrección de horas',
        texto: `${c.nombre} corrigió la semana del ${formatFecha(semana)} (${cambios} ${cambios === 1 ? 'cambio' : 'cambios'})`,
        causa: `El ${c.ts.slice(0, 16)} · Motivo: ${c.motivo || '—'}`,
        enlace: `/mis-horas?persona=${c.persona_id}&semana=${semana}`,
      });
    }
  }

  // Contraseñas olvidadas: los Admins generan el enlace desde la ficha de la persona.
  if (puede(u, 'admin')) {
    for (const x of solicitudesPendientes()) {
      avisos.push({
        tono: 'aviso',
        tipo: 'Contraseña',
        texto: `${x.nombre} ha pedido una contraseña nueva`,
        causa: `Desde «¿Has olvidado tu contraseña?» el ${x.creado.slice(0, 16)} (UTC). Genera su enlace y pásaselo por Teams.`,
        enlace: `/config/personas/${x.persona_id}#acceso`,
      });
    }
  }

  return avisos;
}

// Número de avisos y el tono del más grave (para la bolita del menú).
function resumenAvisos(u         )                                {
  const avisos = calcularAvisos(u);
  return { n: avisos.length, grave: avisos.some((a) => a.tono === 'mal') };
}

  Object.defineProperty(__exports, "calcularAvisos", { enumerable: true, get: () => calcularAvisos });
  Object.defineProperty(__exports, "resumenAvisos", { enumerable: true, get: () => resumenAvisos });
};
fabricas["servicios/catalogos.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];


                                                                                                                                

function catalogo(tipo                      , soloActivos = true)                 {
  return all              (
    `SELECT * FROM catalogo WHERE tipo = ? ${soloActivos ? 'AND activo = 1' : ''} ORDER BY orden, nombre`,
    tipo,
  );
}

// Nombres de todos los valores (también los desactivados, para el histórico).
function nombres()                      {
  return new Map(all                                ('SELECT id, nombre FROM catalogo').map((c) => [c.id, c.nombre]));
}

                              
                   
                
                      
                 
                   
                      
                           
                                             
  

// Líneas en las que una persona puede imputar en un intervalo: proyectos asignados vigentes,
// los de sus squads y el trabajo transversal; nunca
// en proyectos cerrados o cancelados. El perfil es el de la persona (nominal).
function lineasImputables(personaId        , desde        , hasta        )                   {
  return all                (
    `SELECT l.id AS linea_id, l.nombre AS linea, p.id AS proyecto_id, p.codigo, p.nombre AS proyecto, p.transversal,
       (SELECT perfil_id FROM personas WHERE id = ?1) AS perfil_id,
       (SELECT COUNT(*) FROM lineas l2 WHERE l2.proyecto_id = p.id AND l2.activo = 1) AS multi
     FROM lineas l JOIN proyectos p ON p.id = l.proyecto_id
     WHERE l.activo = 1 AND p.estado NOT IN ('cerrado', 'cancelado')
       AND (p.transversal = 1
         OR EXISTS (SELECT 1 FROM asignaciones a WHERE a.persona_id = ?1 AND a.proyecto_id = p.id
           AND a.desde <= ?3 AND (a.hasta IS NULL OR a.hasta >= ?2))
         OR EXISTS (SELECT 1 FROM proyecto_squads pq JOIN persona_squads ps ON ps.squad_id = pq.squad_id
           JOIN squads s ON s.id = ps.squad_id
           WHERE pq.proyecto_id = p.id AND ps.persona_id = ?1 AND s.activo = 1
           AND ps.desde <= ?3 AND (ps.hasta IS NULL OR ps.hasta >= ?2)))
     ORDER BY p.transversal, p.nombre, l.orden`,
    personaId,
    desde,
    hasta,
  );
}

const nombreLinea = (l                                                     ) =>
  `${l.proyecto}${(l.multi ?? 2) > 1 ? ` · ${l.linea}` : ''}`;

// Clientes (lista cerrada en Configuración › Catálogos). Los proyectos guardan su nombre.
function clientes(incluir                )                                     {
  const lista = all                                    ("SELECT nombre, activo FROM catalogo WHERE tipo = 'cliente' ORDER BY orden, nombre");
  return lista
    .filter((c) => c.activo || c.nombre === incluir)
    .map((c) => ({ valor: c.nombre, texto: c.activo ? c.nombre : `${c.nombre} (inactivo)` }));
}

const esCliente = (nombre        ) => !nombre || !!all("SELECT 1 FROM catalogo WHERE tipo = 'cliente' AND nombre = ?", nombre).length;

// Responsables de proyecto: solo Managers. Si el actual no lo es (datos antiguos), se muestra marcado.
function responsables(actual                )                                     {
  const managers = all                                ("SELECT id, nombre FROM personas WHERE rol = 'manager' AND (baja IS NULL OR baja >= date('now')) ORDER BY nombre");
  const otro = actual && !managers.some((m) => m.id === actual) ? all                                ('SELECT id, nombre FROM personas WHERE id = ?', actual)[0] : null;
  return [...managers.map((m) => ({ valor: m.id, texto: m.nombre })), ...(otro ? [{ valor: otro.id, texto: `${otro.nombre} (no es Manager: elige otro)` }] : [])];
}

// Posibles responsables del avance de un proyecto: Leads y Managers en activo (normalmente el PO).
function responsablesAvance(actual                )                                     {
  const ps = all                                                                    (
    `SELECT p.id, p.nombre, p.rol, c.nombre AS perfil FROM personas p LEFT JOIN catalogo c ON c.id = p.perfil_id
     WHERE (p.rol IN ('lead', 'manager') AND (p.baja IS NULL OR p.baja >= date('now'))) OR p.id = ? ORDER BY p.rol DESC, p.nombre`,
    actual ?? null,
  );
  return ps.map((p) => ({ valor: p.id, texto: `${p.nombre} · ${p.rol === 'manager' ? 'Manager' : 'Lead'}${p.perfil ? ` (${p.perfil})` : ''}` }));
}

const esLeadOManagerId = (id               ) => !!id && !!all("SELECT 1 FROM personas WHERE id = ? AND rol IN ('lead', 'manager')", id).length;

const esManagerId = (id               ) => !!id && !!all("SELECT 1 FROM personas WHERE id = ? AND rol = 'manager'", id).length;

  Object.defineProperty(__exports, "catalogo", { enumerable: true, get: () => catalogo });
  Object.defineProperty(__exports, "nombres", { enumerable: true, get: () => nombres });
  Object.defineProperty(__exports, "lineasImputables", { enumerable: true, get: () => lineasImputables });
  Object.defineProperty(__exports, "nombreLinea", { enumerable: true, get: () => nombreLinea });
  Object.defineProperty(__exports, "clientes", { enumerable: true, get: () => clientes });
  Object.defineProperty(__exports, "esCliente", { enumerable: true, get: () => esCliente });
  Object.defineProperty(__exports, "responsables", { enumerable: true, get: () => responsables });
  Object.defineProperty(__exports, "responsablesAvance", { enumerable: true, get: () => responsablesAvance });
  Object.defineProperty(__exports, "esLeadOManagerId", { enumerable: true, get: () => esLeadOManagerId });
  Object.defineProperty(__exports, "esManagerId", { enumerable: true, get: () => esManagerId });
};
fabricas["servicios/cumplimiento.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const get = (await __cargar("db.js"))["get"];
  const alCambiarDatos = (await __cargar("db.js"))["alCambiarDatos"];
  const rangoFechas = (await __cargar("domain/fechas.js"))["rangoFechas"];
  const vigente = (await __cargar("domain/fechas.js"))["vigente"];
  const calcularDia = (await __cargar("domain/jornada.js"))["calcularDia"];
// Objetivo diario y cumplimiento de cada persona, a partir de su alta, jornada,
// oficina (calendario), ausencias e imputaciones.





                                                   

const cachePlantillas = new Map                          ();

alCambiarDatos(() => invalidarCaches());

function invalidarCaches()       {
  cachePlantillas.clear();
}

function plantilla(jornadaId        )                   {
  let p = cachePlantillas.get(jornadaId);
  if (!p) {
    const periodos = all                                                                            (
      'SELECT desde_mmdd, hasta_mmdd, horas_mh FROM jornada_periodos WHERE jornada_id = ?',
      jornadaId,
    );
    p = {
      periodos: periodos.map((r) => ({
        desdeMesDia: r.desde_mmdd,
        hastaMesDia: r.hasta_mmdd,
        horasMh: JSON.parse(r.horas_mh)            ,
      })),
    };
    cachePlantillas.set(jornadaId, p);
  }
  return p;
}

function calendario(oficinaId        , anio        , cache                                     ) {
  const k = `${oficinaId}-${anio}`;
  if (!cache.has(k)) {
    const c = get                                  (
      'SELECT id, revisado FROM calendarios WHERE oficina_id = ? AND anio = ?',
      oficinaId,
      anio,
    );
    cache.set(
      k,
      c
        ? {
            revisado: c.revisado === 1,
            festivos: new Set(
              all                   ('SELECT fecha FROM festivos WHERE calendario_id = ?', c.id).map((f) => f.fecha),
            ),
          }
        : null,
    );
  }
  return cache.get(k) ;
}

                                                                                                          

function diasPersona(personaId        , desde       , hasta       )               {
  const p = get                                                       ('SELECT alta, baja, imputa FROM personas WHERE id = ?', personaId);
  if (!p) return [];
  const oficinas = all                              (
    'SELECT oficina_id, desde, hasta FROM persona_oficinas WHERE persona_id = ?',
    personaId,
  );
  const jornadas = all                              (
    'SELECT jornada_id, desde, hasta FROM persona_jornadas WHERE persona_id = ?',
    personaId,
  );
  const ausencias = all                                                                          (
    'SELECT id, fecha, tipo, mh FROM ausencias WHERE persona_id = ? AND fecha BETWEEN ? AND ?',
    personaId,
    desde,
    hasta,
  );
  const imputado = new Map(
    all                               (
      'SELECT fecha, SUM(mh) AS mh FROM imputaciones WHERE persona_id = ? AND fecha BETWEEN ? AND ? GROUP BY fecha',
      personaId,
      desde,
      hasta,
    ).map((r) => [r.fecha, r.mh]),
  );
  const nombresFestivos = new Map(
    all                                                       (
      `SELECT f.fecha, f.nombre, c.oficina_id FROM festivos f JOIN calendarios c ON c.id = f.calendario_id
       WHERE f.fecha BETWEEN ? AND ?`,
      desde,
      hasta,
    ).map((f) => [`${f.oficina_id}|${f.fecha}`, f.nombre]),
  );

  const cacheCal = new Map                                ();
  return rangoFechas(desde, hasta).map((fecha) => {
    const of = oficinas.find((o) => vigente(fecha, o.desde, o.hasta));
    const jo = jornadas.find((j) => vigente(fecha, j.desde, j.hasta));
    const aus = ausencias.filter((a) => a.fecha === fecha);
    const cal = of ? calendario(of.oficina_id, Number(fecha.slice(0, 4)), cacheCal) : null;
    const dia = calcularDia({
      fecha,
      alta: p.alta,
      baja: p.baja,
      plantilla: jo ? plantilla(jo.jornada_id) : null,
      calendario: cal,
      ausencias: aus,
      imputadoMh: imputado.get(fecha) ?? 0,
    });
    if (!of) dia.avisos.push('Falta la oficina de la persona');
    // Quien no imputa horas no tiene objetivo; se conservan base y ausencias (para la capacidad de la exportación).
    if (!p.imputa && dia.motivoExento !== 'fuera_de_alta' && dia.estado !== 'sin_configurar') {
      Object.assign(dia, { estado: 'exento', motivoExento: dia.baseMh ? 'no_imputa' : dia.motivoExento, objetivoMh: 0, pendienteMh: 0, excesoMh: 0 });
    }
    return {
      ...dia,
      festivoNombre: of && cal?.festivos.has(fecha) ? (nombresFestivos.get(`${of.oficina_id}|${fecha}`) ?? 'Festivo') : null,
      ausencias: aus,
    };
  });
}

const TEXTO_ESTADO                                = {
  pendiente: 'Pendiente',
  completo: 'Completo',
  exento: 'Exento',
  exceso: 'Exceso',
  sin_configurar: 'Sin configurar',
};

const TONO_ESTADO                                                                    = {
  pendiente: 'mal',
  completo: 'ok',
  exento: 'neutro',
  exceso: 'info',
  sin_configurar: 'aviso',
};



  Object.defineProperty(__exports, "invalidarCaches", { enumerable: true, get: () => invalidarCaches });
  Object.defineProperty(__exports, "plantilla", { enumerable: true, get: () => plantilla });
  Object.defineProperty(__exports, "diasPersona", { enumerable: true, get: () => diasPersona });
  Object.defineProperty(__exports, "TEXTO_ESTADO", { enumerable: true, get: () => TEXTO_ESTADO });
  Object.defineProperty(__exports, "TONO_ESTADO", { enumerable: true, get: () => TONO_ESTADO });
};
fabricas["servicios/dedicacion.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const get = (await __cargar("db.js"))["get"];
  const lunesDe = (await __cargar("domain/fechas.js"))["lunesDe"];
  const sumarDias = (await __cargar("domain/fechas.js"))["sumarDias"];
  const diasPersona = (await __cargar("servicios/cumplimiento.js"))["diasPersona"];
// Dedicación de cada persona a cada cliente por periodos: en % o en horas fijas por semana. Las horas
// fijas se descuentan primero; los % se aplican a lo que queda de su jornada. Sirve para limitar las
// horas que puede imputar cada semana en proyectos de cada cliente.





                                                                                                                                                                   

function dedicacionesDe(personaId        )               {
  return all            (
    `SELECT pc.id, pc.cliente_id, c.nombre AS cliente, pc.pct, pc.horas_semana, pc.desde, pc.hasta FROM persona_clientes pc
     JOIN catalogo c ON c.id = pc.cliente_id WHERE pc.persona_id = ? ORDER BY pc.desde, c.nombre`,
    personaId,
  );
}

const vigenteEn = (d                                         , f       ) => d.desde <= f && (d.hasta === null || d.hasta >= f);
const textoDedicacion = (d                                          ) =>
  d.horas_semana !== null ? `${String(d.horas_semana).replace('.', ',')} h/semana` : `${d.pct} %`;

// Dedicaciones vigentes en una fecha: el % debería sumar 100 (las horas fijas van aparte).
function dedicacionEn(personaId        , fecha       )                                                                  {
  const porCliente = dedicacionesDe(personaId).filter((d) => vigenteEn(d, fecha));
  return {
    porCliente,
    total: porCliente.reduce((s, d) => s + (d.pct ?? 0), 0),
    horasFijas: porCliente.reduce((s, d) => s + (d.horas_semana ?? 0), 0),
  };
}

// Reparte las horas de unos días (de una misma semana) entre los clientes: primero las horas fijas
// semanales (prorrateadas por los días en que está vigente cada una y sin pasar del objetivo de la
// semana), repartidas entre los días según su objetivo; lo que queda de cada día, por los %.
// Devuelve, por día, las milihoras de cada cliente (por id). Sin dedicaciones, mapa vacío.
function repartoSemana(dias                                , deds              )                                  {
  const out = new Map                            ();
  if (!deds.length) return out;
  const semana = dias.reduce((s, d) => s + d.mh, 0);
  const fijos = deds
    .filter((d) => d.horas_semana !== null)
    .map((d) => ({ d, mh: semana ? (d.horas_semana  * 1000 * dias.filter((x) => vigenteEn(d, x.fecha)).reduce((s, x) => s + x.mh, 0)) / semana : 0 }))
    .filter((x) => x.mh > 0);
  const totalFijo = Math.min(semana, fijos.reduce((s, x) => s + x.mh, 0));
  const factorFijo = semana ? totalFijo / semana : 0;
  const sumaFijos = fijos.reduce((s, x) => s + x.mh, 0);
  for (const dia of dias) {
    const m = new Map                ();
    const fijoDia = dia.mh * factorFijo;
    for (const f of fijos) if (vigenteEn(f.d, dia.fecha)) m.set(f.d.cliente_id, (m.get(f.d.cliente_id) ?? 0) + (fijoDia * f.mh) / sumaFijos);
    const resto = dia.mh - fijoDia;
    for (const d of deds) if (d.pct !== null && vigenteEn(d, dia.fecha)) m.set(d.cliente_id, (m.get(d.cliente_id) ?? 0) + (resto * d.pct) / 100);
    out.set(dia.fecha, m);
  }
  return out;
}

// Agrupa unos días por semana (lunes) para repartirlos con repartoSemana.
function porSemanas                            (dias     )        {
  const g = new Map             ();
  for (const d of dias) g.set(lunesDe(d.fecha), [...(g.get(lunesDe(d.fecha)) ?? []), d]);
  return [...g.values()];
}

                                                                                                                                   

// Límite de la semana por cliente y lo imputado en proyectos de ese cliente. Sin dedicaciones
// configuradas no hay límite (lista vacía). El trabajo transversal (sin cliente) no cuenta para ninguno.
function limitesSemana(personaId        , lunes       )                  {
  const deds = dedicacionesDe(personaId);
  if (!deds.length) return [];
  const domingo = sumarDias(lunes, 6);
  const dias = diasPersona(personaId, lunes, domingo).map((d) => ({ fecha: d.fecha, mh: d.objetivoMh ?? 0 }));
  const reparto = repartoSemana(dias, deds);
  const limites = new Map                       ();
  const vigentes = deds.filter((d) => d.desde <= domingo && (d.hasta === null || d.hasta >= lunes));
  for (const d of vigentes) limites.set(d.cliente, { cliente: d.cliente, pct: d.pct, horasSemana: d.horas_semana, maxMh: 0, imputadoMh: 0 });
  for (const m of reparto.values()) {
    for (const [clienteId, mh] of m) {
      const d = vigentes.find((x) => x.cliente_id === clienteId);
      if (d) limites.get(d.cliente) .maxMh += mh;
    }
  }
  for (const l of limites.values()) l.maxMh = Math.round(l.maxMh);
  for (const r of all                                 (
    `SELECT p.cliente, SUM(i.mh) AS mh FROM imputaciones i JOIN lineas l ON l.id = i.linea_id JOIN proyectos p ON p.id = l.proyecto_id
     WHERE i.persona_id = ? AND i.fecha BETWEEN ? AND ? AND p.transversal = 0 AND p.cliente <> '' GROUP BY p.cliente`,
    personaId,
    lunes,
    domingo,
  )) {
    const l = limites.get(r.cliente) ?? { cliente: r.cliente, pct: 0, horasSemana: null, maxMh: 0, imputadoMh: 0 };
    l.imputadoMh = r.mh;
    limites.set(r.cliente, l);
  }
  return [...limites.values()].sort((a, b) => b.maxMh - a.maxMh || a.cliente.localeCompare(b.cliente));
}

// Personas sin dedicación configurada (o cuyo % no suma 100) en una fecha: para calidad de datos.
function dedicacionIncompleta(fecha       )                                                  {
  return all                                ("SELECT id, nombre FROM personas WHERE (baja IS NULL OR baja >= ?) ORDER BY nombre", fecha)
    .map((p) => ({ ...p, total: dedicacionEn(p.id, fecha).total }))
    .filter((p) => Math.abs(p.total - 100) > 0.01);
}

const clienteId = (nombre        ) => get                ("SELECT id FROM catalogo WHERE tipo = 'cliente' AND nombre = ?", nombre)?.id ?? null;

  Object.defineProperty(__exports, "dedicacionesDe", { enumerable: true, get: () => dedicacionesDe });
  Object.defineProperty(__exports, "textoDedicacion", { enumerable: true, get: () => textoDedicacion });
  Object.defineProperty(__exports, "dedicacionEn", { enumerable: true, get: () => dedicacionEn });
  Object.defineProperty(__exports, "repartoSemana", { enumerable: true, get: () => repartoSemana });
  Object.defineProperty(__exports, "porSemanas", { enumerable: true, get: () => porSemanas });
  Object.defineProperty(__exports, "limitesSemana", { enumerable: true, get: () => limitesSemana });
  Object.defineProperty(__exports, "dedicacionIncompleta", { enumerable: true, get: () => dedicacionIncompleta });
  Object.defineProperty(__exports, "clienteId", { enumerable: true, get: () => clienteId });
};
fabricas["servicios/desglose.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
// Desglose de un proyecto por fase y perfil (p. ej. «UAT · FE»): MD estimados (estimación interna
// de la versión vigente de cada línea), MD consumidos (horas y ajustes) y su diferencia.


                                            

                                                                                                              

// Por proyecto, todas sus líneas juntas. Una sola consulta para todos los proyectos que se pidan.
function desglosePorProyecto(lineas         )                              {
  const out = new Map                                   ();
  if (!lineas.length) return new Map();
  const proyectoDe = new Map(lineas.map((l) => [l.id, l.proyecto_id]));
  const versionDe = new Map(lineas.filter((l) => l.vigente).map((l) => [l.vigente .id, l.proyecto_id]));
  const sumar = (proyecto        , fase               , perfil               , campo                   , mh        ) => {
    if (!out.has(proyecto)) out.set(proyecto, new Map());
    const m = out.get(proyecto) ;
    const k = `${fase ?? 0}|${perfil ?? 0}`;
    if (!m.has(k)) m.set(k, { fase_id: fase, perfil_id: perfil, estMh: 0, conMh: 0 });
    m.get(k) [campo] += mh;
  };
  const ids = [...proyectoDe.keys()];
  const marcas = ids.map(() => '?').join(',');
  for (const tabla of ['imputaciones', 'ajustes']) {
    for (const r of all                                                                                    (
      `SELECT linea_id, fase_id, perfil_id, SUM(mh) AS mh FROM ${tabla} WHERE linea_id IN (${marcas}) GROUP BY 1, 2, 3`,
      ...ids,
    )) sumar(proyectoDe.get(r.linea_id) , r.fase_id, r.perfil_id, 'conMh', r.mh);
  }
  const versiones = [...versionDe.keys()];
  if (versiones.length) {
    for (const r of all                                                                                      (
      `SELECT version_id, fase_id, perfil_id, SUM(mh) AS mh FROM estimacion_detalle WHERE version_id IN (${versiones.map(() => '?').join(',')}) GROUP BY 1, 2, 3`,
      ...versiones,
    )) sumar(versionDe.get(r.version_id) , r.fase_id, r.perfil_id, 'estMh', r.mh);
  }
  return new Map(
    [...out].map(([p, m]) => [
      p,
      [...m.values()].filter((f) => f.estMh || f.conMh).sort((a, b) => (a.fase_id ?? 1e9) - (b.fase_id ?? 1e9) || (a.perfil_id ?? 1e9) - (b.perfil_id ?? 1e9)),
    ]),
  );
}

  Object.defineProperty(__exports, "desglosePorProyecto", { enumerable: true, get: () => desglosePorProyecto });
};
fabricas["servicios/exportacion.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];
  const rangoFechas = (await __cargar("domain/fechas.js"))["rangoFechas"];
  const mdDesdeMh = (await __cargar("domain/horas.js"))["mdDesdeMh"];
  const libroXlsx = (await __cargar("xlsx.js"))["libroXlsx"];
  const cargarLineas = (await __cargar("servicios/proyectos.js"))["cargarLineas"];
  const textoEstado = (await __cargar("servicios/proyectos.js"))["textoEstado"];
  const diasPersona = (await __cargar("servicios/cumplimiento.js"))["diasPersona"];
// Exportación para la parte económica, que vive fuera de Tempo: un .xlsx con una hoja por
// tipo de dato. Es el único punto de contacto entre las dos partes: lo que no está aquí no sale de
// Tempo. Siempre se exporta todo el histórico, para que quien lo importa pueda sustituir lo que
// tenía sin descuadres. Las claves para cruzar con otros ficheros son el usuario de cada persona y
// el código de cada proyecto. El formato está descrito en docs/exportacion.md: si cambia una
// columna, sube VERSION_EXPORTACION y actualiza ese documento.








const VERSION_EXPORTACION = 1;

const h = (mh                           ) => (mh === null || mh === undefined ? null : Math.round(mh) / 1000);
const md2 = (x                           ) => (x === null || x === undefined ? null : Math.round(x * 100) / 100);
const siNo = (b         ) => (b ? 'sí' : 'no');

const COLUMNAS_EXPORTACION                           = {
  info: ['clave', 'valor'],
  personas: ['usuario', 'nombre', 'oficina', 'squads', 'rol', 'imputa', 'alta', 'baja'],
  proyectos: ['codigo', 'nombre', 'cliente', 'estado', 'inicio', 'fin', 'horas_por_md', 'transversal', 'squads', 'responsable'],
  lineas: ['proyecto', 'linea', 'modalidad', 'activa', 'planned_md', 'estimacion_interna_md', 'consumido_h', 'consumido_md', 'avance_pct', 'avance_fecha', 'desvio_md', 'actual_md', 'remaining_md'],
  horas: ['fecha', 'usuario', 'proyecto', 'linea', 'fase', 'actividad', 'perfil', 'horas'],
  ajustes: ['fecha', 'proyecto', 'linea', 'tipo', 'horas', 'usuario'],
  ausencias: ['fecha', 'usuario', 'tipo', 'horas', 'dia_completo'],
  avances: ['fecha', 'proyecto', 'linea', 'pct', 'estado', 'autor', 'validado_por'],
  desvios: ['fecha', 'proyecto', 'linea', 'md', 'tipo'],
  capacidad: ['usuario', 'mes', 'horas_jornada', 'horas_ausencia', 'horas_objetivo', 'horas_imputadas'],
};

// Meses entre dos fechas (AAAA-MM), ambos incluidos.
function meses(desde       , hasta       )           {
  const out           = [];
  let [y, m] = desde.slice(0, 7).split('-').map(Number);
  const fin = hasta.slice(0, 7);
  for (;;) {
    const mes = `${y}-${String(m).padStart(2, '0')}`;
    out.push(mes);
    if (mes >= fin) return out;
    m++;
    if (m > 12) (m = 1), y++;
  }
}

function hojasExportacion()         {
  const hoy = hoyMadrid();
  const hoja = (nombre        , filas           )       => ({ nombre, filas: [COLUMNAS_EXPORTACION[nombre], ...filas] });

  const personas = all                                                                                                                                                                (
    `SELECT p.id, p.usuario, p.nombre, p.rol, p.imputa, p.alta, p.baja,
       (SELECT o.nombre FROM persona_oficinas x JOIN oficinas o ON o.id = x.oficina_id WHERE x.persona_id = p.id AND x.desde <= ?1 AND (x.hasta IS NULL OR x.hasta >= ?1) LIMIT 1) AS oficina,
       (SELECT GROUP_CONCAT(s.nombre, '; ') FROM persona_squads ps JOIN squads s ON s.id = ps.squad_id WHERE ps.persona_id = p.id AND ps.desde <= ?1 AND (ps.hasta IS NULL OR ps.hasta >= ?1)) AS squads
     FROM personas p ORDER BY p.usuario`,
    hoy,
  );
  const usuarioDe = new Map(personas.map((p) => [p.id, p.usuario]));
  const u = (id               ) => (id === null ? null : (usuarioDe.get(id) ?? null));

  const proyectos = all                                                                                                                                                                                                                             (
    `SELECT p.id, p.codigo, p.nombre, p.cliente, p.estado, p.inicio, p.fin, p.horas_por_md, p.transversal, p.responsable_id,
       (SELECT GROUP_CONCAT(s.nombre, '; ') FROM proyecto_squads pq JOIN squads s ON s.id = pq.squad_id WHERE pq.proyecto_id = p.id) AS squads
     FROM proyectos p ORDER BY p.codigo`,
  );

  const lineas = cargarLineas({ proyectos: 'todos', incluirInactivas: true });
  const nombreCat = new Map(all                                ('SELECT id, nombre FROM catalogo').map((c) => [c.id, c.nombre]));
  const cat = (id               ) => (id === null ? null : (nombreCat.get(id) ?? null));

  const horas = all                                                                                                                                                                 (
    `SELECT i.fecha, i.persona_id, p.codigo, l.nombre AS linea, i.fase_id, i.actividad_id, i.perfil_id, i.mh
     FROM imputaciones i JOIN lineas l ON l.id = i.linea_id JOIN proyectos p ON p.id = l.proyecto_id ORDER BY i.fecha, i.id`,
  );
  const ajustes = all                                                                                                       (
    `SELECT a.fecha, p.codigo, l.nombre AS linea, a.tipo, a.mh, a.persona_id
     FROM ajustes a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id ORDER BY a.fecha, a.id`,
  );
  const ausencias = all                                                                        ('SELECT fecha, persona_id, tipo, mh FROM ausencias ORDER BY fecha, persona_id');
  const avances = all                                                                                                                                     (
    `SELECT a.fecha, p.codigo, l.nombre AS linea, a.pct, a.estado, a.autor_id, a.validador_id
     FROM avances a JOIN lineas l ON l.id = a.linea_id JOIN proyectos p ON p.id = l.proyecto_id ORDER BY a.fecha, a.id`,
  );
  const desvios = all                                                                                       (
    `SELECT d.fecha, p.codigo, l.nombre AS linea, d.mh, d.tipo, p.horas_por_md AS H
     FROM desvios d JOIN lineas l ON l.id = d.linea_id JOIN proyectos p ON p.id = l.proyecto_id WHERE d.tipo <> 'descartada' ORDER BY d.fecha, d.id`,
  );

  // Capacidad: por persona y mes, desde su alta (o el primer dato) hasta este mes. Horas de su
  // jornada sin festivos, ausencias, objetivo (lo exigible) e imputado, para calcular la capacidad del equipo fuera de Tempo.
  const primerDato = [horas[0]?.fecha, ajustes[0]?.fecha, ausencias[0]?.fecha].filter(Boolean).sort()[0] ?? hoy;
  const capacidad            = [];
  for (const p of personas) {
    const desde = p.alta > primerDato ? p.alta : primerDato;
    if (desde > hoy) continue;
    const hasta = p.baja && p.baja < hoy ? p.baja : hoy;
    const dias = diasPersona(p.id, `${desde.slice(0, 7)}-01`, hasta);
    for (const mes of meses(desde, hasta)) {
      const delMes = dias.filter((d) => d.fecha.startsWith(mes));
      const suma = (f                                        ) => delMes.reduce((s, d) => s + f(d), 0);
      capacidad.push([p.usuario, mes, h(suma((d) => d.baseMh ?? 0)), h(suma((d) => d.ausenciaMh)), h(suma((d) => d.objetivoMh ?? 0)), h(suma((d) => d.imputadoMh))]);
    }
  }

  return [
    hoja('info', [
      ['formato', 'tempo-exportacion'],
      ['version', VERSION_EXPORTACION],
      ['generado', `${hoy} ${new Date().toISOString().slice(11, 16)} UTC`],
      ['desde', primerDato],
      ['hasta', hoy],
      ['dias', rangoFechas(primerDato, hoy).length],
      ['unidades', 'Horas en horas decimales; MD = horas ÷ horas_por_md del proyecto; fechas AAAA-MM-DD'],
      ['claves', 'personas.usuario y proyectos.codigo'],
    ]),
    hoja('personas', personas.map((p) => [p.usuario, p.nombre, p.oficina, p.squads, p.rol, siNo(p.imputa), p.alta, p.baja])),
    hoja('proyectos', proyectos.map((p) => [p.codigo, p.nombre, p.cliente, textoEstado(p.estado), p.inicio, p.fin, p.horas_por_md, siNo(p.transversal), p.squads, u(p.responsable_id)])),
    hoja('lineas', lineas.map((l) => [
      l.proyecto.codigo, l.nombre, l.modalidad, siNo(l.activo), md2(l.seg.plannedMd), md2(l.vigente?.estimacion_interna_md), h(l.seg.everhourMh), md2(l.seg.everhourMd),
      l.seg.avancePct, l.avance?.fecha ?? null, md2(l.desvio.desvioMd), md2(l.desvio.actualMd), md2(l.desvio.remainingMd),
    ])),
    hoja('horas', horas.map((r) => [r.fecha, u(r.persona_id), r.codigo, r.linea, cat(r.fase_id), cat(r.actividad_id), cat(r.perfil_id), h(r.mh)])),
    hoja('ajustes', ajustes.map((a) => [a.fecha, a.codigo, a.linea, a.tipo, h(a.mh), u(a.persona_id)])),
    hoja('ausencias', ausencias.map((a) => [a.fecha, u(a.persona_id), a.tipo, h(a.mh), siNo(a.mh === null)])),
    hoja('avances', avances.map((a) => [a.fecha, a.codigo, a.linea, a.pct, a.estado, u(a.autor_id), u(a.validador_id)])),
    hoja('desvios', desvios.map((d) => [d.fecha, d.codigo, d.linea, md2(mdDesdeMh(d.mh, d.H)), d.tipo])),
    hoja('capacidad', capacidad),
  ];
}

const ficheroExportacion = ()         => libroXlsx(hojasExportacion());
const nombreExportacion = () => `tempo-exportacion-${hoyMadrid()}.xlsx`;

  Object.defineProperty(__exports, "VERSION_EXPORTACION", { enumerable: true, get: () => VERSION_EXPORTACION });
  Object.defineProperty(__exports, "COLUMNAS_EXPORTACION", { enumerable: true, get: () => COLUMNAS_EXPORTACION });
  Object.defineProperty(__exports, "hojasExportacion", { enumerable: true, get: () => hojasExportacion });
  Object.defineProperty(__exports, "ficheroExportacion", { enumerable: true, get: () => ficheroExportacion });
  Object.defineProperty(__exports, "nombreExportacion", { enumerable: true, get: () => nombreExportacion });
};
fabricas["servicios/preferencias.js"] = async function (__cargar, __exports) {
  const auditar = (await __cargar("db.js"))["auditar"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const tx = (await __cargar("db.js"))["tx"];
  const puede = (await __cargar("auth.js"))["puede"];
// Preferencias de cada persona (columnas visibles de las tablas, menú plegado), guardadas en el
// servidor para que la acompañen en cualquier navegador.



                                          

function preferencia(personaId        , clave        )                     {
  return get                   ('SELECT valor FROM preferencias WHERE persona_id = ? AND clave = ?', personaId, clave)?.valor;
}

// valor null borra la preferencia (vuelve al valor por defecto).
function guardarPreferencia(personaId        , clave        , valor               )       {
  tx(() => {
    const antes = preferencia(personaId, clave) ?? null;
    if (valor === null) run('DELETE FROM preferencias WHERE persona_id = ? AND clave = ?', personaId, clave);
    else run('INSERT INTO preferencias (persona_id, clave, valor) VALUES (?, ?, ?) ON CONFLICT (persona_id, clave) DO UPDATE SET valor = excluded.valor', personaId, clave, valor);
    auditar({ autorId: personaId, entidad: 'preferencia', entidadId: personaId, accion: valor === null ? 'restablecer' : 'guardar', antes, despues: { clave, valor } });
  });
}

// ── Columnas configurables ──────────────────────────────────────────────────

                       
                
                 
                                    
                                         
                                                                                                                              
                                                                                                        
  

// Tablas con columnas configurables: ruta de la página y columnas posibles.
const TABLAS = new Map                                               ();

function registrarTabla(tabla        , ruta        , columnas           )       {
  TABLAS.set(tabla, { ruta, columnas });
}

function tablaRegistrada(tabla        ) {
  return TABLAS.get(tabla);
}

// Columnas que la persona puede ver: las de gestión solo si tiene permiso. Nunca se envían
// columnas sin permiso, aunque estén en sus preferencias.
function columnasPermitidas                   (u         , columnas     )      {
  return columnas.filter((c) => !c.gestion || puede(u, 'gestion'));
}

function columnasVisibles                   (u         , tabla        , columnas     )      {
  const permitidas = columnasPermitidas(u, columnas);
  const guardado = preferencia(u.id, `columnas:${tabla}`);
  let elegidas                     = null;
  try {
    elegidas = guardado ? new Set(JSON.parse(guardado)            ) : null;
  } catch {
    elegidas = null;
  }
  if (!elegidas) return permitidas.filter((c) => c.fija || !(c.oculta || (c.ocultaSiGestion && puede(u, 'gestion'))));
  // Las fijas van primero; el resto, en el orden en que la persona las dejó.
  const orden = [...elegidas];
  return [
    ...permitidas.filter((c) => c.fija),
    ...permitidas.filter((c) => !c.fija && elegidas .has(c.clave)).sort((a, b) => orden.indexOf(a.clave) - orden.indexOf(b.clave)),
  ];
}

// ── Orden de las filas ──────────────────────────────────────────────────────

// defecto: el orden propio de la tabla; manual: el que la persona fijó moviendo filas;
// o por una columna, ascendente o descendente.
                                                                                                                            

function ordenFilas(u         , tabla        , claves          , q                 )             {
  const leer = (o                                                       )                    => {
    if (o.modo === 'defecto' || o.modo === 'manual') return { modo: o.modo };
    if (o.modo === 'columna' && o.clave && claves.includes(o.clave)) return { modo: 'columna', clave: o.clave, dir: o.dir === 'desc' ? 'desc' : 'asc' };
    return null;
  };
  // Un cambio de orden llega por la URL y se recuerda para la próxima vez.
  const pedido = q.get('orden');
  if (pedido) {
    const o = leer(pedido === 'defecto' || pedido === 'manual' ? { modo: pedido } : { modo: 'columna', clave: pedido, dir: q.get('dir') ?? 'asc' });
    if (o) {
      if (JSON.stringify(o) !== preferencia(u.id, `orden:${tabla}`)) guardarPreferencia(u.id, `orden:${tabla}`, o.modo === 'defecto' ? null : JSON.stringify(o));
      return o;
    }
  }
  try {
    return leer(JSON.parse(preferencia(u.id, `orden:${tabla}`) ?? '{}')) ?? { modo: 'defecto' };
  } catch {
    return { modo: 'defecto' };
  }
}

// Orden manual: ids en el orden que la persona dejó; los que no estén van al final en su orden.
function ordenManual(personaId        , tabla        )           {
  try {
    return (JSON.parse(preferencia(personaId, `filas:${tabla}`) ?? '[]')             ).map(Number).filter((x) => x > 0);
  } catch {
    return [];
  }
}

function aplicarOrdenManual   (personaId        , tabla        , filas     , id                  )      {
  const orden = ordenManual(personaId, tabla);
  const pos = new Map(orden.map((x, i) => [x, i]));
  return filas
    .map((f, i) => ({ f, i }))
    .sort((a, b) => (pos.get(id(a.f)) ?? orden.length + a.i) - (pos.get(id(b.f)) ?? orden.length + b.i))
    .map((x) => x.f);
}

// Compara valores para ordenar por columna: vacíos siempre al final.
function comparar(a                        , b                        , dir                )         {
  const vacio = (x         ) => x === null || x === '' || (typeof x === 'number' && Number.isNaN(x));
  if (vacio(a) || vacio(b)) return vacio(a) === vacio(b) ? 0 : vacio(a) ? 1 : -1;
  const r = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'es', { numeric: true });
  return dir === 'asc' ? r : -r;
}

  Object.defineProperty(__exports, "preferencia", { enumerable: true, get: () => preferencia });
  Object.defineProperty(__exports, "guardarPreferencia", { enumerable: true, get: () => guardarPreferencia });
  Object.defineProperty(__exports, "registrarTabla", { enumerable: true, get: () => registrarTabla });
  Object.defineProperty(__exports, "tablaRegistrada", { enumerable: true, get: () => tablaRegistrada });
  Object.defineProperty(__exports, "columnasPermitidas", { enumerable: true, get: () => columnasPermitidas });
  Object.defineProperty(__exports, "columnasVisibles", { enumerable: true, get: () => columnasVisibles });
  Object.defineProperty(__exports, "ordenFilas", { enumerable: true, get: () => ordenFilas });
  Object.defineProperty(__exports, "ordenManual", { enumerable: true, get: () => ordenManual });
  Object.defineProperty(__exports, "aplicarOrdenManual", { enumerable: true, get: () => aplicarOrdenManual });
  Object.defineProperty(__exports, "comparar", { enumerable: true, get: () => comparar });
};
fabricas["servicios/proyectos.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const auditar = (await __cargar("db.js"))["auditar"];
  const config = (await __cargar("db.js"))["config"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const calcularDesvio = (await __cargar("domain/desvio.js"))["calcularDesvio"];
  const calcularSeguimiento = (await __cargar("domain/avance.js"))["calcularSeguimiento"];
// Carga de líneas de trabajo con su seguimiento: Planned, consumido (en el código, «everhour»: horas
// imputadas y ajustes), % done, desvío, Actual, ETC y Remaining.





                                                 

                        
             
                                                                               
                 
                      
                  
                                
                             
                                                                                                    
                                    
                         
                        
                     
                       
                      
                         
  

                                                                                                           

const ESTADOS                                             = [
  { valor: 'planificacion', texto: 'Planificación' },
  { valor: 'listo', texto: 'Listo para iniciar' },
  { valor: 'en_curso', texto: 'En curso' },
  { valor: 'en_pausa', texto: 'En pausa' },
  { valor: 'cerrado', texto: 'Cerrado' },
  { valor: 'cancelado', texto: 'Cancelado' },
];
const textoEstado = (e        ) => ESTADOS.find((x) => x.valor === e)?.texto ?? e;

// Identificador interno del siguiente proyecto (PRJ-001, PRJ-002…): lo genera la herramienta.
function siguienteCodigo()         {
  const usados = new Set(all                    ("SELECT codigo FROM proyectos WHERE codigo LIKE 'PRJ-%'").map((r) => r.codigo));
  let n = usados.size + 1;
  while (usados.has(`PRJ-${String(n).padStart(3, '0')}`)) n++;
  return `PRJ-${String(n).padStart(3, '0')}`;
}

const textoModalidad = (m        ) => (m === 'bolsa' ? 'Bolsa de MD' : 'Entregable');

                               
             
                   
                 
                                                  
                
                       
                 
                                
                                       
  

                     
             
                      
                 
                       
                 
                     
                                  
                                  
                     
                    
                                                                                                
                                        
                                                                    
                                                               
                                                                                                
                                                                     
  

const SQL_PROYECTO = `
  SELECT p.*, r.nombre AS responsable, ra.nombre AS responsable_avance
  FROM proyectos p LEFT JOIN personas r ON r.id = p.responsable_id LEFT JOIN personas ra ON ra.id = p.responsable_avance_id`;

function cargarProyecto(id        )                       {
  return get          (`${SQL_PROYECTO} WHERE p.id = ?`, id);
}

function versionesEsfuerzo(lineaIds           )                    {
  const filtro = lineaIds ? `WHERE v.linea_id IN (${lineaIds.map(() => '?').join(',') || 'NULL'})` : '';
  return all                 (
    `SELECT v.*, a.nombre AS autor FROM esfuerzo_versiones v LEFT JOIN personas a ON a.id = v.autor_id
     ${filtro} ORDER BY v.linea_id, v.numero`,
    ...(lineaIds ?? []),
  );
}


// hasta: consumo acumulado hasta esa fecha (incluida). Por defecto, todo.
function cargarLineas(opts                                                                                                      )          {
  const hasta = opts.hasta ?? '9999-12-31';
  const proyectos = new Map(all          (SQL_PROYECTO).map((p) => [p.id, p]));
  let lineas = all                                                                                           (
    'SELECT id, proyecto_id, nombre, modalidad, activo FROM lineas ORDER BY proyecto_id, orden, id',
  );
  lineas = lineas.filter(
    (l) =>
      (opts.proyectos === 'todos' || opts.proyectos.has(l.proyecto_id)) &&
      (opts.proyectoId === undefined || l.proyecto_id === opts.proyectoId) &&
      (opts.incluirInactivas || l.activo),
  );
  const ids = new Set(lineas.map((l) => l.id));

  const versiones = new Map                           ();
  for (const v of versionesEsfuerzo()) {
    if (!ids.has(v.linea_id) || v.fecha > hasta) continue;
    if (!versiones.has(v.linea_id)) versiones.set(v.linea_id, []);
    versiones.get(v.linea_id) .push(v);
  }
  const suma = (sql        ) =>
    new Map(all                                  (sql, hasta).map((r) => [r.linea_id, r.mh]));
  const imputado = suma('SELECT linea_id, SUM(mh) AS mh FROM imputaciones WHERE fecha <= ? GROUP BY linea_id');
  const ajustes = suma('SELECT linea_id, SUM(mh) AS mh FROM ajustes WHERE fecha <= ? GROUP BY linea_id');
  const ultimo =    (tabla        , campos        , filtro = '') =>
    new Map(
      all                          (
        `SELECT linea_id, ${campos} FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY linea_id ORDER BY fecha DESC, id DESC) AS n
           FROM ${tabla} WHERE fecha <= ? ${filtro}) WHERE n = 1`,
        hasta,
      ).map((r) => [r.linea_id, r]),
    );
  // Un avance rechazado por el Manager no cuenta; uno pendiente de validar, sí.
  const avances = ultimo                                                                                ('avances', 'pct, fecha, nota, estado', "AND estado <> 'rechazado'");
  // El desvío se calcula solo con avances validados por un Manager.
  const validados = ultimo                                            ('avances', 'id, pct, fecha', "AND estado = 'validado'");
  const desvios = suma('SELECT linea_id, SUM(mh) AS mh FROM desvios WHERE fecha <= ? GROUP BY linea_id');
  const decididos = new Set(all                       ('SELECT DISTINCT avance_id FROM desvios WHERE avance_id IS NOT NULL').map((r) => r.avance_id));
  const toleranciaMd = Number(config('tolerancia_desvio_md') ?? 0) || 0;
  const umbrales = { consumoBolsaPct: Number(config('alerta_consumo_pct') ?? 80) || 80, sobreconsumoPct: Number(config('alerta_desvio_pct') ?? 10) || 10 };

  return lineas.map((l) => {
    const proyecto = proyectos.get(l.proyecto_id) ;
    const vs = versiones.get(l.id) ?? [];
    const vigente = vs.at(-1) ?? null;
    const av = avances.get(l.id);
    const avance = av ? { pct: av.pct, fecha: av.fecha, nota: av.nota, estado: av.estado } : null;
    const entrada = {
      imputadoMh: imputado.get(l.id) ?? 0,
      ajustesMh: ajustes.get(l.id) ?? 0,
      mdContratados: vigente?.md_contratados ?? null,
    };
    const va = validados.get(l.id);
    const avanceValidado = va ? { id: va.id, pct: va.pct, fecha: va.fecha } : null;
    const desvioMh = desvios.get(l.id) ?? 0;
    const desvio = calcularDesvio({
      modalidad: l.modalidad,
      horasPorMd: proyecto.horas_por_md,
      realMh: entrada.imputadoMh + entrada.ajustesMh,
      desvioMh,
      mdContratados: entrada.mdContratados,
      avanceValidadoPct: avanceValidado?.pct ?? null,
      toleranciaMd,
    });
    return {
      ...l,
      proyecto,
      desvioMh,
      avanceValidado,
      desvio,
      propuestaPendiente: desvio.propuestaMh !== null && !!avanceValidado && !decididos.has(avanceValidado.id) && !!l.activo,
      inicial: vs[0] ?? null,
      vigente,
      imputadoMh: entrada.imputadoMh,
      ajustesMh: entrada.ajustesMh,
      avance,
      // El trabajo transversal (reuniones, gestión interna) no tiene presupuesto: sus avisos serían ruido.
      seg: calcularSeguimiento({
        modalidad: l.modalidad,
        horasPorMd: proyecto.horas_por_md,
        everhourMh: entrada.imputadoMh + entrada.ajustesMh,
        plannedMd: entrada.mdContratados,
        avancePct: avance?.pct ?? null,
        umbrales,
        sinAvisos: !!proyecto.transversal,
      }),
    };
  });
}

// Totales de un proyecto (o de cualquier grupo de líneas) en MD. Los MD de cada línea van en la H de su
// proyecto; Remaining y ETC solo suman las líneas que los tienen.
                       
                                                                         
                     
                   
                   
                             
                       
                                                                             
                                                                                  
                           
  

function totalizar(ls         )          {
  const conPlanned = ls.filter((l) => l.seg.plannedMd !== null);
  const suma = (xs         , f                      ) => xs.reduce((s, l) => s + f(l), 0);
  const planned = conPlanned.length ? suma(conPlanned, (l) => l.seg.plannedMd ) : null;
  const conEtc = ls.filter((l) => l.desvio.etcMd !== null);
  const entregables = ls.filter((l) => l.modalidad === 'entregable' && l.seg.avancePct !== null && l.seg.plannedMd);
  const pesos = suma(entregables, (l) => l.seg.plannedMd );
  return {
    plannedMd: planned,
    everhourMd: suma(ls, (l) => l.seg.everhourMd),
    desvioMd: suma(ls, (l) => l.desvio.desvioMd),
    actualMd: suma(ls, (l) => l.desvio.actualMd),
    remainingMd: conPlanned.length ? suma(conPlanned, (l) => l.desvio.remainingMd ?? 0) : null,
    etcMd: conEtc.length ? suma(conEtc, (l) => l.desvio.etcMd ) : null,
    consumoPct: planned ? (suma(conPlanned, (l) => l.seg.everhourMd) / planned) * 100 : null,
    avancePct: pesos > 0 ? suma(entregables, (l) => l.seg.avancePct  * l.seg.plannedMd ) / pesos : null,
    lineasSinPlanned: ls.length - conPlanned.length,
  };
}

                               
                     
                  
                 
                   
  

function resumirProyectos(lineas         )                    {
  const grupos = new Map                 ();
  for (const l of lineas) {
    if (!grupos.has(l.proyecto_id)) grupos.set(l.proyecto_id, []);
    grupos.get(l.proyecto_id) .push(l);
  }
  return [...grupos.values()].map((ls) => ({
    proyecto: ls[0].proyecto,
    lineas: ls,
    total: totalizar(ls),
    avisos: [...new Set(ls.flatMap((l) => l.seg.avisos.map((a) => (ls.length > 1 ? `${l.nombre}: ${a}` : a))))],
  }));
}

  Object.defineProperty(__exports, "ESTADOS", { enumerable: true, get: () => ESTADOS });
  Object.defineProperty(__exports, "textoEstado", { enumerable: true, get: () => textoEstado });
  Object.defineProperty(__exports, "siguienteCodigo", { enumerable: true, get: () => siguienteCodigo });
  Object.defineProperty(__exports, "textoModalidad", { enumerable: true, get: () => textoModalidad });
  Object.defineProperty(__exports, "SQL_PROYECTO", { enumerable: true, get: () => SQL_PROYECTO });
  Object.defineProperty(__exports, "cargarProyecto", { enumerable: true, get: () => cargarProyecto });
  Object.defineProperty(__exports, "versionesEsfuerzo", { enumerable: true, get: () => versionesEsfuerzo });
  Object.defineProperty(__exports, "cargarLineas", { enumerable: true, get: () => cargarLineas });
  Object.defineProperty(__exports, "totalizar", { enumerable: true, get: () => totalizar });
  Object.defineProperty(__exports, "resumirProyectos", { enumerable: true, get: () => resumirProyectos });
};
fabricas["servicios/tutorial.js"] = async function (__cargar, __exports) {
  const esAdmin = (await __cargar("auth.js"))["esAdmin"];
  const esLeadCross = (await __cargar("auth.js"))["esLeadCross"];
  const esManager = (await __cargar("auth.js"))["esManager"];
  const veEquipo = (await __cargar("auth.js"))["veEquipo"];
  const get = (await __cargar("db.js"))["get"];
// Modo tutorial: recorrido paso a paso por las pantallas, según el tipo de usuario. Cada paso
// señala una parte de la pantalla (selector CSS) y la explica. El paso actual va en una cookie
// del navegador (como el tema): no es un dato de negocio.



                                          

                                                                                     

function pasosTutorial(u         )         {
  const imputa = get                    ('SELECT imputa FROM personas WHERE id = ?', u.id)?.imputa !== 0;
  const lead = veEquipo(u);
  const manager = esManager(u);
  const pasos         = [];
  if (imputa) {
    pasos.push(
      { ruta: '/mis-horas', selector: '.kpis', titulo: 'Tu semana de un vistazo', texto: 'Aquí ves el objetivo de horas de la semana (según tu jornada, el calendario de tu oficina y tus ausencias), lo que llevas imputado y lo que te falta. Si tienes dedicación a varios clientes, verás también cuánto te queda de cada uno.' },
      { ruta: '/mis-horas', selector: '.tarjeta.anadir', titulo: 'Añade una fila', texto: 'Elige el proyecto (y, si quieres, fase y actividad) y pulsa «+ Añadir fila». También puedes repetir las filas de la semana anterior o usar tus combinaciones frecuentes con un clic.' },
      { ruta: '/mis-horas', selector: '#hoja', titulo: 'Escribe tus horas', texto: 'Una casilla por día: escribe 4,5 o 4:30. Cada día admite como máximo su objetivo (no hay horas extra): si te pasas, el total se pone en rojo. Festivos, fines de semana y vacaciones no admiten horas.' },
      { ruta: '/mis-horas', selector: '#guardar-horas', titulo: 'Guarda', texto: 'Pulsa «Guardar horas». Si algo no es válido no se guarda nada y te dice qué corregir. Si sales con horas sin guardar, el navegador te avisa.' },
      { ruta: '/mis-horas', selector: '.semana-nav', titulo: 'Otras semanas', texto: 'Muévete entre semanas con las flechas. Las semanas pasadas se ven en solo lectura: para corregirlas, «Editar semana», con un motivo (lo ve el Lead de tu squad).' },
    );
  }
  pasos.push(
    { ruta: '/mi-calendario', selector: '.registrar-ausencia', titulo: 'Vacaciones y ausencias', texto: 'Regístralas aquí: tipo, desde, hasta y, si es parcial, las horas. Los fines de semana y festivos se saltan solos. Ese tiempo ya no se te exige.' },
    { ruta: '/mi-calendario', selector: '.mes', titulo: 'Tu mes', texto: 'Cada día con su color: verde completo, borde rojo si faltan horas, amarillo vacaciones, violeta festivo. Pulsa un día para ir a su semana en Mis horas.' },
    { ruta: '/alertas', selector: 'a.campana', titulo: 'Avisos', texto: 'Lo que tienes pendiente (por ejemplo, días sin imputar pasado el plazo). La campana 🔔 de arriba dice cuántos avisos tienes: roja si alguno es urgente.' },
  );
  if (lead) {
    pasos.push(
      { ruta: '/avance', selector: 'form[action="/avance"]', titulo: 'Avance semanal', texto: manager
          ? 'Todos los entregables en una tabla. Pon el % de los que falten y, en los avances de los Leads, pulsa ✓ Validar o ✎ Ajustar. Si bajas un % ya guardado, se te pedirá confirmación.'
          : `Cada semana, antes del jueves a las 12:00, pon aquí el % de avance de los proyectos de los que eres responsable de avance (o, si no tienen, los de ${esLeadCross(u) ? 'tu squad' : 'tus squads'}), todos de golpe, y pulsa «Guardar avances». Si te equivocas, cámbialo mientras siga pendiente de validar.` },
      { ruta: '/equipo', selector: '.tabla-envoltura', titulo: 'Horas del equipo', texto: 'Día a día, quién tiene horas pendientes. Pulsa una celda para ver su hoja de horas o su nombre para ver su calendario.' },
      { ruta: '/proyectos', selector: '.tabla-envoltura', titulo: 'Proyectos', texto: manager
          ? 'Todos los proyectos con Planned, Actual, Remaining, % done y desvío. Elige columnas, ordena pulsando la cabecera o mueve filas a mano; crea proyectos con «Nuevo proyecto».'
          : 'Tus proyectos con Planned, lo consumido y % done. Pulsa uno para ver su ficha, con sus horas y los registros por persona.' },
    );
  }
  if (manager) {
    pasos.push({ ruta: '/squads', selector: '.rejilla', titulo: 'Squads', texto: 'Cada squad con sus miembros y sus proyectos: entra en uno para ver sus horas y gestionar quién está y qué proyectos lleva.' });
    if (esAdmin(u)) pasos.push({ ruta: '/config/personas', selector: '.tabs', titulo: 'Configuración', texto: 'Como Admin: personas (usuario, tipo de usuario, acceso, si imputa horas, dedicación por cliente, squads), catálogos, jornadas, calendarios y la exportación de datos.' });
  }
  pasos.push({ ruta: '/ayuda', selector: '.enlace-ayuda', titulo: 'La ayuda', texto: 'En cada pantalla, «? Ayuda» te lleva a su explicación, solo con lo que aplica a tu tipo de usuario. Puedes repetir este tutorial cuando quieras desde el menú.' });
  return pasos;
}

  Object.defineProperty(__exports, "pasosTutorial", { enumerable: true, get: () => pasosTutorial });
};
fabricas["subir-db.js"] = async function (__cargar, __exports) {
  const ClienteLibsql = (await __cargar("libsql.js"))["ClienteLibsql"];
  const filas = (await __cargar("libsql.js"))["filas"];
  const tokenBaseRemota = (await __cargar("turso-env.js"))["tokenBaseRemota"];
  const urlBaseRemota = (await __cargar("turso-env.js"))["urlBaseRemota"];
// Sube una base local de Tempo (fichero SQLite) a la base publicada, sustituyendo lo que haya:
//   npm run subir-db -- <fichero.db>              enseña qué se va a sustituir
//   npm run subir-db -- <fichero.db> --confirmar  lo sustituye
// Sirve para la primera carga de los datos reales y para restaurar una copia de seguridad
// (Configuración › General). Solo sube tablas y columnas de Tempo: si el fichero trae otras (p. ej.
// de la parte económica), no sube nada.








const args = process.argv.slice(2);
const fichero = args.find((a) => !a.startsWith('--'));
const confirmar = args.includes('--confirmar');
const url = urlBaseRemota();
if (!fichero || !existsSync(fichero)) {
  console.error('Uso: npm run subir-db -- <fichero.db> [--confirmar]');
  process.exit(1);
}
if (!url) {
  console.error('Falta TEMPO_DB_URL (y TEMPO_DB_TOKEN) en .env: copia .env.ejemplo como .env y rellénalo.');
  process.exit(1);
}

const local = new DatabaseSync(fichero, { readOnly: true });
const esquema = new DatabaseSync(':memory:');
esquema.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'schema.sql'), 'utf8'));
const columnas = (d              , t        ) => (d.prepare(`PRAGMA table_info("${t}")`).all()                      ).map((c) => c.name);
const nombres = (d              ) => (d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_replica' ORDER BY rowid").all()                      ).map((t) => t.name);

// Solo lo que es de Tempo.
const permitidas = new Set(nombres(esquema));
const tablas = nombres(local);
const ajenas = tablas.filter((t) => !permitidas.has(t)).map((t) => `tabla ${t}`);
for (const t of tablas.filter((t) => permitidas.has(t))) {
  const validas = columnas(esquema, t);
  for (const c of columnas(local, t)) if (!validas.includes(c)) ajenas.push(`columna ${t}.${c}`);
}
if (ajenas.length) {
  console.error(`No se sube: ${fichero} tiene cosas que no son de Tempo:\n  ${ajenas.join('\n  ')}`);
  process.exit(1);
}
if (!tablas.includes('personas')) {
  console.error(`${fichero} no parece una base de Tempo.`);
  process.exit(1);
}

const remoto = new ClienteLibsql(url, tokenBaseRemota());
const [rt] = await remoto.ejecutar([{ sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_replica'" }]);
const remotas = filas(rt).map((f) => String(f.name));
const cuenta = (d              , t        ) => (d.prepare(`SELECT count(*) AS n FROM "${t}"`).get()                 ).n;
const remotaCuenta = async (t        ) => (remotas.includes(t) ? Number(filas((await remoto.ejecutar([{ sql: `SELECT count(*) AS n FROM "${t}"` }]))[0])[0].n) : 0);

console.log(`Base publicada: ${remoto.url}`);
console.log(`  ahora:         ${await remotaCuenta('personas')} personas, ${await remotaCuenta('imputaciones')} imputaciones`);
console.log(`  tras subirla:  ${cuenta(local, 'personas')} personas, ${cuenta(local, 'imputaciones')} imputaciones`);
if (!confirmar) {
  console.log('\nSe sustituirá TODO lo que hay en la base publicada. Para hacerlo, repite con --confirmar.');
  process.exit(0);
}

// Valores como literales SQL (más compacto que parámetros): enteros, reales (con su punto, para que
// sigan siendo REAL), textos y NULL.
const literal = (v         )         =>
  v === null || v === undefined
    ? 'NULL'
    : typeof v === 'bigint'
      ? String(v)
      : typeof v === 'number'
        ? Number.isInteger(v) && Math.abs(v) < 1e15 ? `${v}.0` : String(v)
        : typeof v === 'string'
          ? `'${v.replace(/'/g, "''")}'`
          : `X'${Buffer.from(v              ).toString('hex')}'`;

const sentencias           = remotas.map((t) => `DROP TABLE IF EXISTS "${t}"`);
const objetos = local.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND tbl_name <> '_replica' ORDER BY rowid").all()                                   ;
for (const o of objetos.filter((o) => o.type === 'table')) sentencias.push(o.sql);
for (const t of tablas) {
  const cols = columnas(local, t);
  const st = local.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${t}" ORDER BY rowid`);
  st.setReadBigInts(true);
  let lote           = [];
  const volcar = () => {
    if (lote.length) sentencias.push(`INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES ${lote.join(', ')}`);
    lote = [];
  };
  for (const f of st.all()                             ) {
    lote.push(`(${cols.map((c) => literal(f[c])).join(', ')})`);
    if (lote.length >= 500) volcar();
  }
  volcar();
}
for (const o of objetos.filter((o) => o.type !== 'table')) sentencias.push(o.sql);
sentencias.push('CREATE TABLE IF NOT EXISTS _replica (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)');
sentencias.push('INSERT INTO _replica (id, version) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET version = version + 1');

const pasos         = [{ sentencia: { sql: 'BEGIN IMMEDIATE' } }, ...sentencias.map((sql) => ({ sentencia: { sql } })), { sentencia: { sql: 'COMMIT' } }];
pasos.forEach((p, i) => i > 0 && (p.condicion = { type: 'ok', step: i - 1 }));
const commit = pasos.length - 1;
pasos.push({ condicion: { type: 'not', cond: { type: 'ok', step: commit } }, sentencia: { sql: 'ROLLBACK' } });
const tamaño = JSON.stringify(sentencias).length;
console.log(`\nSubiendo (${(tamaño / 1024 / 1024).toFixed(1)} MB)…`);
const r = await remoto.lote(pasos, [{ sql: 'PRAGMA foreign_keys = OFF' }]);
if (!r.resultados[commit]) {
  const i = r.errores.findIndex((e) => e);
  console.error(`No se ha subido nada: ${r.errores[i]?.message} (en: ${pasos[i]?.sentencia.sql.slice(0, 100)})`);
  process.exit(1);
}
remotas.push('personas', 'imputaciones');
console.log(`Hecho: ${await remotaCuenta('personas')} personas y ${await remotaCuenta('imputaciones')} imputaciones en la base publicada.`);
console.log('Tempo la recarga sola en la siguiente petición.');


};
fabricas["turso-env.js"] = async function (__cargar, __exports) {

// URL y token de la base Turso. En local y en Vercel: TEMPO_DB_URL y TEMPO_DB_TOKEN.
// En Grok Build, si esos nombres ya guardan un valor que no se puede cambiar desde el chat,
// se usan TEMPO_TURSO_URL y TEMPO_TURSO_TOKEN.
const urlBaseRemota = () => process.env.TEMPO_DB_URL || process.env.TEMPO_TURSO_URL;
const tokenBaseRemota = () => process.env.TEMPO_DB_TOKEN || process.env.TEMPO_TURSO_TOKEN;

  Object.defineProperty(__exports, "urlBaseRemota", { enumerable: true, get: () => urlBaseRemota });
  Object.defineProperty(__exports, "tokenBaseRemota", { enumerable: true, get: () => tokenBaseRemota });
};
fabricas["vercel.js"] = async function (__cargar, __exports) {

// Punto de entrada en Vercel (ver scripts/vercel-build.ts). Requiere TEMPO_DB_URL y
// TEMPO_DB_TOKEN: la base de datos vive en libSQL/Turso y aquí se trabaja con una réplica en
// memoria (ver src/db.ts). Nunca hay modo demo.

if (process.env.TEMPO_DEMO === '1') throw new Error('TEMPO_DEMO no se puede usar en la versión publicada');

const { crearApp } = await import('./app.js');

const __default = crearApp();

  Object.defineProperty(__exports, "default", { enumerable: true, get: () => __default });
};
fabricas["vistas/bajada.js"] = async function (__cargar, __exports) {
  const html = (await __cargar("html.js"))["html"];
  const pct = (await __cargar("html.js"))["pct"];
  const htmlResp = (await __cargar("http.js"))["htmlResp"];
  const pagina = (await __cargar("vistas/layout.js"))["pagina"];
// Bajar el % de avance de algo ya guardado pide confirmación a cualquiera que lo cambie. En el
// navegador lo pregunta un aviso al guardar (app.js); si llega sin confirmar, esta página lo pide.





                                                                        

function confirmarBajadas(ctx     , bajadas          )                   {
  if (!bajadas.length || ctx.form.get('confirmar_bajada') === '1') return null;
  const ocultos = [...ctx.form].map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`);
  // «No, volver»: a la pestaña Avance del proyecto o a Avance semanal, sin guardar nada.
  const proyecto = /^\/proyectos\/(\d+)/.exec(ctx.url.pathname)?.[1];
  const volver = proyecto ? `/proyectos/${proyecto}?tab=avance` : '/avance';
  return htmlResp(
    pagina(
      ctx,
      'Confirmar bajada de avance',
      html`<div class="tarjeta" style="max-width:720px">
        <h2 style="margin-top:0">Estás bajando el avance</h2>
        <p>Vas a reducir el % de avance que ya estaba guardado:</p>
        <ul>${bajadas.map((b) => html`<li><strong>${b.nombre}</strong>: de ${pct(b.antes, 0)} a ${pct(b.despues, 0)}</li>`)}</ul>
        <p>¿Seguro que quieres hacer el cambio?</p>
        <form method="post" action="${ctx.url.pathname}" class="fila">${ocultos}
          <input type="hidden" name="confirmar_bajada" value="1">
          <button class="boton">Sí, guardar</button>
          <a class="boton sec" href="${volver}">No, volver</a>
        </form>
      </div>`,
    ),
  );
}

  Object.defineProperty(__exports, "confirmarBajadas", { enumerable: true, get: () => confirmarBajadas });
};
fabricas["vistas/columnas.js"] = async function (__cargar, __exports) {
  const html = (await __cargar("html.js"))["html"];
  const raw = (await __cargar("html.js"))["raw"];
  const columnasPermitidas = (await __cargar("servicios/preferencias.js"))["columnasPermitidas"];
// Selector de columnas visibles de una tabla y su orden (se guarda por persona), y la cabecera
// para ordenar las filas por columna.


                                      


function selectorColumnas(ctx     , tabla        , columnas           , visibles           )      {
  const ver = new Set(visibles.map((c) => c.clave));
  // Primero las visibles en su orden; después las ocultas.
  const elegibles = columnasPermitidas(ctx.user , columnas).filter((c) => !c.fija);
  const lista = [...visibles.filter((c) => !c.fija), ...elegibles.filter((c) => !ver.has(c.clave))];
  return html`<details class="selector-columnas"><summary class="boton sec">Columnas</summary>
    <form method="post" action="/preferencias/columnas" class="tarjeta">
      <input type="hidden" name="tabla" value="${tabla}"><input type="hidden" name="volver" value="${ctx.url.pathname + ctx.url.search}">
      <p class="peq muted" style="margin-top:0">Marca las columnas que quieres ver y arrástralas (o usa ↑ ↓) para cambiar su orden. Se guarda para ti.</p>
      <div class="lista-columnas" data-ordenable>${lista.map(
        (c) => html`<div class="col-item" draggable="true"><span class="asa" aria-hidden="true">⠿</span>
          <label><input type="checkbox" name="col" value="${c.clave}" ${ver.has(c.clave) ? raw('checked') : ''}> ${c.titulo}</label>
          <span class="mover"><button type="button" class="enlace" data-mover="-1" aria-label="Subir ${c.titulo}">↑</button><button type="button" class="enlace" data-mover="1" aria-label="Bajar ${c.titulo}">↓</button></span></div>`,
      )}</div>
      <div class="fila" style="margin-top:10px"><button class="boton">Guardar</button><button class="boton sec" name="accion" value="restablecer">Restablecer</button></div>
    </form></details>`;
}

// Cabecera de una columna que ordena las filas al pulsarla (otra vez, al revés).
function cabeceraOrdenable(ctx     , c                                        , orden            , clase        )      {
  const activa = orden.modo === 'columna' && orden.clave === c.clave;
  const dir = activa && orden.dir === 'asc' ? 'desc' : 'asc';
  const q = new URLSearchParams(ctx.url.search);
  for (const k of ['ok', 'error', 'aviso']) q.delete(k);
  q.set('orden', c.clave);
  q.set('dir', dir);
  const flecha = activa ? (orden.dir === 'asc' ? ' ▲' : ' ▼') : '';
  return html`<th class="${clase}" title="${c.th ? `${c.th}. ` : ''}Pulsa para ordenar" ${activa ? raw(`aria-sort="${orden.dir === 'asc' ? 'ascending' : 'descending'}"`) : ''}><a class="ordenar ${activa ? 'activa' : ''}" href="?${q}">${c.titulo}${flecha}</a></th>`;
}

  Object.defineProperty(__exports, "selectorColumnas", { enumerable: true, get: () => selectorColumnas });
  Object.defineProperty(__exports, "cabeceraOrdenable", { enumerable: true, get: () => cabeceraOrdenable });
};
fabricas["vistas/estimacion.js"] = async function (__cargar, __exports) {
  const all = (await __cargar("db.js"))["all"];
  const auditar = (await __cargar("db.js"))["auditar"];
  const get = (await __cargar("db.js"))["get"];
  const run = (await __cargar("db.js"))["run"];
  const html = (await __cargar("html.js"))["html"];
  const md = (await __cargar("html.js"))["md"];
  const numInput = (await __cargar("html.js"))["numInput"];
  const parseNumero = (await __cargar("html.js"))["parseNumero"];
  const peticionInvalida = (await __cargar("http.js"))["peticionInvalida"];
  const horasAMh = (await __cargar("domain/horas.js"))["horasAMh"];
  const mdDesdeMh = (await __cargar("domain/horas.js"))["mdDesdeMh"];
  const catalogo = (await __cargar("servicios/catalogos.js"))["catalogo"];
  const preferencia = (await __cargar("servicios/preferencias.js"))["preferencia"];
// Tabla de la estimación por fase y perfil (FE, BE, PO, QA…) en MD. Se usa al crear el proyecto,
// al crear o revisar una versión del presupuesto y para corregir el desglose de la vigente.
// Los campos se llaman d_<fase>_<perfil> (siempre la fase primero, se vea como se vea la tabla).
// Una fase o perfil nuevo lleva la clave n<i> y su nombre en nf_n<i> / np_n<i>: se crea en el
// catálogo al guardar. En el navegador (app.js) se pueden añadir o quitar fases y perfiles y girar
// la tabla (fases o perfiles en columnas); sin JavaScript se ve y se rellena tal cual.








                                                                        
                              // id del catálogo o nombre de uno nuevo
                                                                   

// Orientación de cada persona: 'fases' = una fila por fase (perfiles en columnas); 'perfiles' = al revés.
const PREF_ORIENTACION = 'estimacion_orientacion';
const orientacionDe = (personaId        ) => (preferencia(personaId, PREF_ORIENTACION) === 'perfiles' ? 'perfiles' : 'fases');

// det: mh por "fase|perfil". Se muestran las fases y perfiles con algún valor; si no hay ninguno,
// todos los activos del catálogo.
function rejillaEstimacion(
  H        ,
  // pie: texto tras el total; volver: página a la que vuelve «Girar» sin JavaScript (la tabla va siempre
// dentro de un formulario: el botón lo envía a las preferencias con formaction).
  opts                                                                                                    ,
)      {
  const det = opts.det ?? new Map                ();
  const editable = opts.editable ?? true;
  const orientacion = orientacionDe(opts.personaId);
  const usados = (tipo                   , i       ) => {
    const todos = catalogo(tipo, false);
    const conValor = new Set([...det.keys()].filter((k) => det.get(k)).map((k) => Number(k.split('|')[i])));
    return conValor.size ? todos.filter((x) => conValor.has(x.id)) : todos.filter((x) => x.activo);
  };
  const fases = usados('fase', 0);
  const perfiles = usados('perfil', 1);
  const valores = Object.fromEntries([...det].filter(([, mh]) => mh).map(([k, mh]) => [k, Math.round(mdDesdeMh(mh, H) * 100) / 100]));
  const lista = (xs                ) => JSON.stringify(xs.map((x) => ({ k: String(x.id), n: x.nombre })));
  // Sin JavaScript: la tabla en la orientación de la persona.
  const [filas, cols] = orientacion === 'fases' ? [fases, perfiles] : [perfiles, fases];
  const clave = (f              , c              ) => (orientacion === 'fases' ? `${f.id}|${c.id}` : `${c.id}|${f.id}`);
  const total = (ks          ) => ks.reduce((s, k) => s + (det.get(k) ?? 0), 0);
  const celdaTotal = (mh        ) => html`<td class="n">${mh ? md(mdDesdeMh(mh, H)) : ''}</td>`;
  return html`<div class="rejilla-est" data-rejilla-estimacion data-editable="${editable ? '1' : ''}" data-orientacion="${orientacion}"
      data-fases="${lista(fases)}" data-perfiles="${lista(perfiles)}" data-cat-fases="${lista(catalogo('fase'))}" data-cat-perfiles="${lista(catalogo('perfil'))}"
      data-valores="${JSON.stringify(valores)}" data-pie="${opts.pie ?? ''}">
    <div class="tabla-envoltura"><table class="rejilla-estimacion">
      <thead><tr><th>${orientacion === 'fases' ? 'Fase \\ Perfil' : 'Perfil \\ Fase'}</th>${cols.map((c) => html`<th class="n">${c.nombre}</th>`)}<th class="n">Total</th></tr></thead>
      <tbody>${filas.map((f) => html`<tr><td>${f.nombre}</td>${cols.map((c) => {
        const v = det.get(clave(f, c));
        const [fa, pe] = orientacion === 'fases' ? [f, c] : [c, f];
        return html`<td class="n">${editable
          ? html`<input type="text" style="width:64px;text-align:right" name="d_${fa.id}_${pe.id}" value="${v ? numInput(mdDesdeMh(v, H), 2) : ''}" inputmode="decimal" aria-label="${fa.nombre} · ${pe.nombre} (MD)">`
          : v ? md(mdDesdeMh(v, H)) : ''}</td>`;
      })}${celdaTotal(total(cols.map((c) => clave(f, c))))}</tr>`)}</tbody>
      <tfoot><tr><td>Total</td>${cols.map((c) => celdaTotal(total(filas.map((f) => clave(f, c)))))}
        <td class="n"><strong>${md(mdDesdeMh([...det.values()].reduce((s, x) => s + x, 0), H))}</strong>${opts.pie ?? ''}</td></tr></tfoot>
    </table></div>
    <div class="fila rejilla-controles" hidden></div>
    <button class="boton sec peq rejilla-sin-js" formaction="/preferencias/estimacion" formnovalidate name="volver" value="${opts.volver}">⟲ Girar</button>
  </div>`;
}

// Lee la tabla del formulario (MD → milihoras). null si no viene ningún campo d_.
function leerRejilla(form                 , H        )                     {
  let hay = false;
  const filas              = [];
  const claveDe = (k        , prefijo             )        => {
    if (/^\d+$/.test(k)) return Number(k);
    const nombre = (form.get(`${prefijo}_${k}`) ?? '').trim().replace(/\s+/g, ' ');
    if (!nombre) throw peticionInvalida(`Falta el nombre de ${prefijo === 'nf' ? 'la fase' : 'el perfil'} nuevo`);
    if (nombre.length > 40) throw peticionInvalida(`«${nombre.slice(0, 40)}…» es demasiado largo`);
    return nombre;
  };
  for (const [k, val] of form) {
    const m = /^d_(\d+|n\d+)_(\d+|n\d+)$/.exec(k);
    if (!m) continue;
    hay = true;
    if (!val.trim()) continue;
    const n = parseNumero(val);
    if (n === null || n < 0) throw peticionInvalida(`"${val}" no es un número válido`);
    if (n > 0) filas.push({ fase: claveDe(m[1], 'nf'), perfil: claveDe(m[2], 'np'), mh: horasAMh(n * H) });
  }
  return hay ? filas : null;
}

const totalRejillaMd = (filas                  , H        ) => mdDesdeMh(filas.reduce((s, f) => s + f.mh, 0), H);

// Pasa las claves a ids del catálogo: las fases o perfiles nuevos se crean (o se reutiliza uno con
// el mismo nombre). Llamar dentro de la transacción que guarda el desglose.
function resolverRejilla(filas             , autorId        )                 {
  const id = (tipo                   , c       )         => {
    if (typeof c === 'number') {
      if (!get('SELECT 1 FROM catalogo WHERE id = ? AND tipo = ?', c, tipo)) throw peticionInvalida(`${tipo === 'fase' ? 'Fase' : 'Perfil'} no válido`);
      return c;
    }
    const existente = get                                ('SELECT id, activo FROM catalogo WHERE tipo = ? AND lower(nombre) = lower(?)', tipo, c);
    if (existente) {
      if (!existente.activo) run('UPDATE catalogo SET activo = 1 WHERE id = ?', existente.id);
      return existente.id;
    }
    const orden = (all               ('SELECT COALESCE(MAX(orden), 0) AS o FROM catalogo WHERE tipo = ?', tipo)[0]?.o ?? 0) + 1;
    const nuevo = run('INSERT INTO catalogo (tipo, nombre, orden) VALUES (?, ?, ?)', tipo, c, orden);
    auditar({ autorId, entidad: 'catalogo', entidadId: nuevo, accion: 'crear', despues: { tipo, nombre: c }, motivo: 'Añadido desde la estimación por fase y perfil' });
    return nuevo;
  };
  // Si la misma celda llega dos veces (p. ej. un perfil nuevo que ya existía), se suman.
  const suma = new Map                      ();
  for (const f of filas) {
    const x = { fase: id('fase', f.fase), perfil: id('perfil', f.perfil), mh: f.mh };
    const k = `${x.fase}|${x.perfil}`;
    const prev = suma.get(k);
    if (prev) prev.mh += x.mh;
    else suma.set(k, x);
  }
  return [...suma.values()];
}

  Object.defineProperty(__exports, "PREF_ORIENTACION", { enumerable: true, get: () => PREF_ORIENTACION });
  Object.defineProperty(__exports, "orientacionDe", { enumerable: true, get: () => orientacionDe });
  Object.defineProperty(__exports, "rejillaEstimacion", { enumerable: true, get: () => rejillaEstimacion });
  Object.defineProperty(__exports, "leerRejilla", { enumerable: true, get: () => leerRejilla });
  Object.defineProperty(__exports, "totalRejillaMd", { enumerable: true, get: () => totalRejillaMd });
  Object.defineProperty(__exports, "resolverRejilla", { enumerable: true, get: () => resolverRejilla });
};
fabricas["vistas/layout.js"] = async function (__cargar, __exports) {
  const html = (await __cargar("html.js"))["html"];
  const raw = (await __cargar("html.js"))["raw"];
  const NOMBRE_ROL = (await __cargar("auth.js"))["NOMBRE_ROL"];
  const puede = (await __cargar("auth.js"))["puede"];
  const veEquipo = (await __cargar("auth.js"))["veEquipo"];
  const esLeadCross = (await __cargar("auth.js"))["esLeadCross"];
  const esManager = (await __cargar("auth.js"))["esManager"];
  const preferencia = (await __cargar("servicios/preferencias.js"))["preferencia"];
  const resumenAvisos = (await __cargar("servicios/avisos.js"))["resumenAvisos"];
  const avancesQueFaltan = (await __cargar("servicios/avances.js"))["avancesQueFaltan"];
  const pasosTutorial = (await __cargar("servicios/tutorial.js"))["pasosTutorial"];
  const modoDemo = (await __cargar("servicios/acceso.js"))["modoDemo"];
  const avanceSemanalVencido = (await __cargar("domain/fechas.js"))["avanceSemanalVencido"];
  const horaMadrid = (await __cargar("domain/fechas.js"))["horaMadrid"];
  const hoyMadrid = (await __cargar("domain/fechas.js"))["hoyMadrid"];


                                      







                                                   
// Bolita con el número de avisos: roja si alguno es grave.
const bolita = (b        ) =>
  b && b.n ? html`<span class="bolita ${b.grave ? 'grave' : ''}" title="${b.n} ${b.n === 1 ? 'aviso' : 'avisos'}">${b.n > 99 ? '99+' : b.n}</span>` : '';

                                                     

const NOMBRE_APP = 'Tempo';

// Páginas sin menú: la entrada y las de crear contraseña.
const sinMenu = (ruta        ) => ruta === '/' || ruta === '/login' || ruta.startsWith('/login/') || ruta.startsWith('/clave/');

// Marca neutra: un reloj dibujado y el nombre, sin logotipos de terceros.
function marca()      {
  return html`<a class="marca" href="/mis-horas"><svg class="marca-logo" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><span>${NOMBRE_APP}</span></a>`;
}

// Menú según el rol: el Equipo solo tiene sus horas y su calendario; el Lead, además, su equipo,
// sus proyectos y el avance; el Manager, también los squads; el Admin, además, la configuración.
function nav(ctx     , activo                    , avances        )      {
  const u = ctx.user ;
  const enlaces                             = [['horas', '/mis-horas', 'Mis horas'], ['calendario', '/mi-calendario', 'Mi calendario']];
  if (veEquipo(u)) enlaces.push(['equipo', '/equipo', 'Equipo'], ['proyectos', '/proyectos', 'Proyectos'], ['avance', '/avance', 'Avance semanal']);
  if (esManager(u)) enlaces.push(['squads', '/squads', 'Squads']);
  if (puede(u, 'admin')) enlaces.push(['config', '/config', 'Configuración']);
  return html`<nav class="nav" aria-label="Menú">${enlaces.map(
    ([k, href, texto]) => html`<a href="${href}" class="${k === activo ? 'activo' : ''}" ${k === activo ? raw('aria-current="page"') : ''}>${texto}${k === 'avance' ? bolita(avances) : ''}</a>`,
  )}</nav>`;
}

// Menú lateral, plegable; la preferencia se guarda para cada persona.
function lateral(ctx     , activo                    , plegado         )      {
  const volver = ctx.url.pathname + ctx.url.search;
  // Avances de esta semana que faltan (Leads y Managers); en rojo pasado el plazo del jueves.
  const faltan = veEquipo(ctx.user) ? avancesQueFaltan(ctx.user ) : 0;
  const avances = faltan ? { n: faltan, grave: avanceSemanalVencido(hoyMadrid(), horaMadrid()) } : null;
  return html`<aside class="lateral">
    <form method="post" action="/preferencias/menu" class="plegar"><input type="hidden" name="volver" value="${volver}">
      <button class="enlace" title="${plegado ? 'Desplegar el menú' : 'Plegar el menú para tener más espacio'}" aria-label="${plegado ? 'Desplegar el menú' : 'Plegar el menú'}">${plegado ? '»' : '« Plegar'}</button></form>
    ${nav(ctx, activo, avances)}
    <a class="lateral-tutorial" href="/tutorial/empezar" title="Recorrido paso a paso por lo que vas a usar">▶ Tutorial</a>
  </aside>`;
}

// Tutorial: tarjeta del paso actual (la cookie «tutorial» guarda el número) y, la primera vez,
// una invitación a hacerlo.
function tutorial(ctx     )               {
  const u = ctx.user;
  if (!u) return '';
  const actual = ctx.url.pathname + ctx.url.search;
  const volver = encodeURIComponent(ctx.url.pathname);
  if (ctx.cookies.tutorial === undefined || ctx.cookies.tutorial === '') {
    if (ctx.cookies.tutorial_visto) return '';
    return html`<div class="tutorial-invitacion" role="note">¿Es tu primera vez? Haz el <strong>tutorial</strong>: en un par de minutos te enseña lo que vas a usar.
      <a class="boton peq" href="/tutorial/empezar">Empezar</a> <a class="enlace" href="/tutorial/salir?volver=${volver}">Ahora no</a></div>`;
  }
  const pasos = pasosTutorial(u);
  const i = Math.max(0, Math.min(pasos.length - 1, Number(ctx.cookies.tutorial) || 0));
  const p = pasos[i];
  const aqui = actual === p.ruta || ctx.url.pathname === p.ruta;
  return html`<aside class="tutorial" role="dialog" aria-label="Tutorial" ${aqui ? raw(`data-selector="${p.selector.replace(/"/g, '&quot;')}"`) : ''}>
    <div class="tutorial-cab"><span>Tutorial · paso ${i + 1} de ${pasos.length}</span><a class="enlace" href="/tutorial/salir?volver=${volver}" title="Salir del tutorial">✕</a></div>
    <h3>${p.titulo}</h3>
    <p>${p.texto}</p>
    ${aqui ? '' : html`<p class="peq muted">Este paso está en otra pantalla. <a href="/tutorial/paso?n=${i}">Ir a este paso</a></p>`}
    <div class="fila">${i > 0 ? html`<a class="boton sec peq" href="/tutorial/paso?n=${i - 1}">← Anterior</a>` : ''}
      ${i < pasos.length - 1 ? html`<a class="boton peq" href="/tutorial/paso?n=${i + 1}">Siguiente →</a>` : html`<a class="boton peq" href="/tutorial/salir?volver=${volver}">Terminar</a>`}</div>
  </aside>`;
}

// Apartado de la ayuda que corresponde a cada página (para el enlace de la cabecera).
function anclaAyuda(ruta        )         {
  const pares                     = [
    ['/mis-horas', 'mis-horas'],
    ['/mi-calendario', 'mi-calendario'],
    ['/equipo', 'equipo'],
    ['/alertas', 'avisos'],
    ['/avance', 'avance-semanal'],
    ['/proyectos/', 'ficha-proyecto'],
    ['/proyectos', 'proyectos'],
    ['/squads', 'squads'],
    ['/config', 'configuracion'],
  ];
  return pares.find(([p]) => ruta.startsWith(p))?.[1] ?? 'inicio';
}

                                                  

function temaDe(ctx     )       {
  const t = ctx.cookies.tema;
  return t === 'claro' || t === 'oscuro' ? t : 'sistema';
}

function selectorTema(ctx     )      {
  const actual = temaDe(ctx);
  const q = new URLSearchParams(ctx.url.search);
  for (const k of ['ok', 'error', 'aviso']) q.delete(k);
  const volver = encodeURIComponent(ctx.url.pathname + (q.size ? `?${q}` : ''));
  const op = (valor      , texto        , titulo        ) =>
    html`<a href="/tema?valor=${valor}&volver=${volver}" class="${actual === valor ? 'activo' : ''}" title="${titulo}">${texto}</a>`;
  return html`<span class="tema" role="group" aria-label="Tema">${op('claro', '☀', 'Tema claro')}${op('oscuro', '☾', 'Tema oscuro')}${op('sistema', 'Auto', 'Según el sistema')}</span>`;
}

function pagina(ctx     , titulo        , cuerpo     , o           = {})      {
  const u = ctx.user;
  const tema = temaDe(ctx);
  const ok = ctx.query.get('ok');
  const error = ctx.query.get('error');
  const aviso = ctx.query.get('aviso');
  const conLateral = !!(u && !sinMenu(ctx.url.pathname));
  const plegado = conLateral && preferencia(u .id, 'menu_plegado') === '1';
  const conAvisos = conLateral;
  const avisos = conAvisos ? resumenAvisos(u ) : null;
  return html`<!doctype html>
<html lang="es" ${tema === 'sistema' ? '' : raw(`data-theme="${tema === 'oscuro' ? 'dark' : 'light'}"`)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${titulo} · ${NOMBRE_APP}</title>
<meta property="og:title" content="${NOMBRE_APP}">
<meta property="og:image" content="/og.jpg">
<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/static/favicon.svg">
<link rel="stylesheet" href="/static/estilos.css">
<script src="/static/app.js" defer></script>
</head>
<body>
<header class="cabecera">
  ${marca()}
  <span class="hueco"></span>
  ${conAvisos ? html`<a class="campana ${o.activo === 'alertas' ? 'activo' : ''}" href="/alertas" title="Avisos" aria-label="Avisos${avisos?.n ? ` (${avisos.n})` : ''}">🔔${bolita(avisos)}</a>` : ''}
  ${u ? html`<a class="enlace-ayuda" href="/ayuda#${anclaAyuda(ctx.url.pathname)}" title="Ayuda de esta pantalla">? Ayuda</a>` : ''}
  ${selectorTema(ctx)}
  ${u
    ? html`<div class="usuario">
        <span class="usuario-nombre">${u.nombre}</span>
        <span class="chip chip-rol">${NOMBRE_ROL[u.rol]}${esLeadCross(u) ? ' cross' : ''}</span>${puede(u, 'admin') ? html` <span class="chip chip-rol" title="Administración: personas, accesos, calendarios y configuración">Admin</span>` : ''}
        <a class="enlace" href="/mi-clave" title="Cambiar tu contraseña">Contraseña</a>
        <form method="post" action="/logout"><button class="enlace" type="submit">Salir</button></form>
      </div>`
    : ''}
</header>
${modoDemo() ? html`<div class="banda-demo">Modo demo: se entra eligiendo la persona, sin contraseña</div>` : ''}
<div class="app ${conLateral ? 'con-lateral' : ''} ${plegado ? 'plegado' : ''}">
${conLateral ? lateral(ctx, o.activo, plegado) : ''}
<main class="${o.ancho ? 'ancho' : ''}">
  ${ok ? html`<div class="aviso aviso-ok" role="status">${ok}</div>` : ''}
  ${error ? html`<div class="aviso aviso-error" role="alert">${error}</div>` : ''}
  ${aviso ? html`<div class="aviso aviso-aviso" role="status">${aviso}</div>` : ''}
  ${conLateral ? tutorial(ctx) : ''}
  ${cuerpo}
</main>
</div>
</body>
</html>`;
}

function paginaError(ctx     , status        , mensaje        )      {
  const titulo = status === 403 ? 'Sin permiso' : status === 404 ? 'No encontrado' : status === 400 ? 'Datos no válidos' : 'Error';
  return pagina(
    ctx,
    titulo,
    html`<h1>${titulo}</h1><p>${mensaje}</p><p><a href="/mis-horas">Volver al inicio</a></p>`,
  );
}

function tabs(items                             )      {
  return html`<div class="tabs">${items.map(([href, texto, act]) => html`<a href="${href}" class="${act ? 'activo' : ''}">${texto}</a>`)}</div>`;
}

function barra(pctValor               , opts                      = {})      {
  if (pctValor === null || !Number.isFinite(pctValor)) return raw('');
  const ancho = Math.max(0, Math.min(100, pctValor));
  const tono = pctValor > 100 ? 'mal' : pctValor >= (opts.umbral ?? 85) ? 'aviso' : 'ok';
  return html`<span class="barra"><span class="barra-relleno barra-${tono}" style="width:${ancho.toFixed(1)}%"></span></span>`;
}

  Object.defineProperty(__exports, "NOMBRE_APP", { enumerable: true, get: () => NOMBRE_APP });
  Object.defineProperty(__exports, "temaDe", { enumerable: true, get: () => temaDe });
  Object.defineProperty(__exports, "pagina", { enumerable: true, get: () => pagina });
  Object.defineProperty(__exports, "paginaError", { enumerable: true, get: () => paginaError });
  Object.defineProperty(__exports, "tabs", { enumerable: true, get: () => tabs });
  Object.defineProperty(__exports, "barra", { enumerable: true, get: () => barra });
};
fabricas["xlsx.js"] = async function (__cargar, __exports) {

// Libro de Excel (.xlsx) mínimo, sin dependencias: varias hojas con texto y números, y la primera
// fila en negrita. Un .xlsx es un ZIP con XML dentro; aquí se escribe el ZIP a mano con node:zlib.
// Las fechas van como texto AAAA-MM-DD para que nadie las interprete en otro formato.



                                                       
                                                        

// Quita los caracteres que XML no admite y escapa los especiales.
const xml = (s        ) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

// Letra de columna: 0 → A, 25 → Z, 26 → AA.
function columna(i        )         {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function hojaXml(filas           )         {
  const cuerpo = filas
    .map((fila, r) => {
      const celdas = fila
        .map((v, c) => {
          const ref = `${columna(c)}${r + 1}`;
          const estilo = r === 0 ? ' s="1"' : '';
          if (v === null || v === undefined || v === '') return '';
          if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${estilo}><v>${v}</v></c>`;
          return `<c r="${ref}"${estilo} t="inlineStr"><is><t xml:space="preserve">${xml(String(v))}</t></is></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${celdas}</row>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>${cuerpo}</sheetData></worksheet>`;
}

function libroXlsx(hojas        )         {
  const nombres = hojas.map((h) => h.nombre.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
  const ficheros                     = [
    [
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${hojas
        .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
        .join('')}</Types>`,
    ],
    [
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      'xl/workbook.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${nombres
        .map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
        .join('')}</sheets></workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${hojas
        .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
        .join('')}<Relationship Id="rId${hojas.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ],
    [
      'xl/styles.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    ],
    ...hojas.map((h, i) => [`xl/worksheets/sheet${i + 1}.xml`, hojaXml(h.filas)]                    ),
  ];
  return zip(ficheros.map(([nombre, contenido]) => ({ nombre, datos: Buffer.from(contenido, 'utf8') })));
}

// ZIP con compresión deflate: cabecera local + datos de cada fichero, directorio central y fin.
function zip(ficheros                                     )         {
  const partes           = [];
  const central           = [];
  let offset = 0;
  // Fecha fija (1 de enero de 2020): el contenido no depende de cuándo se genera el ZIP.
  const hora = 0;
  const fecha = ((2020 - 1980) << 9) | (1 << 5) | 1;
  for (const f of ficheros) {
    const nombre = Buffer.from(f.nombre, 'utf8');
    const comprimido = deflateRawSync(f.datos);
    const crc = crc32(f.datos);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // versión necesaria
    local.writeUInt16LE(0x0800, 6); // nombres en UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(hora, 10);
    local.writeUInt16LE(fecha, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comprimido.length, 18);
    local.writeUInt32LE(f.datos.length, 22);
    local.writeUInt16LE(nombre.length, 26);
    local.writeUInt16LE(0, 28);
    partes.push(local, nombre, comprimido);
    const cab = Buffer.alloc(46);
    cab.writeUInt32LE(0x02014b50, 0);
    cab.writeUInt16LE(20, 4); // versión que lo creó
    cab.writeUInt16LE(20, 6);
    cab.writeUInt16LE(0x0800, 8);
    cab.writeUInt16LE(8, 10);
    cab.writeUInt16LE(hora, 12);
    cab.writeUInt16LE(fecha, 14);
    cab.writeUInt32LE(crc, 16);
    cab.writeUInt32LE(comprimido.length, 20);
    cab.writeUInt32LE(f.datos.length, 24);
    cab.writeUInt16LE(nombre.length, 28);
    cab.writeUInt32LE(offset, 42);
    central.push(cab, nombre);
    offset += local.length + nombre.length + comprimido.length;
  }
  const dir = Buffer.concat(central);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(ficheros.length, 8);
  fin.writeUInt16LE(ficheros.length, 10);
  fin.writeUInt32LE(dir.length, 12);
  fin.writeUInt32LE(offset, 16);
  return Buffer.concat([...partes, dir, fin]);
}

  Object.defineProperty(__exports, "libroXlsx", { enumerable: true, get: () => libroXlsx });
};

const servidor = await __cargar('server.js');
export default servidor.default;
