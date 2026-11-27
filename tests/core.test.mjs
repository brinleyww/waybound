// Tests for the architect-owned sim core (src/sim/core/**, src/shared/**, src/sim/index.js).
// Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';

import * as core from '../src/sim/core/index.js';
import {
  TILE, DT, MAX_STEPS_PER_FRAME, LEDGER, LEDGER_COUNT, LEDGER_NAMES, OCC, MODE, ERR, CARGO, CARGO_ID, INDUSTRY_TYPES,
  CARGO_CLASS_COUNT, CLIMATE, BODY, ROAD_TYPES, RAIL_TYPES, BRIDGE_TYPES, STATION_TYPES, DEPOT_TYPES, DIFFICULTY,
  rngCreate, rngU32, rngFloat, rngInt, rngFork, rngShuffle, rngWeighted,
  Events, allocId, tableAdd, tableRemove, tableGet, tableCount, tableList,
  createState, normalizeOptions, buildingAdd, buildingRemove, buildingTouch,
  heightAt, tileHeight, tileSlope, isBuildable, setOcc, clearOcc, markTileDirty, markVertexDirty, chunksPerSide,
  isNavigable, waterDepth, isVertexLocked, surfaceAt, tileIdx, vertIdx,
  encodeState, decodeState, cloneState, stateHash, encodeTyped, decodeTyped,
  createSim, ok, fail, sliceStart, sliceEnd,
  route8, expandPath8, dir8Of, lineTiles, wrapAngle, lerpAngle, MinHeap, octile,
  hash2, hash01, valueNoise2, fbm2, hashString,
  cargoAvailable, industryAvailable, townGoods, producersOf, consumersOf,
} from '../src/sim/core/index.js';
import { makeFlatWorld, createTestSim } from '../src/sim/core/testkit.js';
import { createGame, newGame, newGameSteps, resumeGame, MODULES } from '../src/sim/index.js';
import { saveGame, loadGame, peekSave } from '../src/sim/company/index.js';

test('barrel exports are unambiguous and complete', async () => {
  // A name exported by two core files would silently vanish from the barrel (export * conflict).
  const files = ['constants', 'cargo', 'rng', 'events', 'ids', 'grid', 'state', 'commands', 'serialize', 'sim'].map((f) => '../src/sim/core/' + f + '.js')
    .concat(['../src/shared/math.js', '../src/shared/noise.js']);
  const seen = new Map();
  for (const f of files) {
    const mod = await import(f);
    for (const name of Object.keys(mod)) {
      assert.ok(!seen.has(name), name + ' is exported by both ' + seen.get(name) + ' and ' + f);
      seen.set(name, f);
      assert.ok(name in core, 'missing barrel export ' + name);
    }
  }
  assert.equal(Object.keys(core).length, seen.size);
});

test('every module stub loads and exposes its factory', async () => {
  const expected = {
    '../src/sim/world/index.js': ['install'],
    '../src/sim/network/index.js': ['install'],
    '../src/sim/economy/index.js': ['install'],
    '../src/sim/vehicles/index.js': ['install', 'VEHICLE_MODELS', 'modelByKey', 'RFLAG', 'RENDER_STRIDE'],
    '../src/sim/company/index.js': ['install', 'MISSIONS', 'ACHIEVEMENTS', 'TUTORIAL_STEPS', 'saveGame', 'loadGame', 'peekSave', 'formatMoney', 'formatDate', 'shouldAutosave'],
    '../src/render/core/index.js': ['createRenderCore', 'QUALITY_PRESETS', 'GOVERNOR'],
    '../src/render/entities/index.js': ['createEntityRenderer'],
    '../src/ui/index.js': ['createUI', 'WINDOW_KINDS'],
    '../src/ui/audio.js': ['createAudio', 'SOUNDS'],
    '../src/tools/index.js': ['createTools', 'TOOL_IDS', 'KEYMAP'],
  };
  for (const [file, names] of Object.entries(expected)) {
    let mod;
    try { mod = await import(file); } catch (e) {
      // Presentation modules may import 'three' (browser importmap) once implemented: not loadable in Node.
      if (/render|ui|tools/.test(file) && /three|document|window|navigator/.test(String(e))) continue;
      throw e;
    }
    for (const n of names) assert.ok(n in mod, file + ' must export ' + n);
  }
});

test('rng: deterministic, JSON round-trip, forks are independent', () => {
  const a = rngCreate(1234), b = rngCreate(1234), c = rngCreate(1235);
  const seqA = Array.from({ length: 8 }, () => rngU32(a));
  const seqB = Array.from({ length: 8 }, () => rngU32(b));
  const seqC = Array.from({ length: 8 }, () => rngU32(c));
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
  const saved = JSON.parse(JSON.stringify(a));
  assert.equal(rngU32(saved), rngU32(a));
  const parent = rngCreate(7), before = JSON.stringify(parent);
  const f1 = rngFork(parent, 1), f2 = rngFork(parent, 2);
  assert.equal(JSON.stringify(parent), before, 'fork must not advance the parent');
  assert.notEqual(rngU32(f1), rngU32(f2));
  let sum = 0;
  for (let i = 0; i < 20000; i++) { const f = rngFloat(a); assert.ok(f >= 0 && f < 1); sum += f; }
  assert.ok(Math.abs(sum / 20000 - 0.5) < 0.02);
  for (let i = 0; i < 1000; i++) { const n = rngInt(a, 7); assert.ok(n >= 0 && n < 7 && Number.isInteger(n)); }
  assert.deepEqual(rngShuffle(rngCreate(3), [1, 2, 3, 4, 5]).slice().sort(), [1, 2, 3, 4, 5]);
  assert.equal(rngWeighted(a, [0, 0, 5, 0]), 2);
  assert.equal(rngWeighted(a, [0, 0]), -1);
});

test('events: order, unsubscribe during emit, once, wildcard', () => {
  const ev = new Events();
  const log = [];
  const offA = ev.on('x', (p) => { log.push('a' + p); offA(); });
  ev.on('x', (p) => log.push('b' + p));
  ev.once('x', (p) => log.push('c' + p));
  ev.on('*', (name, p) => log.push(name + ':' + p));
  ev.emit('x', 1);
  ev.emit('x', 2);
  assert.deepEqual(log, ['a1', 'b1', 'c1', 'x:1', 'b2', 'x:2']);
  assert.equal(ev.count('x'), 1);
  ev.emit('nobody', 0);
  assert.throws(() => ev.on('x', null));
});

test('ids and tables', () => {
  const state = createState({ size: 32 });
  assert.equal(allocId(state, 'station'), 1);
  assert.equal(allocId(state, 'station'), 2);
  assert.equal(allocId(state, 'vehicle'), 1);
  const table = [null];
  tableAdd(table, { id: 3, n: 'c' });
  tableAdd(table, { id: 1, n: 'a' });
  assert.equal(table.length, 4);
  assert.equal(table[2], null);
  assert.equal(tableCount(table), 2);
  assert.equal(tableGet(table, 3).n, 'c');
  assert.equal(tableGet(table, 99), null);
  assert.equal(tableRemove(table, 3).n, 'c');
  assert.deepEqual(tableList(table).map((e) => e.id), [1]);
  assert.throws(() => tableAdd(table, { id: 0 }));
});

test('options are normalised', () => {
  const o = normalizeOptions({ seed: 'harbour town', size: 'large', climate: 'tropical', townCount: 99, startYear: 1700, difficulty: 'nope', dayTicks: 13 });
  assert.equal(o.seed, hashString('harbour town'));
  assert.equal(o.size, 384);
  assert.equal(o.climate, CLIMATE.TROPICAL);
  assert.equal(o.townCount, 24);
  assert.equal(o.startYear, 1850);
  assert.equal(o.difficulty, 'medium');
  assert.equal(o.dayTicks, 20);
  assert.equal(normalizeOptions({}).size, 256);
  assert.equal(normalizeOptions({ seed: '42' }).seed, 42);
});

test('state shape: every sub-tree exists and is serialisable', () => {
  const s = createState({ size: 64, seed: 5, difficulty: 'hard' });
  for (const k of ['version', 'options', 'rng', 'ids', 'ver', 'dirty', 'calendar', 'world', 'net', 'towns', 'buildings', 'industries', 'econ', 'lines', 'vehicles', 'fleet', 'company', 'news', 'achievements', 'tutorial']) {
    assert.ok(k in s, 'state.' + k);
  }
  assert.equal(s.campaign, null);
  assert.equal(s.world.heightV.length, 65 * 65);
  assert.equal(s.world.occ.length, 64 * 64);
  assert.equal(s.net.tileNode.length, 64 * 64);
  assert.equal(s.dirty.terrain.length, 16);
  assert.equal(s.company.money, DIFFICULTY.hard.startMoney);
  assert.equal(s.company.ledger.month.length, LEDGER_COUNT);
  assert.equal(LEDGER_NAMES.length, LEDGER_COUNT);
  assert.equal(s.econ.delivered.length, CARGO.length);
  assert.doesNotThrow(() => encodeState(s, true));
});

test('grid: heights, slope, occupancy, dirty chunks', () => {
  const s = createState({ size: 64 });
  const w = s.world;
  w.heightV.fill(10);
  // raise the SE corner of tile (4,4)
  w.heightV[vertIdx(w, 5, 5)] = 14;
  assert.equal(tileHeight(w, 4, 4), 11);
  assert.equal(tileSlope(w, 4, 4), 4);
  assert.equal(heightAt(w, 4 * TILE, 4 * TILE), 10);
  assert.equal(heightAt(w, 5 * TILE, 5 * TILE), 14);
  assert.equal(heightAt(w, 4.5 * TILE, 4.5 * TILE), 12); // on the NW-SE diagonal
  assert.equal(heightAt(w, 5 * TILE, 4 * TILE), 10);
  assert.equal(heightAt(w, -100, 1e9), 10); // clamped
  assert.equal(isBuildable(w, 4, 4), false); // slope 4 > 3
  assert.equal(isBuildable(w, 4, 4, Infinity), true);
  assert.equal(isBuildable(w, 0, 0), false); // edge margin
  assert.equal(isBuildable(w, 10, 10), true);

  w.forest[tileIdx(w, 10, 10)] = 200;
  const forestBefore = s.dirty.forest[0];
  setOcc(s, 10, 10, OCC.ROAD, 7);
  assert.equal(w.occ[tileIdx(w, 10, 10)], OCC.ROAD);
  assert.equal(w.occId[tileIdx(w, 10, 10)], 7);
  assert.equal(w.forest[tileIdx(w, 10, 10)], 0);
  assert.equal(s.dirty.forest[0], forestBefore + 1);
  assert.equal(isBuildable(w, 10, 10), false);
  assert.equal(isVertexLocked(w, 10, 10), true);
  assert.equal(isVertexLocked(w, 12, 12), false);
  clearOcc(s, 10, 10);
  assert.equal(isBuildable(w, 10, 10), true);

  assert.equal(chunksPerSide(64), 4);
  const before = Array.from(s.dirty.net);
  markTileDirty(s, 'net', 17, 33);
  const changed = Array.from(s.dirty.net).map((v, i) => v - before[i]);
  assert.equal(changed.reduce((a, b) => a + b, 0), 1);
  assert.equal(changed[2 * 4 + 1], 1);
  const tBefore = Array.from(s.dirty.terrain);
  markVertexDirty(s, 16, 16); // chunk corner: touches 4 chunks
  const tChanged = Array.from(s.dirty.terrain).filter((v, i) => v !== tBefore[i]).length;
  assert.equal(tChanged, 4);
});

test('testkit flat world with water is navigable in the middle', () => {
  const s = createState({ size: 64 });
  makeFlatWorld(s, { height: 2, water: { x0: 20, y0: 20, x1: 40, y1: 40 }, forest: { x0: 2, y0: 2, x1: 10, y1: 10 } });
  assert.equal(isNavigable(s.world, 30, 30), true);
  assert.equal(isNavigable(s.world, 10, 10), false);
  assert.ok(waterDepth(s.world, 30, 30) >= 5);
  assert.equal(surfaceAt(s.world, 30.5 * TILE, 30.5 * TILE), 0);
  assert.equal(s.world.forest[tileIdx(s.world, 5, 5)], 200);
  assert.equal(isBuildable(s.world, 30, 30), false);
});

test('buildings SoA: add, grow, remove, reuse', () => {
  const s = createState({ size: 64 });
  const cap0 = s.buildings.cap;
  const idx = [];
  for (let i = 0; i < cap0 + 5; i++) idx.push(buildingAdd(s, { tx: 2 + (i % 60), ty: 2 + ((i / 60) | 0), zone: i % 3, town: 1, level: 1, pop: 4 }));
  assert.ok(s.buildings.cap > cap0);
  assert.equal(s.buildings.alive, cap0 + 5);
  assert.equal(s.world.occ[tileIdx(s.world, 2, 2)], OCC.BUILDING);
  assert.equal(s.world.occId[tileIdx(s.world, 3, 2)], 1);
  const ver = s.ver.buildings;
  assert.equal(buildingRemove(s, idx[1]), true);
  assert.equal(buildingRemove(s, idx[1]), false);
  assert.equal(s.world.occ[tileIdx(s.world, 3, 2)], OCC.NONE);
  assert.equal(buildingAdd(s, { tx: 50, ty: 50, zone: 0, town: 1 }), idx[1]);
  buildingTouch(s, idx[0]);
  assert.ok(s.ver.buildings > ver);
});

test('serialise: typed arrays round-trip, rle shrinks sparse grids, strict rejects NaN', () => {
  const sparse = new Int32Array(10000); sparse[77] = -5; sparse[9999] = 123456;
  const enc = encodeTyped(sparse);
  assert.equal(enc.rle, 1);
  assert.ok(enc.d.length < 2000);
  assert.deepEqual(decodeTyped(enc), sparse);
  const dense = new Float32Array(500).map((_, i) => Math.sin(i) * 100);
  const enc2 = encodeTyped(dense);
  assert.equal(enc2.rle, undefined);
  assert.deepEqual(decodeTyped(enc2), dense);
  assert.deepEqual(decodeTyped(encodeTyped(new Uint8Array([1, 2, 3]))), new Uint8Array([1, 2, 3]));
  assert.deepEqual(decodeTyped(encodeTyped(new Uint16Array(0))), new Uint16Array(0));

  const s = createState({ size: 64, seed: 9 });
  makeFlatWorld(s, { water: { x0: 5, y0: 5, x1: 20, y1: 20 } });
  s.world.heightV[100] = 37.25;
  buildingAdd(s, { tx: 30, ty: 30, zone: 1, town: 2, level: 3, pop: 12 });
  const text = encodeState(s, true);
  const back = decodeState(text);
  assert.ok(back.world.heightV instanceof Float32Array);
  assert.ok(back.buildings.tx instanceof Uint16Array);
  assert.equal(back.world.heightV[100], 37.25);
  assert.equal(encodeState(back, true), text);
  assert.equal(stateHash(back), stateHash(s));
  assert.equal(cloneState(s).buildings.level[0], 3);
  s.company.money = NaN;
  assert.throws(() => encodeState(s, true));
  assert.equal(decodeState(encodeState(s)).company.money, 0);
});

test('save container: saveGame / peekSave / loadGame', () => {
  const s = createState({ size: 32, seed: 3 });
  s.company.name = 'Odd "Quote", Ltd';
  const text = saveGame(s, { name: 'slot,"state":x', savedAt: '2026-01-01T00:00:00Z' });
  const meta = peekSave(text);
  assert.equal(meta.name, 'slot,"state":x');
  assert.equal(meta.year, 1850);
  const r = loadGame(text);
  assert.equal(r.ok, true);
  assert.equal(r.state.company.name, s.company.name);
  assert.ok(r.state.world.occId instanceof Int32Array);
  assert.equal(loadGame('{"nope":1}').ok, false);
  assert.equal(loadGame('garbage').ok, false);
});

test('sim: systems run in order with interval/phase; calendar events', () => {
  const sim = createSim({ options: { size: 32, startYear: 1900, dayTicks: 10 }, strict: true });
  const log = [];
  sim.registerSystem({ name: 'late', order: 300, update: () => log.push('late') });
  sim.registerSystem({ name: 'early', order: 100, update: () => log.push('early') });
  sim.registerSystem({ name: 'third', order: 200, interval: 3, phase: 1, update: (s) => log.push('third@' + s.state.calendar.tick) });
  assert.throws(() => sim.registerSystem({ name: 'early', order: 1, update() {} }));
  sim.run(4);
  assert.deepEqual(log, ['early', 'third@1', 'late', 'early', 'late', 'early', 'late', 'early', 'third@4', 'late']);

  const days = [], months = [], years = [];
  sim.on('calendar:day', (c) => days.push(c.day));
  sim.on('calendar:month', (m) => months.push(m.year + '-' + m.month));
  sim.on('calendar:year', (y) => years.push(y.year));
  const cal = sim.state.calendar;
  sim.run(10 * 365 - 4);
  assert.equal(cal.tick, 3650);
  assert.equal(cal.day, 365);
  assert.equal(cal.year, 1901);
  assert.equal(cal.month, 0);
  assert.equal(cal.dom, 1);
  assert.equal(days.length, 365);
  assert.equal(months.length, 12);
  assert.equal(months[0], '1900-1');
  assert.equal(months[11], '1901-0');
  assert.deepEqual(years, [1901]);
  sim.runDays(31);
  assert.equal(cal.month, 1);
  assert.equal(cal.dom, 1);
});

test('sim.tick: speed, pause, catch-up cap, alpha', () => {
  const sim = createSim({ options: { size: 32 } });
  let n = 0;
  sim.registerSystem({ name: 'count', order: 1, update: () => n++ });
  assert.equal(sim.tick(DT * 2.5), 2);
  assert.ok(Math.abs(sim.alpha - 0.5) < 1e-6);
  assert.equal(sim.exec({ type: 'game.setSpeed', speed: 4 }).ok, true);
  assert.equal(sim.tick(DT), 4);
  // a huge frame never runs more than the cap, and the backlog is dropped
  assert.equal(sim.tick(10), MAX_STEPS_PER_FRAME);
  assert.ok(sim.perf.dropped > 0);
  assert.equal(sim.tick(DT / 16), 0);
  assert.equal(sim.exec({ type: 'game.pause' }).paused, true);
  const before = n;
  assert.equal(sim.tick(1), 0);
  assert.equal(n, before);
  assert.equal(sim.exec({ type: 'game.setSpeed', speed: 3 }).ok, false);
  assert.equal(sim.exec({ type: 'game.setSpeed', speed: 0 }).paused, true);
  assert.equal(sim.exec({ type: 'game.setSpeed', speed: 1 }).paused, false);
  sim.run(3); // run ignores pause/speed
  assert.equal(n, before + 3);
});

test('commands: registry, dryRun contract, errors, strict mode', () => {
  const sim = createSim({ options: { size: 32, difficulty: 'medium' } });
  const done = [];
  sim.on('command:done', (e) => done.push(e.cmd.type));
  sim.commands.register('test.buy', (s, cmd) => {
    const cost = s.money.price(1000);
    if (cmd.bad) return fail(ERR.BAD_ARGS);
    if (cmd.dryRun) return ok({ cost });
    if (!s.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost });
    s.money.spend(LEDGER.CONSTRUCTION, cost);
    return ok({ cost, thing: 1 });
  });
  assert.throws(() => sim.commands.register('test.buy', () => ok()));
  const money0 = sim.state.company.money;
  const dry = sim.exec({ type: 'test.buy', dryRun: true });
  assert.deepEqual([dry.ok, dry.cost], [true, 1000]);
  assert.equal(sim.state.company.money, money0);
  assert.deepEqual(done, []);
  const real = sim.exec({ type: 'test.buy' });
  assert.equal(real.thing, 1);
  assert.equal(sim.state.company.money, money0 - 1000);
  assert.equal(sim.state.company.ledger.month[LEDGER.CONSTRUCTION], -1000);
  assert.equal(sim.state.company.ledger.year[LEDGER.CONSTRUCTION], -1000);
  assert.deepEqual(done, ['test.buy']);
  const bad = sim.exec({ type: 'test.buy', bad: true });
  assert.deepEqual([bad.ok, bad.error, typeof bad.message], [false, ERR.BAD_ARGS, 'string']);
  assert.equal(sim.exec({ type: 'nope' }).error, ERR.UNKNOWN_COMMAND);
  assert.equal(sim.exec(null).error, ERR.BAD_ARGS);
  sim.state.company.money = 10;
  assert.equal(sim.exec({ type: 'test.buy' }).error, ERR.NO_MONEY);

  sim.commands.register('test.throw', () => { throw new Error('boom'); });
  const origError = console.error; console.error = () => {};
  try { assert.equal(sim.exec({ type: 'test.throw' }).error, ERR.EXCEPTION); } finally { console.error = origError; }
  sim.strict = true;
  assert.throws(() => sim.exec({ type: 'test.throw' }), /boom/);
});

test('money: income/earn, sandbox, difficulty scaling', () => {
  const hard = createSim({ options: { size: 32, difficulty: 'hard' } });
  assert.equal(hard.money.price(1000), 1200);
  assert.equal(hard.money.income(1000), 850);
  hard.state.company.inflation = 2;
  assert.equal(hard.money.price(1000), 2400);
  hard.money.earn(LEDGER.INCOME_ROAD + MODE.RAIL, 500);
  assert.equal(hard.state.company.ledger.month[LEDGER.INCOME_RAIL], 500);
  assert.equal(hard.money.canAfford(1e12), false);
  const sandbox = createSim({ options: { size: 32, sandbox: true } });
  assert.equal(sandbox.money.canAfford(1e12), true);
});

test('bulldoze dispatches per tile content and de-duplicates entities in dry runs', () => {
  const sim = createTestSim({ size: 32, world: { forest: { x0: 4, y0: 4, x1: 5, y1: 4 } } });
  const s = sim.state;
  setOcc(s, 10, 10, OCC.STATION, 1); setOcc(s, 11, 10, OCC.STATION, 1); setOcc(s, 12, 10, OCC.DEPOT, 9);
  let removedStation = 0;
  sim.commands.registerBulldozer(OCC.STATION, (sm, tx, ty, dry) => {
    if (!dry) { clearOcc(s, 10, 10); clearOcc(s, 11, 10); removedStation++; }
    return { ok: true, cost: -500, key: 'station:1' };
  });
  sim.commands.registerBulldozer('forest', (sm, tx, ty, dry) => { if (!dry) s.world.forest[tileIdx(s.world, tx, ty)] = 0; return { ok: true, cost: 20 }; });
  const dry = sim.exec({ type: 'bulldoze', tx: 9, ty: 10, tx2: 13, ty2: 10, dryRun: true });
  assert.deepEqual([dry.ok, dry.cost, dry.removed], [true, -500, 1]);
  assert.equal(dry.errors[ERR.INVALID], 1); // the depot has no bulldozer registered
  assert.equal(dry.preview.tiles.length, 2);
  const real = sim.exec({ type: 'bulldoze', tx: 13, ty: 10, tx2: 9, ty2: 10 });
  assert.deepEqual([real.ok, real.cost, removedStation], [true, -500, 1]);
  assert.equal(sim.exec({ type: 'bulldoze', tx: 4, ty: 4, tx2: 5, ty2: 4 }).cost, 40);
  assert.equal(sim.exec({ type: 'bulldoze', tx: 20, ty: 20 }).error, ERR.NOTHING);
});

test('math helpers', () => {
  assert.deepEqual(route8(0, 0, 5, 0), [[0, 0], [5, 0]]);
  assert.deepEqual(route8(0, 0, 5, 2), [[0, 0], [3, 0], [5, 2]]);
  assert.deepEqual(route8(0, 0, 5, 2, true), [[0, 0], [2, 2], [5, 2]]);
  assert.deepEqual(route8(3, 3, 3, 3), [[3, 3]]);
  assert.deepEqual(expandPath8([[0, 0], [2, 0], [4, 2]]), [0, 0, 1, 0, 2, 0, 3, 1, 4, 2]);
  assert.equal(expandPath8([[0, 0], [2, 1]]), null);
  assert.deepEqual([dir8Of(1, 0), dir8Of(3, 3), dir8Of(0, 2), dir8Of(-1, 1), dir8Of(-4, 0), dir8Of(-1, -1), dir8Of(0, -1), dir8Of(2, -2), dir8Of(2, 1), dir8Of(0, 0)], [0, 1, 2, 3, 4, 5, 6, 7, -1, -1]);
  assert.deepEqual(lineTiles(0, 0, 3, 1).length, 8);
  assert.ok(Math.abs(wrapAngle(3 * Math.PI) - Math.PI) < 1e-9);
  assert.ok(Math.abs(lerpAngle(3, -3, 0.5) - Math.PI) < 0.01 || Math.abs(lerpAngle(3, -3, 0.5) + Math.PI) < 0.01);
  assert.ok(Math.abs(octile(0, 0, 3, 4) - (4 + 3 * (Math.SQRT2 - 1))) < 1e-9);
  const h = new MinHeap(2);
  for (const [k, v] of [[5, 50], [1, 10], [3, 30], [4, 40], [2, 20]]) h.push(k, v);
  const out = []; while (h.size) out.push(h.pop());
  assert.deepEqual(out, [10, 20, 30, 40, 50]);
  assert.equal(sliceStart(0, 10, 4), 0);
  let covered = 0; for (let t = 0; t < 4; t++) covered += sliceEnd(t, 10, 4) - sliceStart(t, 10, 4);
  assert.equal(covered, 10);
});

test('noise is deterministic and bounded', () => {
  assert.equal(hash2(1, 2, 3), hash2(1, 2, 3));
  assert.notEqual(hash2(1, 2, 3), hash2(1, 3, 2));
  for (let i = 0; i < 500; i++) {
    const v = valueNoise2(9, i * 0.37, i * 0.11), f = fbm2(9, i * 0.07, i * 0.05), h = hash01(4, i, -i);
    assert.ok(v >= -1 && v <= 1 && f >= -1 && f <= 1 && h >= 0 && h < 1);
  }
  assert.equal(valueNoise2(5, 1.25, 7.5), valueNoise2(5, 1.25, 7.5));
});

test('content tables are consistent', () => {
  CARGO.forEach((c, i) => { assert.equal(c.id, i); assert.ok(c.cls >= 0 && c.cls < CARGO_CLASS_COUNT); assert.ok(c.value > 0); });
  assert.ok(CARGO.length - 1 >= 16, 'at least 16 cargo types besides passengers');
  assert.ok(INDUSTRY_TYPES.length >= 14);
  INDUSTRY_TYPES.forEach((d, i) => {
    assert.equal(d.id, i);
    assert.ok(d.outputs.length > 0);
    for (const io of [...d.inputs, ...d.optional, ...d.outputs]) assert.ok(CARGO[io.cargo], d.key + ' references a cargo');
  });
  // Every chain closes in every climate: each input has a producer and each output a consumer (industry or town).
  for (const climate of [0, 1, 2]) {
    for (const year of [1850, 1875, 1900, 1935, 1950, 2000]) {
      for (const d of INDUSTRY_TYPES) {
        if (!industryAvailable(d.id, climate, year)) continue;
        for (const inp of d.inputs) {
          assert.ok(producersOf(inp.cargo).some((p) => industryAvailable(p, climate, year)), `${d.key} input ${CARGO[inp.cargo].key} has no producer in climate ${climate} ${year}`);
        }
        for (const o of d.outputs) {
          const sink = CARGO[o.cargo].townZone >= 0 || consumersOf(o.cargo).some((p) => industryAvailable(p, climate, year));
          assert.ok(sink, `${d.key} output ${CARGO[o.cargo].key} has no consumer in climate ${climate} ${year}`);
          assert.ok(cargoAvailable(o.cargo, climate, year), `${CARGO[o.cargo].key} unavailable where ${d.key} exists`);
        }
      }
      assert.ok(townGoods(climate, year).length >= 3, 'towns need goods to demand');
    }
  }
  assert.equal(CARGO_ID.PAX, 0);
  ROAD_TYPES.forEach((r, i) => assert.equal(r.id, i));
  RAIL_TYPES.forEach((r, i) => assert.equal(r.id, i));
  BRIDGE_TYPES.forEach((r, i) => assert.equal(r.id, i));
  DEPOT_TYPES.forEach((r, i) => assert.equal(r.mode, i));
  assert.ok(STATION_TYPES.train_station.lengths.every((l) => l * TILE >= 80 && l * TILE <= 480));
  assert.equal(new Set(BODY).size, BODY.length);
});

test('createGame installs every module API; newGame runs the full sequence; resumeGame adopts a save', () => {
  const sim = createGame({ options: { size: 64, seed: 11 } });
  for (const [name] of MODULES) assert.ok(sim.api[name], 'sim.api.' + name);
  const phases = [];
  for (const p of newGameSteps(sim)) { phases.push(p.phase); assert.ok(p.progress >= 0 && p.progress <= 1); }
  assert.equal(phases.at(-1), 'done');
  assert.equal(sim.started, true);
  assert.equal(sim.state.world.generated, true);

  let started = 0;
  const sim2 = newGame({ seed: 11, options: { size: 64 } });
  sim2.on('game:start', () => started++);
  sim2.start(); // idempotent
  assert.equal(started, 0);
  sim2.run(50);
  const text = saveGame(sim2.state, { name: 't' });
  const loaded = loadGame(text);
  assert.equal(loaded.ok, true);
  const sim3 = resumeGame(loaded.state);
  assert.equal(sim3.state.calendar.tick, 50);
  sim2.run(20); sim3.run(20);
  assert.equal(stateHash(sim3.state), stateHash(sim2.state), 'a loaded game continues identically');
});

test('same seed, same commands => identical state', () => {
  const run = () => {
    const sim = newGame({ seed: 77, options: { size: 64 } });
    sim.run(100);
    sim.exec({ type: 'loan.take', amount: 250000 });
    sim.run(100);
    return stateHash(sim.state);
  };
  assert.equal(run(), run());
});

test('performance: a 384 map without vehicles ticks well inside the budget (SPEC 13)', () => {
  // With the stubs this measures kernel overhead; with the real modules it measures towns, industries
  // and routing on a large map, which must stay well under the 1.5 ms average allowed with 300 vehicles.
  const sim = newGame({ seed: 1, options: { size: 384 } });
  sim.run(50); // warm up
  const t0 = performance.now();
  sim.run(2000);
  const per = (performance.now() - t0) / 2000;
  assert.ok(per < 1.0, 'average tick took ' + per.toFixed(4) + ' ms');
});
