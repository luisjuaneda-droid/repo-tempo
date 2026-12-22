-- Esquema de Tempo. Duraciones en milihoras (mh, 1 h = 1000), fechas como texto YYYY-MM-DD
-- (Europe/Madrid). Vigencias: hasta NULL = sin fin.
-- Tempo solo guarda lo necesario para registrar horas: ni importes, ni tarifas, ni empresa de cada
-- persona. Una prueba (test/sin-datos-sensibles.test.ts) falla si aparece una columna de ese tipo.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS config (
  clave TEXT PRIMARY KEY,
  valor TEXT NOT NULL
);

-- ── Organización ─────────────────────────────────────────────────────────────

-- La oficina de cada persona decide sus festivos.
CREATE TABLE IF NOT EXISTS oficinas (
  id INTEGER PRIMARY KEY,
  nombre TEXT NOT NULL UNIQUE,
  activo INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS calendarios (
  id INTEGER PRIMARY KEY,
  oficina_id INTEGER NOT NULL REFERENCES oficinas(id),
  anio INTEGER NOT NULL,
  fuente TEXT NOT NULL DEFAULT '',
  revisado INTEGER NOT NULL DEFAULT 0,
  UNIQUE (oficina_id, anio)
);

CREATE TABLE IF NOT EXISTS festivos (
  id INTEGER PRIMARY KEY,
  calendario_id INTEGER NOT NULL REFERENCES calendarios(id) ON DELETE CASCADE,
  fecha TEXT NOT NULL,
  nombre TEXT NOT NULL,
  ambito TEXT NOT NULL CHECK (ambito IN ('nacional', 'autonomico', 'local', 'empresa')),
  UNIQUE (calendario_id, fecha)
);

CREATE TABLE IF NOT EXISTS jornadas (
  id INTEGER PRIMARY KEY,
  nombre TEXT NOT NULL UNIQUE,
  activo INTEGER NOT NULL DEFAULT 1
);

-- Periodo sin fechas = ordinaria; con fechas (MM-DD) tiene prioridad dentro de su intervalo.
CREATE TABLE IF NOT EXISTS jornada_periodos (
  id INTEGER PRIMARY KEY,
  jornada_id INTEGER NOT NULL REFERENCES jornadas(id) ON DELETE CASCADE,
  nombre TEXT NOT NULL,
  desde_mmdd TEXT,
  hasta_mmdd TEXT,
  horas_mh TEXT NOT NULL -- JSON con 7 valores, de lunes a domingo
);

-- ── Personas ─────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS personas (
  id INTEGER PRIMARY KEY,
  nombre TEXT NOT NULL,
  -- Usuario para entrar, del tipo nombre.apellido (minúsculas, sin tildes). No se guardan emails.
  usuario TEXT NOT NULL UNIQUE CHECK (usuario GLOB '[a-z0-9]*' AND usuario NOT GLOB '*[^a-z0-9._-]*'),
  alta TEXT NOT NULL,
  baja TEXT,
  rol TEXT NOT NULL CHECK (rol IN ('manager', 'lead', 'normal')),
  perfil_id INTEGER REFERENCES catalogo(id), -- perfil habitual, para proponerlo
  -- 0: no imputa horas (p. ej. SM o Managers sin proyecto): no se le exigen.
  imputa INTEGER NOT NULL DEFAULT 1,
  -- 1: Administración (personas, accesos, catálogos, jornadas, calendarios y configuración).
  -- Solo para Managers.
  admin INTEGER NOT NULL DEFAULT 0,
  -- Contraseña cifrada con scrypt («scrypt$<sal>$<hash>», en base64url). NULL = aún sin contraseña.
  clave_hash TEXT
);

-- Dedicación de cada persona a cada cliente, por periodos. Limita las horas que puede imputar cada
-- semana en proyectos de ese cliente.
CREATE TABLE IF NOT EXISTS persona_clientes (
  id INTEGER PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  cliente_id INTEGER NOT NULL REFERENCES catalogo(id),
  -- En % del tiempo o en horas fijas por semana, una de las dos. Las horas fijas se descuentan
  -- primero; los % se aplican a lo que queda de su jornada.
  pct REAL CHECK (pct IS NULL OR (pct > 0 AND pct <= 100)),
  horas_semana REAL CHECK (horas_semana IS NULL OR horas_semana > 0),
  desde TEXT NOT NULL,
  hasta TEXT,
  CHECK ((pct IS NULL) <> (horas_semana IS NULL))
);
CREATE INDEX IF NOT EXISTS persona_clientes_persona ON persona_clientes (persona_id);

CREATE TABLE IF NOT EXISTS persona_oficinas (
  id INTEGER PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  oficina_id INTEGER NOT NULL REFERENCES oficinas(id),
  desde TEXT NOT NULL,
  hasta TEXT
);

CREATE TABLE IF NOT EXISTS persona_jornadas (
  id INTEGER PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  jornada_id INTEGER NOT NULL REFERENCES jornadas(id),
  desde TEXT NOT NULL,
  hasta TEXT
);

-- ── Catálogos ────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS catalogo (
  id INTEGER PRIMARY KEY,
  tipo TEXT NOT NULL CHECK (tipo IN ('perfil', 'fase', 'actividad', 'cliente')), -- cliente: lista cerrada para los proyectos
  nombre TEXT NOT NULL,
  orden INTEGER NOT NULL DEFAULT 0,
  activo INTEGER NOT NULL DEFAULT 1,
  UNIQUE (tipo, nombre)
);

-- ── Proyectos ────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS proyectos (
  id INTEGER PRIMARY KEY,
  codigo TEXT NOT NULL UNIQUE, -- identificador (PRJ-…): la clave para cruzar la exportación
  nombre TEXT NOT NULL,
  descripcion TEXT NOT NULL DEFAULT '',
  cliente TEXT NOT NULL DEFAULT '',
  responsable_id INTEGER REFERENCES personas(id),
  -- Quien pone el % de avance cada semana (normalmente el PO). Sin él, cualquier Lead de sus squads.
  responsable_avance_id INTEGER REFERENCES personas(id),
  estado TEXT NOT NULL DEFAULT 'planificacion'
    CHECK (estado IN ('planificacion', 'listo', 'en_curso', 'en_pausa', 'cerrado', 'cancelado')),
  inicio TEXT,
  fin TEXT,
  horas_por_md REAL NOT NULL CHECK (horas_por_md > 0),
  transversal INTEGER NOT NULL DEFAULT 0,
  avance_semanal INTEGER NOT NULL DEFAULT 0, -- el Lead actualiza el % de avance cada semana
  creado TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS lineas (
  id INTEGER PRIMARY KEY,
  proyecto_id INTEGER NOT NULL REFERENCES proyectos(id),
  nombre TEXT NOT NULL,
  modalidad TEXT NOT NULL CHECK (modalidad IN ('bolsa', 'entregable')),
  orden INTEGER NOT NULL DEFAULT 0,
  activo INTEGER NOT NULL DEFAULT 1,
  UNIQUE (proyecto_id, nombre)
);

-- Acceso de una persona a un proyecto y perfil con el que participa.
CREATE TABLE IF NOT EXISTS asignaciones (
  id INTEGER PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  proyecto_id INTEGER NOT NULL REFERENCES proyectos(id),
  perfil_id INTEGER REFERENCES catalogo(id),
  desde TEXT NOT NULL,
  hasta TEXT
);

-- Presupuesto de esfuerzo en MD (visible para todos los roles). Cada revisión es una versión nueva.
CREATE TABLE IF NOT EXISTS esfuerzo_versiones (
  id INTEGER PRIMARY KEY,
  linea_id INTEGER NOT NULL REFERENCES lineas(id),
  numero INTEGER NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('inicial', 'ampliacion', 'reestimacion')),
  fecha TEXT NOT NULL,
  autor_id INTEGER REFERENCES personas(id),
  motivo TEXT NOT NULL DEFAULT '',
  md_contratados REAL,
  estimacion_interna_md REAL,
  UNIQUE (linea_id, numero)
);

CREATE TABLE IF NOT EXISTS estimacion_detalle (
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL REFERENCES esfuerzo_versiones(id) ON DELETE CASCADE,
  fase_id INTEGER REFERENCES catalogo(id),
  perfil_id INTEGER REFERENCES catalogo(id),
  mh INTEGER NOT NULL
);

-- ── Horas ────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS imputaciones (
  id INTEGER PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  fecha TEXT NOT NULL,
  linea_id INTEGER NOT NULL REFERENCES lineas(id),
  fase_id INTEGER REFERENCES catalogo(id),
  actividad_id INTEGER REFERENCES catalogo(id),
  perfil_id INTEGER REFERENCES catalogo(id),
  mh INTEGER NOT NULL CHECK (mh > 0),
  nota TEXT NOT NULL DEFAULT '',
  actualizado TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS imputaciones_persona_fecha ON imputaciones (persona_id, fecha);
CREATE INDEX IF NOT EXISTS imputaciones_linea ON imputaciones (linea_id, fecha);

-- Ajustes de horas con signo, separados de las imputaciones. Un traslado son dos filas con el mismo
-- grupo. saldo_inicial: horas de antes de Tempo, cargadas de golpe.
CREATE TABLE IF NOT EXISTS ajustes (
  id INTEGER PRIMARY KEY,
  linea_id INTEGER NOT NULL REFERENCES lineas(id),
  fecha TEXT NOT NULL,
  mh INTEGER NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('correccion', 'traslado', 'reparto', 'sin_registro', 'saldo_inicial')),
  fase_id INTEGER REFERENCES catalogo(id),
  perfil_id INTEGER REFERENCES catalogo(id),
  persona_id INTEGER REFERENCES personas(id),
  grupo TEXT,
  origen TEXT NOT NULL DEFAULT '',
  motivo TEXT NOT NULL,
  autor_id INTEGER REFERENCES personas(id),
  creado TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ajustes_linea ON ajustes (linea_id);

-- El avance que introduce un Lead queda pendiente de validar por un Manager, pero cuenta desde
-- que se introduce; uno rechazado deja de contar. El del Manager nace validado.
CREATE TABLE IF NOT EXISTS avances (
  id INTEGER PRIMARY KEY,
  linea_id INTEGER NOT NULL REFERENCES lineas(id),
  fecha TEXT NOT NULL,
  pct REAL NOT NULL CHECK (pct >= 0 AND pct <= 100),
  nota TEXT NOT NULL DEFAULT '',
  autor_id INTEGER REFERENCES personas(id),
  creado TEXT NOT NULL DEFAULT (datetime('now')),
  estado TEXT NOT NULL DEFAULT 'validado' CHECK (estado IN ('pendiente', 'validado', 'rechazado')),
  pct_original REAL, -- si el Manager lo corrigió al validar
  validador_id INTEGER REFERENCES personas(id),
  validado_ts TEXT,
  motivo_validacion TEXT NOT NULL DEFAULT ''
);

-- Desvío: horas que el Manager suma o resta al consumo real para que cuadre con el avance
-- (Actual MD = horas + desvío).
-- tipo: propuesta = aprobada a partir de la propuesta calculada con un avance validado (mh puede
-- diferir de propuesto_mh si el Manager la ajustó); descartada = propuesta descartada (mh = 0);
-- manual = añadido por el Manager sin propuesta (también en bolsas).
CREATE TABLE IF NOT EXISTS desvios (
  id INTEGER PRIMARY KEY,
  linea_id INTEGER NOT NULL REFERENCES lineas(id),
  fecha TEXT NOT NULL,
  mh INTEGER NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('propuesta', 'descartada', 'manual')),
  avance_id INTEGER REFERENCES avances(id),
  propuesto_mh INTEGER,
  motivo TEXT NOT NULL DEFAULT '',
  autor_id INTEGER REFERENCES personas(id),
  creado TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS desvios_linea ON desvios (linea_id);

-- justificada: cualquier otra ausencia justificada (p. ej. una baja). Sin motivo ni nota: Tempo no
-- guarda por qué alguien falta.
CREATE TABLE IF NOT EXISTS ausencias (
  id INTEGER PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  fecha TEXT NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('vacaciones', 'ausencia_legal', 'justificada')),
  mh INTEGER, -- NULL = día completo
  UNIQUE (persona_id, fecha, tipo)
);

-- ── Operación ────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS auditoria (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  autor_id INTEGER REFERENCES personas(id),
  entidad TEXT NOT NULL,
  entidad_id INTEGER,
  proyecto_id INTEGER REFERENCES proyectos(id),
  accion TEXT NOT NULL,
  antes TEXT,
  despues TEXT,
  motivo TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS auditoria_proyecto ON auditoria (proyecto_id);

CREATE TABLE IF NOT EXISTS sesiones (
  token TEXT PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  creado TEXT NOT NULL DEFAULT (datetime('now')) -- caduca a los 30 días (auth.ts)
);

-- Intentos fallidos de entrar, por usuario escrito: tras 5 seguidos se bloquea 15 minutos. En la base
-- (y no en memoria) para que valga en todas las instancias de la versión publicada.
CREATE TABLE IF NOT EXISTS intentos_entrada (
  usuario TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  hasta INTEGER NOT NULL -- milisegundos desde 1970: hasta cuándo cuentan
);

-- Intentos fallidos de entrar, por dirección de red: tras 20 en 15 minutos se bloquea esa dirección.
CREATE TABLE IF NOT EXISTS intentos_entrada_ip (
  ip TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  hasta INTEGER NOT NULL -- milisegundos desde 1970: hasta cuándo cuentan
);

-- ── Squads ───────────────────────────────────────────────────────────────────

-- Los Leads de un squad cross (es_cross = 1) tienen visibilidad sobre todos los squads y proyectos.
CREATE TABLE IF NOT EXISTS squads (
  id INTEGER PRIMARY KEY,
  nombre TEXT NOT NULL UNIQUE,
  descripcion TEXT NOT NULL DEFAULT '',
  es_cross INTEGER NOT NULL DEFAULT 0,
  manager_id INTEGER REFERENCES personas(id), -- valida los avances de sus proyectos
  activo INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS persona_squads (
  id INTEGER PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  squad_id INTEGER NOT NULL REFERENCES squads(id),
  desde TEXT NOT NULL,
  hasta TEXT
);
CREATE INDEX IF NOT EXISTS persona_squads_persona ON persona_squads (persona_id);

CREATE TABLE IF NOT EXISTS proyecto_squads (
  proyecto_id INTEGER NOT NULL REFERENCES proyectos(id),
  squad_id INTEGER NOT NULL REFERENCES squads(id),
  PRIMARY KEY (proyecto_id, squad_id)
);

-- ── Preferencias de cada persona ──────────────────────────────────────────────
-- Por ejemplo, las columnas visibles de una tabla (columnas:<tabla>, JSON) o el menú lateral plegado.
CREATE TABLE IF NOT EXISTS preferencias (
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  clave TEXT NOT NULL,
  valor TEXT NOT NULL,
  PRIMARY KEY (persona_id, clave)
);

-- ── Acceso: enlaces para crear o cambiar la contraseña ───────────────────────
-- Los genera un Admin y los pasa a la persona (Teams…): la aplicación no envía correos. Son de un
-- solo uso, caducan y al generar uno nuevo se anulan los anteriores. Solo se guarda el hash del token.
CREATE TABLE IF NOT EXISTS enlaces_clave (
  id INTEGER PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  token_hash TEXT NOT NULL UNIQUE,
  creado TEXT NOT NULL DEFAULT (datetime('now')),
  expira TEXT NOT NULL, -- datetime UTC
  usado TEXT, -- cuándo se usó (o se anuló)
  autor_id INTEGER REFERENCES personas(id)
);

-- «¿Has olvidado tu contraseña?»: queda como aviso para los Admins hasta que generan un enlace.
CREATE TABLE IF NOT EXISTS solicitudes_clave (
  id INTEGER PRIMARY KEY,
  persona_id INTEGER NOT NULL REFERENCES personas(id),
  creado TEXT NOT NULL DEFAULT (datetime('now')),
  atendida TEXT
);
