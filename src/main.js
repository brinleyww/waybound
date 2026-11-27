// Boot, game flow (new / load / save / menu), the fixed-step frame loop, autosave and the
// window.__game automation handle. Contract: SPEC.md section 10.
//
// The sim advances in fixed ticks inside sim.tick(dt), which caps catch-up on its own; this file
// only feeds it real time, capped at 0.25 s per frame, and never while a game is still loading.

import { Events } from './sim/core/events.js';
import { createGame, newGameSteps, resumeGame } from './sim/index.js';
import * as company from './sim/company/index.js';
import { createRenderCore } from './render/core/index.js';
import { createEntityRenderer } from './render/entities/index.js';
import { createUI } from './ui/index.js';
import { createTools } from './tools/index.js';
import { createStorage, SLOTS, MIN_FPS_LIMIT } from './tools/storage.js';

const VERSION = '1.0.0';
const YIELD_MS = 30;            // world generation hands the thread back at least this often
const GEN_SHARE = 0.85;         // part of the loading bar used by world generation; the rest is scene build
const SCENE_STALL_MS = 1500;    // stop waiting for the scene when its progress has not moved for this long
const SCENE_MAX_MS = 15000;
const TILE_M = 16;

const PHASE_TEXT = {
  terrain: 'Raising the land', rivers: 'Carving rivers', water: 'Filling lakes and seas', forest: 'Planting forests',
  network: 'Surveying routes', towns: 'Founding towns', industries: 'Opening industries', vehicles: 'Stocking the catalogue',
  company: 'Registering the company', done: 'Ready',
};

const canvas = document.getElementById('view');
const uiRoot = document.getElementById('ui');
const bootEl = document.getElementById('boot');
const params = new URLSearchParams(location.search);
const handle = window.__game || (window.__game = { ready: false, error: null });

/** The application context shared by render, ui and tools (SPEC 10). */
const app = {
  version: VERSION,
  bus: new Events(),
  settings: null,
  sim: null,
  core: null, entities: null, ui: null, tools: null, audio: null, storage: null,
  game: null,
};

app.storage = createStorage({ app, codec: company, win: window });
app.settings = app.storage.loadSettings();
if (['auto', 'low', 'medium', 'high'].includes(params.get('quality'))) app.settings.quality = params.get('quality');
if (/^[0-9]+$/.test(params.get('fps') || '')) app.settings.fpsLimit = Number(params.get('fps'));

// ------------------------------------------------------------------ small helpers
function hideBoot() {
  if (!bootEl || bootEl.classList.contains('failed') || bootEl.classList.contains('gone')) return;
  bootEl.classList.add('gone');
  setTimeout(() => { if (!bootEl.classList.contains('failed')) bootEl.hidden = true; }, 300);
}

function fatal(e) {
  const text = String((e && e.stack) || e);
  handle.error = handle.error || text;
  console.error(e);
  if (window.__bootFail) window.__bootFail(String((e && e.message) || e));
}

function toast(text, kind) { if (app.ui && app.ui.toast) app.ui.toast(text, kind); }
const errorText = (e) => String((e && e.message) || e);

function phaseText(phase) {
  if (PHASE_TEXT[phase]) return PHASE_TEXT[phase];
  const s = String(phase || '').replace(/[_-]+/g, ' ');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

// A zero-delay task that is not clamped to 4 ms like nested timers, so yielding costs almost nothing.
const yieldChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
let yieldResolve = null;
if (yieldChannel) yieldChannel.port1.onmessage = () => { const r = yieldResolve; yieldResolve = null; if (r) r(); };
function yieldTask() {
  if (!yieldChannel) return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => { yieldResolve = resolve; yieldChannel.port2.postMessage(0); });
}

/** The next animation frame, or 100 ms when the tab is hidden and no frames are coming. */
function nextFrame() {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    requestAnimationFrame(finish);
    setTimeout(finish, 100);
  });
}

// ------------------------------------------------------------------ attach / detach
let simSubs = [];

/** Fold the running game's medal and achievements into the cross-game profile. */
function syncProfile() {
  const sim = app.sim;
  if (!sim) return;
  const st = sim.state, cur = app.storage.getProfile();
  if (company.mergeProfile) {
    const next = company.mergeProfile(cur, st);
    if (JSON.stringify(next) !== JSON.stringify(cur)) app.storage.setProfile(next);
    return;
  }
  if (st.campaign && st.campaign.status === 'won') app.storage.recordMedal(st.campaign.mission, st.campaign.medal);
  for (const id of Object.keys(st.achievements || {})) app.storage.recordAchievement(id, st.achievements[id].year);
}

function attach(sim) {
  detach();
  app.sim = sim;
  app.core.attach(sim);
  app.entities.attach(sim);
  app.ui.attach(sim);
  app.tools.attach(sim);
  simSubs = [sim.on('mission:ended', syncProfile), sim.on('achievement:unlocked', syncProfile)];
  app.bus.emit('game:attached', { sim });
}

/** One module failing to let go must not keep the others (and the old game) alive. */
function release(part) {
  try { part.detach(); } catch (e) { console.error(e); }
}

function detach() {
  if (!app.sim) return;
  try { syncProfile(); } catch (e) { console.error(e); }
  for (const off of simSubs) off();
  simSubs = [];
  release(app.tools);
  release(app.ui);
  release(app.entities);
  release(app.core);
  app.sim = null;
  handle.ready = false;
  app.bus.emit('game:detached', null);
}

// ------------------------------------------------------------------ game flow
let flow = 0;           // bumps whenever a new start / load / exit supersedes the one in progress

// Autosave policy (interval, "did anything change", back-off after a failed write) lives in the
// company module; main only feeds it real time between frames and performs the write.
const autosaver = company.createAutosaver({
  intervalMinutes: app.settings.autosaveMinutes,
  save: (_state, name) => app.storage.save('auto', name),
  onError: (e) => toast('Autosave failed: ' + errorText(e), 'bad'),
});
let lastAutoAt = 0;     // performance.now() when the game was last written to any slot

/** Look at the largest town of a fresh map, or at the company's first station in a loaded one. */
function frameStart(sim) {
  const st = sim.state, rig = app.core.rig;
  let x = st.world.size * TILE_M * 0.5, z = x;
  const station = st.net.stations.find(Boolean), town = st.towns.find(Boolean);
  if (station) { x = station.x; z = station.z; }
  else if (town) { x = (town.tx + 0.5) * TILE_M; z = (town.ty + 0.5) * TILE_M; }
  rig.setTarget(x, z, true);
}

async function sceneReady(token) {
  const t0 = performance.now();
  let lastP = -1, lastChange = t0;
  while (token === flow && !app.core.ready) {
    const now = performance.now();
    const p = Math.max(0, Math.min(1, app.core.buildProgress || 0));
    if (p !== lastP) {
      lastP = p; lastChange = now;
      app.ui.setLoading(GEN_SHARE + (1 - GEN_SHARE) * p, 'Building the scene');
    }
    if (now - lastChange > SCENE_STALL_MS || now - t0 > SCENE_MAX_MS) break;
    await nextFrame();
  }
}

async function enterGame(sim, token) {
  try {
    attach(sim);
    frameStart(sim);
  } catch (e) {
    console.error(e);
    if (token === flow) { backToMenu(); toast('The game could not be shown: ' + errorText(e), 'bad'); }
    throw e;
  }
  await sceneReady(token);
  if (token !== flow) return sim;
  app.ui.hideLoading();
  game.phase = 'playing';
  autosaver.reset();
  lastAutoAt = performance.now();
  return sim;
}

function backToMenu() {
  detach();
  game.phase = 'menu';
  game.slot = null;
  app.ui.hideLoading();
  app.ui.showMainMenu();
}

const game = {
  phase: 'menu', // 'menu' | 'loading' | 'playing'
  /** Save slot the running game came from or was last saved to (quick-save target), or null. */
  slot: null,

  /** Generate a new game, yielding to the browser between steps. @returns {Promise<object|null>} the started sim */
  async newGame(options = {}) {
    const token = ++flow;
    detach();
    game.phase = 'loading';
    game.slot = null;
    app.ui.hideMainMenu();
    app.ui.showLoading(options.mission ? 'Preparing the mission' : 'Surveying the land');
    app.ui.setLoading(0, PHASE_TEXT.terrain);
    hideBoot();
    await nextFrame(); // let the loading screen paint before the first heavy step
    if (token !== flow) return null;
    let sim;
    try {
      sim = createGame({ options: Object.assign({ dayTicks: app.settings.dayTicks }, options) });
      let last = performance.now();
      for (const step of newGameSteps(sim)) {
        if (performance.now() - last < YIELD_MS) continue;
        app.ui.setLoading(step.progress * GEN_SHARE, phaseText(step.phase));
        await yieldTask();
        if (token !== flow) return null;
        last = performance.now();
      }
    } catch (e) {
      console.error(e);
      if (token === flow) { backToMenu(); toast('The world could not be generated: ' + String((e && e.message) || e), 'bad'); }
      throw e;
    }
    return enterGame(sim, token);
  },

  /** Start from a decoded save state. @returns {object} the started sim (the scene keeps loading behind the bar) */
  loadState(state, slot = null) {
    const sim = resumeGame(state);
    const token = ++flow;
    detach();
    game.phase = 'loading';
    game.slot = slot;
    app.ui.hideMainMenu();
    app.ui.showLoading('Loading the game');
    app.ui.setLoading(GEN_SHARE, 'Building the scene');
    hideBoot();
    enterGame(sim, token).catch(() => {}); // already reported, and the menu is back
    return sim;
  },

  /** @returns {Promise<object|null>} the started sim, or null when the slot cannot be loaded (a toast says why). Never rejects. */
  async loadSlot(slot) {
    try {
      const state = await app.storage.load(slot);
      return game.loadState(state, slot === 'auto' ? null : slot);
    } catch (e) {
      console.warn(e);
      toast('This save could not be loaded: ' + errorText(e), 'bad');
      return null;
    }
  },

  /**
   * Save the running game to a slot. The caller reports the outcome to the player.
   * @returns {Promise<{ok:true, slot:string, meta:object}>} rejects with a readable Error (quota, no game)
   */
  async save(slot, name) {
    const r = await app.storage.save(slot, name);
    if (slot !== 'auto') game.slot = slot;
    autosaver.reset();
    lastAutoAt = performance.now();
    return r;
  },

  /**
   * F5: save to the slot this game lives in, else the first free slot. Tells the player the outcome.
   * @returns {Promise<{ok:boolean, slot:string, error?:string}>} never rejects
   */
  async quickSave() {
    if (!app.sim || game.phase !== 'playing') return { ok: false, slot: '', error: 'No game is running.' };
    let slot = game.slot;
    if (!slot) slot = SLOTS.find((s) => s !== 'auto' && !app.storage.has(s)) || 'slot1';
    try {
      await game.save(slot);
      toast('Game saved', 'good');
      return { ok: true, slot };
    } catch (e) {
      toast('The game could not be saved: ' + errorText(e), 'bad');
      return { ok: false, slot, error: errorText(e) };
    }
  },

  exitToMenu() {
    ++flow;
    backToMenu();
  },

  /** Start a campaign mission by id. @returns {Promise<object|null>} */
  startMission(id) {
    const m = company.MISSIONS.find((x) => x.id === id);
    if (!m) { toast('Unknown mission', 'bad'); return Promise.resolve(null); }
    const options = company.missionOptions ? company.missionOptions(id) : Object.assign({}, m.options, { mission: m.id });
    if (options.startYear === undefined && m.year) options.startYear = m.year;
    return game.newGame(options);
  },

  /** Change a setting, apply it, persist it and tell everyone ('settings:changed'). */
  setSetting(key, value) {
    if (app.settings[key] === value) return;
    app.settings[key] = value;
    app.storage.saveSettings(app.settings);
    applySetting(key, value);
    app.bus.emit('settings:changed', { key, value });
  },
};
app.game = game;

function applySetting(key, value) {
  if (key === 'quality') { if (app.core && app.core.quality) app.core.quality.set(value); }
  else if (key === 'volume') { if (app.audio) app.audio.setVolume(value); }
  else if (key === 'muted') { if (app.audio) app.audio.setMuted(value); }
  else if (key === 'autosaveMinutes') autosaver.setIntervalMinutes(value);
  else if (key === 'fpsLimit') setFrameLimit(value);
}

// ------------------------------------------------------------------ game loop
// One requestAnimationFrame callback per display frame. The sim advances in fixed ticks inside
// sim.tick (at most MAX_STEPS_PER_FRAME steps and TICK_BUDGET_MS per call, the backlog is dropped),
// so a slow frame can never snowball; dt itself is capped at 0.25 s, which also covers the first
// frame after the tab was hidden.
const loop = { frameMs: 0, cpuMs: 0, worstMs: 0, simMs: 0, limit: 0 };
let lastT = performance.now();
let frames = 0;
let frameErrors = 0;
let frameGapMs = 0;     // frame limiter: wanted milliseconds between drawn frames (0 = every display frame)
let dueT = 0;           // frame limiter: when the next frame may be drawn
let worstAcc = 0, worstClock = 0;

function setFrameLimit(fps) {
  loop.limit = fps >= MIN_FPS_LIMIT ? fps : 0;
  frameGapMs = loop.limit ? 1000 / loop.limit : 0;
  dueT = 0;
  // The quality governor must not read the capped interval as an overloaded GPU.
  if (app.core && app.core.quality) app.core.quality.capMs = frameGapMs;
}

function frame(t) {
  requestAnimationFrame(frame);
  if (frameGapMs > 0) {
    // Display frames rarely divide the cap evenly (60 fps on a 144 Hz screen): the schedule advances
    // by the exact gap, so the average rate is the cap. 1 ms of slack absorbs timer jitter; a late
    // frame banks no credit.
    if (t < dueT - 1) return;
    dueT = Math.max(dueT + frameGapMs, t);
  }
  const elapsed = t - lastT;
  lastT = t;
  let dt = elapsed / 1000;
  if (!(dt > 0)) dt = 0; else if (dt > 0.25) dt = 0.25;
  frames++;
  const sim = app.sim;
  const playing = sim !== null && game.phase === 'playing';
  const c0 = performance.now();
  try {
    if (playing) sim.tick(dt);
    const c1 = performance.now();
    app.tools.update(dt);
    app.core.update(dt);
    if (sim) app.entities.update(dt, sim.alpha);
    app.core.render();
    app.ui.update(dt);
    if (app.audio) app.audio.update(dt);
    frameErrors = 0;
    loop.simMs += (c1 - c0 - loop.simMs) * 0.05;
  } catch (e) {
    // One bad frame must not kill the loop; a module that throws every frame is reported once.
    if (++frameErrors <= 3) console.error(e);
    if (frameErrors === 180) fatal(e);
    return;
  }
  const ms = dt * 1000;
  loop.frameMs += (ms - loop.frameMs) * 0.05;
  loop.cpuMs += (performance.now() - c0 - loop.cpuMs) * 0.05;
  if (ms > worstAcc) worstAcc = ms;
  worstClock += dt;
  if (worstClock >= 2) { loop.worstMs = worstAcc; worstAcc = 0; worstClock = 0; }
  if (playing) {
    if (!handle.ready) handle.ready = true;
    // The sim is between ticks here, so the state an autosave captures is consistent.
    if (autosaver.update(dt, sim.state)) lastAutoAt = t;
  }
}

window.addEventListener('resize', () => { if (app.core) app.core.resize(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { lastT = performance.now(); return; }
  // Leaving the tab is the last safe moment before the browser may discard the page.
  const sim = app.sim;
  if (!sim || game.phase !== 'playing' || !(app.settings.autosaveMinutes > 0) || sim.state.calendar.tick === 0) return;
  if (performance.now() - lastAutoAt < 30000) return;
  lastAutoAt = performance.now();
  app.storage.save('auto', company.autosaveName(sim.state)).then(() => autosaver.reset(), () => {});
});

// ------------------------------------------------------------------ automation handle
/** window.__game: the stable handle for automated checks (SPEC 10.7). */
Object.defineProperties(handle, {
  app: { value: app, enumerable: true },
  sim: { get: () => app.sim, enumerable: true },
  state: { get: () => (app.sim ? app.sim.state : null), enumerable: true },
});
handle.exec = (cmd) => (app.sim ? app.sim.exec(cmd) : { ok: false, error: 'no_game', message: 'No game is running', cost: 0 });
/** Run whole days synchronously, ignoring pause and speed. @returns {number} ticks run */
handle.fastForward = (days) => {
  if (!app.sim) return 0;
  const n = Math.max(0, Math.round(days * app.sim.state.calendar.ticksPerDay));
  app.sim.run(n);
  return n;
};
handle.newGame = (opts) => game.newGame(opts || {});
handle.stats = () => {
  const sim = app.sim;
  let vehicles = 0;
  if (sim) { const list = sim.state.vehicles; for (let i = 1; i < list.length; i++) if (list[i]) vehicles++; }
  return {
    ready: handle.ready,
    phase: game.phase,
    frames,
    tick: sim ? sim.state.calendar.tick : 0,
    year: sim ? sim.state.calendar.year : 0,
    money: sim ? sim.state.company.money : 0,
    tickMs: sim ? sim.perf.tickMs : 0,
    maxTickMs: sim ? sim.perf.maxTickMs : 0,
    vehicles,
    commands: sim ? sim.commands.types().length : 0,
    dropped: sim ? sim.perf.dropped : 0,
    loop: Object.assign({}, loop),
    tool: app.tools ? app.tools.active.id : '',
    render: Object.assign({}, app.core && app.core.stats),
    entities: Object.assign({}, app.entities && app.entities.stats),
  };
};

// ------------------------------------------------------------------ boot
function urlOptions() {
  const o = { seed: 1, size: 'small' };
  const num = (key) => (/^-?\d+(\.\d+)?$/.test(params.get(key) || '') ? Number(params.get(key)) : undefined);
  if (params.has('seed')) o.seed = params.get('seed');
  if (params.has('size')) o.size = num('size') === undefined ? params.get('size') : num('size');
  if (params.has('climate')) o.climate = num('climate') === undefined ? params.get('climate') : num('climate');
  if (num('year') !== undefined) o.startYear = num('year');
  if (num('towns') !== undefined) o.townCount = num('towns');
  if (params.has('difficulty')) o.difficulty = params.get('difficulty');
  if (params.has('sandbox')) o.sandbox = params.get('sandbox') !== '0';
  return o;
}

/** True when this browser can give a page a WebGL 2 context at all (checked only after a failed start). */
function hasWebGL2() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return false;
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
    return true;
  } catch (e) {
    return false;
  }
}

function boot() {
  try {
    app.core = createRenderCore(app, { canvas });
  } catch (e) {
    if (hasWebGL2()) throw e;
    throw new Error('This browser cannot show 3D graphics (WebGL 2 is missing or switched off). '
      + 'Update the browser or the graphics driver, or turn hardware acceleration on in the browser settings, then reload.');
  }
  app.entities = createEntityRenderer(app);
  app.ui = createUI(app, { root: uiRoot });
  if (!app.audio && app.ui.audio) app.audio = app.ui.audio;
  app.tools = createTools(app, { canvas });

  if (app.core.quality && app.core.quality.mode !== app.settings.quality) app.core.quality.set(app.settings.quality);
  if (app.audio) { app.audio.setVolume(app.settings.volume); app.audio.setMuted(app.settings.muted); }
  setFrameLimit(app.settings.fpsLimit);
  app.core.resize();
  lastT = performance.now();
  requestAnimationFrame(frame);

  const start = params.has('mission') ? game.startMission(params.get('mission'))
    : params.has('load') ? game.loadSlot(params.get('load'))
      : params.get('autostart') && params.get('autostart') !== '0' ? game.newGame(urlOptions())
        : null;
  if (start) {
    start.then((sim) => {
      if (!sim && game.phase !== 'playing' && game.phase !== 'loading') backToMenu();
      hideBoot();
    }, () => hideBoot()); // newGame has already returned to the menu and explained itself
  } else {
    app.ui.showMainMenu();
    hideBoot();
  }
}

try {
  boot();
} catch (e) {
  fatal(e);
}
