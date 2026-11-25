// Datos de demostración (todos ficticios). `npm run seed` borra la base de datos local y la
// vuelve a llenar; en modo demo (TEMPO_DEMO=1) el servidor también la llena al arrancar si está vacía.

import { fileURLToPath } from 'node:url';
import { db, all, enUnidad, get, run, tx } from './db.ts';
import { calcularDia, type PlantillaJornada, type CalendarioAnual } from './domain/jornada.ts';
import { diaSemana, hoyMadrid, rangoFechas, sumarDias, type Fecha } from './domain/fechas.ts';
import { horasAMh, mdDesdeMh } from './domain/horas.ts';
import { invalidarCaches } from './servicios/cumplimiento.ts';
import { cargarLineas } from './servicios/proyectos.ts';
import { asignarResponsablesAvancePorDefecto } from './servicios/avances.ts';
import { usuarioPropuesto } from './servicios/acceso.ts';

// PRNG determinista para que la demo sea reproducible.
function mulberry32(semilla: number) {
  return () => {
    semilla |= 0;
    semilla = (semilla + 0x6d2b79f5) | 0;
    let t = Math.imul(semilla ^ (semilla >>> 15), 1 | semilla);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261015);
const azar = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
const entre = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));

function domingoPascua(anio: number): Fecha {
  const a = anio % 19, b = Math.floor(anio / 100), c = anio % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), dia = ((h + l - 7 * m + 114) % 31) + 1;
  return `${anio}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

type Festivo = [string, string, 'nacional' | 'autonomico' | 'local'];

function festivosDemo(anio: number, oficina: string): Festivo[] {
  const pascua = domingoPascua(anio);
  const d = (mmdd: string) => `${anio}-${mmdd}`;
  const nacionales: Festivo[] = [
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
  const propios: Record<string, Festivo[]> = {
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


export function sembrar(): void {
  const hoy = hoyMadrid();
  const anio = Number(hoy.slice(0, 4));
  const inicioDatos = sumarDias(hoy, -150);
  const ayer = sumarDias(hoy, -1);

  db.exec('PRAGMA foreign_keys = OFF');
  tx(() => {
    for (const { name } of all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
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
    const oficinas: Record<string, number> = {};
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

    const mh = (xs: number[]) => JSON.stringify(xs.map(horasAMh));
    const jIntensiva = run('INSERT INTO jornadas (nombre) VALUES (?)', 'Ordinaria e intensiva en verano');
    run("INSERT INTO jornada_periodos (jornada_id, nombre, horas_mh) VALUES (?, 'Ordinaria', ?)", jIntensiva, mh([9, 9, 9, 9, 6, 0, 0]));
    run(
      "INSERT INTO jornada_periodos (jornada_id, nombre, desde_mmdd, hasta_mmdd, horas_mh) VALUES (?, 'Intensiva', '07-16', '09-15', ?)",
      jIntensiva,
      mh([6, 6, 6, 6, 6, 0, 0]),
    );
    const jornadas: number[] = [jIntensiva];
    const jornadaFija = (nombre: string, horas: number[]) => {
      const id = run('INSERT INTO jornadas (nombre) VALUES (?)', nombre);
      run("INSERT INTO jornada_periodos (jornada_id, nombre, horas_mh) VALUES (?, 'Constante', ?)", id, mh(horas));
      jornadas.push(id);
      return id;
    };
    const jOcho = jornadaFija('8 h de lunes a viernes', [8, 8, 8, 8, 8, 0, 0]);
    const jReducida = jornadaFija('Reducción de jornada 9-15 h', [6, 6, 6, 6, 6, 0, 0]);
    // La empresa de cada persona solo decide aquí su jornada y su oficina de ejemplo: Tempo no la guarda.
    const jornadaDe = (empresa: string) => (empresa.startsWith('Interno') ? jIntensiva : jOcho);

    // ── Catálogos ─────────────────────────────────────────────────────────
    const cat = (tipo: string, nombres: string[]) =>
      Object.fromEntries(nombres.map((n, i) => [n, run('INSERT INTO catalogo (tipo, nombre, orden) VALUES (?, ?, ?)', tipo, n, i)]));
    const perfiles = cat('perfil', ['PO', 'FE', 'BE', 'QA', 'iOS', 'Android', 'Content', 'Scrum Master', 'Manager']);
    const clientesCat = cat('cliente', ['Grupo Mirador', 'Brisa Hoteles']); // lista cerrada de clientes
    const fases = cat('fase', ['Definición', 'Desarrollo', 'SIT', 'UAT']);
    const actividades = cat('actividad', ['Ejecución', 'Reuniones', 'Coordinación cross', 'Soporte', 'Retrabajo']);

    // ── Equipo ────────────────────────────────────────────────────────────
    // Squads, miembros y roles de ejemplo. Cada squad no cross tiene un proyecto con su nombre. Las
    // oficinas (Madrid, salvo «Interno Sur», en Málaga) y fechas de alta son valores de ejemplo.
    type Miembro = [nombre: string, empresa: string, perfil: string];
    type SquadDef = { nombre: string; grupo: string; sm?: string; manager: string; cross?: boolean; descripcion?: string; miembros: Miembro[] };
    const SQUADS: SquadDef[] = [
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
    const OTROS: Miembro[] = [['Marcos Prieto', 'Interno', 'Manager'], ['Elena Ortiz', 'Interno', 'Manager'], ['Carmen Ibáñez', 'Interno', 'Manager'], ['Nerea Garmendia', 'Interno', 'Manager']];
    const MANAGERS = new Set(['Marcos Prieto', 'Joan Comas', 'Elena Ortiz', 'Carmen Ibáñez', 'Nerea Garmendia', 'Alfonso Peña', 'Rajesh Thapa']);
    // Administración (personas, accesos, calendarios y configuración): solo algunos Managers.
    const ADMINS = new Set(['Marcos Prieto', 'Joan Comas', 'Elena Ortiz', 'Carmen Ibáñez', 'Rajesh Thapa']);
    // Tech Leads (en verde en el cuadro) y POs: actualizan el % de avance de los proyectos de su squad.
    const TECH_LEADS = new Set(['Jordi Puig', 'Pau Ferrer', 'Bruno Gil', 'Daniel Correa', 'Héctor Cuesta', 'Alicia Prados']);
    const LEADS = new Set([...TECH_LEADS, 'Rodrigo Esteban']);
    const NUEVOS: Record<string, number> = { 'Sara Herrero': 30, 'Aram Petrosyan': 25 }; // incorporaciones recientes (días)
    // No imputan horas: los SM y los Managers sin squad.
    const NO_IMPUTAN = new Set(['Elena Ortiz', 'Carmen Ibáñez', 'Nerea Garmendia', 'Eva Morales', 'Álex Durán', 'Marcos Prieto', 'Joan Comas']);
    // Dedicación a varios clientes («50 % Brisa Hoteles» en el cuadro del equipo).
    const DEDICACION: Record<string, [string, number][]> = { 'Hugo Castillo': [['Grupo Mirador', 50], ['Brisa Hoteles', 50]] };

    type P = { id: number; nombre: string; jornada: number; oficina: string; perfil: string; alta: string };
    const personas: P[] = [];
    const porNombre = new Map<string, P>();
    const persona = ([nombre, empresa, perfil]: Miembro): P => {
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
    const id = (nombre: string) => porNombre.get(nombre)!.id;
    const ana = id('Marcos Prieto'); // Manager principal de la demo

    // ── Proyectos ─────────────────────────────────────────────────────────
    type LineaDef = {
      nombre: string;
      modalidad: 'bolsa' | 'entregable';
      // Relación consumo / MD contratados que tendrá al final de la demo.
      ratio: number | null;
      avance?: number;
      estimacionFactor?: number;
      ultimoAvanceDias?: number; // días desde la última actualización de avance (por defecto 3)
      ampliacion?: number;
      perfiles?: string[]; // si la línea es de unos perfiles concretos (iOS, Android)
    };
    type ProyDef = {
      codigo: string;
      nombre: string;
      cliente: string;
      estado: string;
      responsable: number; // siempre un Manager
      autorAvance?: number; // quien pone el avance de ejemplo (el SM o el PO del squad)
      squad?: string;
      lineas: LineaDef[];
      inicio: number; // días antes de hoy
      fin: number | null; // días antes de hoy si ya terminó
      transversal?: boolean;
      avanceSemanal?: boolean;
    };
    const smDe = (squad: string) => {
      const s = SQUADS.find((x) => x.nombre === squad)!;
      return id(s.sm ?? s.miembros.find((m) => m[2] === 'PO')?.[0] ?? s.manager);
    };
    const proyecto = (codigo: string, squad: string, inicio: number, lineas: LineaDef[]): ProyDef => ({
      codigo, nombre: squad, cliente: 'Grupo Mirador', estado: 'en_curso',
      responsable: id(SQUADS.find((x) => x.nombre === squad)!.manager), autorAvance: smDe(squad), squad, lineas, inicio, fin: null, avanceSemanal: true,
    });
    const proyectos: ProyDef[] = [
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
    type LineaReal = { id: number; def: LineaDef; proy: ProyDef; proyId: number };
    const lineasReales: LineaReal[] = [];
    const asignacionesDe = new Map<number, { proyId: number; lineas: LineaReal[]; perfil: string; desde: Fecha; hasta: Fecha | null }[]>();
    const proyectoPorCodigo = new Map<string, number>();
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
      const s = SQUADS.find((x) => x.nombre === pr.squad)!;
      const equipo = [...s.miembros.map((m) => porNombre.get(m[0])!), ...(s.sm ? [porNombre.get(s.sm)!] : [])];
      for (const p of new Set(equipo)) {
        const desde = p.alta > inicio ? p.alta : inicio;
        run('INSERT INTO asignaciones (persona_id, proyecto_id, perfil_id, desde, hasta) VALUES (?, ?, ?, ?, ?)', p.id, proyId, perfiles[p.perfil], desde, fin);
        const propias = ls.filter((l) => l.def.perfiles?.includes(p.perfil));
        if (!asignacionesDe.has(p.id)) asignacionesDe.set(p.id, []);
        asignacionesDe.get(p.id)!.push({ proyId, lineas: propias.length ? propias : ls, perfil: p.perfil, desde, hasta: fin });
      }
    }

    // ── Squads ────────────────────────────────────────────────────────────
    for (const s of SQUADS) {
      const sid = run('INSERT INTO squads (nombre, descripcion, es_cross, manager_id) VALUES (?, ?, ?, ?)', s.nombre, s.descripcion ?? `${s.grupo}${s.sm ? ` · SM: ${s.sm}` : ''}`, s.cross ? 1 : 0, id(s.manager));
      const pr = proyectos.find((p) => p.squad === s.nombre);
      if (pr) run('INSERT INTO proyecto_squads (proyecto_id, squad_id) VALUES (?, ?)', proyectoPorCodigo.get(pr.codigo)!, sid);
      // El SM vinculado al equipo también es miembro, para recibir los avisos de su gente.
      const miembros = new Set([...s.miembros.map((m) => m[0]), ...(s.sm ? [s.sm] : [])]);
      for (const n of miembros) run('INSERT INTO persona_squads (persona_id, squad_id, desde) VALUES (?, ?, ?)', id(n), sid, porNombre.get(n)!.alta);
    }
    // Víctor Pastor tiene una ausencia justificada larga desde el 9 de octubre.
    const ausenciaLarga = { persona: id('Víctor Pastor'), desde: `${anio}-10-09` };

    // ── Horas imputadas ───────────────────────────────────────────────────
    const plantillas = new Map<number, PlantillaJornada>();
    for (const j of jornadas) {
      plantillas.set(j, {
        periodos: all<{ desde_mmdd: string | null; hasta_mmdd: string | null; horas_mh: string }>(
          'SELECT desde_mmdd, hasta_mmdd, horas_mh FROM jornada_periodos WHERE jornada_id = ?',
          j,
        ).map((r) => ({ desdeMesDia: r.desde_mmdd, hastaMesDia: r.hasta_mmdd, horasMh: JSON.parse(r.horas_mh) })),
      });
    }
    const calendarios = new Map<string, CalendarioAnual>();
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

    const faseSegun = (avance: number) =>
      avance < 0.2 ? fases['Definición'] : avance < 0.65 ? fases['Desarrollo'] : avance < 0.88 ? fases['SIT'] : fases['UAT'];

    // Hugo Castillo también trabaja en el proyecto general de Brisa Hoteles.
    {
      const hot = lineasReales.filter((l) => l.proy.codigo === 'PRJ-012');
      const hugo = porNombre.get('Hugo Castillo')!;
      const desde = sumarDias(hoy, -150) > hugo.alta ? sumarDias(hoy, -150) : hugo.alta;
      run('INSERT INTO asignaciones (persona_id, proyecto_id, perfil_id, desde, hasta) VALUES (?, ?, ?, ?, NULL)', hugo.id, hot[0].proyId, perfiles[hugo.perfil], desde);
      asignacionesDe.get(hugo.id)!.push({ proyId: hot[0].proyId, lineas: hot, perfil: hugo.perfil, desde, hasta: null });
    }

    for (const p of personas) {
      if (NO_IMPUTAN.has(p.nombre)) continue; // no imputan horas
      // Vacaciones: un bloque de 5 a 10 días laborables en verano y algún día suelto.
      const vacaciones = new Set<Fecha>();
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
        const cal = calendarios.get(`${p.oficina}-${fecha.slice(0, 4)}`)!;
        const ausencias: { tipo: 'vacaciones' | 'ausencia_legal' | 'justificada'; mh: number | null }[] = [];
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
          plantilla: plantillas.get(p.jornada)!,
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
        const reparto: [LineaReal, number, string][] = [];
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
    const fechaInicio = (l: LineaReal) => sumarDias(hoy, -l.proy.inicio);
    const redondear5 = (x: number) => Math.max(5, Math.round(x / 5) * 5);
    const lauraId = id('Jordi Puig');
    const cons = (lineaId: number) =>
      get<{ mh: number }>('SELECT COALESCE(SUM(mh), 0) AS mh FROM imputaciones WHERE linea_id = ?', lineaId)!.mh;

    // Ajustes antes de fijar presupuestos, para que entren en el consumo.
    const porCodigo = (c: string) => lineasReales.find((l) => l.proy.codigo === c)!;
    const l3 = porCodigo('PRJ-002');
    const unaPersona = (lineaId: number) =>
      get<{ persona_id: number }>('SELECT persona_id FROM imputaciones WHERE linea_id = ? LIMIT 1', lineaId)?.persona_id ?? null;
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

    const consTotal = (lineaId: number) =>
      cons(lineaId) + get<{ mh: number }>('SELECT COALESCE(SUM(mh), 0) AS mh FROM ajustes WHERE linea_id = ?', lineaId)!.mh;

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
        const reparto: [string, string, number][] = [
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
        const v2 = get<{ id: number }>('SELECT id FROM esfuerzo_versiones WHERE linea_id = ? AND numero = 2', l.id)!.id;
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
            l.id, f, Math.round(def.avance! * k), i === pasos.length - 1 ? 'Revisión quincenal con el equipo' : '', l.proy.autorAvance ?? l.proy.responsable,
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
      const propuesto = l.desvio.propuestaMh!;
      const ajustado = l.proyecto.codigo === 'PRJ-003' ? Math.round((propuesto * 0.8) / 1000) * 1000 : propuesto;
      run(
        'INSERT INTO desvios (linea_id, fecha, mh, tipo, avance_id, propuesto_mh, motivo, autor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        l.id, ayerDesvio, ajustado, 'propuesta', l.avanceValidado!.id, propuesto,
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

export function estaVacia(): boolean {
  return (get<{ n: number }>('SELECT COUNT(*) AS n FROM personas')?.n ?? 0) === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const t = Date.now();
  await enUnidad(() => sembrar());
  const n = (t: string) => get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;
  console.log(
    `Datos de demostración cargados en ${Date.now() - t} ms: ${n('personas')} personas, ${n('proyectos')} proyectos, ${n('imputaciones')} imputaciones.`,
  );
}
