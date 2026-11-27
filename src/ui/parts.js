// ui/parts - small domain helpers shared by the game windows (lines, vehicles, stations, cargo).

import {
  CARGO, CARGO_CLASS_NAMES, CARGO_CLASS_COUNT, VSTATE, VSTATE_NAMES, STATION_TYPES, MODE, LOAD, UNLOAD, ERR_TEXT,
} from '../sim/core/index.js';
import { h, css, icon, num, MODE_ICONS, setText, setStyle } from './dom.js';

export const LOAD_OPTIONS = [
  [LOAD.AVAILABLE, 'Load what is waiting'],
  [LOAD.FULL_ANY, 'Wait for any full load'],
  [LOAD.FULL_ALL, 'Wait until completely full'],
  [LOAD.NONE, 'Do not load'],
];
export const UNLOAD_OPTIONS = [
  [UNLOAD.AUTO, 'Unload by destination'],
  [UNLOAD.ALL, 'Unload everything (transfer)'],
  [UNLOAD.NONE, 'Do not unload'],
];

export const STATE_TONE = { [VSTATE.IN_DEPOT]: 'dim', [VSTATE.MOVING]: 'good', [VSTATE.AT_STOP]: 'info', [VSTATE.WAITING]: 'warn', [VSTATE.TO_DEPOT]: 'dim', [VSTATE.BROKEN]: 'bad', [VSTATE.NO_PATH]: 'bad' };
export function stateName(s) { return VSTATE_NAMES[s] || 'Unknown'; }

export function model(ctx, key) {
  const v = ctx.sim && ctx.sim.api.vehicles;
  return v ? v.modelByKey(key) : null;
}

export function classesText(mask) {
  const out = [];
  for (let c = 0; c < CARGO_CLASS_COUNT; c++) if (mask & (1 << c)) out.push(CARGO_CLASS_NAMES[c]);
  return out.join(', ');
}
/** "40 passengers" / "24 Bulk" for a model. */
export function capacityText(m) {
  if (!m || !m.capacity) return 'No load space';
  return m.capacity + ' ' + (m.classes === 1 ? 'passengers' : classesText(m.classes).toLowerCase());
}

export function vehicleProfit(v, i = 0) { return (v.stats.income[i] || 0) - (v.stats.cost[i] || 0); }
export function lineProfit(l, i = 0) { return (l.stats.income[i] || 0) - (l.stats.cost[i] || 0); }

/** Which stations a line of this mode may call at. */
export function stationFitsMode(station, mode) {
  const t = STATION_TYPES[station.kind];
  return (t ? t.mode : station.mode) === mode;
}

export function stationName(ctx, id) {
  const s = ctx.state.net.stations[id];
  return s ? s.name : 'Removed station';
}

/** A button that names a station; click flies there and opens its window. */
export function stationLink(ctx, id) {
  const el = h('button', { class: 'wb-link', type: 'button', onclick: () => ctx.show({ kind: 'station', id: el._id }) });
  el._id = id;
  el.set = (sid) => { el._id = sid; setText(el, stationName(ctx, sid)); };
  el.set(id);
  return el;
}

/** Colour tag naming a line; click opens the line window. set(line|null). */
export function lineTag(ctx, line) {
  const dot = h('i', { class: 'wb-linedot' });
  const label = h('span');
  const el = h('button', { class: 'wb-linetag', type: 'button', onclick: (e) => { e.stopPropagation(); if (el._id) ctx.open('line', { id: el._id }); } }, dot, label);
  el.set = (l) => {
    el._id = l ? l.id : 0;
    setText(label, l ? l.name : 'No line');
    setStyle(dot, 'background', l ? css(l.color) : 'transparent');
  };
  el.set(line);
  return el;
}

export function modeBadge(mode, cls) {
  return h('span', { class: 'wb-mode wb-mode-' + mode + (cls ? ' ' + cls : '') }, icon(MODE_ICONS[mode] || 'road'));
}

/** Units on board grouped by cargo: [[cargoId, n], ...] largest first. */
export function loadByCargo(v) {
  const by = new Map();
  if (v.load) for (const p of v.load) by.set(p.cargo, (by.get(p.cargo) || 0) + p.n);
  return Array.from(by).sort((a, b) => b[1] - a[1]);
}

export function unitText(cargoId, n) { return num(n) + ' ' + (CARGO[cargoId] ? CARGO[cargoId].unit : ''); }

export function errText(r) { return (r && (r.message || ERR_TEXT[r.error])) || 'Not possible'; }

/** Lines that call at a station. */
export function linesAt(state, stationId) {
  const out = [];
  for (let i = 1; i < state.lines.length; i++) {
    const l = state.lines[i];
    if (l && l.stops.some((s) => s.station === stationId)) out.push(l);
  }
  return out;
}

export function depotsOfMode(state, mode) {
  const out = [];
  for (let i = 1; i < state.net.depots.length; i++) { const d = state.net.depots[i]; if (d && d.mode === mode) out.push(d); }
  return out;
}
export function linesOfMode(state, mode) {
  const out = [];
  for (let i = 1; i < state.lines.length; i++) { const l = state.lines[i]; if (l && (mode === -1 || l.mode === mode)) out.push(l); }
  return out;
}

/** First year a mode exists at all (tram 1860, air 1920). */
export function modeYear(mode) { return mode === MODE.TRAM ? 1860 : mode === MODE.AIR ? 1920 : 1850; }

/** Simple section with a heading. */
export function section(title, ...kids) {
  return h('div', { class: 'wb-section' }, title ? h('h3', { text: title }) : null, kids);
}
