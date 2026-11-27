// ui/dom - element builder, cached text writes, formatting and the icon set shared by every UI file.

import { CARGO, MODE_NAMES, DT, hexToCss } from '../sim/core/index.js';
import { formatMoney } from '../sim/company/index.js';

/**
 * Create an element. Props: class, text, style (css text), tip (tooltip), data {..}, on<event> handlers;
 * anything else is set as a property when the element has it, otherwise as an attribute.
 */
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const k in props) {
      const v = props[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k === 'tip') el.dataset.tip = v;
      else if (k === 'data') Object.assign(el.dataset, v);
      else if (k.charCodeAt(0) === 111 && k.charCodeAt(1) === 110) el.addEventListener(k.slice(2), v);
      else if (k in el) el[k] = v;
      else el.setAttribute(k, v);
    }
  }
  add(el, kids);
  return el;
}

export function add(el, kids) {
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) add(el, c);
    else el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) { el.textContent = ''; return el; }

/** Write text only when it changed (the UI calls this at 4-5 Hz for hundreds of cells). */
export function setText(el, s) {
  if (el._t !== s) { el._t = s; el.textContent = s; }
}
export function setClass(el, name, on) {
  const key = '_c' + name;
  on = !!on;
  if (el[key] !== on) { el[key] = on; el.classList.toggle(name, on); }
}
export function setStyle(el, prop, value) {
  const key = '_s' + prop;
  if (el[key] !== value) { el[key] = value; el.style.setProperty(prop, value); }
}
export function setShown(el, on) { setClass(el, 'wb-hidden', !on); }
/** Replace an element's classes (tone changes) without losing the hidden state set by setShown. */
export function setTone(el, classes) {
  if (el._cn === classes) return;
  el._cn = classes;
  el.className = el['_cwb-hidden'] ? classes + ' wb-hidden' : classes;
}

// ---------------------------------------------------------------------------------- formatting
export const money = formatMoney;
const nf = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export function num(n) { return nf.format(Math.round(n || 0)); }
export function pct(x) { return Math.round((x || 0) * 100) + '%'; }
export function fix1(x) { return (Math.round((x || 0) * 10) / 10).toString(); }

/** 1,234,000 -> "1.23M cr"; used where a full figure does not fit. */
export function moneyShort(n) {
  const a = Math.abs(n), s = n < 0 ? '-' : '';
  if (a >= 1e9) return s + (a / 1e9).toFixed(2) + 'B cr';
  if (a >= 1e6) return s + (a / 1e6).toFixed(a >= 1e7 ? 1 : 2) + 'M cr';
  if (a >= 1e4) return s + Math.round(a / 1e3) + 'k cr';
  return formatMoney(n);
}
export function signedMoney(n) { return (n > 0 ? '+' : '') + formatMoney(n); }

export function css(color) { return hexToCss(color); }
/** Readable ink for a swatch background. */
export function inkOn(color) {
  const r = (color >> 16) & 255, g = (color >> 8) & 255, b = color & 255;
  return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#14201e' : '#f1e9d2';
}

/** Sim seconds -> calendar days for this game. */
export function daysOf(state, seconds) { return seconds / (state.calendar.ticksPerDay * DT); }
export function daysText(d) {
  if (!(d > 0)) return '-';
  if (d < 1.5) return 'about a day';
  if (d < 60) return Math.round(d) + ' days';
  return fix1(d / 30) + ' months';
}
export function ageText(days) {
  const y = days / 365;
  return y < 1 ? Math.max(0, Math.round(days / 30.4)) + ' mo' : fix1(y) + ' yr';
}
export function cargoName(id) { return CARGO[id] ? CARGO[id].name : 'Cargo'; }
export function modeName(m) { return MODE_NAMES[m] || ''; }

export function cargoChip(id, text) {
  const c = CARGO[id];
  return h('span', { class: 'wb-chip' },
    h('i', { class: 'wb-dot', style: 'background:' + (c ? css(c.color) : '#888') }),
    text === undefined ? (c ? c.name : '?') : text);
}

/** Clamp helper for meters. */
export function ratio(a, b) { return b > 0 ? Math.max(0, Math.min(1, a / b)) : 0; }

// ---------------------------------------------------------------------------------- icons
// Original line icons on a 24 grid. One <svg> per name is parsed once and cloned afterwards.
const ICON_PATHS = {
  road: 'M8 3 5 21M16 3l3 18M12 4v3M12 10.5v3M12 17v3',
  tram: 'M7 7h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM5 13h14M9 18l-2 3M15 18l2 3M8 3h8M12 3v4',
  rail: 'M7 3 5 21M17 3l2 18M6.5 7h11M6 12h12M5.5 17h13',
  water: 'M3 15h18l-2.5 5h-13ZM7 15V9h7l3 6M10 9V5M2 22c1.5-1 3-1 4.5 0s3 1 4.500 0 3-1 4.500 0 3 1 4.500 0',
  air: 'M2.500 13.500 21 6l-4 10-5.500-1.500L8 19l-1-4.500Z',
  terrain: 'M2 19 9 7l4 6 3-4 6 10ZM9 7l1.500 5',
  bulldoze: 'M3 17h10V9H7l-4 4ZM13 14h4l4 4H13M5 20h10M7 9V6h4',
  select: 'M5 3l13 8-5.500 1.500L15.500 19l-2.500 1.200-3-6.400L5 17.500Z',
  lines: 'M4 6h9a4 4 0 0 1 0 8h-2a4 4 0 0 0 0 8h9M4 6m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0M20 22m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  vehicles: 'M3 7h12v9H3ZM15 10h3.500L21 13v3h-6M7 18.500m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0M17 18.500m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  finance: 'M4 20V10M9 20V4M14 20v-8M19 20V7M2 20h20',
  map: 'M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2ZM9 4v14M15 6v14',
  layers: 'M12 3 3 8l9 5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5',
  news: 'M4 5h13v14H6a2 2 0 0 1-2-2ZM17 9h3v8a2 2 0 0 1-2 2M7 9h7M7 12.500h7M7 16h4',
  trophy: 'M8 4h8v5a4 4 0 0 1-8 0ZM8 6H4c0 3 1.500 4.500 4 4.500M16 6h4c0 3-1.500 4.500-4 4.500M12 13v4M8 20h8M10 17h4',
  help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM9.500 9.500a2.500 2.500 0 1 1 3.500 2.300c-.700.400-1 1-1 1.700M12 17v.100',
  settings: 'M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1M15 5v4M9 10v4M17 15v4',
  menu: 'M4 7h16M4 12h16M4 17h16',
  pause: 'M8 5v14M16 5v14',
  play: 'M7 4l12 8-12 8Z',
  ff: 'M3 5l8 7-8 7ZM13 5l8 7-8 7Z',
  fff: 'M2 6l6 6-6 6ZM9 6l6 6-6 6ZM16 6l6 6-6 6Z',
  close: 'M6 6l12 12M18 6 6 18',
  min: 'M6 18h12',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  up: 'M6 14l6-6 6 6',
  down: 'M6 10l6 6 6-6',
  left: 'M14 6l-6 6 6 6',
  right: 'M10 6l6 6-6 6',
  trash: 'M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13M10 11v6M14 11v6',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  locate: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 1v5M12 18v5M1 12h5M18 12h5',
  follow: 'M3 8h3l2-3h8l2 3h3v11H3ZM12 16.500a3.500 3.500 0 1 0 0-7 3.500 3.500 0 0 0 0 7Z',
  rotate: 'M20 12a8 8 0 1 1-2.500-5.800M20 3v5h-5',
  depot: 'M3 20V9l9-5 9 5v11M7 20v-7h10v7M7 16h10',
  station: 'M4 20V9h16v11M2 9l10-6 10 6M9 20v-6h6v6',
  save: 'M5 3h11l3 3v15H5ZM8 3v6h7V3M8 21v-7h8v7',
  flag: 'M5 21V4M5 4h11l-2 4 2 4H5',
  check: 'M4 12.500l5 5L20 6.500',
  warn: 'M12 3 2 20h20ZM12 9v5M12 17v.100',
  lock: 'M6 11h12v9H6ZM8.500 11V8a3.500 3.500 0 0 1 7 0v3',
  upgrade: 'M12 20V6M6 12l6-6 6 6M5 3h14',
  signal: 'M12 21V11M9 11h6V3H9ZM12 5.500v.100M12 8.500v.100',
  coin: 'M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM9.500 14.500c.500 1 1.400 1.500 2.500 1.500 1.500 0 2.500-.800 2.500-2s-1-1.700-2.500-2-2.500-.800-2.500-2 1-2 2.500-2c1.100 0 2 .500 2.500 1.500M12 6.500v11',
  people: 'M9 11a3.500 3.500 0 1 0 0-7 3.500 3.500 0 0 0 0 7ZM2.500 20c.500-3.500 3-5.500 6.500-5.500s6 2 6.500 5.500M16 4.500a3.500 3.500 0 0 1 0 6.500M18 14.800c2 .700 3.200 2.500 3.500 5.200',
  sound: 'M4 9.500v5h3.500L12 19V5L7.500 9.500ZM15.500 9a4 4 0 0 1 0 6M18 6.500a8 8 0 0 1 0 11',
  mute: 'M4 9.500v5h3.500L12 19V5L7.500 9.500ZM16 9.500l5 5M21 9.500l-5 5',
  dice: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM8.500 8.500v.100M15.500 8.500v.100M12 12v.100M8.500 15.500v.100M15.500 15.500v.100',
  swap: 'M4 8h14l-3-3M20 16H6l3 3',
  star: 'M12 3l2.700 5.600 6.100.900-4.400 4.300 1 6.100L12 17l-5.400 2.900 1-6.100L3.200 9.500l6.100-.900Z',
};
const ICON_CACHE = new Map();

export function icon(name, cls) {
  let proto = ICON_CACHE.get(name);
  if (!proto) {
    const t = document.createElement('template');
    t.innerHTML = '<svg class="wb-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" '
      + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + (ICON_PATHS[name] || ICON_PATHS.help) + '"/></svg>';
    proto = t.content.firstChild;
    ICON_CACHE.set(name, proto);
  }
  const el = proto.cloneNode(true);
  if (cls) el.classList.add(cls);
  return el;
}

export const MODE_ICONS = ['road', 'tram', 'rail', 'water', 'air'];

// ---------------------------------------------------------------------------------- small widgets
export function button(label, onclick, opts = {}) {
  return h('button', {
    class: 'wb-btn' + (opts.kind ? ' wb-btn-' + opts.kind : '') + (opts.class ? ' ' + opts.class : ''),
    type: 'button', tip: opts.tip, disabled: opts.disabled, onclick,
  }, opts.icon ? icon(opts.icon) : null, label ? h('span', { text: label }) : null);
}
export function iconButton(name, tip, onclick, cls) {
  return h('button', { class: 'wb-ibtn' + (cls ? ' ' + cls : ''), type: 'button', tip, 'aria-label': tip, onclick }, icon(name));
}

/** Horizontal meter; returns {el, set(value 0..1, tone?)}. */
export function meter(cls) {
  const fill = h('i');
  const el = h('span', { class: 'wb-meter' + (cls ? ' ' + cls : '') }, fill);
  return {
    el,
    set(v, tone) {
      setStyle(fill, 'transform', 'scaleX(' + (Math.round(Math.max(0, Math.min(1, v || 0)) * 100) / 100) + ')');
      if (tone !== undefined && fill._tone !== tone) { fill._tone = tone; fill.className = tone ? 'wb-tone-' + tone : ''; }
    },
  };
}

/** Label + value row used in fact sheets; returns {el, v} where v is the value element. */
export function fact(label, value, tip) {
  const v = h('b', { text: value === undefined ? '' : value });
  return { el: h('div', { class: 'wb-fact', tip }, h('span', { text: label }), v), v };
}

export function select(options, value, onchange, cls) {
  const el = h('select', { class: 'wb-select' + (cls ? ' ' + cls : ''), onchange: () => onchange(el.value) });
  setOptions(el, options, value);
  return el;
}
/** options: [[value, label, disabled?], ...]. Rebuilds only when the option list changed. */
export function setOptions(el, options, value) {
  let sig = '';
  for (const o of options) sig += o[0] + '\u0001' + o[1] + (o[2] ? '!' : '') + '\u0002';
  if (el._sig !== sig) {
    el._sig = sig;
    clear(el);
    for (const o of options) el.appendChild(h('option', { value: String(o[0]), text: o[1], disabled: !!o[2] }));
  }
  if (value !== undefined && document.activeElement !== el) {
    const v = String(value);
    if (el.value !== v) el.value = v;
  }
}

export function toggle(label, value, onchange, tip) {
  const input = h('input', { type: 'checkbox', checked: !!value, onchange: () => onchange(input.checked) });
  const el = h('label', { class: 'wb-toggle', tip }, input, h('i'), h('span', { text: label }));
  el.input = input;
  el.set = (v) => { if (input.checked !== !!v) input.checked = !!v; };
  return el;
}

/** Segmented choice. items: [[value, label, tip?, disabled?]]. */
export function segmented(items, value, onchange, cls) {
  const el = h('div', { class: 'wb-seg' + (cls ? ' ' + cls : ''), role: 'group' });
  const btns = [];
  for (const it of items) {
    const b = h('button', { type: 'button', text: it[1], tip: it[2], disabled: !!it[3], onclick: () => { el.set(it[0]); onchange(it[0]); } });
    b._v = it[0];
    btns.push(b);
    el.appendChild(b);
  }
  el.set = (v) => { el.value = v; for (const b of btns) setClass(b, 'on', b._v === v); };
  el.set(value);
  return el;
}

export function slider(min, max, step, value, oninput, fmt) {
  const out = h('output', { text: fmt ? fmt(value) : String(value) });
  const input = h('input', {
    type: 'range', min: String(min), max: String(max), step: String(step), value: String(value),
    oninput: () => { const v = Number(input.value); out.textContent = fmt ? fmt(v) : String(v); oninput(v); },
  });
  const el = h('div', { class: 'wb-slider' }, input, out);
  el.input = input;
  el.set = (v) => { input.value = String(v); out.textContent = fmt ? fmt(v) : String(v); };
  return el;
}

/** Stepper with - / + ; returns {el, set(v), value}. */
export function stepper(min, max, value, onchange, fmt) {
  const out = h('output');
  const api = {
    value,
    el: null,
    set(v) { api.value = Math.max(min, Math.min(max, v)); out.textContent = fmt ? fmt(api.value) : String(api.value); },
  };
  const bump = (d) => { const before = api.value; api.set(api.value + d); if (api.value !== before) onchange(api.value); };
  api.el = h('div', { class: 'wb-stepper' },
    h('button', { type: 'button', 'aria-label': 'Less', onclick: () => bump(-1) }, icon('minus')),
    out,
    h('button', { type: 'button', 'aria-label': 'More', onclick: () => bump(1) }, icon('plus')));
  api.set(value);
  return api;
}

/** Text that turns into an input when clicked; commits on Enter or blur. */
export function editable(text, oncommit, tip) {
  const input = h('input', { class: 'wb-edit', type: 'text', value: text, maxLength: 40, spellcheck: false, tip: tip || 'Click to rename' });
  let last = text;
  const commit = () => {
    const v = input.value.trim();
    if (v && v !== last) { last = v; oncommit(v); } else input.value = last;
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
    else if (e.key === 'Escape') { input.value = last; input.blur(); }
    e.stopPropagation();
  });
  input.addEventListener('blur', commit);
  input.set = (v) => { if (document.activeElement !== input && last !== v) { last = v; input.value = v; } };
  return input;
}

/**
 * Keyed list reconciler: sync(items, keyOf, create, update). create(item) -> {el, ...refs}; rows are reused
 * across refreshes so a 5 Hz refresh only touches text that changed.
 */
export function keyed(container) {
  const rows = new Map();
  let order = '';
  return function sync(items, keyOf, create, update) {
    let sig = '';
    for (let i = 0; i < items.length; i++) {
      const k = keyOf(items[i], i);
      sig += k + '|';
      let row = rows.get(k);
      if (!row) { row = create(items[i], i); rows.set(k, row); }
      row._seen = sync;
      row._i = i;
      if (update) update(row, items[i], i);
    }
    if (sig !== order) {
      order = sig;
      const els = new Array(items.length);
      for (const [k, row] of rows) {
        if (row._seen !== sync) { row.el.remove(); rows.delete(k); } else els[row._i] = row.el;
      }
      container.append(...els);
    }
    for (const row of rows.values()) row._seen = null;
    return rows;
  };
}

/** Empty-state block. */
export function empty(text, action) {
  return h('div', { class: 'wb-empty' }, h('p', { text }), action || null);
}
