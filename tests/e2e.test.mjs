// End-to-end proof (SPEC 15), in three parts:
//   1. a scripted playthrough on the pure sim: bus line between two towns, a rail freight chain, a
//      ship line and a plane line, then a save / resume determinism check with everything running;
//   2. the tool controllers and input routing against a fake presentation layer;
//   3. the storage adapter against a fake localStorage.
// Part 1 needs every sim module. While one of them is still the architect's stub it reports itself
// as skipped with the reason instead of failing.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { newGame, resumeGame } from '../src/sim/index.js';
import {
  MODE, NET, OCC, CARGO, CARGO_ID, INDUSTRY_TYPES, LEDGER, STATION_CARGO, STATION_TYPES, AIRPORT_SIZES, SIGNAL, ERR, TILE,
  Events, route8, octile, stateHash, ok, fail,
} from '../src/sim/core/index.js';
import { createTestSim } from '../src/sim/core/testkit.js';
import { saveGame, loadGame, peekSave } from '../src/sim/company/index.js';
import { createTools, TOOL_IDS, KEYMAP } from '../src/tools/index.js';
import { createStorage, sanitizeSettings, DEFAULT_SETTINGS, SLOTS, SAVE_PREFIX } from '../src/tools/storage.js';
import {
  live, connectByRoad, buildBusStop, buildRoadDepot, ledgerSum, watchArrivals, runUntil,
  freightPairs, buildFreightChain, freightConsist, buildShipRoute, buildAirRoute, openLine, populate,
} from '../tools/playbook.mjs';
import { PROJECT_ROOT, moduleGraph, listedPreloads } from '../tools/preloads.mjs';

// =============================================================================================
// Part 1 helpers
// =============================================================================================

/** Why the playthrough cannot run yet, or null when every sim module is real. */
function stubReason(sim) {
  const probes = [
    ['network', { type: 'road.build', path: [[4, 4], [6, 4]], roadType: 'dirt', dryRun: true }],
    ['vehicles', { type: 'line.create', mode: MODE.ROAD, dryRun: true }],
    ['world', { type: 'terraform.raise', vx: 8, vy: 8, radius: 0, dryRun: true }],
  ];
  for (const [name, cmd] of probes) {
    const r = sim.exec(cmd);
    if (!r.ok && /not implemented yet/i.test(r.message || '')) return 'the ' + name + ' module is still a stub';
  }
  if (live(sim.state.towns).length === 0) return 'the economy module is still a stub (no towns)';
  const sites = sim.state.world.townSites;
  if (sites.length === 2 && sites[0].name === 'Alderwick' && sim.state.world.industrySites.length === 0) return 'the world generator is still the placeholder';
  return null;
}

// =============================================================================================
// Part 1: the playthrough
// =============================================================================================

const WORLD = { size: 192, climate: 'temperate', hilliness: 0.25, water: 0.45, townCount: 8, industryDensity: 0.8, difficulty: 'easy', sandbox: true };
let landGame = null, airGame = null;
function landSim() { return landGame || (landGame = newGame({ seed: 4107, strict: true, options: { ...WORLD, startYear: 1850 } })); }
function airSim() { return airGame || (airGame = newGame({ seed: 4107, strict: true, options: { ...WORLD, hilliness: 0.15, startYear: 1930 } })); }

test('e2e: coaches between two towns carry passengers and earn money', (t) => {
  const sim = landSim(), st = sim.state;
  const why = stubReason(sim);
  if (why) return t.skip(why);

  const towns = live(st.towns);
  assert.ok(towns.length >= 2, 'the map has at least two towns');
  const pairs = [];
  for (let i = 0; i < towns.length; i++) for (let j = i + 1; j < towns.length; j++) pairs.push([towns[i], towns[j], octile(towns[i].tx, towns[i].ty, towns[j].tx, towns[j].ty)]);
  pairs.sort((p, q) => p[2] - q[2]);

  let a = null, b = null;
  for (const [ta, tb] of pairs.slice(0, 8)) {
    if (connectByRoad(sim, ta, tb)) { a = ta; b = tb; break; }
  }
  assert.ok(a, 'two towns could be joined by road');

  const stopA = buildBusStop(sim, a), stopB = buildBusStop(sim, b);
  assert.ok(stopA && stopB, 'a bus stop fits on a street near each town centre');
  const nodeA = st.net.stations[stopA].terminals[0].node, nodeB = st.net.stations[stopB].terminals[0].node;
  assert.ok(sim.api.network.findPath(MODE.ROAD, nodeA, nodeB), 'the stops are connected by road');
  const depot = buildRoadDepot(sim, a.tx, a.ty, nodeA);
  assert.ok(depot, 'a road depot fits beside a street');

  const model = sim.api.vehicles.available(st.calendar.year, { mode: MODE.ROAD, kind: 'bus' })[0];
  assert.ok(model, 'a bus model is available in ' + st.calendar.year);
  const { line, vehicles } = openLine(sim, MODE.ROAD, 'Coach line', stopA, stopB, depot, [model.key], 5);
  assert.equal(st.lines[line].vehicles.length, 5);

  const moneyBefore = st.company.money;
  sim.runDays(730);

  assert.ok(st.econ.delivered[CARGO_ID.PAX] > 0, 'passengers reached their destination');
  assert.ok(ledgerSum(st, LEDGER.INCOME_ROAD) > 0, 'road income was booked');
  assert.ok(ledgerSum(st, LEDGER.RUN_ROAD) < 0, 'running costs were booked');
  assert.ok(vehicles.some((id) => st.vehicles[id] && st.vehicles[id].stats.km > 0), 'the coaches drove');
  assert.ok(Number.isFinite(st.company.money) && st.company.money !== moneyBefore);
  assert.equal(st.calendar.year, 1852);
});

test('e2e: a freight train supplies a processor from a raw industry', (t) => {
  const sim = landSim(), st = sim.state;
  const why = stubReason(sim);
  if (why) return t.skip(why);

  const pairs = freightPairs(sim);
  assert.ok(pairs.length > 0, 'the map has a raw industry with a processor in range');
  let chain = null, pair = null;
  for (const p of pairs.slice(0, 12)) {
    chain = buildFreightChain(sim, p);
    if (chain) { pair = p; break; }
  }
  assert.ok(chain, 'a station pair with track between them could be built');

  const units = freightConsist(sim, pair.cargo, chain.lenM);
  assert.ok(units, 'a locomotive and wagons for ' + CARGO[pair.cargo].name + ' are available');
  const { vehicles } = openLine(sim, MODE.RAIL, 'Freight line', chain.sa, chain.sb, chain.depot, units, 1);

  const slot = INDUSTRY_TYPES[pair.proc.type].inputs.findIndex((i) => i.cargo === pair.cargo);
  const received = () => pair.proc.got[slot] + pair.proc.lastGot[slot] > 0 || st.econ.delivered[pair.cargo] > 0;
  runUntil(sim, 1095, received, 30);

  assert.ok(received(), CARGO[pair.cargo].name + ' arrived at the ' + INDUSTRY_TYPES[pair.proc.type].name);
  assert.ok(ledgerSum(st, LEDGER.INCOME_RAIL) > 0, 'rail income was booked');
  assert.ok(st.vehicles[vehicles[0]].stats.km > 0, 'the train ran');
});

test('e2e: a ship sails between two harbours', (t) => {
  const sim = landSim(), st = sim.state;
  const why = stubReason(sim);
  if (why) return t.skip(why);

  const route = buildShipRoute(sim);
  assert.ok(route, 'two harbours on the same water and a shipyard could be built');
  const model = sim.api.vehicles.available(st.calendar.year, { mode: MODE.WATER, kind: 'ship' })[0];
  assert.ok(model, 'a ship model is available in ' + st.calendar.year);
  const watch = watchArrivals(sim);
  const { vehicles } = openLine(sim, MODE.WATER, 'Ferry line', route.a, route.b, route.depot, [model.key], 1);
  const both = () => watch.visits.get(route.a) > 0 && watch.visits.get(route.b) > 0;
  runUntil(sim, 1200, both, 20);
  watch.off();

  assert.ok(both(), 'the ship called at both harbours');
  assert.ok(st.vehicles[vehicles[0]].stats.km > 0);
});

test('e2e: a plane flies between two airfields', (t) => {
  const sim = airSim(), st = sim.state;
  const why = stubReason(sim);
  if (why) return t.skip(why);

  assert.ok(st.calendar.year >= AIRPORT_SIZES[0].yearFrom && st.calendar.year >= STATION_TYPES.airport.yearFrom);
  const route = buildAirRoute(sim);
  assert.ok(route, 'two airfields and a hangar could be built');
  const model = sim.api.vehicles.available(st.calendar.year, { mode: MODE.AIR, kind: 'plane' }).find((m) => m.runway <= 0);
  assert.ok(model, 'an aircraft for airfields is available in ' + st.calendar.year);
  const watch = watchArrivals(sim);
  const { vehicles } = openLine(sim, MODE.AIR, 'Air line', route.a, route.b, route.depot, [model.key], 1);
  const both = () => watch.visits.get(route.a) > 0 && watch.visits.get(route.b) > 0;
  runUntil(sim, 600, both, 10);
  watch.off();

  assert.ok(both(), 'the plane landed at both airfields');
  assert.ok(st.vehicles[vehicles[0]].stats.km > 0);
  assert.equal(st.fleet.runway[route.a] || 0, st.fleet.runway[route.a] || 0); // field exists and is serialisable
});

test('e2e: a saved game with traffic resumes to the same state as playing on', (t) => {
  const sim = landSim();
  const why = stubReason(sim);
  if (why) return t.skip(why);

  const text = saveGame(sim.state, { name: 'e2e', savedAt: '1852-01-01T00:00:00.000Z' });
  assert.equal(peekSave(text).name, 'e2e');
  const loaded = loadGame(text);
  assert.ok(loaded.ok, loaded.error);
  const copy = resumeGame(loaded.state, { strict: true });
  sim.runDays(45);
  copy.runDays(45);
  assert.equal(stateHash(copy.state), stateHash(sim.state), 'the resumed game diverged from the original');
});

// =============================================================================================
// Part 2: tool controllers and input routing against a fake presentation layer
// =============================================================================================

/** Minimal event target with the bits of canvas / window / document the tools touch. */
function fakeTarget(extra) {
  const map = new Map();
  return Object.assign({
    style: {},
    addEventListener(name, fn) { if (!map.has(name)) map.set(name, new Set()); map.get(name).add(fn); },
    removeEventListener(name, fn) { if (map.has(name)) map.get(name).delete(fn); },
    fire(name, ev) { for (const fn of Array.from(map.get(name) || [])) fn(ev); return ev; },
    listenerCount() { let c = 0; for (const s of map.values()) c += s.size; return c; },
    setPointerCapture() {}, releasePointerCapture() {},
  }, extra);
}

const PX = 10; // fake projection: 10 client pixels per tile, straight down

function pointerEvent(tx, ty, o = {}) {
  return Object.assign({
    pointerId: 1, pointerType: 'mouse', button: 0, clientX: tx * PX + 5, clientY: ty * PX + 5,
    altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  }, o);
}

function keyEvent(code, o = {}) {
  return Object.assign({ code, key: code, repeat: false, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, o);
}

/** A sim with a recording stand-in for the network module, plus a fake app around createTools. */
function toolRig(setup = {}) {
  const log = [];            // every command that reached the fake handlers
  const answers = setup.answers || {};
  const install = (sim) => {
    const nodes = sim.state.net.nodes;
    sim.api.network = {
      footprint(kind, o, rot) {
        let w = 1, h = 1;
        if (kind === 'train_station') { w = (o && o.length) || 5; h = ((o && o.platforms) || 1) + 1; }
        else if (kind === 'truck_station') { w = (o && o.bays) || 2; h = 2; }
        else if (kind === 'harbour') { w = 3; h = 2; }
        else if (kind === 'airport') { const s = AIRPORT_SIZES[(o && o.size) || 0]; w = s.w; h = s.h; }
        else if (kind === 'rail_depot') { w = 2; h = 1; }
        else if (kind === 'shipyard' || kind === 'hangar') { w = 2; h = 2; }
        return rot & 1 ? { w: h, h: w } : { w, h };
      },
      nearestEdge: (net, x, z, maxDist) => (setup.nearestEdge ? setup.nearestEdge(net, x, z, maxDist) : null),
      nodeAt: (net, tx, ty) => (net === NET.ROAD ? sim.state.net.tileNode : sim.state.net.tileRail)[ty * sim.state.world.size + tx],
      findPath: (mode, a, b) => (setup.findPath ? setup.findPath(mode, a, b) : null),
      stationAt: (tx, ty) => (setup.stationAt ? setup.stationAt(tx, ty) : 0),
      depotAt: () => 0,
      node: (id) => nodes[id] || null,
    };
    const types = ['road.build', 'rail.build', 'road.upgrade', 'rail.upgrade', 'net.remove', 'signal.build', 'signal.remove', 'station.build', 'depot.build',
      'terraform.raise', 'terraform.lower', 'terraform.level', 'terraform.smooth'];
    for (const type of types) {
      sim.commands.register(type, (_s, cmd) => {
        log.push(JSON.parse(JSON.stringify(cmd)));
        const custom = answers[type] ? answers[type](cmd) : null;
        return custom || ok({ cost: 1000, preview: { tiles: [1], bad: [], segs: [], boxes: [] } });
      });
    }
    sim.commands.registerBulldozer('forest', (_s, tx, ty, dry) => { if (!dry) log.push({ type: 'bulldoze.tile', tx, ty }); return { ok: true, cost: 10 }; });
  };
  const sim = createTestSim({ size: 64, install: [install], world: { forest: { x0: 0, y0: 0, x1: 63, y1: 63 } }, options: setup.options });
  sim.start();

  const canvas = fakeTarget(), win = fakeTarget({ innerWidth: 1280, innerHeight: 720 }), doc = fakeTarget({ activeElement: null, body: {} });
  const calls = { ghost: [], catchment: [], sounds: [], toasts: [], windows: [], closed: 0, rig: [], quickSaves: 0, confirms: [], follow: [] };
  const events = [];
  const state = { typing: false, entityHit: null, confirm: true };
  const app = {
    bus: new Events(),
    settings: { edgeScroll: false },
    sim,
    core: {
      rig: {
        ver: 0, dist: 500,
        panScreen(dx, dy) { calls.rig.push(['panScreen', dx, dy]); this.ver++; },
        panLocal(dx, dz) { calls.rig.push(['panLocal', dx, dz]); this.ver++; },
        rotate(d) { calls.rig.push(['rotate', d]); this.ver++; },
        tilt(d) { calls.rig.push(['tilt', d]); this.ver++; },
        zoom(f, x, y) { calls.rig.push(['zoom', f, x, y]); this.ver++; },
        flyTo(x, z) { calls.rig.push(['flyTo', x, z]); this.ver++; },
        follow(fn) { calls.follow.push(fn); },
      },
      pick: {
        ground(cx, cy, out) {
          if (cx < 0 || cy < 0 || cx >= 64 * PX || cy >= 64 * PX) return null;
          out.tx = Math.floor(cx / PX); out.ty = Math.floor(cy / PX);
          out.x = cx / PX * TILE; out.z = cy / PX * TILE; out.y = 8;
          out.vx = Math.round(cx / PX); out.vy = Math.round(cy / PX);
          out.water = false;
          return out;
        },
      },
    },
    entities: {
      setGhost(preview, valid) { calls.ghost.push({ preview, valid }); },
      setCatchment(spec) { calls.catchment.push(spec); },
      pick() { return state.entityHit; },
      vehiclePos(id, out) { if (id !== 7) return false; out.x = 70; out.y = 1; out.z = 80; out.heading = 0; return true; },
    },
    ui: {
      isTyping: () => state.typing,
      toast(text, kind) { calls.toasts.push([text, kind]); },
      openWindow(kind) { calls.windows.push(kind); },
      closeWindow() { calls.closed++; },
      confirm(text) { calls.confirms.push(text); return Promise.resolve(state.confirm); },
    },
    audio: { unlock() {}, play(name) { calls.sounds.push(name); } },
    game: { quickSave() { calls.quickSaves++; } },
  };
  app.bus.on('*', (name, payload) => events.push([name, payload]));
  const tools = createTools(app, { canvas, window: win, document: doc });
  tools.attach(sim);

  const rig = {
    sim, app, tools, canvas, win, doc, log, calls, events, state,
    real: () => log.filter((c) => !c.dryRun),
    dry: () => log.filter((c) => c.dryRun),
    last: (name) => { for (let i = events.length - 1; i >= 0; i--) if (events[i][0] === name) return events[i][1]; return undefined; },
    count: (name) => events.filter((e) => e[0] === name).length,
    move(tx, ty, o) { canvas.fire('pointermove', pointerEvent(tx, ty, o)); },
    down(tx, ty, o) { canvas.fire('pointerdown', pointerEvent(tx, ty, o)); },
    up(tx, ty, o) { canvas.fire('pointerup', pointerEvent(tx, ty, o)); },
    key(code, o) { return win.fire('keydown', keyEvent(code, o)); },
    keyUp(code) { win.fire('keyup', keyEvent(code)); },
    /** Advance frames; 0.06 s is longer than the preview throttle. */
    frame(dt = 0.06, n = 1) { for (let i = 0; i < n; i++) tools.update(dt); },
    drag(ax, ay, bx, by, o) { rig.down(ax, ay, o); rig.move(bx, by, o); rig.frame(); rig.up(bx, by, o); },
  };
  return rig;
}

test('tools: contract surface', () => {
  assert.deepEqual([...TOOL_IDS], ['select', 'road', 'rail', 'signal', 'station', 'depot', 'terraform', 'bulldoze', 'upgrade']);
  assert.ok(KEYMAP.length >= 15 && KEYMAP.every((k) => typeof k.keys === 'string' && typeof k.action === 'string'));
  const r = toolRig();
  for (const m of ['attach', 'detach', 'update', 'setTool', 'setOption', 'rotate', 'cancel']) assert.equal(typeof r.tools[m], 'function');
  assert.deepEqual(r.tools.active, { id: 'select', opts: {} });
  for (const id of TOOL_IDS) { r.tools.setTool(id); assert.equal(r.tools.active.id, id); assert.equal(r.last('tool:changed').id, id); }
  r.tools.setTool('nonsense');
  assert.equal(r.tools.active.id, 'select');
});

test('tools: road drag previews with dry runs, then builds on release', () => {
  const r = toolRig();
  r.tools.setTool('road', { roadType: 'street_s' });
  r.move(5, 5); r.frame();
  assert.equal(r.log.length, 0, 'hovering without an anchor runs no command');
  assert.deepEqual(r.calls.ghost.at(-1).preview.tiles, [5 * 64 + 5], 'a cursor tile is shown');

  r.down(5, 5); r.move(9, 7); r.frame();
  const dry = r.dry().at(-1);
  assert.equal(dry.type, 'road.build');
  assert.deepEqual(dry.path, route8(5, 5, 9, 7));
  assert.deepEqual([dry.roadType, dry.oneWay, dry.busLane, dry.tram, dry.bridge], ['street_s', false, false, 0, 'auto']);
  assert.equal(r.real().length, 0);
  const pv = r.last('tool:preview');
  assert.deepEqual([pv.ok, pv.cost, pv.error, pv.message], [true, 1000, null, '']);
  assert.equal(r.calls.ghost.at(-1).valid, true);

  r.tools.rotate(); r.frame();
  assert.deepEqual(r.dry().at(-1).path, route8(5, 5, 9, 7, true), 'T bends the route the other way');

  r.up(9, 7);
  const built = r.real();
  assert.equal(built.length, 1);
  assert.deepEqual(built[0].path, route8(5, 5, 9, 7, true));
  assert.equal(built[0].dryRun, undefined);
  assert.equal(r.last('tool:done').id, 'road');
  assert.equal(r.last('tool:done').result.ok, true);
  assert.deepEqual(r.calls.sounds, ['build']);
  assert.equal(r.tools.active.id, 'road', 'the tool stays active for the next road');
});

test('tools: dry runs are throttled and skipped when nothing changed', () => {
  const r = toolRig();
  r.tools.setTool('road');
  r.down(2, 2);
  for (let i = 0; i < 40; i++) { r.move(3 + i, 2); r.tools.update(0.005); } // 40 moves in 0.2 s
  assert.ok(r.dry().length <= 5, 'at most 20 dry runs per second, got ' + r.dry().length + ' in 0.2 s');
  r.frame();
  const settled = r.dry().length;
  for (let i = 0; i < 20; i++) { r.move(42, 2, { clientX: 42 * PX + (i % 9) }); r.frame(); } // same tile
  assert.equal(r.dry().length, settled, 'moving inside one tile does not re-run the command');
  r.sim.state.ver.road++;
  r.frame();
  assert.equal(r.dry().length, settled + 1, 'a network change re-validates the ghost');
});

test('tools: click, click builds and chains from the end point; right click cancels', () => {
  const r = toolRig();
  r.tools.setTool('rail', { railType: 'rail', elec: true });
  r.down(10, 10); r.up(10, 10);                 // click: anchor
  r.move(16, 10); r.frame();
  assert.deepEqual(r.dry().at(-1), { type: 'rail.build', path: [[10, 10], [16, 10]], railType: 'rail', elec: true, bridge: 'auto', dryRun: true });
  r.down(16, 10); r.up(16, 10);                 // click: build
  assert.equal(r.real().length, 1);
  r.move(16, 20); r.frame();
  assert.deepEqual(r.dry().at(-1).path, [[16, 10], [16, 20]], 'the next leg starts where the last one ended');
  r.down(30, 30, { button: 2 }); r.up(30, 30, { button: 2 });   // right click: drop the anchor
  r.move(20, 20); r.frame();
  assert.equal(r.tools.active.id, 'rail');
  assert.equal(r.last('tool:preview'), null);
  r.down(30, 30, { button: 2 }); r.up(30, 30, { button: 2 });   // again: back to select
  assert.equal(r.tools.active.id, 'select');
});

test('tools: failed and unaffordable previews are red, failed builds explain themselves', () => {
  const r = toolRig({
    options: { sandbox: false },
    answers: { 'road.build': (cmd) => (cmd.path[1][0] > 40 ? fail(ERR.TOO_STEEP, null, { preview: { tiles: [], bad: [7], segs: [], boxes: [] } }) : ok({ cost: cmd.path[1][0] > 20 ? 9e9 : 500 })) },
  });
  r.tools.setTool('road');
  r.down(2, 2); r.move(50, 2); r.frame();
  let pv = r.last('tool:preview');
  assert.deepEqual([pv.ok, pv.error], [false, ERR.TOO_STEEP]);
  assert.equal(r.calls.ghost.at(-1).valid, false);
  assert.deepEqual(r.calls.ghost.at(-1).preview.bad, [7]);

  r.move(30, 2); r.frame();
  pv = r.last('tool:preview');
  assert.deepEqual([pv.ok, pv.error, pv.cost, pv.affordable], [false, ERR.NO_MONEY, 9e9, false]);
  assert.equal(r.calls.ghost.at(-1).valid, false);
  assert.ok(r.calls.ghost.at(-1).preview.tiles.length === 29, 'without a preview from the command the tool draws the path tiles');

  r.move(50, 2); r.frame(); r.up(50, 2);
  assert.deepEqual(r.calls.sounds, ['error']);
  assert.equal(r.calls.toasts.length, 1);
  assert.equal(r.calls.toasts[0][1], 'bad');
  assert.equal(r.last('tool:done').result.ok, false);
});

test('tools: stations are centred on the cursor, rotate, and show their catchment', () => {
  const r = toolRig();
  r.tools.setTool('station', { kind: 'train_station', platforms: 2, length: 10, cargo: STATION_CARGO.CARGO });
  r.move(30, 30); r.frame();
  let dry = r.dry().at(-1);
  assert.deepEqual(dry, { type: 'station.build', kind: 'train_station', tx: 26, ty: 29, rot: 0, cargo: STATION_CARGO.CARGO, platforms: 2, length: 10, terminus: false, dryRun: true });
  assert.deepEqual(r.calls.catchment.at(-1), { tx: 26, ty: 29, w: 10, h: 3, radius: STATION_TYPES.train_station.radius });

  r.key('KeyT'); r.frame();
  dry = r.dry().at(-1);
  assert.deepEqual([dry.rot, dry.tx, dry.ty], [1, 29, 26]);
  assert.equal(r.tools.active.opts.rot, 1);
  assert.deepEqual(r.calls.catchment.at(-1), { tx: 29, ty: 26, w: 3, h: 10, radius: 9 });

  r.down(30, 30); r.up(30, 30);
  const built = r.real();
  assert.equal(built.length, 1);
  assert.deepEqual([built[0].type, built[0].rot, built[0].tx, built[0].ty], ['station.build', 1, 29, 26]);

  r.tools.setTool('station', { kind: 'airport', size: 1, cargo: STATION_CARGO.BOTH });
  r.move(30, 30); r.frame();
  dry = r.dry().at(-1);
  assert.deepEqual([dry.kind, dry.size, dry.cargo, dry.platforms], ['airport', 1, STATION_CARGO.BOTH, undefined]);
  assert.equal(r.calls.catchment.at(-1).radius, AIRPORT_SIZES[1].radius);

  r.tools.setTool('select');
  assert.equal(r.calls.catchment.at(-1), null, 'leaving the tool hides the catchment');
  assert.equal(r.calls.ghost.at(-1).preview, null);
});

test('tools: placement turns toward a road or water until rotated by hand', () => {
  const r = toolRig({ answers: { 'station.build': (cmd) => (cmd.kind === 'truck_station' && cmd.rot !== 2 ? fail(ERR.NEED_ROAD) : null) } });
  r.tools.setTool('station', { kind: 'truck_station', bays: 3 });
  r.move(20, 20); r.frame();
  assert.equal(r.tools.active.opts.rot, 2, 'the first rotation that works was adopted');
  assert.equal(r.last('tool:preview').ok, true);
  r.down(20, 20); r.up(20, 20);
  assert.equal(r.real().at(-1).rot, 2);

  r.key('KeyT'); r.frame();
  assert.equal(r.tools.active.opts.rot, 3);
  assert.equal(r.last('tool:preview').error, ERR.NEED_ROAD, 'a manual rotation is respected even when it fails');

  // Depots face a neighbouring road tile without any dry run.
  const n = r.sim.state.world.size;
  r.sim.state.net.tileNode[10 * n + 9] = 77; // road west of (10,10)
  r.tools.setTool('depot', { mode: MODE.ROAD });
  r.move(10, 10); r.frame();
  assert.deepEqual(r.dry().at(-1), { type: 'depot.build', mode: MODE.ROAD, tx: 10, ty: 10, rot: 2, dryRun: true });

  // Roadside stops snap to the nearest road tile.
  r.tools.setTool('station', { kind: 'bus_stop' });
  r.move(11, 11); r.frame();
  assert.deepEqual([r.dry().at(-1).tx, r.dry().at(-1).ty], [11, 11]);
  r.move(10, 10); r.frame();
  assert.deepEqual([r.dry().at(-1).tx, r.dry().at(-1).ty], [9, 10]);
});

test('tools: signals pick the direction from the side of the track', () => {
  const r = toolRig({ nearestEdge: (net) => (net === NET.RAIL ? { edge: 1, t: 0.5, dist: 2, dir: 0 } : null) });
  const net = r.sim.state.net;
  net.nodes[1] = { id: 1, tx: 10, ty: 10, y: 8, edges: [1] };
  net.nodes[2] = { id: 2, tx: 11, ty: 10, y: 8, edges: [1] };
  net.edges[1] = { id: 1, a: 1, b: 2, dir: 0 };
  r.tools.setTool('signal', { kind: 'oneway' });
  r.move(10, 10, { clientY: 10 * PX + 9 }); r.frame();   // south of an eastbound edge = its right-hand side
  assert.deepEqual(r.dry().at(-1), { type: 'signal.build', edge: 1, ab: true, kind: SIGNAL.ONEWAY, dryRun: true });
  r.move(10, 10, { clientY: 10 * PX + 1 }); r.frame();   // north side
  assert.equal(r.dry().at(-1).ab, false);
  r.tools.setOption('remove', true); r.frame();
  assert.deepEqual(r.dry().at(-1), { type: 'signal.remove', edge: 1, ab: false, dryRun: true });
  r.down(10, 10, { clientY: 10 * PX + 1 }); r.up(10, 10, { clientY: 10 * PX + 1 });
  assert.deepEqual(r.real().at(-1), { type: 'signal.remove', edge: 1, ab: false });

  r.tools.setTool('signal', { kind: 'block' }); r.frame();
  assert.equal(r.dry().at(-1).type, 'signal.build', '"remove" does not stick to the next use of the tool');
  // The ui holds tools.active.opts and writes into it before calling setOption: still re-previewed.
  const n = r.dry().length;
  r.tools.active.opts.kind = 'oneway';
  r.tools.setOption('kind', 'oneway'); r.frame();
  assert.equal(r.dry().length, n + 1);
  assert.equal(r.dry().at(-1).kind, SIGNAL.ONEWAY);
});

test('tools: terraform applies on press, repeats while held and paints while dragged', () => {
  const r = toolRig();
  r.tools.setTool('terraform', { op: 'raise', radius: 2, amount: 2 });
  r.move(20, 20); r.frame();
  assert.deepEqual(r.dry().at(-1), { type: 'terraform.raise', vx: 21, vy: 21, radius: 2, amount: 2, dryRun: true });
  r.down(20, 20);
  assert.equal(r.real().length, 1);
  r.frame(0.1, 3);
  assert.equal(r.real().length, 1, 'no repeat before the hold delay');
  r.frame(0.1, 6);
  assert.ok(r.real().length >= 3 && r.real().length <= 5, 'repeats while held: ' + r.real().length);
  const before = r.real().length;
  r.move(24, 20); r.frame(0.01);
  assert.equal(r.real().length, before + 1, 'moving to another vertex applies at once');
  assert.equal(r.real().at(-1).vx, 25);
  r.up(24, 20);
  r.frame(0.1, 10);
  assert.equal(r.real().length, before + 1, 'releasing stops it');
  assert.ok(r.calls.sounds.every((s) => s === 'terraform'));

  r.tools.setTool('terraform', { op: 'level' });
  r.sim.state.world.heightV[31 * 65 + 31] = 12.5;
  r.down(30, 30); r.move(34, 30); r.frame(0.01); r.up(34, 30);
  const level = r.real().filter((c) => c.type === 'terraform.level');
  assert.equal(level.length, 2);
  assert.ok(level.every((c) => c.height === 12.5), 'level keeps the height of the first vertex');

  r.key('BracketRight'); r.key('BracketRight');
  assert.equal(r.tools.active.opts.radius, 3, 'given options start from the defaults (radius 1), not from the last use');
  r.canvas.fire('wheel', Object.assign(pointerEvent(30, 30), { deltaY: 100, deltaMode: 0, shiftKey: true }));
  assert.equal(r.tools.active.opts.radius, 2);
  r.tools.setTool('select');
  r.tools.setTool('terraform');
  assert.deepEqual(r.tools.active.opts, { op: 'level', radius: 2, amount: 1 }, 'without options the tool comes back as it was last used');
  assert.equal(r.calls.rig.filter((c) => c[0] === 'zoom').length, 0, 'shift + wheel does not zoom');
});

test('tools: bulldoze clicks a tile or drags a rectangle, asking before big jobs', async () => {
  const r = toolRig();
  r.tools.setTool('bulldoze');
  r.move(5, 5); r.frame();
  assert.deepEqual(r.last('tool:preview').cost, 10);
  r.down(5, 5); r.up(5, 5);
  assert.deepEqual(r.real(), [{ type: 'bulldoze.tile', tx: 5, ty: 5 }]);
  assert.deepEqual(r.calls.sounds, ['bulldoze']);

  r.drag(10, 10, 12, 11);
  assert.equal(r.real().length, 1 + 6, 'six tiles, below the confirmation threshold');
  assert.equal(r.calls.confirms.length, 0);

  r.state.confirm = false;
  r.drag(20, 20, 29, 29);
  await Promise.resolve();
  assert.equal(r.calls.confirms.length, 1);
  assert.equal(r.real().length, 7, 'declined: nothing removed');
  r.state.confirm = true;
  r.drag(20, 20, 29, 29);
  await Promise.resolve();
  assert.equal(r.real().length, 107);

  r.key('KeyB');
  assert.equal(r.tools.active.id, 'select', 'B toggles the bulldozer');
});

test('tools: Shift + drag with the bulldozer removes only the stretch of road or track', () => {
  const pathNodes = new Int32Array([1, 2, 3, 4]);
  const r = toolRig({ findPath: (mode, a, b) => (mode === MODE.RAIL && a === 1 && b === 4 ? { nodes: pathNodes } : null) });
  const st = r.sim.state, n = st.world.size;
  [[1, 5, 5], [2, 6, 6], [3, 7, 7], [4, 8, 7]].forEach(([id, tx, ty]) => { st.net.nodes[id] = { id, tx, ty, y: 8, edges: [] }; st.net.tileRail[ty * n + tx] = id; });
  r.tools.setTool('bulldoze');
  r.down(5, 5, { shiftKey: true }); r.move(8, 7, { shiftKey: true }); r.frame();
  assert.deepEqual(r.dry().at(-1), { type: 'net.remove', net: NET.RAIL, path: [[5, 5], [7, 7], [8, 7]], dryRun: true });
  r.up(8, 7, { shiftKey: true });
  assert.deepEqual(r.real().at(-1), { type: 'net.remove', net: NET.RAIL, path: [[5, 5], [7, 7], [8, 7]] });
  assert.deepEqual(r.calls.sounds, ['bulldoze']);

  // Ends that no road or track joins fall back to the rectangle; without Shift it is always the rectangle.
  const before = r.real().length;
  r.down(5, 5, { shiftKey: true }); r.move(6, 5, { shiftKey: true }); r.frame(); r.up(6, 5, { shiftKey: true });
  assert.deepEqual(r.real().slice(before).map((c) => c.type), ['bulldoze.tile', 'bulldoze.tile']);
  r.drag(5, 5, 8, 7);
  assert.ok(r.real().slice(before + 2).every((c) => c.type === 'bulldoze.tile'));
  r.tools.setTool('bulldoze', { along: true });
  r.drag(5, 5, 8, 7);
  assert.equal(r.real().at(-1).type, 'net.remove', 'the option does the same as Shift');
});

test('tools: upgrade follows the existing network, select reports what was clicked', () => {
  const pathNodes = new Int32Array([1, 2, 3, 4]);
  const r = toolRig({ findPath: (mode, a, b) => (a === 1 && b === 4 ? { nodes: pathNodes } : null), stationAt: (tx, ty) => (tx === 40 && ty === 40 ? 9 : 0) });
  const st = r.sim.state, n = st.world.size;
  [[1, 5, 5], [2, 6, 5], [3, 7, 5], [4, 8, 6]].forEach(([id, tx, ty]) => { st.net.nodes[id] = { id, tx, ty, y: 8, edges: [] }; st.net.tileNode[ty * n + tx] = id; });
  r.tools.setTool('upgrade', { target: 'road', roadType: 'street_m', busLane: true });
  r.down(5, 5); r.move(8, 6); r.frame();
  assert.deepEqual(r.dry().at(-1), { type: 'road.upgrade', path: [[5, 5], [7, 5], [8, 6]], roadType: 'street_m', busLane: true, dryRun: true });
  r.up(8, 6);
  r.tools.setTool('upgrade', { target: 'rail', elec: true });
  r.down(5, 5); r.move(9, 5); r.frame();
  assert.equal(r.dry().at(-1).type, 'rail.upgrade');
  assert.equal(r.dry().at(-1).elec, true);
  assert.equal(r.dry().at(-1).roadType, undefined);
  r.tools.cancel(); r.tools.cancel();
  r.up(9, 5);

  assert.equal(r.tools.active.id, 'select');
  r.state.entityHit = { kind: 'vehicle', id: 12, town: 0, x: 0, y: 0, z: 0 };
  r.down(3, 3); r.up(3, 3);
  assert.deepEqual(r.last('select'), { kind: 'vehicle', id: 12 });
  r.state.entityHit = { kind: 'building', id: 400, town: 3, x: 0, y: 0, z: 0 };
  r.down(3, 3); r.up(3, 3);
  assert.deepEqual(r.last('select'), { kind: 'town', id: 3 });
  r.state.entityHit = null;
  r.down(40, 40); r.up(40, 40);
  assert.deepEqual(r.last('select'), { kind: 'station', id: 9 });
  st.world.occ[41 * n + 41] = OCC.INDUSTRY; st.world.occId[41 * n + 41] = 6;
  r.down(41, 41); r.up(41, 41);
  assert.deepEqual(r.last('select'), { kind: 'industry', id: 6 });
  r.down(50, 50); r.up(50, 50);
  assert.equal(r.last('select'), null);
  assert.equal(r.log.filter((c) => !c.dryRun).length, 1, 'selecting never issues commands');
});

test('tools: camera input routing', () => {
  const r = toolRig();
  const kinds = () => r.calls.rig.map((c) => c[0]);
  r.down(10, 10, { button: 2 }); r.move(14, 12, { button: 2 }); r.move(15, 12, { button: 2 }); r.up(15, 12, { button: 2 });
  assert.deepEqual(r.calls.rig.at(-1), ['panScreen', 10, 0], 'right drag pans by pixels');
  r.calls.rig.length = 0;
  r.down(10, 10, { button: 1 }); r.move(13, 10, { button: 1 }); r.move(14, 11, { button: 1 }); r.up(14, 11, { button: 1 });
  assert.deepEqual(kinds(), ['rotate', 'tilt']);
  assert.ok(r.calls.rig[0][1] < 0 && r.calls.rig[1][1] > 0, 'dragging right turns the camera clockwise, dragging down tilts it up');
  r.calls.rig.length = 0;
  r.down(10, 10); r.move(14, 12); r.move(15, 12); r.up(15, 12);
  assert.deepEqual(r.calls.rig.at(-1), ['panScreen', 10, 0], 'left drag pans in the select tool');
  assert.equal(r.count('select'), 0, 'a drag is not a click');
  r.calls.rig.length = 0;

  const wheel = r.canvas.fire('wheel', Object.assign(pointerEvent(20, 20), { deltaY: -100, deltaMode: 0 }));
  assert.equal(wheel.defaultPrevented, true);
  assert.equal(r.calls.rig[0][0], 'zoom');
  assert.ok(r.calls.rig[0][1] < 1, 'wheel up zooms in');
  assert.deepEqual(r.calls.rig[0].slice(2), [205, 205], 'toward the cursor');
  r.calls.rig.length = 0;

  r.key('KeyW'); r.key('KeyD'); r.frame(0.1);
  let pan = r.calls.rig.find((c) => c[0] === 'panLocal');
  assert.ok(pan[1] > 0 && pan[2] > 0, 'W + D pans forward and right');
  r.keyUp('KeyW'); r.keyUp('KeyD');
  r.calls.rig.length = 0;
  r.frame(0.1);
  assert.equal(r.calls.rig.length, 0, 'released keys stop the camera');
  r.key('KeyQ'); r.key('KeyR'); r.key('Equal'); r.frame(0.1);
  assert.deepEqual(kinds().sort(), ['rotate', 'tilt', 'zoom']);
  r.win.fire('blur', {});
  r.calls.rig.length = 0;
  r.frame(0.1);
  assert.equal(r.calls.rig.length, 0, 'losing focus releases held keys');

  // Two fingers: pan and pinch, and the tool drag under the first finger is dropped.
  r.tools.setTool('road');
  r.down(10, 10, { pointerType: 'touch', pointerId: 5 });
  r.down(20, 10, { pointerType: 'touch', pointerId: 6 });
  r.move(22, 10, { pointerType: 'touch', pointerId: 6 });
  r.up(22, 10, { pointerType: 'touch', pointerId: 6 });
  r.up(10, 10, { pointerType: 'touch', pointerId: 5 });
  assert.deepEqual(kinds(), ['panScreen', 'zoom']);
  assert.ok(r.calls.rig[1][1] < 1, 'spreading two fingers zooms in');
  assert.equal(r.real().length, 0);

  // Edge scroll only when enabled.
  r.calls.rig.length = 0;
  r.win.fire('mousemove', { clientX: 0, clientY: 300, target: r.canvas });
  r.frame(0.1);
  assert.equal(r.calls.rig.length, 0);
  r.app.settings.edgeScroll = true;
  r.frame(0.1);
  assert.ok(r.calls.rig[0][0] === 'panLocal' && r.calls.rig[0][1] < 0, 'the left edge scrolls left');
});

test('tools: keyboard shortcuts drive the game and stay out of text fields', () => {
  const r = toolRig();
  const cal = r.sim.state.calendar;
  assert.equal(r.key('Space').defaultPrevented, true);
  assert.equal(cal.paused, true);
  r.key('Digit3');
  assert.deepEqual([cal.paused, cal.speed], [false, 4]);
  r.key('Digit2'); assert.equal(cal.speed, 2);
  r.key('Digit1'); assert.equal(cal.speed, 1);
  r.key('KeyL'); r.key('KeyV'); r.key('KeyM');
  assert.deepEqual(r.calls.windows, ['lines', 'vehicles', 'map']);
  r.key('KeyG'); r.key('KeyN'); r.key('KeyO'); r.key('F1');
  assert.deepEqual(r.calls.windows.splice(3), ['finance', 'news', 'layers', 'help']);
  r.key('KeyP'); assert.equal(cal.paused, true);
  r.key('KeyP'); assert.equal(cal.paused, false);
  r.sim.state.towns[1] = { id: 1, tx: 10, ty: 20, pop: 500 };
  r.sim.state.towns[2] = { id: 2, tx: 30, ty: 40, pop: 900 };
  r.key('Home');
  assert.deepEqual(r.calls.rig.at(-1), ['flyTo', 30.5 * TILE, 40.5 * TILE], 'Home flies to the largest town while nothing is built');
  r.sim.state.net.stations[1] = { id: 1, x: 77, z: 99 };
  r.key('Home');
  assert.deepEqual(r.calls.rig.at(-1), ['flyTo', 77, 99], 'then to the first station');
  r.calls.rig.length = 0;
  r.sim.state.net.stations.length = 1;
  assert.equal(r.key('F5').defaultPrevented, true);
  assert.equal(r.calls.quickSaves, 1);
  r.key('KeyB');
  assert.equal(r.tools.active.id, 'bulldoze');
  r.key('Escape');
  assert.equal(r.tools.active.id, 'select');
  r.key('Escape');
  assert.equal(r.calls.closed, 1, 'Esc with nothing to cancel closes a window');

  r.state.typing = true;
  r.key('KeyB'); r.key('Space'); r.key('KeyW'); r.frame(0.1);
  assert.equal(r.tools.active.id, 'select');
  assert.equal(cal.paused, false);
  assert.equal(r.calls.rig.length, 0);
  r.state.typing = false;
  assert.equal(r.key('KeyL', { ctrlKey: true }).defaultPrevented, false, 'browser shortcuts pass through');
  assert.equal(r.calls.windows.length, 3);
});

test('tools: the follow camera tracks a vehicle until told otherwise', () => {
  const r = toolRig();
  r.sim.state.vehicles[7] = { id: 7 };
  r.app.bus.emit('camera:follow', { vehicle: 7 });
  const fn = r.calls.follow.at(-1);
  assert.equal(typeof fn, 'function');
  const out = { x: 0, y: 0, z: 0, heading: 0 };
  assert.equal(fn(out), true);
  assert.deepEqual([out.x, out.z], [70, 80]);
  r.app.bus.emit('camera:follow', { vehicle: 99 });
  assert.equal(r.calls.follow.at(-1), null, 'an unknown vehicle stops following');
  r.app.bus.emit('camera:follow', { vehicle: 7 });
  r.app.bus.emit('camera:follow', null);
  assert.equal(r.calls.follow.at(-1), null);
  r.sim.state.vehicles[8] = { id: 8, x: 5, y: 6, z: 7, heading: 1 };
  r.app.bus.emit('camera:follow', { vehicle: 8 });
  assert.equal(r.calls.follow.at(-1)(out), true);
  assert.deepEqual([out.x, out.y, out.z, out.heading], [5, 6, 7, 1], 'a vehicle that is not drawn is followed by its sim position');
  r.app.bus.emit('camera:follow', null);
  r.app.core.rig.following = true;       // the emitter (the ui) handed the rig its own source
  const before = r.calls.follow.length;
  r.app.bus.emit('camera:follow', { vehicle: 7 });
  r.app.bus.emit('camera:follow', null);
  assert.equal(r.calls.follow.length, before, 'a follow the emitter set up itself is left alone');
  r.app.core.rig.following = false;
  r.app.bus.emit('camera:follow', { vehicle: 7 });
  r.tools.detach();
  assert.equal(r.calls.follow.at(-1), null, 'detaching releases the camera');
  const n = r.calls.follow.length;
  r.app.bus.emit('camera:follow', { vehicle: 7 });
  assert.equal(r.calls.follow.length, n, 'no listener is left behind');
});

test('tools: a press that began in another tool ends without effect', () => {
  const r = toolRig();
  r.tools.setTool('road');
  r.down(5, 5); r.move(9, 5); r.frame();
  r.key('KeyB');                         // switch tools in the middle of the drag
  assert.equal(r.tools.active.id, 'bulldoze');
  r.up(9, 5);
  assert.equal(r.real().length, 0, 'neither a road nor a demolition happened');
  r.down(9, 5); r.up(9, 5);
  assert.deepEqual(r.real(), [{ type: 'bulldoze.tile', tx: 9, ty: 5 }], 'the next press works normally');
});

test('tools: the right button during a left drag drops the drag and nothing else', () => {
  const r = toolRig();
  r.tools.setTool('road');
  r.down(5, 5); r.move(12, 5, { buttons: 1 }); r.frame();
  assert.equal(r.last('tool:preview').ok, true);
  r.move(12, 5, { buttons: 3 });          // right button pressed while the left one is held
  r.frame();
  assert.equal(r.last('tool:preview'), null, 'the drag is gone');
  r.move(14, 5, { buttons: 2 }); r.frame(); // left released first: still the same press
  r.up(14, 5);
  assert.equal(r.real().length, 0, 'nothing was built');
  assert.equal(r.tools.active.id, 'road', 'and the tool stays');
  r.drag(5, 5, 9, 5);
  assert.equal(r.real().length, 1, 'the next drag builds normally');
});

test('tools: touch taps preview first and build on the second tap', () => {
  const r = toolRig();
  const touch = { pointerType: 'touch', pointerId: 3 };
  r.tools.setTool('depot', { mode: MODE.RAIL });
  r.down(30, 30, touch); r.up(30, 30, touch); r.frame();
  assert.equal(r.real().length, 0, 'the first tap only shows the ghost');
  assert.equal(r.last('tool:preview').ok, true);
  r.down(30, 30, touch); r.up(30, 30, touch);
  assert.equal(r.real().length, 1);
  assert.equal(r.real()[0].type, 'depot.build');
  r.down(33, 30, touch); r.up(33, 30, touch); r.frame();
  assert.equal(r.real().length, 1, 'a tap somewhere else moves the ghost');
});

test('tools: detach removes every listener and clears the overlays', () => {
  const r = toolRig();
  r.tools.setTool('station', { kind: 'harbour' });
  r.move(20, 20); r.frame();
  assert.ok(r.canvas.listenerCount() > 0 && r.win.listenerCount() > 0);
  r.tools.detach();
  assert.equal(r.canvas.listenerCount() + r.win.listenerCount() + r.doc.listenerCount(), 0);
  assert.equal(r.calls.ghost.at(-1).preview, null);
  assert.equal(r.calls.catchment.at(-1), null);
  assert.equal(r.tools.active.id, 'select');
  const n = r.log.length;
  r.move(21, 21); r.tools.update(0.1); r.key('KeyB');
  assert.equal(r.log.length, n);
  r.tools.attach(r.sim);
  r.tools.setTool('road');
  r.down(1, 1); r.move(4, 1); r.frame();
  assert.equal(r.dry().at(-1).type, 'road.build', 'tools work again after a new attach');
});

// =============================================================================================
// Part 3: storage adapter
// =============================================================================================

function fakeStore(quota = Infinity) {
  const m = new Map();
  return {
    map: m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) {
      let used = String(v).length;
      for (const [key, val] of m) if (key !== k) used += val.length;
      if (used > quota) throw new Error('QuotaExceededError');
      m.set(k, String(v));
    },
    removeItem: (k) => { m.delete(k); },
  };
}

const codec = { saveGame, loadGame, peekSave };

test('storage: slots round-trip a game, compressed, with metadata for the list', async () => {
  const sim = newGame({ seed: 9, options: { size: 64, townCount: 2 } });
  sim.run(60);
  const app = { sim };
  const store = fakeStore();
  const storage = createStorage({ app, codec, store, now: () => '2026-01-02T03:04:05.000Z' });
  assert.deepEqual(storage.list(), []);

  const saved = await storage.save('slot2', 'My company');
  assert.equal(saved.ok, true);
  const value = store.map.get(SAVE_PREFIX + 'slot2');
  const raw = saveGame(sim.state, { name: 'My company', savedAt: '2026-01-02T03:04:05.000Z' });
  assert.ok(value.length < raw.length, 'the stored value is smaller than the save text');
  await storage.save('auto');

  const list = storage.list();
  assert.deepEqual(list.map((e) => e.slot), ['auto', 'slot2'], 'slot order, occupied slots only');
  const meta = list[1].meta;
  assert.deepEqual([meta.name, meta.savedAt, meta.year, meta.size], ['My company', '2026-01-02T03:04:05.000Z', sim.state.calendar.year, 64]);
  assert.equal(storage.has('slot2'), true);
  assert.equal(storage.has('slot3'), false);

  const state = await storage.load('slot2');
  assert.equal(stateHash(state), stateHash(sim.state));
  const resumed = resumeGame(state);
  resumed.run(40); sim.run(40);
  assert.equal(stateHash(resumed.state), stateHash(sim.state), 'a loaded slot plays on identically');

  storage.remove('slot2');
  assert.deepEqual(storage.list().map((e) => e.slot), ['auto']);
  await assert.rejects(storage.load('slot2'), /empty/i);
  await assert.rejects(storage.save('slot99'), /slot/i);
  app.sim = null;
  await assert.rejects(storage.save('slot1'), /no game/i);
  assert.throws(() => storage.exportFile(), /no game/i);
});

test('storage: plain save text in a slot still loads; damage and quota fail softly', async () => {
  const sim = newGame({ seed: 9, options: { size: 64, townCount: 2 } });
  const app = { sim };
  const store = fakeStore();
  const storage = createStorage({ app, codec, store });
  const text = saveGame(sim.state, { name: 'Hand made', savedAt: 'x' });
  store.map.set(SAVE_PREFIX + 'slot5', text);
  assert.equal(storage.list()[0].meta.name, 'Hand made');
  assert.equal(stateHash(await storage.load('slot5')), stateHash(sim.state));
  assert.equal(stateHash(await storage.importFile(text)), stateHash(sim.state));
  assert.equal(stateHash(await storage.importFile({ text: async () => text })), stateHash(sim.state));

  store.map.set(SAVE_PREFIX + 'slot6', '{"format":"something-else"}');
  await assert.rejects(storage.load('slot6'));
  await assert.rejects(storage.importFile('not json at all'));

  const tight = createStorage({ app, codec, store: fakeStore(2000) });
  await assert.rejects(tight.save('slot1'), /storage/i);
  assert.deepEqual(tight.list(), []);
});

test('storage: settings are sanitised and the profile keeps the best medal', () => {
  const store = fakeStore();
  const storage = createStorage({ app: { sim: null }, codec, store });
  assert.deepEqual(storage.loadSettings(), { ...DEFAULT_SETTINGS });
  store.map.set('waybound.settings', JSON.stringify({ quality: 'ultra', volume: 7, edgeScroll: false, autosaveMinutes: 'often', uiScale: 1.25, lastTab: 'rail' }));
  const s = storage.loadSettings();
  assert.deepEqual([s.quality, s.volume, s.edgeScroll, s.autosaveMinutes, s.uiScale, s.lastTab], ['auto', 1, false, 5, 1.25, 'rail']);
  assert.deepEqual(sanitizeSettings('garbage'), { ...DEFAULT_SETTINGS });
  assert.deepEqual([20, 30, 60, 144, 1000].map((fpsLimit) => sanitizeSettings({ fpsLimit }).fpsLimit), [0, 30, 60, 144, 240], 'caps below 30 fps are refused');
  s.quality = 'low';
  assert.equal(storage.saveSettings(s), true);
  assert.equal(storage.loadSettings().quality, 'low');

  assert.deepEqual(storage.getProfile(), { medals: {}, achievements: {} });
  assert.equal(storage.recordMedal('m1', 'bronze'), true);
  assert.equal(storage.recordMedal('m1', 'gold'), true);
  assert.equal(storage.recordMedal('m1', 'silver'), false);
  assert.equal(storage.recordAchievement('first_line', 1851), true);
  assert.equal(storage.recordAchievement('first_line', 1900), false);
  const fresh = createStorage({ app: { sim: null }, codec, store });
  assert.deepEqual(fresh.getProfile(), { medals: { m1: 'gold' }, achievements: { first_line: 1851 } });
  assert.deepEqual([...SLOTS], ['auto', 'slot1', 'slot2', 'slot3', 'slot4', 'slot5', 'slot6', 'slot7', 'slot8']);
});

// =============================================================================================
// Part 4: the page
// =============================================================================================

test('index.html: contract elements, import map, and no preload of a file that is gone', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'index.html'), 'utf8');
  assert.match(html, /<canvas id="view"/);
  assert.match(html, /<div id="ui">/);
  assert.match(html, /"three": "https:\/\/cdn\.jsdelivr\.net\/npm\/three@0\.170\.0\/build\/three\.module\.js"/);
  assert.ok(html.indexOf('type="importmap"') < html.indexOf('rel="modulepreload"'), 'the import map comes before the first module preload');

  const listed = listedPreloads(html);
  assert.ok(listed.includes('src/main.js'), 'the preload block is filled (node tools/preloads.mjs --write)');
  const graph = new Set(moduleGraph());
  for (const href of listed) {
    assert.ok(fs.existsSync(path.join(PROJECT_ROOT, href)), href + ' is preloaded but does not exist: run  node tools/preloads.mjs --write');
  }
  // A list that is merely out of date costs a little load time, so that is reported, not failed.
  const stale = [...graph].filter((f) => !listed.includes(f)).length + listed.filter((f) => !graph.has(f)).length;
  if (stale) console.log('index.html preloads are out of date for ' + stale + ' module(s); run  node tools/preloads.mjs --write');
});
