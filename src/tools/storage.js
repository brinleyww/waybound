// Storage adapter behind app.storage (SPEC 10.8): save slots in localStorage, settings, the
// cross-game profile, and JSON export / import. Used by main.js; kept free of DOM access at import
// so it also runs under Node with a fake localStorage.
//
// Slot value format (key `waybound.save.<slot>`): one header line, then the payload.
//   #waybound-slot {"enc":"gzip-base64"|"raw","meta":{...SaveMeta},"chars":<n>}\n<payload>
// The header lets list() show every slot without inflating megabytes of save text. A value without
// the header is read as the plain save text (or bare gzip + base64), so hand-edited slots still load.
//
// Promise convention: save / load / importFile / exportFile fail by rejecting (or throwing) an Error
// whose message can be shown to the player as it is.

export const SLOTS = Object.freeze(['auto', 'slot1', 'slot2', 'slot3', 'slot4', 'slot5', 'slot6', 'slot7', 'slot8']);
export const SAVE_PREFIX = 'waybound.save.';
export const SETTINGS_KEY = 'waybound.settings';
export const PROFILE_KEY = 'waybound.profile';

export const DEFAULT_SETTINGS = Object.freeze({
  quality: 'auto', edgeScroll: true, autosaveMinutes: 5, volume: 0.6, muted: false,
  showFps: false, dayTicks: 20, uiScale: 1, hints: true,
  // 0 = draw every display frame; 60 (any value from MIN_FPS_LIMIT up) caps the frame rate, which
  // halves the work on a 120 Hz or 144 Hz laptop screen.
  fpsLimit: 0,
});

/**
 * Lowest frame-rate cap (a battery saver). main.js tells the quality governor the capped interval
 * (quality.capMs) so it does not read the slower frames as an overloaded GPU.
 */
export const MIN_FPS_LIMIT = 30;

const HEADER = '#waybound-slot ';
const QUALITY_MODES = ['auto', 'low', 'medium', 'high'];
const MEDAL_RANK = { '': 0, bronze: 1, silver: 2, gold: 3 };

/** A Map-backed stand-in when localStorage is blocked (private mode, sandboxed frame). */
function memoryStore() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

function probeLocalStorage(win) {
  try {
    const ls = win && win.localStorage;
    if (!ls) return null;
    ls.setItem('waybound.probe', '1');
    ls.removeItem('waybound.probe');
    return ls;
  } catch (e) {
    return null;
  }
}

function bytesToBase64(bytes) {
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const canGzip = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function'
  && typeof Blob === 'function' && typeof Response === 'function';

async function gzipText(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return bytesToBase64(new Uint8Array(await new Response(stream).arrayBuffer()));
}

async function gunzipText(b64) {
  const stream = new Blob([base64ToBytes(b64)]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

/** Stored settings merged over the defaults; wrong types fall back to the default. */
export function sanitizeSettings(stored) {
  const s = Object.assign({}, DEFAULT_SETTINGS);
  if (!stored || typeof stored !== 'object') return s;
  for (const k of Object.keys(stored)) {
    const v = stored[k];
    if (!(k in DEFAULT_SETTINGS)) { if (v === null || typeof v !== 'object') s[k] = v; continue; }
    if (typeof v === typeof DEFAULT_SETTINGS[k] && (typeof v !== 'number' || Number.isFinite(v))) s[k] = v;
  }
  if (!QUALITY_MODES.includes(s.quality)) s.quality = DEFAULT_SETTINGS.quality;
  s.volume = Math.max(0, Math.min(1, s.volume));
  s.autosaveMinutes = Math.max(0, Math.min(60, s.autosaveMinutes));
  s.uiScale = Math.max(0.75, Math.min(1.5, s.uiScale));
  s.fpsLimit = s.fpsLimit >= MIN_FPS_LIMIT ? Math.min(240, Math.round(s.fpsLimit)) : 0;
  return s;
}

/**
 * @param {Object} env
 * @param {object} env.app                       application context (reads app.sim)
 * @param {{saveGame:Function, loadGame:Function, peekSave:Function, exportFileName?:Function}} env.codec   from sim/company
 * @param {Window} [env.win]                     provides localStorage, document and URL
 * @param {object} [env.store]                   localStorage-like object (tests)
 * @param {() => string} [env.now]               ISO timestamp for save meta
 */
export function createStorage(env) {
  const { app, codec } = env;
  const win = env.win || globalThis.window;
  const real = env.store || probeLocalStorage(win);
  const store = real || memoryStore();
  const now = env.now || (() => new Date().toISOString());
  let listCache = null;
  let profileCache = null;

  function readRaw(slot) {
    try { return store.getItem(SAVE_PREFIX + slot); } catch (e) { return null; }
  }

  function splitHeader(value) {
    if (!value.startsWith(HEADER)) return null;
    const nl = value.indexOf('\n');
    if (nl < 0) return null;
    try { return { head: JSON.parse(value.slice(HEADER.length, nl)), body: nl + 1 }; } catch (e) { return null; }
  }

  function metaOf(slot) {
    const value = readRaw(slot);
    if (value === null || value === '') return null;
    const h = splitHeader(value);
    if (h) return h.head.meta || {};
    return (value.charCodeAt(0) === 123 /* { */ && codec.peekSave(value)) || {};
  }

  async function readText(slot) {
    const value = readRaw(slot);
    if (value === null || value === '') throw new Error('This slot is empty.');
    const h = splitHeader(value);
    if (h) {
      const body = value.slice(h.body);
      return h.head.enc === 'gzip-base64' ? gunzipText(body) : body;
    }
    if (value.charCodeAt(0) === 123) return value;
    return gunzipText(value);
  }

  async function writeText(slot, text) {
    const meta = codec.peekSave(text) || {};
    let enc = 'raw', body = text;
    if (canGzip) {
      try { body = await gzipText(text); enc = 'gzip-base64'; } catch (e) { body = text; enc = 'raw'; }
    }
    const value = HEADER + JSON.stringify({ enc, meta, chars: text.length }) + '\n' + body;
    try {
      store.setItem(SAVE_PREFIX + slot, value);
    } catch (e) {
      throw new Error('Not enough browser storage left for this save. Delete an old slot or export to a file.');
    }
    listCache = null;
    return { ok: true, slot, meta, size: value.length, persistent: !!real };
  }

  function fileName(state) {
    if (codec.exportFileName) return codec.exportFileName({ company: state.company.name, year: state.calendar.year });
    const base = String(state.company.name || 'company').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'company';
    return 'waybound-' + base + '-' + state.calendar.year + '.json';
  }

  function defaultName(slot, state) {
    if (slot === 'auto') return 'Autosave';
    return (state.company && state.company.name ? state.company.name + ', ' : '') + state.calendar.year;
  }

  const storage = {
    slots: SLOTS,
    /** False when the browser blocks localStorage: saves then only live until the page closes. */
    persistent: !!real,

    /** Occupied slots, in slot order. @returns {{slot:string, meta:object}[]} */
    list() {
      if (listCache) return listCache;
      const out = [];
      for (const slot of SLOTS) {
        const meta = metaOf(slot);
        if (meta) out.push({ slot, meta });
      }
      listCache = out;
      return out;
    },

    has(slot) { const v = readRaw(slot); return v !== null && v !== ''; },

    /**
     * Save the running game. The state is captured synchronously (before the first await), so the
     * sim may keep ticking while the text is compressed.
     * @param {string} slot @param {string} [name]
     * @returns {Promise<{ok:true, slot:string, meta:object, size:number, persistent:boolean}>} rejects with a readable Error
     */
    async save(slot, name) {
      const sim = app.sim;
      if (!sim) throw new Error('No game is running.');
      if (!SLOTS.includes(slot)) throw new Error('Unknown save slot.');
      let text;
      try {
        text = codec.saveGame(sim.state, { name: name || defaultName(slot, sim.state), savedAt: now() });
      } catch (e) {
        throw new Error('Could not write the save: ' + String((e && e.message) || e));
      }
      return writeText(slot, text);
    },

    /** @param {string} slot @returns {Promise<object>} the decoded state; rejects with a readable Error */
    async load(slot) {
      const text = await readText(slot);
      const r = codec.loadGame(text);
      if (!r.ok) throw new Error(r.error || 'This save cannot be read.');
      return r.state;
    },

    remove(slot) {
      try { store.removeItem(SAVE_PREFIX + slot); } catch (e) { /* nothing to remove */ }
      listCache = null;
    },

    /** Download the running game as an uncompressed .json save. Throws a readable Error. @returns {{ok:true, name:string}} */
    exportFile() {
      const sim = app.sim;
      if (!sim) throw new Error('No game is running.');
      const doc = win && win.document;
      if (!doc || typeof Blob !== 'function' || !win.URL) throw new Error('This browser cannot export files.');
      const state = sim.state;
      const text = codec.saveGame(state, { name: defaultName('export', state), savedAt: now() });
      const name = fileName(state);
      const url = win.URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const a = doc.createElement('a');
      a.href = url;
      a.download = name;
      a.style.display = 'none';
      doc.body.appendChild(a);
      a.click();
      a.remove();
      win.setTimeout(() => win.URL.revokeObjectURL(url), 30000);
      return { ok: true, name };
    },

    /** @param {Blob|File|string} file @returns {Promise<object>} the decoded state; rejects with a readable Error */
    async importFile(file) {
      const text = typeof file === 'string' ? file : await file.text();
      const r = codec.loadGame(text);
      if (!r.ok) throw new Error(r.error || 'This file is not a Waybound save.');
      return r.state;
    },

    /** Campaign medals and achievements kept across games: {medals:{[missionId]:medal}, achievements:{[id]:year}}. */
    getProfile() {
      if (profileCache) return profileCache;
      let p = null;
      try { p = JSON.parse(store.getItem(PROFILE_KEY) || 'null'); } catch (e) { p = null; }
      if (!p || typeof p !== 'object') p = {};
      if (!p.medals || typeof p.medals !== 'object') p.medals = {};
      if (!p.achievements || typeof p.achievements !== 'object') p.achievements = {};
      profileCache = p;
      return p;
    },

    setProfile(p) {
      profileCache = p;
      try { store.setItem(PROFILE_KEY, JSON.stringify(p)); return true; } catch (e) { return false; }
    },

    /** Keep the best medal per mission. @returns {boolean} true when the profile changed */
    recordMedal(missionId, medal) {
      if (!missionId) return false;
      const p = storage.getProfile();
      const cur = p.medals[missionId];
      if (cur !== undefined && (MEDAL_RANK[cur] || 0) >= (MEDAL_RANK[medal] || 0)) return false;
      p.medals[missionId] = medal || '';
      storage.setProfile(p);
      return true;
    },

    recordAchievement(id, year) {
      const p = storage.getProfile();
      if (!id || p.achievements[id] !== undefined) return false;
      p.achievements[id] = year | 0;
      storage.setProfile(p);
      return true;
    },

    loadSettings() {
      let s = null;
      try { s = JSON.parse(store.getItem(SETTINGS_KEY) || 'null'); } catch (e) { s = null; }
      return sanitizeSettings(s);
    },

    saveSettings(settings) {
      try { store.setItem(SETTINGS_KEY, JSON.stringify(settings)); return true; } catch (e) { return false; }
    },
  };
  return storage;
}
