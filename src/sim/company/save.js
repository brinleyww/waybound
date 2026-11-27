// Save container (SPEC 11): header, versioning, migration, validation. Typed arrays use core's
// record codec (encodeTyped / decodeTyped) and the state text is identical to core's encodeState;
// storage (localStorage, files, compression) belongs to main.js.
//
//   {"format":"waybound-save","version":1,"meta":{...},"state":{...}}

import {
  SAVE_VERSION, LEDGER_COUNT, CHUNK, DIRTY_LAYERS, ID_KINDS, encodeTyped, decodeTyped,
} from '../core/index.js';
import { ensureCompanyState } from './finance.js';

export const SAVE_FORMAT = 'waybound-save';
const HEAD = '{"format":"' + SAVE_FORMAT + '","version":';

/**
 * Migrations between save versions: MIGRATIONS[v] turns a version v state into version v + 1
 * (mutating or returning a new object). Version 1 is the first shipped format, so the table is
 * empty; a future SAVE_VERSION bump adds its step here and old saves keep loading.
 * @type {Record<number, (state:object) => object|void>}
 */
export const MIGRATIONS = Object.freeze({});

/**
 * Apply the migration chain from version `from` up to `to`.
 * @returns {{ok:true, state:object}|{ok:false, error:string}}
 */
export function migrateState(state, from, to, table = MIGRATIONS) {
  let s = state;
  for (let v = from; v < to; v++) {
    const step = table[v];
    if (typeof step !== 'function') return { ok: false, error: 'No upgrade path from save version ' + v + '.' };
    s = step(s) || s;
    s.version = v + 1;
  }
  return { ok: true, state: s };
}

function metaOf(state, meta) {
  const cal = state.calendar, c = state.company;
  return {
    name: typeof meta.name === 'string' ? meta.name : '',
    savedAt: typeof meta.savedAt === 'string' ? meta.savedAt : '',
    year: cal.year,
    month: cal.month,
    money: Math.round(Number.isFinite(c.money) ? c.money : 0),
    size: state.world.size,
    climate: state.world.climate,
    mission: state.options.mission,
    company: c.name,
    dom: cal.dom,
    tick: cal.tick,
    difficulty: state.options.difficulty,
    sandbox: state.options.sandbox,
  };
}

/**
 * Copy-on-write pass that makes a state tree plain JSON: typed arrays become their {"$ta": ...}
 * records and non-finite numbers become 0. Subtrees that need no change are returned as they are,
 * so on a real game only the few containers that hold typed arrays are copied (shallowly).
 */
function pack(node) {
  let out = node;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const v = node[i];
      let r = v;
      if (typeof v === 'number') { if (v !== v || v === Infinity || v === -Infinity) r = 0; }
      else if (v !== null && typeof v === 'object') r = ArrayBuffer.isView(v) ? encodeTyped(v) : pack(v);
      if (r !== v) { if (out === node) out = node.slice(); out[i] = r; }
    }
  } else {
    for (const k in node) {
      const v = node[k];
      let r = v;
      if (typeof v === 'number') { if (v !== v || v === Infinity || v === -Infinity) r = 0; }
      else if (v !== null && typeof v === 'object') r = ArrayBuffer.isView(v) ? encodeTyped(v) : pack(v);
      if (r !== v) { if (out === node) out = Object.assign({}, node); out[k] = r; }
    }
  }
  return out;
}

/**
 * The state as JSON text, byte for byte what core's encodeState(state) writes. encodeState hands
 * JSON.stringify a replacer, which is then called for every single value of every node, edge and
 * vehicle; packing first and stringifying without one is about twice as fast on a large game, and
 * the autosave runs on the main thread.
 */
export function encodeGameState(state) { return JSON.stringify(pack(state)); }

/**
 * Serialise a whole game.
 * @param {object} state @param {Partial<import('./index.js').SaveMeta>} [meta] name and savedAt come
 *        from the caller (the sim never reads the clock)
 * @returns {string} JSON text
 */
export function saveGame(state, meta = {}) {
  return HEAD + SAVE_VERSION + ',"meta":' + JSON.stringify(metaOf(state, meta || {})) + ',"state":' + encodeGameState(state) + '}';
}

/**
 * Turn every {"$ta": ...} record below `node` back into its typed array, in place. A plain
 * JSON.parse followed by this walk is several times faster than JSON.parse with a reviver on a
 * large game (the reviver is called once per number of every node, edge and vehicle).
 */
function reviveTyped(node) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const v = node[i];
      if (v !== null && typeof v === 'object') node[i] = typeof v.$ta === 'string' ? decodeTyped(v) : reviveTyped(v);
    }
  } else {
    for (const k in node) {
      const v = node[k];
      if (v !== null && typeof v === 'object') node[k] = typeof v.$ta === 'string' ? decodeTyped(v) : reviveTyped(v);
    }
  }
  return node;
}

function isInt(v) { return Number.isInteger(v); }
function typed(v, Ctor, length) { return v instanceof Ctor && (length === undefined || v.length === length); }
function listLike(v) { return Array.isArray(v) || ArrayBuffer.isView(v); }

/**
 * Structural check of a decoded state: everything createSim and the modules index without looking
 * must be there with the right type and size. @returns {string|null} the first problem found
 */
export function validateState(state) {
  if (!state || typeof state !== 'object') return 'no state';
  const o = state.options;
  if (!o || typeof o !== 'object') return 'options missing';
  const N = o.size;
  if (!isInt(N) || N < 32 || N > 512 || N % CHUNK !== 0) return 'bad map size';
  if (!isInt(o.startYear) || typeof o.difficulty !== 'string') return 'bad options';

  const cal = state.calendar;
  if (!cal || !isInt(cal.tick) || cal.tick < 0 || !isInt(cal.ticksPerDay) || cal.ticksPerDay < 1) return 'bad calendar';
  if (!isInt(cal.year) || !isInt(cal.month) || cal.month < 0 || cal.month > 11 || !isInt(cal.dom) || cal.dom < 1 || cal.dom > 31) return 'bad date';

  const r = state.rng;
  if (!r || !isInt(r.a) || !isInt(r.b) || !isInt(r.c) || !isInt(r.d)) return 'bad random state';
  if (!state.ids || typeof state.ids !== 'object') return 'ids missing';
  if (!state.ver || typeof state.ver !== 'object') return 'versions missing';

  const w = state.world;
  if (!w || w.size !== N) return 'world size mismatch';
  const n = N * N;
  if (!typed(w.heightV, Float32Array, (N + 1) * (N + 1))) return 'bad height grid';
  for (const k of ['ground', 'water', 'nav', 'forest', 'occ', 'tflags']) if (!typed(w[k], Uint8Array, n)) return 'bad ' + k + ' grid';
  if (!typed(w.waterY, Float32Array, n)) return 'bad water grid';
  if (!typed(w.occId, Int32Array, n)) return 'bad occupancy grid';

  const cps = Math.ceil(N / CHUNK);
  if (!state.dirty) return 'dirty layers missing';
  for (const layer of DIRTY_LAYERS) if (!typed(state.dirty[layer], Uint32Array, cps * cps)) return 'bad dirty layer ' + layer;

  const net = state.net;
  if (!net) return 'network missing';
  for (const k of ['nodes', 'edges', 'stations', 'depots']) if (!Array.isArray(net[k])) return 'bad network table ' + k;
  if (!typed(net.tileNode, Int32Array, n) || !typed(net.tileRail, Int32Array, n)) return 'bad network grid';
  if (!listLike(net.maint)) return 'bad upkeep table';

  for (const k of ['towns', 'industries', 'lines', 'vehicles', 'news']) if (!Array.isArray(state[k])) return 'bad table ' + k;
  const b = state.buildings;
  if (!b || !isInt(b.count) || !isInt(b.cap) || b.count > b.cap) return 'bad buildings';
  for (const k of ['tx', 'ty', 'pop', 'year', 'zone', 'level', 'town', 'style', 'rot']) {
    if (!ArrayBuffer.isView(b[k]) || b[k].length < b.count) return 'bad buildings.' + k;
  }

  const e = state.econ;
  if (!e || !Array.isArray(e.stations) || !listLike(e.delivered) || !Array.isArray(e.links)) return 'bad economy';
  if (!ArrayBuffer.isView(e.pollution)) return 'bad pollution grid';
  if (!state.fleet || typeof state.fleet !== 'object') return 'fleet missing';

  const c = state.company;
  if (!c || !Number.isFinite(c.money) || !Number.isFinite(c.loan) || !Number.isFinite(c.inflation) || !(c.inflation > 0)) return 'bad company';
  const L = c.ledger;
  if (!L) return 'ledger missing';
  for (const k of ['month', 'year', 'lastMonth', 'lastYear']) if (!Array.isArray(L[k]) || L[k].length !== LEDGER_COUNT) return 'bad ledger.' + k;
  if (!Array.isArray(L.monthHistory) || !Array.isArray(L.yearHistory)) return 'bad ledger history';
  if (!state.tutorial || typeof state.tutorial !== 'object') return 'tutorial missing';
  if (!state.achievements || typeof state.achievements !== 'object') return 'achievements missing';
  return null;
}

/** Fill what a save from an earlier build of the same version may lack. Adds only; never rewrites. */
function repairState(state) {
  if (state.company && state.company.ledger && state.calendar) ensureCompanyState(state);
  if (state.ids && typeof state.ids === 'object') {
    for (const k of ID_KINDS) if (!isInt(state.ids[k]) || state.ids[k] < 1) state.ids[k] = 1;
  }
  if (state.options && state.seed === undefined) state.seed = state.options.seed;
}

/**
 * Parse, migrate and validate a save.
 * @param {string} text
 * @returns {{ok:true, state:object, meta:import('./index.js').SaveMeta}|{ok:false, error:string}}
 */
export function loadGame(text) {
  if (typeof text !== 'string' || text.length < 2) return { ok: false, error: 'This file is empty.' };
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: 'This file is not a readable Waybound save.' };
  }
  if (!doc || typeof doc !== 'object' || doc.format !== SAVE_FORMAT || !doc.state || typeof doc.state !== 'object' || Array.isArray(doc.state)) {
    return { ok: false, error: 'This file is not a Waybound save.' };
  }
  try {
    reviveTyped(doc.state);
  } catch (e) {
    return { ok: false, error: 'This file is not a readable Waybound save.' };
  }
  const version = doc.version;
  if (!isInt(version) || version < 1) return { ok: false, error: 'This save has an unreadable version.' };
  if (version > SAVE_VERSION) return { ok: false, error: 'This save comes from a newer version of the game.' };

  let state;
  try {
    const migrated = migrateState(doc.state, version, SAVE_VERSION);
    if (!migrated.ok) return { ok: false, error: migrated.error };
    state = migrated.state;
    repairState(state);
  } catch (e) {
    return { ok: false, error: 'This save could not be upgraded.' };
  }
  const problem = validateState(state);
  if (problem) return { ok: false, error: 'This save is damaged (' + problem + ').' };
  state.version = SAVE_VERSION;

  const meta = doc.meta && typeof doc.meta === 'object' ? doc.meta : {};
  return { ok: true, state, meta: Object.assign(metaOf(state, meta), { name: typeof meta.name === 'string' ? meta.name : '', savedAt: typeof meta.savedAt === 'string' ? meta.savedAt : '' }) };
}

/**
 * Read only the meta block of a save, without decoding the (large) state: used for slot lists.
 * @param {string} text @returns {import('./index.js').SaveMeta|null}
 */
export function peekSave(text) {
  if (typeof text !== 'string') return null;
  if (text.startsWith(HEAD)) {
    const at = text.indexOf(',"meta":', HEAD.length);
    if (at >= 0 && at < HEAD.length + 12 && text.charCodeAt(at + 8) === 123) {
      const start = at + 8, limit = Math.min(text.length, start + 65536);
      let depth = 0, inString = false;
      for (let i = start; i < limit; i++) {
        const ch = text.charCodeAt(i);
        if (inString) {
          if (ch === 92) i++;
          else if (ch === 34) inString = false;
        } else if (ch === 34) inString = true;
        else if (ch === 123) depth++;
        else if (ch === 125 && --depth === 0) {
          try { return JSON.parse(text.slice(start, i + 1)); } catch (e) { return null; }
        }
      }
      return null;
    }
  }
  // Not byte-for-byte our layout (hand-edited or re-formatted export): fall back to a plain parse.
  try {
    const doc = JSON.parse(text);
    return doc && doc.format === SAVE_FORMAT && doc.meta && typeof doc.meta === 'object' ? doc.meta : null;
  } catch (e) {
    return null;
  }
}

/** File name for an exported save: 'waybound-ironvale-freight-1874.json'. */
export function exportFileName(meta) {
  const company = String((meta && meta.company) || 'company').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'company';
  const year = meta && isInt(meta.year) ? '-' + meta.year : '';
  return 'waybound-' + company + year + '.json';
}
