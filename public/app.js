// Mejoras progresivas: la aplicación funciona sin JavaScript.

function parseDuracion(t) {
  t = t.trim().toLowerCase().replace(/\s+/g, '');
  if (!t) return 0;
  let m = /^(\d+)[:h](\d{1,2})(m|min)?$/.exec(t);
  if (m) return Number(m[1]) + Number(m[2]) / 60;
  m = /^(\d+)h$/.exec(t);
  if (m) return Number(m[1]);
  m = /^(\d+)(m|min)$/.exec(t);
  if (m) return Number(m[1]) / 60;
  if (/^\d+([.,]\d+)?$/.test(t)) return Number(t.replace(',', '.'));
  return NaN;
}

const fmt = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2 });

// ── Hoja de horas ───────────────────────────────────────────────────────────
const hoja = document.getElementById('hoja');
if (hoja) {
  const recalcular = () => {
    const porDia = {};
    hoja.querySelectorAll('tbody tr').forEach((tr) => {
      let total = 0;
      tr.querySelectorAll('input.h').forEach((inp) => {
        const v = parseDuracion(inp.value);
        inp.classList.toggle('cambiado', inp.value !== inp.dataset.orig);
        inp.setCustomValidity(Number.isNaN(v) ? 'Duración no válida' : '');
        if (!Number.isNaN(v)) {
          total += v;
          porDia[inp.dataset.fecha] = (porDia[inp.dataset.fecha] ?? 0) + v;
        }
      });
      const celda = tr.querySelector('.total-fila');
      if (celda) celda.textContent = fmt.format(total);
    });
    // Ningún día puede superar su objetivo: se marca y se bloquea el guardado.
    const excesos = [];
    hoja.querySelectorAll('.total-dia').forEach((td) => {
      const total = porDia[td.dataset.fecha] ?? 0;
      const max = Number(td.dataset.max);
      td.textContent = fmt.format(total);
      const excede = total > max + 1e-9;
      td.classList.toggle('excede', excede);
      if (excede) excesos.push(max === 0 ? `${td.dataset.fecha.slice(8)}: día sin horas` : `${td.dataset.fecha.slice(8)}: máx. ${fmt.format(max)} h`);
    });
    const boton = document.getElementById('guardar-horas');
    const aviso = hoja.querySelector('.aviso-exceso');
    if (boton) boton.disabled = excesos.length > 0;
    if (aviso) {
      aviso.hidden = excesos.length === 0;
      aviso.textContent = 'Te pasas de las horas del día (' + excesos.join(' · ') + ')';
    }
  };
  recalcular();
  // Cambios sin guardar: horas o notas distintas de las guardadas, o filas añadidas que aún
  // no se han guardado. Se comprueba en el momento de salir, no con una marca.
  const hayValoresSinGuardar = () =>
    [...hoja.querySelectorAll('input[type=text]:not([disabled])')].some((i) => i.value !== i.defaultValue);
  const hayFilasNuevas = () => !!hoja.querySelector('tr[data-nueva]');
  let enviando = false; // se está guardando la hoja
  let conservaFilas = false; // añadir otra fila, repetir o frecuentes: las filas nuevas se mantienen
  hoja.addEventListener('input', recalcular);
  hoja.addEventListener('submit', () => (enviando = true));
  document.getElementById('form-fila')?.addEventListener('submit', () => (conservaFilas = true));
  document.querySelectorAll('a.mantiene-filas').forEach((a) => a.addEventListener('click', () => (conservaFilas = true)));
  // Diálogo nativo del navegador al salir con cambios sin guardar.
  // returnValue hace falta para Safari y navegadores antiguos.
  window.addEventListener('beforeunload', (e) => {
    const perder = !enviando && (hayValoresSinGuardar() || (!conservaFilas && hayFilasNuevas()));
    conservaFilas = false;
    if (!perder) return;
    e.preventDefault();
    e.returnValue = '';
    return '';
  });
  // Si el navegador restaura la página desde la caché al volver atrás, se reinician las marcas.
  window.addEventListener('pageshow', () => {
    enviando = false;
    conservaFilas = false;
  });
  // Flechas arriba/abajo para moverse entre filas en la misma columna.
  hoja.addEventListener('keydown', (e) => {
    if (!(e.target instanceof HTMLInputElement) || !e.target.classList.contains('h')) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const col = e.target.dataset.fecha;
    const todos = [...hoja.querySelectorAll(`input.h[data-fecha="${col}"]:not([disabled])`)];
    const i = todos.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1);
    if (todos[i]) {
      e.preventDefault();
      todos[i].focus();
      todos[i].select();
    }
  });
}

// ── Formularios con confirmación ────────────────────────────────────────────
document.addEventListener('submit', (e) => {
  const msg = e.target.dataset?.confirmar;
  if (msg && !confirm(msg)) e.preventDefault();
});

// ── Filtros que se envían al cambiar ────────────────────────────────────────
document.querySelectorAll('form.auto select, form.auto input[type=date], form.auto input[type=month]').forEach((el) => {
  el.addEventListener('change', () => el.form.requestSubmit());
});

// ── Reparto: suma de porcentajes en vivo ────────────────────────────────────
const reparto = document.getElementById('form-reparto');
if (reparto) {
  const suma = reparto.querySelector('.suma-reparto');
  const recalcular = () => {
    let s = 0;
    reparto.querySelectorAll('input.pct').forEach((i) => (s += Number(i.value.replace(',', '.')) || 0));
    suma.textContent = fmt.format(s) + ' %';
    suma.className = 'suma-reparto chip ' + (Math.abs(s - 100) < 1e-9 ? 'chip-ok' : 'chip-aviso');
  };
  reparto.addEventListener('input', recalcular);
  recalcular();
}

// ── Listas de casillas con buscador ─────────────────────────────────────────
document.querySelectorAll('input.filtro-lista').forEach((buscar) => {
  const lista = buscar.nextElementSibling;
  if (!lista) return;
  const normal = (t) => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  buscar.addEventListener('input', () => {
    const q = normal(buscar.value.trim());
    lista.querySelectorAll('label').forEach((l) => (l.hidden = !!q && !normal(l.textContent).includes(q)));
  });
  // Intro en el buscador no envía el formulario.
  buscar.addEventListener('keydown', (e) => e.key === 'Enter' && e.preventDefault());
});

// ── Mover columnas en el selector (arrastrar o ↑ ↓) ─────────────────────────
document.querySelectorAll('[data-ordenable]').forEach((lista) => {
  let arrastrado = null;
  lista.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mover]');
    if (!b) return;
    const item = b.closest('.col-item');
    const otro = b.dataset.mover === '-1' ? item.previousElementSibling : item.nextElementSibling;
    if (otro) b.dataset.mover === '-1' ? otro.before(item) : otro.after(item);
  });
  lista.addEventListener('dragstart', (e) => {
    arrastrado = e.target.closest('.col-item');
    arrastrado?.classList.add('arrastrando');
  });
  lista.addEventListener('dragend', () => arrastrado?.classList.remove('arrastrando'));
  lista.addEventListener('dragover', (e) => {
    const sobre = e.target.closest('.col-item');
    if (!arrastrado || !sobre || sobre === arrastrado) return;
    e.preventDefault();
    const r = sobre.getBoundingClientRect();
    e.clientY < r.top + r.height / 2 ? sobre.before(arrastrado) : sobre.after(arrastrado);
  });
});

// ── Mover filas arrastrándolas (orden manual) ────────────────────────────────
// Cada proyecto se mueve con sus líneas (filas con el mismo data-grupo). Al soltar se guarda el orden.
document.querySelectorAll('table.filas-movibles').forEach((tabla) => {
  const cuerpo = tabla.tBodies[0];
  const form = document.getElementById('orden-filas');
  let grupo = null;
  const filasDe = (g) => [...cuerpo.querySelectorAll(`tr[data-grupo="${g}"]`)];
  cuerpo.addEventListener('dragstart', (e) => {
    const tr = e.target.closest('tr[draggable]');
    if (!tr) return;
    grupo = tr.dataset.grupo;
    filasDe(grupo).forEach((f) => f.classList.add('arrastrando'));
  });
  cuerpo.addEventListener('dragover', (e) => {
    const tr = e.target.closest('tr[data-grupo]');
    if (!grupo || !tr || tr.dataset.grupo === grupo) return;
    e.preventDefault();
    const destino = filasDe(tr.dataset.grupo);
    const r = tr.getBoundingClientRect();
    const antes = e.clientY < r.top + r.height / 2 && tr === destino[0];
    const mias = filasDe(grupo);
    if (antes) destino[0].before(...mias);
    else destino.at(-1).after(...mias);
  });
  cuerpo.addEventListener('dragend', () => {
    if (!grupo) return;
    filasDe(grupo).forEach((f) => f.classList.remove('arrastrando'));
    grupo = null;
    // Reescribe el orden en el formulario y lo guarda.
    form.querySelectorAll('input[name="id"]').forEach((i) => i.remove());
    const vistos = new Set();
    cuerpo.querySelectorAll('tr[data-grupo]').forEach((tr) => {
      if (vistos.has(tr.dataset.grupo)) return;
      vistos.add(tr.dataset.grupo);
      const i = document.createElement('input');
      i.type = 'hidden';
      i.name = 'id';
      i.value = tr.dataset.grupo;
      form.append(i);
    });
    form.requestSubmit();
  });
});

// ── Ajustar el avance de un Lead: pide el % correcto y un comentario opcional ─
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-ajustar]');
  if (!b) return;
  const id = b.dataset.ajustar;
  const pctCampo = b.form?.querySelector(`[name="pct_${id}"]`);
  const notaCampo = b.form?.querySelector(`[name="nota_${id}"]`);
  if (!pctCampo) return;
  const v = window.prompt('% de avance correcto (queda validado y el Lead lo verá):', pctCampo.value || b.dataset.pct);
  if (v === null || !v.trim() || v.trim() === b.dataset.pct) {
    e.preventDefault();
    return;
  }
  pctCampo.value = v.trim();
  const c = window.prompt('Comentario para el Lead (opcional):', notaCampo?.value ?? '');
  if (c !== null && notaCampo) notaCampo.value = c.trim();
});

// ── Bajar un % de avance ya guardado pide confirmación ──────────────────────
// Los campos de avance llevan data-antes (el último guardado) y data-nombre.
document.addEventListener('submit', (e) => {
  const form = e.target;
  if (!(form instanceof HTMLFormElement) || e.defaultPrevented) return;
  const bajadas = [...form.querySelectorAll('input[data-antes]')]
    .map((i) => ({ i, antes: Number(i.dataset.antes), despues: Number(String(i.value).trim().replace('%', '').replace(',', '.')) }))
    .filter((x) => x.i.value.trim() !== '' && x.i.dataset.antes !== '' && Number.isFinite(x.despues) && x.despues < x.antes);
  if (!bajadas.length) return;
  const lista = bajadas.map((x) => `· ${x.i.dataset.nombre}: de ${fmt.format(x.antes)} % a ${fmt.format(x.despues)} %`).join('\n');
  if (!window.confirm(`Estás bajando el avance:\n${lista}\n\n¿Seguro que quieres hacer el cambio?`)) {
    e.preventDefault();
    return;
  }
  let campo = form.querySelector('input[name="confirmar_bajada"]');
  if (!campo) {
    campo = document.createElement('input');
    campo.type = 'hidden';
    campo.name = 'confirmar_bajada';
    form.append(campo);
  }
  campo.value = '1';
});

// ── Tutorial: resalta la parte de la pantalla de la que habla el paso ───────
const pasoTutorial = document.querySelector('aside.tutorial[data-selector]');
if (pasoTutorial) {
  const foco = document.querySelector(pasoTutorial.dataset.selector);
  if (foco) {
    foco.classList.add('tutorial-foco');
    foco.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

// ── Proyectos: desplegar las líneas de un proyecto y su desglose por fase y perfil ──
const alternarDesglose = (id, abrir) => {
  const filas = document.querySelectorAll(`tr[data-desglose="${id}"], tr[data-linea-de="${id}"]`);
  const boton = document.querySelector(`button[data-desplegar="${id}"]`);
  if (!filas.length || !boton) return;
  const mostrar = abrir === undefined ? boton.getAttribute('aria-expanded') !== 'true' : abrir;
  filas.forEach((f) => (f.hidden = !mostrar));
  boton.textContent = mostrar ? '▾' : '▸';
  boton.setAttribute('aria-expanded', String(mostrar));
};
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-desplegar]');
  if (b) return alternarDesglose(b.dataset.desplegar);
  const todo = e.target.closest('[data-desplegar-todo], [data-plegar-todo]');
  if (todo) document.querySelectorAll('button[data-desplegar]').forEach((x) => alternarDesglose(x.dataset.desplegar, todo.hasAttribute('data-desplegar-todo')));
});

// ── Rangos de fechas: «Hasta» no puede ser anterior a «Desde» ───────────────
// En cualquier formulario con fechas «desde» y «hasta»: el selector de «hasta» empieza en «desde»
// y, si se queda antes, se mueve a «desde».
document.querySelectorAll('form').forEach((form) => {
  const desde = form.querySelector('input[type=date][name="desde"]');
  const hasta = form.querySelector('input[type=date][name="hasta"]');
  if (!desde || !hasta) return;
  const ajustar = () => {
    hasta.min = desde.value || '';
    if (desde.value && hasta.value && hasta.value < desde.value) hasta.value = desde.value;
  };
  desde.addEventListener('change', ajustar);
  desde.addEventListener('input', ajustar);
  ajustar();
});

// ── Selector de rango de fechas ─────────────────────────────────────────────
// Sustituye los dos campos «desde» y «hasta» por un campo «Del … al …» que abre un calendario:
// primer clic, el primer día; segundo clic, el último. Sin JavaScript quedan los dos campos.
document.querySelectorAll('[data-rango]').forEach((caja) => {
  const desde = caja.querySelector('input[name="desde"]');
  const hasta = caja.querySelector('input[name="hasta"]');
  if (!desde || !hasta) return;
  const festivos = new Set(JSON.parse(caja.dataset.festivos || '[]'));
  const nativo = caja.querySelector('.rango-nativo');
  nativo.hidden = true;
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const deIso = (t) => { const [y, m, d] = t.split('-').map(Number); return new Date(y, m - 1, d); };
  const corto = (t) => deIso(t).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });
  const hoy = iso(new Date());
  const laborables = (a, b) => {
    let n = 0;
    for (let d = deIso(a); iso(d) <= b; d.setDate(d.getDate() + 1)) if (d.getDay() % 6 !== 0 && !festivos.has(iso(d))) n++;
    return n;
  };

  const boton = document.createElement('button');
  boton.type = 'button';
  boton.className = 'rango-boton';
  boton.setAttribute('aria-haspopup', 'dialog');
  const panel = document.createElement('div');
  panel.className = 'rango-panel';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Elige el primer y el último día');
  caja.append(boton, panel);

  let mes = deIso(desde.value || hoy);
  mes.setDate(1);
  let eligiendo = false; // ya hay primer día y falta el último
  let sobre = null; // día bajo el ratón, para previsualizar el tramo

  const texto = () => {
    const a = desde.value, b = hasta.value || desde.value;
    if (!a) return 'Elige las fechas';
    const n = laborables(a, b);
    return `${a === b ? corto(a) : `Del ${corto(a)} al ${corto(b)}`} · ${n} ${n === 1 ? 'día laborable' : 'días laborables'}`;
  };
  const poner = (a, b) => {
    desde.value = a;
    hasta.value = b;
    desde.dispatchEvent(new Event('change', { bubbles: true }));
    boton.textContent = texto();
  };

  const pintar = () => {
    const a = desde.value, b = eligiendo ? (sobre && sobre >= a ? sobre : a) : hasta.value;
    const primero = new Date(mes);
    const inicio = new Date(primero);
    inicio.setDate(1 - ((primero.getDay() + 6) % 7)); // lunes de la primera semana
    const nombre = primero.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
    let celdas = '';
    for (let i = 0; i < 42; i++) {
      const d = new Date(inicio);
      d.setDate(inicio.getDate() + i);
      const t = iso(d);
      const clases = ['rango-dia'];
      if (d.getMonth() !== primero.getMonth()) clases.push('fuera');
      if (d.getDay() % 6 === 0) clases.push('finde');
      if (festivos.has(t)) clases.push('festivo');
      if (t === hoy) clases.push('hoy');
      if (a && t >= a && t <= b) clases.push('en-rango');
      if (t === a) clases.push('inicio');
      if (t === b) clases.push('fin');
      celdas += `<button type="button" class="${clases.join(' ')}" data-dia="${t}" title="${festivos.has(t) ? 'Festivo' : ''}">${d.getDate()}</button>`;
    }
    panel.innerHTML = `<div class="rango-cab"><button type="button" class="enlace" data-mes="-1" aria-label="Mes anterior">‹</button>
      <strong>${nombre[0].toUpperCase() + nombre.slice(1)}</strong><button type="button" class="enlace" data-mes="1" aria-label="Mes siguiente">›</button></div>
      <div class="rango-semana">${['L', 'M', 'X', 'J', 'V', 'S', 'D'].map((x) => `<span>${x}</span>`).join('')}</div>
      <div class="rango-dias">${celdas}</div>
      <p class="rango-ayuda">${eligiendo ? 'Ahora pulsa el último día.' : 'Pulsa el primer día y luego el último. Los fines de semana y festivos se omiten.'}</p>`;
  };

  boton.textContent = texto();
  boton.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) {
      mes = deIso(desde.value || hoy);
      mes.setDate(1);
      eligiendo = false;
      pintar();
    }
  });
  panel.addEventListener('click', (e) => {
    // Al redibujar, el botón pulsado desaparece del documento: que el clic no llegue al cierre «por fuera».
    e.stopPropagation();
    const m = e.target.closest('[data-mes]');
    if (m) {
      mes.setMonth(mes.getMonth() + Number(m.dataset.mes));
      return pintar();
    }
    const dia = e.target.closest('[data-dia]')?.dataset.dia;
    if (!dia) return;
    if (!eligiendo || dia < desde.value) {
      poner(dia, dia);
      eligiendo = true;
      pintar();
    } else {
      poner(desde.value, dia);
      eligiendo = false;
      sobre = null;
      panel.hidden = true;
    }
  });
  panel.addEventListener('mouseover', (e) => {
    const dia = e.target.closest('[data-dia]')?.dataset.dia;
    if (eligiendo && dia && dia !== sobre) {
      sobre = dia;
      pintar();
    }
  });
  document.addEventListener('click', (e) => {
    if (!panel.hidden && e.target.isConnected && !caja.contains(e.target)) panel.hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') panel.hidden = true;
  });
});

// ── Estimación por fase y perfil ────────────────────────────────────────────
// La tabla se dibuja aquí a partir de sus datos: se pueden añadir fases y perfiles (del catálogo o
// nuevos), quitarlos y girarla (fases o perfiles en columnas, se recuerda para cada persona).
// Los campos siempre son d_<fase>_<perfil>; una fase o perfil nuevo va con su nombre en nf_/np_.
document.querySelectorAll('[data-rejilla-estimacion]').forEach((caja) => {
  const editable = caja.dataset.editable === '1';
  let orient = caja.dataset.orientacion === 'perfiles' ? 'perfiles' : 'fases';
  const items = { fase: JSON.parse(caja.dataset.fases), perfil: JSON.parse(caja.dataset.perfiles) };
  const catalogo = { fase: JSON.parse(caja.dataset.catFases), perfil: JSON.parse(caja.dataset.catPerfiles) };
  const valores = new Map(); // "fase|perfil" → texto
  if (editable) {
    caja.querySelectorAll('input[name^="d_"]').forEach((i) => {
      const m = /^d_(.+)_(.+)$/.exec(i.name);
      if (m && i.value.trim()) valores.set(`${m[1]}|${m[2]}`, i.value.trim());
    });
  } else for (const [k, v] of Object.entries(JSON.parse(caja.dataset.valores))) valores.set(k, fmt.format(v));
  let nuevos = 0;
  const num = (v) => {
    const t = String(v ?? '').trim().replace(/\s/g, '');
    const n = Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t); // como parseNumero del servidor
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const texto = (n) => (n ? fmt.format(n) : '');
  const nombreTipo = { fase: 'fase', perfil: 'perfil' };
  const el = (tag, props = {}, ...hijos) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...hijos.filter((h) => h !== null && h !== undefined));
    return e;
  };
  const ejes = () => (orient === 'fases' ? ['fase', 'perfil'] : ['perfil', 'fase']);
  const clave = (tf, f, c) => (tf === 'fase' ? `${f.k}|${c.k}` : `${c.k}|${f.k}`);
  const quitar = (tipo, it) =>
    el('button', { type: 'button', className: 'enlace peq quitar-eje', textContent: '×', title: `Quitar ${it.n}`, onclick: () => {
      const i = tipo === 'fase' ? 0 : 1;
      const con = [...valores.keys()].filter((k) => k.split('|')[i] === it.k && num(valores.get(k)));
      if (con.length && !confirm(`Se quitarán los MD de «${it.n}» de esta estimación. ¿Seguro?`)) return;
      [...valores.keys()].filter((k) => k.split('|')[i] === it.k).forEach((k) => valores.delete(k));
      items[tipo] = items[tipo].filter((x) => x.k !== it.k);
      dibujar();
    } });

  function totales() {
    const [tf, tc] = ejes();
    let total = 0;
    caja.querySelectorAll('[data-tf]').forEach((td) => {
      const f = items[tf].find((x) => x.k === td.dataset.tf);
      const s = items[tc].reduce((a, c) => a + num(valores.get(clave(tf, f, c))), 0);
      total += s;
      td.textContent = texto(s);
    });
    caja.querySelectorAll('[data-tc]').forEach((td) => {
      const c = items[tc].find((x) => x.k === td.dataset.tc);
      td.textContent = texto(items[tf].reduce((a, f) => a + num(valores.get(clave(tf, f, c))), 0));
    });
    caja.querySelector('[data-tt]').textContent = fmt.format(total);
  }

  function dibujar() {
    const [tf, tc] = ejes();
    const filas = items[tf];
    const cols = items[tc];
    const cab = el('tr', {}, el('th', { textContent: tf === 'fase' ? 'Fase \\ Perfil' : 'Perfil \\ Fase' }));
    cols.forEach((c) => cab.append(el('th', { className: 'n' }, c.n, editable ? quitar(tc, c) : null)));
    cab.append(el('th', { className: 'n', textContent: 'Total' }));
    const cuerpo = el('tbody');
    filas.forEach((f) => {
      const tr = el('tr', {}, el('td', {}, f.n, editable ? quitar(tf, f) : null));
      cols.forEach((c) => {
        const k = clave(tf, f, c);
        const [fa, pe] = k.split('|');
        tr.append(el('td', { className: 'n' }, editable
          ? el('input', { type: 'text', name: `d_${fa}_${pe}`, value: valores.get(k) ?? '', inputMode: 'decimal', style: 'width:64px;text-align:right', ariaLabel: `${f.n} · ${c.n} (MD)` })
          : valores.get(k) ?? ''));
      });
      const tot = el('td', { className: 'n' });
      tot.dataset.tf = f.k;
      tr.append(tot);
      cuerpo.append(tr);
    });
    const pie = el('tr', {}, el('td', { textContent: 'Total' }));
    cols.forEach((c) => {
      const td = el('td', { className: 'n' });
      td.dataset.tc = c.k;
      pie.append(td);
    });
    const tt = el('strong');
    tt.dataset.tt = '';
    pie.append(el('td', { className: 'n' }, tt, caja.dataset.pie || null));
    const tabla = el('table', { className: 'rejilla-estimacion' }, el('thead', {}, cab), cuerpo, el('tfoot', {}, pie));
    // Nombres de las fases y perfiles nuevos (se crean en el catálogo al guardar).
    const ocultos = ['fase', 'perfil'].flatMap((t) => items[t].filter((x) => x.k.startsWith('n')).map((x) => el('input', { type: 'hidden', name: `${t === 'fase' ? 'nf' : 'np'}_${x.k}`, value: x.n })));
    caja.querySelector('.tabla-envoltura').replaceChildren(tabla, ...ocultos);
    if (!filas.length || !cols.length) caja.querySelector('.tabla-envoltura').append(el('p', { className: 'muted peq', textContent: `Añade al menos una fase y un perfil.` }));
    controles();
    totales();
  }

  function selector(tipo) {
    const visibles = new Set(items[tipo].map((x) => x.k));
    const sel = el('select', { style: 'max-width:200px', ariaLabel: `Añadir ${nombreTipo[tipo]}` },
      el('option', { value: '', textContent: `+ Añadir ${nombreTipo[tipo]}…` }),
      ...catalogo[tipo].filter((x) => !visibles.has(x.k)).map((x) => el('option', { value: x.k, textContent: x.n })),
      el('option', { value: '*', textContent: tipo === 'fase' ? 'Nueva fase (escribir el nombre)…' : 'Nuevo perfil (escribir el nombre)…' }));
    sel.addEventListener('change', () => {
      if (sel.value === '*') {
        const nombre = (prompt(tipo === 'fase' ? 'Nombre de la nueva fase (p. ej. Hypercare)' : 'Nombre del nuevo perfil (p. ej. UX, DevOps)') ?? '').trim().replace(/\s+/g, ' ');
        if (nombre) {
          const igual = (x) => x.n.toLowerCase() === nombre.toLowerCase();
          if (items[tipo].some(igual)) alert(`«${nombre}» ya está en la tabla.`);
          else items[tipo].push(catalogo[tipo].find(igual) ?? { k: `n${nuevos++}`, n: nombre.slice(0, 40) });
        }
      } else if (sel.value) items[tipo].push(catalogo[tipo].find((x) => x.k === sel.value));
      dibujar();
    });
    return sel;
  }

  function controles() {
    const caj = caja.querySelector('.rejilla-controles');
    const girar = el('button', { type: 'button', className: 'boton sec peq', textContent: `⟲ Girar: ${orient === 'fases' ? 'fases' : 'perfiles'} en columnas`, title: 'Cambia filas por columnas; se recuerda para ti' });
    girar.addEventListener('click', () => {
      orient = orient === 'fases' ? 'perfiles' : 'fases';
      dibujar();
      fetch('/preferencias/estimacion', { method: 'POST', body: new URLSearchParams({ orientacion: orient }), redirect: 'manual' }).catch(() => {});
      // Las demás tablas de la página giran también.
      document.querySelectorAll('[data-rejilla-estimacion]').forEach((o) => o !== caja && o.dispatchEvent(new CustomEvent('girar', { detail: orient })));
    });
    caj.replaceChildren(...(editable ? [selector('fase'), selector('perfil')] : []), girar);
    caj.hidden = false;
  }

  caja.addEventListener('girar', (e) => {
    orient = e.detail;
    dibujar();
  });
  caja.addEventListener('input', (e) => {
    const m = /^d_(.+)_(.+)$/.exec(e.target.name ?? '');
    if (!m) return;
    valores.set(`${m[1]}|${m[2]}`, e.target.value);
    totales();
  });
  caja.querySelector('.rejilla-sin-js')?.remove();
  dibujar();
});

// ── Enlaces de acceso: seleccionar al pulsar y copiar ───────────────────────
document.querySelectorAll('.enlace-copiable').forEach((caja) => {
  const campo = caja.querySelector('input');
  campo.addEventListener('click', () => campo.select());
  caja.querySelector('[data-copiar]')?.addEventListener('click', (e) => {
    navigator.clipboard?.writeText(campo.value);
    e.target.textContent = 'Copiado';
  });
});
