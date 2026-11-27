// UI harness (development only, not linked from the game): runs the real ui module against the real sim
// kernel and company module on a flat test world. Towns, industries, stations, lines and vehicles are
// made-up rows; the world, network, economy and vehicles APIs and the render / tools modules are fakes.
// Lets every window be opened and screenshotted without depending on modules that are still being written.
//
//   /src/ui/dev/harness.html?view=menu|new|campaign|game&win=lines,line:1,vehicle:3&scale=1.2&tool=road
//   window.__h = { app, ui, sim, open(kind, id), bench(frames) }

import { Events } from '../../sim/core/events.js';
import { createTestSim } from '../../sim/core/testkit.js';
import * as company from '../../sim/company/index.js';
import { INDUSTRY_TYPES, MODE, VSTATE, STATION_CARGO, STATION_TYPES, CARGO, NEWS, TILE, OCC } from '../../sim/core/index.js';
import { VEHICLE_MODELS, modelByKey } from '../../sim/vehicles/index.js';
import { createStorage } from '../../tools/storage.js';
import { createUI, WINDOW_KINDS } from '../index.js';

const params = new URLSearchParams(location.search);
const TOWN_NAMES = ['Hollowmere', 'Brackenmoor', 'Tarn Wick', 'Oldharrow', 'Sedgeby', 'Quillford'];
const COLORS = [0xd9a441, 0xe2604f, 0x4f9fe0, 0x5fbf7a, 0xb57be0];

const app = { version: 'harness', bus: new Events(), settings: null, sim: null, core: null, entities: null, ui: null, tools: null, audio: null, storage: null, game: null };
app.storage = createStorage({ app, codec: company, win: window });
app.settings = app.storage.loadSettings();
if (params.get('scale')) app.settings.uiScale = Number(params.get('scale'));

// ------------------------------------------------------------------ fake render core, entities, tools
let layer = 'none';
app.core = {
  ready: true, buildProgress: 1,
  rig: {
    x: 900, z: 700, yaw: 0.6, pitch: 0.9, dist: 500, ver: 1, following: false, _f: null,
    setTarget(x, z) { this.x = x; this.z = z; this.ver++; },
    flyTo(x, z) { this.x = x; this.z = z; this.ver++; },
    follow(fn) { this._f = fn; this.following = !!fn; },
  },
  stats: { fps: 60, frameMs: 16.6, drawCalls: 120, triangles: 180000, pixelRatio: 1, tier: 'medium' },
  quality: { mode: 'auto', settings: { tier: 'medium' }, ver: 1, set(m) { this.mode = m; }, detect: () => (params.get('low') ? 'low' : 'medium') },
  layers: { get current() { return layer; }, set(id) { layer = id; app.bus.emit('layer:changed', { id }); }, refresh() {} },
  project(x, y, z, out) { out.x = 300 + (x % 600); out.y = 200 + (z % 300); out.visible = true; return out; },
};
app.entities = { setGhost() {}, setHighlight() {}, setLineOverlay() {}, setCatchment() {}, pick: () => null, vehiclePos: () => false };
app.tools = {
  active: { id: 'select', opts: {} },
  setTool(id, opts) { this.active = { id, opts: Object.assign({}, opts) }; app.bus.emit('tool:changed', this.active); },
  setOption(k, v) { this.active.opts[k] = v; app.bus.emit('tool:changed', this.active); },
  rotate() {}, cancel() { this.setTool('select'); },
};

// ------------------------------------------------------------------ fake world content
function populate(sim) {
  const st = sim.state;
  const N = st.world.size;
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

  for (let i = 0; i < 6; i++) {
    const id = st.towns.length || 1;
    if (!st.towns.length) st.towns.push(null);
    const pop = Math.round(400 + rnd() * 9000);
    st.towns[id] = {
      id, name: TOWN_NAMES[i], tx: 12 + ((i * 17) % (N - 24)), ty: 12 + ((i * 29) % (N - 24)), pop, zoneCount: [Math.round(pop / 30), Math.round(pop / 140), Math.round(pop / 300)], radius: 9,
      demand: [{ cargo: 15, need: 120, got: Math.round(rnd() * 120), lastGot: 60, sat: rnd() }, { cargo: 20, need: 80, got: Math.round(rnd() * 80), lastGot: 30, sat: rnd() }],
      growth: { rate: (rnd() - 0.3) * 0.02, pax: rnd(), goods: rnd(), reach: rnd(), emissions: rnd() * 0.6, traffic: rnd() * 0.7 },
      paxMade: 900, paxMoved: 400, lastPaxMade: 1200, lastPaxMoved: Math.round(rnd() * 1200), rating: rnd(), traffic: rnd() * 0.6, emissions: rnd() * 0.5,
      history: Array.from({ length: 14 }, (_, k) => Math.round(pop * (0.6 + k * 0.03))),
    };
  }
  if (!st.industries.length) st.industries.push(null);
  for (const type of [0, 2, 12, 17, 19, 23]) {
    const def = INDUSTRY_TYPES[type];
    if (!def) continue;
    const id = st.industries.length;
    const tx = 20 + id * 9, ty = 40 + ((id * 13) % 30);
    st.industries[id] = {
      id, type, name: TOWN_NAMES[id % 6] + ' ' + def.name, tx, ty, w: def.w, h: def.h, rot: 0, x: (tx + def.w / 2) * TILE, y: 4, z: (ty + def.h / 2) * TILE,
      level: 1 + (id % 4), inStock: def.inputs.concat(def.optional).map(() => Math.round(rnd() * 90)), outStock: def.outputs.map(() => Math.round(rnd() * 200)),
      made: def.outputs.map(() => 40), lastMade: def.outputs.map(() => Math.round(60 + rnd() * 80)), sent: def.outputs.map(() => 20), lastSent: def.outputs.map(() => Math.round(rnd() * 70)),
      got: def.inputs.concat(def.optional).map(() => Math.round(rnd() * 40)), lastGot: def.inputs.concat(def.optional).map(() => Math.round(rnd() * 90)),
      shipped: rnd(), supplied: rnd(), trend: (id % 3) - 1, town: 1, year: 1850,
    };
  }

  const net = st.net;
  const mkStation = (kind, name, town, extra) => {
    const id = Math.max(1, net.stations.length);
    if (!net.stations.length) net.stations.push(null);
    const t = STATION_TYPES[kind];
    const tx = 15 + id * 6, ty = 15 + ((id * 11) % 50);
    net.stations[id] = Object.assign({
      id, name, kind, mode: t.mode, cargo: STATION_CARGO.PAX, tx, ty, w: 1, h: 1, rot: 0, tiles: [ty * N + tx], x: (tx + 0.5) * TILE, y: 4, z: (ty + 0.5) * TILE,
      radius: t.radius, capacity: t.capacity, terminals: [{ idx: 0, node: 0, nodes: [], tile: ty * N + tx, x: 0, y: 0, z: 0, heading: 0, lenM: 16 }], size: 1, lenTiles: 1, terminus: false, runway: null, town, year: 1900, owner: 1,
    }, extra);
    st.econ.stations[id] = {
      waiting: [], count: Math.round(rnd() * 180), byCargo: CARGO.map(() => 0), rating: rnd(), lastVisit: 0, in: 40, out: 30, lost: 2, lastIn: Math.round(rnd() * 400), lastOut: Math.round(rnd() * 380), lastLost: Math.round(rnd() * 20),
    };
    return id;
  };
  const s1 = mkStation('bus_stop', 'Hollowmere Market', 1), s2 = mkStation('bus_stop', 'Brackenmoor Cross', 2), s3 = mkStation('bus_stop', 'Tarn Wick Green', 3);
  const r1 = mkStation('train_station', 'Hollowmere Central', 1, { size: 3, lenTiles: 10, terminals: [0, 1, 2].map((idx) => ({ idx, node: 0, nodes: [], tile: 0, x: 0, y: 0, z: 0, heading: 0, lenM: 160 })) });
  const r2 = mkStation('train_station', 'Oldharrow Goods', 4, { size: 2, lenTiles: 15, cargo: STATION_CARGO.CARGO, terminals: [0, 1].map((idx) => ({ idx, node: 0, nodes: [], tile: 0, x: 0, y: 0, z: 0, heading: 0, lenM: 240 })) });
  const t1 = mkStation('truck_station', 'Sedgeby Yard', 5, { size: 3, cargo: STATION_CARGO.CARGO });
  const h1 = mkStation('harbour', 'Quillford Quay', 6, { size: 2, cargo: STATION_CARGO.BOTH });

  if (!net.depots.length) net.depots.push(null);
  const mkDepot = (mode, name) => { const id = net.depots.length; net.depots[id] = { id, name, mode, tx: 30 + id, ty: 30, w: 1, h: 1, rot: 0, tiles: [], node: 0, tile: 0, station: 0, x: (30 + id) * TILE, y: 4, z: 30 * TILE, heading: 0, year: 1900 }; return id; };
  const dRoad = mkDepot(MODE.ROAD, 'Hollowmere Road depot'), dRail = mkDepot(MODE.RAIL, 'Hollowmere Engine shed');
  mkDepot(MODE.WATER, 'Quillford Shipyard');

  if (!st.lines.length) st.lines.push(null);
  const mkLine = (mode, name, stops, color) => {
    const id = st.lines.length;
    st.lines[id] = {
      id, name, color, mode, stops: stops.map((station) => ({ station, terminal: -1, load: 0, unload: 0 })), vehicles: [], valid: stops.length >= 2, classMask: 1,
      legTime: stops.map(() => 60 + rnd() * 200), legDist: stops.map(() => 900 + rnd() * 2400), roundTrip: 520, headway: 130, capacity: 24,
      stats: { income: [Math.round(rnd() * 90000), Math.round(rnd() * 160000)], cost: [Math.round(rnd() * 60000), Math.round(rnd() * 90000)], carried: [Math.round(rnd() * 5000), Math.round(rnd() * 9000)], months: Array.from({ length: 12 }, () => Math.round((rnd() - 0.3) * 9000)) },
      autoReplace: true,
    };
    st.ver.lines++;
    return id;
  };
  const l1 = mkLine(MODE.ROAD, 'Vale Coach', [s1, s2, s3], COLORS[0]);
  const l2 = mkLine(MODE.RAIL, 'Harrow Freight', [r1, r2], COLORS[1]);
  mkLine(MODE.ROAD, 'Sedgeby Carts', [t1], COLORS[2]);
  mkLine(MODE.WATER, 'Quay Ferry', [h1], COLORS[3]);

  const year = st.calendar.year;
  const pickModel = (mode, kind, pax) => VEHICLE_MODELS.find((m) => m.mode === mode && m.kind === kind && year >= m.yearFrom && year <= m.yearTo && (pax === undefined || (m.classes === 1) === pax))
    || VEHICLE_MODELS.find((m) => m.mode === mode && m.kind === kind) || VEHICLE_MODELS.find((m) => m.mode === mode);
  const BUS = pickModel(MODE.ROAD, 'bus').key, LOCO = pickModel(MODE.RAIL, 'loco').key;
  const WAGON = pickModel(MODE.RAIL, 'wagon', false).key, COACH = pickModel(MODE.RAIL, 'wagon', true).key;

  if (!st.vehicles.length) st.vehicles.push(null);
  const mkVehicle = (line, depot, units, i) => {
    const id = st.vehicles.length;
    const m = modelByKey(units[0]);
    const cap = units.reduce((a, k) => a + modelByKey(k).capacity, 0);
    const loadN = Math.round(rnd() * cap);
    st.vehicles[id] = {
      id, name: m.name.replace('Sample ', '') + ' ' + (i + 1), mode: m.mode, units, line, depot, state: [VSTATE.MOVING, VSTATE.MOVING, VSTATE.AT_STOP, VSTATE.WAITING, VSTATE.BROKEN, VSTATE.IN_DEPOT][i % 6], stop: 0,
      x: 500 + rnd() * 900, y: 5, z: 300 + rnd() * 900, heading: 0, speed: rnd() * 4, lenM: 8, weight: 3, topSpeed: m.topSpeed / 3.6,
      comps: [{ mask: m.classes || 1, cap, used: loadN }], load: loadN ? [{ cargo: m.classes & 1 ? 0 : 2, n: loadN, to: s2, next: s2, line }] : [], loadN, capN: cap,
      bought: 0, age: Math.round(rnd() * 9000), life: m.lifetime * 365, condition: 0.3 + rnd() * 0.7, price: m.price, value: Math.round(m.price * (0.2 + rnd() * 0.7)), autoReplace: i % 2 === 0,
      stats: { income: [Math.round(rnd() * 9000), Math.round(rnd() * 16000)], cost: [Math.round(rnd() * 5000), Math.round(rnd() * 7000)], carried: [Math.round(rnd() * 900), Math.round(rnd() * 1900)], km: Math.round(rnd() * 40000), breakdowns: i % 4 },
      pos: {},
    };
    if (line) st.lines[line].vehicles.push(id);
    st.ver.vehicles++;
    return id;
  };
  for (let i = 0; i < 140; i++) mkVehicle(i < 120 ? l1 : 0, dRoad, [BUS], i);
  for (let i = 0; i < 4; i++) mkVehicle(l2, dRail, [LOCO, WAGON, WAGON, WAGON, COACH], i);

  // runtime APIs the UI reads
  const cap = 256;
  const v = sim.api.vehicles = {
    models: VEHICLE_MODELS, modelByKey,
    available: (y, f) => VEHICLE_MODELS.filter((m) => y >= m.yearFrom && y <= m.yearTo && (!f || ((f.mode === undefined || m.mode === f.mode) && (f.kind === undefined || m.kind === f.kind)))),
    get: (id) => st.vehicles[id] || null,
    render: { count: 0, cap, cur: new Float32Array(cap * 6), prev: new Float32Array(cap * 6), model: new Uint16Array(cap), veh: new Int32Array(cap), color: new Uint32Array(cap), flags: new Uint8Array(cap), ver: 1 },
    partStart: () => -1, isEdgeBusy: () => false, isStationBusy: () => false,
    linePolyline: (id) => { const l = st.lines[id]; const out = []; if (l) for (const sp of l.stops.concat(l.stops[0] || [])) { const s0 = net.stations[sp.station]; if (s0) out.push(s0.x, s0.y, s0.z); } return new Float32Array(out); },
  };
  v.consistInfo = (units) => {
    const ms = units.map(modelByKey).filter(Boolean);
    const power = ms.reduce((a, m) => a + m.power, 0);
    const capacity = [0, 0, 0, 0, 0, 0];
    for (const m of ms) for (let c = 0; c < 6; c++) if (m.classes & (1 << c)) { capacity[c] += m.capacity; break; }
    return {
      ok: power > 0, error: power > 0 ? undefined : 'invalid', mode: MODE.RAIL, lenM: ms.reduce((a, m) => a + m.lenM + 0.6, 0), weight: ms.reduce((a, m) => a + m.weight, 0), power, te: ms.reduce((a, m) => a + m.te, 0),
      topSpeed: Math.min(...ms.map((m) => m.topSpeed)), capacity, capN: capacity.reduce((a, b) => a + b, 0), price: ms.reduce((a, m) => a + sim.money.price(m.price), 0), runCost: ms.reduce((a, m) => a + m.runCost, 0), electric: false, accel: power ? 9000 / power : 0,
    };
  };
  v.canBuy = () => ({ ok: true });
  v.depotVehicleCount = (d) => st.vehicles.filter((x) => x && x.depot === d).length;
  const rd = v.render;
  rd.count = 0;
  for (let i = 1; i < st.vehicles.length && rd.count < rd.cap; i++) {
    const x = st.vehicles[i];
    if (x.state === VSTATE.IN_DEPOT) continue;
    const p = rd.count++;
    rd.cur[p * 6] = x.x; rd.cur[p * 6 + 2] = x.z; rd.veh[p] = x.id; rd.flags[p] = 3; rd.color[p] = COLORS[0];
  }
  const e = sim.api.economy = {};
  sim.api.network = { stationsCovering: (tx) => (tx % 2 ? [r2, t1] : [r2]), station: (id) => net.stations[id], depot: (id) => net.depots[id] };
  sim.api.world = {};
  e.stationWaiting = (id) => [{ cargo: 0, n: 42 + id, to: s2, next: s2, line: l1 }, { cargo: 0, n: 17, to: s3, next: s2, line: l1 }, { cargo: 2, n: 120, to: r2, next: r2, line: l2 }, { cargo: 11, n: 8, to: t1, next: t1, line: 0 }];
  e.connections = (id) => [{ town: (id % 6) + 1, mode: MODE.ROAD, line: l1 }, { town: ((id + 1) % 6) + 1, mode: MODE.RAIL, line: l2 }];
  e.stationCargo = () => ({ acceptsTown: [15], accepts: [0, 15, 2], supplies: [0, 11] });

  // commands the stub modules reject: a small in-memory implementation so the windows can be exercised
  const real = sim.exec;
  const done = (cmd, r) => { const res = Object.assign({ ok: true, cost: 0 }, r); if (!cmd.dryRun) sim.emit('command:done', { cmd, result: res }); return res; };
  const bad = { ok: false, error: 'invalid', message: 'Not possible', cost: 0 };
  const stopOf = (c, i) => { const l = st.lines[c.line]; return l && i >= 0 && i < l.stops.length ? l : null; };
  const fake = {
    'line.create': (c) => done(c, { line: mkLine(c.mode, c.name || 'Line ' + st.lines.length, [], c.color || COLORS[4]) }),
    'line.rename': (c) => { st.lines[c.line].name = c.name; st.ver.lines++; return done(c); },
    'line.setColor': (c) => { st.lines[c.line].color = c.color; return done(c); },
    'line.addStop': (c) => { const l = st.lines[c.line]; l.stops.push({ station: c.station, terminal: -1, load: 0, unload: 0 }); l.legDist.push(1200); l.legTime.push(90); l.valid = l.stops.length >= 2; st.ver.lines++; return done(c, { index: l.stops.length - 1, valid: l.valid }); },
    'line.removeStop': (c) => { const l = stopOf(c, c.index); if (!l) return bad; l.stops.splice(c.index, 1); l.valid = l.stops.length >= 2; st.ver.lines++; return done(c); },
    'line.moveStop': (c) => { const l = stopOf(c, c.from); if (!l || c.to < 0 || c.to >= l.stops.length) return bad; const [s] = l.stops.splice(c.from, 1); l.stops.splice(c.to, 0, s); st.ver.lines++; return done(c); },
    'line.setStop': (c) => { if (!stopOf(c, c.index)) return bad; Object.assign(st.lines[c.line].stops[c.index], c.load !== undefined && { load: c.load }, c.unload !== undefined && { unload: c.unload }, c.terminal !== undefined && { terminal: c.terminal }); return done(c); },
    'line.setAutoReplace': (c) => { st.lines[c.line].autoReplace = c.on; return done(c); },
    'line.delete': (c) => { for (const id of st.lines[c.line].vehicles) st.vehicles[id].line = 0; st.lines[c.line] = null; st.ver.lines++; return done(c); },
    'line.setVehicleCount': (c) => { const l = st.lines[c.line]; while (l.vehicles.length < c.count) mkVehicle(l.id, c.depot || dRoad, c.units || [BUS], l.vehicles.length); while (l.vehicles.length > c.count) { const id = l.vehicles.pop(); st.vehicles[id] = null; st.ver.vehicles++; } st.ver.lines++; return done(c); },
    'vehicle.buy': (c) => { const ids = []; for (let i = 0; i < (c.count || 1); i++) ids.push(mkVehicle(c.line || 0, c.depot, c.units, i)); return done(c, { vehicles: ids, cost: 1000 }); },
    'vehicle.sell': (c) => { const x = st.vehicles[c.vehicle]; if (x.line) { const l = st.lines[x.line]; l.vehicles.splice(l.vehicles.indexOf(x.id), 1); } st.vehicles[c.vehicle] = null; st.ver.vehicles++; return done(c); },
    'vehicle.assign': (c) => { st.vehicles[c.vehicle].line = c.line; st.ver.vehicles++; return done(c); },
    'vehicle.rename': (c) => { st.vehicles[c.vehicle].name = c.name; return done(c); },
    'vehicle.toDepot': (c) => { st.vehicles[c.vehicle].state = VSTATE.TO_DEPOT; return done(c); },
    'vehicle.start': (c) => { st.vehicles[c.vehicle].state = VSTATE.MOVING; return done(c); },
    'vehicle.replace': (c) => done(c, { cost: 5400 }),
    'vehicle.setAutoReplace': (c) => { st.vehicles[c.vehicle].autoReplace = c.on; return done(c); },
    'station.rename': (c) => { net.stations[c.station].name = c.name; return done(c); },
    'station.extend': (c) => done(c, { cost: 24000 }),
    'station.remove': () => ({ ok: false, error: 'in_use', cost: 0 }),
    'depot.remove': (c) => done(c, { cost: -7500 }),
  };
  sim.exec = (cmd) => (fake[cmd.type] ? fake[cmd.type](cmd) : real(cmd));

}

/** News and two years of bookkeeping, once the company module is running. */
function history(sim) {
  const st = sim.state;
  for (const [kind, text] of [[NEWS.VEHICLE_NEW, 'New vehicle on sale: the Larkspur Omnibus, 26 seats at 32 km/h.'], [NEWS.TOWN, 'Hollowmere now has more than 5,000 residents.'], [NEWS.WARNING, 'Vale Coach has lost money for twelve months.'], [NEWS.INDUSTRY, 'Oldharrow Sawmill has grown to level 3.']]) {
    sim.emit('news', { kind, text, x: 800, z: 600 });
  }
  for (let i = 0; i < 26; i++) { sim.money.earn(i % 5, 30000 + i * 900); sim.money.spend(5 + (i % 5), 21000); sim.run(st.calendar.ticksPerDay * 31); }
  void OCC;
}

// ------------------------------------------------------------------ game flow
const ui = createUI(app, { root: document.getElementById('ui') });
app.ui = ui;

function start(options) {
  if (app.sim) { ui.detach(); app.sim = null; }
  const sim = createTestSim({
    size: 96, options: Object.assign({ seed: 3, startYear: 1900, sandbox: false }, options, { size: 96 }),
    world: { height: 6, water: { x0: 62, y0: 6, x1: 90, y1: 26 }, forest: { x0: 6, y0: 56, x1: 26, y1: 84 } },
  });
  sim.strict = false;
  populate(sim);
  company.install(sim);
  sim.api.company.init();
  sim.start();
  history(sim);
  app.sim = sim;
  ui.hideMainMenu();
  ui.attach(sim);
  app.bus.emit('game:attached', { sim });
  return sim;
}
app.game = {
  phase: 'menu',
  async newGame(options) {
    ui.hideMainMenu(); ui.showLoading('Surveying the land');
    for (let p = 0; p <= 1; p += 0.25) { ui.setLoading(p, 'Raising the land'); await new Promise((r) => setTimeout(r, 60)); }
    const sim = start(options); ui.hideLoading(); return sim;
  },
  loadState() { return start({}); },
  async loadSlot() { return start({}); },
  save: (slot, name) => app.storage.save(slot, name),
  quickSave: () => app.storage.save('slot1'),
  exitToMenu() { if (app.sim) { ui.detach(); app.sim = null; } ui.showMainMenu(); },
  startMission(id) { return this.newGame(company.missionOptions(id)); },
  setSetting(key, value) { app.settings[key] = value; app.storage.saveSettings(app.settings); app.bus.emit('settings:changed', { key, value }); },
};

let last = performance.now();
const frameMs = [];
function frame(t) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.25, (t - last) / 1000);
  last = t;
  if (app.sim) app.sim.tick(dt);
  const a = performance.now();
  ui.update(dt);
  app.audio.update(dt);
  frameMs.push(performance.now() - a);
  if (frameMs.length > 600) frameMs.shift();
}
requestAnimationFrame(frame);

function open(spec) {
  const [kind, id] = String(spec).split(':');
  return ui.openWindow(kind, id ? { id: Number(id) } : undefined);
}

const view = params.get('view') || 'menu';
if (view === 'game') {
  start(params.get('mission') ? company.missionOptions(params.get('mission')) : { tutorial: params.get('tutorial') === '1', sandbox: params.get('sandbox') === '1' });
  for (const w of (params.get('win') || '').split(',').filter(Boolean)) open(w);
  if (params.get('tool')) app.tools.setTool(params.get('tool'), {});
} else {
  ui.showMainMenu();
  const i = ['menu', 'new', 'campaign', 'load', 'settings', 'achievements', 'help'].indexOf(view);
  if (i > 0) document.querySelectorAll('.wb-nav-btn')[i].click();
}

window.__h = {
  app, ui, open, start, kinds: WINDOW_KINDS,
  get sim() { return app.sim; },
  /** Mean and worst ui.update() cost over the recorded frames (ms). */
  bench() { const s = frameMs.slice().sort((x, y) => x - y); return { frames: s.length, mean: s.reduce((x, y) => x + y, 0) / (s.length || 1), p95: s[Math.floor(s.length * 0.95)] || 0, max: s[s.length - 1] || 0 }; },
};
window.__h.ready = true;
void VEHICLE_MODELS;
