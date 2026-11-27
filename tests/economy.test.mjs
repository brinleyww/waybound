// Economy module tests (SPEC 7, 8.3, 16). Only core, the testkit and the economy module are imported:
// the network, the world and the vehicles are small fakes defined here, so the suite does not depend
// on the other modules being finished.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TILE, DT, OCC, OWNER, ZONE, MODE, ERR, LEDGER, LOAD, UNLOAD, STATION_CARGO, CARGO, CARGO_ID, CARGO_COUNT,
  CARGO_CLASS, INDUSTRY_TYPES, INDUSTRY_ID, INDUSTRY_LEVEL_MULT, MAX_INDUSTRY_LEVEL, MAX_BUILDING_LEVEL,
  PAY_SCALE, PAY_MIN_DIST_KM, WALK_SPEED, POLLUTION_CELL, DIFFICULTY,
  createSim, allocId, tableAdd, tableRemove, setOcc, expandPath8, ok, fail, townGoods, cargoAvailable,
  industryAvailable, stateHash, encodeState, decodeState,
} from '../src/sim/core/index.js';
import { createTestSim, makeFlatWorld } from '../src/sim/core/testkit.js';
import { install } from '../src/sim/economy/index.js';
import { createRouting } from '../src/sim/economy/routing.js';
import {
  buildingPop, DEMAND_RATE, IN_IDX, OUT_IDX, demandSlots, levelYearCap, altSpeed, carEra, tripReach, STOCK_MONTHS,
  LEVEL_UP_MONTHS, LEVEL_DOWN_MONTHS, START_POP_MIN, START_POP_MAX, TOWN_MILESTONES, DEMOLISH_COST,
} from '../src/sim/economy/data.js';

const PAX = CARGO_ID.PAX;
const BIT = (cls) => 1 << cls;
const PAX_MASK = BIT(CARGO_CLASS.PAX);
const FREIGHT_MASK = BIT(CARGO_CLASS.GENERAL) | BIT(CARGO_CLASS.BULK) | BIT(CARGO_CLASS.LIQUID) | BIT(CARGO_CLASS.FLAT) | BIT(CARGO_CLASS.PERISHABLE);

// =============================================================================================
// Fakes
// =============================================================================================

/** Just enough of the network module: free town roads, rectangular catchments, walking neighbours. */
function fakeNetwork(sim) {
  const state = sim.state, N = state.world.size, cover = [];
  sim.roadCommands = 0;
  sim.commands.register('road.build', (_sim, cmd) => {
    const flat = expandPath8(cmd.path);
    if (!flat) return fail(ERR.BAD_ARGS);
    for (let i = 0; i < flat.length; i += 2) {
      const occ = state.world.occ[flat[i + 1] * N + flat[i]];
      if (occ !== OCC.NONE && occ !== OCC.ROAD) return fail(ERR.OCCUPIED);
    }
    if (cmd.dryRun) return ok({ cost: 0 });
    assert.equal(cmd.owner, OWNER.TOWN, 'town streets are built as OWNER.TOWN');
    for (let i = 0; i < flat.length; i += 2) setOcc(state, flat[i], flat[i + 1], OCC.ROAD, 1);
    state.ver.road++;
    sim.roadCommands++;
    return ok({ cost: 0 });
  });
  const rect = (s) => ({
    x0: Math.max(0, s.tx - s.radius), y0: Math.max(0, s.ty - s.radius),
    x1: Math.min(N - 1, s.tx + s.w - 1 + s.radius), y1: Math.min(N - 1, s.ty + s.h - 1 + s.radius),
  });
  sim.api.network = {
    catchmentTiles(id) {
      const s = state.net.stations[id];
      if (!s) return new Int32Array(0);
      const r = rect(s), out = [];
      for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) out.push(y * N + x);
      return Int32Array.from(out);
    },
    stationsCovering(tx, ty) {
      cover.length = 0;
      for (let id = 1; id < state.net.stations.length; id++) {
        const s = state.net.stations[id];
        if (!s) continue;
        const r = rect(s);
        if (tx >= r.x0 && tx <= r.x1 && ty >= r.y0 && ty <= r.y1) cover.push(id);
      }
      return cover;
    },
    transferNeighbors(id) {
      const a = state.net.stations[id], out = [];
      if (!a) return out;
      for (let j = 1; j < state.net.stations.length; j++) {
        const b = state.net.stations[j];
        if (!b || j === id) continue;
        const gx = Math.max(0, a.tx - (b.tx + b.w - 1), b.tx - (a.tx + a.w - 1));
        const gy = Math.max(0, a.ty - (b.ty + b.h - 1), b.ty - (a.ty + a.h - 1));
        if (Math.max(gx, gy) <= 8) out.push({ station: j, dist: Math.max(TILE, Math.hypot(b.x - a.x, b.z - a.z)) });
      }
      return out;
    },
  };
}

function fakeWorld(sim) {
  sim.api.world = { flattenRect: () => ({ ok: true, y: 8, volume: 0, cost: 0 }) };
}

/**
 * Stand-in for the vehicles module: every vehicle in state.vehicles hops from stop to stop of its
 * line after the line's leg time and unloads / loads through the economy API at each call.
 */
function fakeVehicles(sim) {
  const state = sim.state;
  sim.registerSystem({
    name: 'fake.vehicles', order: 300,
    update() {
      const tick = state.calendar.tick, eco = sim.api.economy;
      for (let id = 1; id < state.vehicles.length; id++) {
        const v = state.vehicles[id];
        if (!v || !v.line || tick < v.at) continue;
        const line = state.lines[v.line], stop = line.stops[v.stop];
        for (let guard = 0; guard < 50; guard++) {
          const r = eco.unloadVehicle(v, stop.station, 1e9, stop.unload);
          v.income += r.income; v.unloaded += r.moved;
          if (r.remaining === 0 || r.moved === 0) break;
        }
        if (stop.load !== LOAD.NONE) {
          for (let guard = 0; guard < 50; guard++) {
            const n = eco.loadVehicle(v, stop.station, line.id, v.stop, 1e9);
            v.loaded += n;
            if (n === 0) break;
          }
        }
        v.at = tick + Math.max(1, Math.round(line.legTime[v.stop] / DT));
        v.stop = (v.stop + 1) % line.stops.length;
      }
    },
  });
}

function drain(gen) { let n = 0, last = null; for (const p of gen) { n++; last = p; } return { n, last }; }

/** A started game on a flat map with the fakes installed and economy.init() run on the given sites. */
function makeGame(o = {}) {
  const sim = createTestSim({ size: o.size || 96, seed: o.seed, options: o.options, world: o.world, install: [fakeNetwork, install, fakeVehicles] });
  fakeWorld(sim);
  sim.state.world.townSites = o.towns || [];
  sim.state.world.industrySites = o.industries || [];
  sim.initProgress = [];
  for (const p of sim.api.economy.init()) sim.initProgress.push(p);
  sim.start();
  return sim;
}

/** Continue a saved state in a fresh sim (the fakes hold no state of their own). */
function resume(text) {
  const sim = createSim({ state: decodeState(text), strict: true });
  fakeNetwork(sim); install(sim); fakeVehicles(sim); fakeWorld(sim);
  sim.start();
  return sim;
}

function addStation(sim, o) {
  const state = sim.state, N = state.world.size;
  const w = o.w || 1, h = o.h || 1, tiles = [];
  for (let y = o.ty; y < o.ty + h; y++) for (let x = o.tx; x < o.tx + w; x++) tiles.push(y * N + x);
  const s = {
    id: allocId(state, 'station'), name: o.name || 'Station', kind: o.kind || 'bus_stop', mode: o.mode === undefined ? MODE.ROAD : o.mode,
    cargo: o.cargo === undefined ? STATION_CARGO.PAX : o.cargo, tx: o.tx, ty: o.ty, w, h, rot: 0, tiles,
    x: (o.tx + w / 2) * TILE, y: 8, z: (o.ty + h / 2) * TILE, radius: o.radius === undefined ? 6 : o.radius,
    capacity: o.capacity === undefined ? 80 : o.capacity, terminals: [], size: 1, lenTiles: 0, terminus: false, runway: null,
    town: 0, year: state.calendar.year, owner: OWNER.PLAYER,
  };
  s.name += ' ' + s.id;
  tableAdd(state.net.stations, s);
  state.ver.stations++;
  return s.id;
}

function removeStation(sim, id) {
  tableRemove(sim.state.net.stations, id);
  sim.state.ver.stations++;
}

/** A valid line over the given stations; `vehicles` fake vehicles are put on it, spread over the round trip. */
function addLine(sim, o) {
  const state = sim.state, m = o.stops.length;
  const legTime = Array.isArray(o.legTime) ? o.legTime.slice() : new Array(m).fill(o.legTime || 120);
  const line = {
    id: allocId(state, 'line'), name: 'Line', color: 0x3366cc, mode: o.mode === undefined ? MODE.ROAD : o.mode,
    stops: o.stops.map((station, i) => ({
      station, terminal: -1, load: o.load ? o.load[i] : LOAD.AVAILABLE, unload: o.unload ? o.unload[i] : UNLOAD.AUTO,
    })),
    vehicles: [], valid: true, classMask: o.classMask === undefined ? PAX_MASK : o.classMask, legTime,
    legDist: legTime.map((t) => t * 8), roundTrip: legTime.reduce((a, b) => a + b, 0), headway: 0,
    capacity: o.capacity === undefined ? 20 : o.capacity,
    stats: { income: [0, 0], cost: [0, 0], carried: [0, 0], months: new Array(12).fill(0) }, autoReplace: false,
  };
  line.name += ' ' + line.id;
  tableAdd(state.lines, line);
  const count = o.vehicles === undefined ? 1 : o.vehicles;
  for (let k = 0; k < count; k++) {
    const v = addVehicle(sim, line.id, { cap: line.capacity, mask: line.classMask, run: o.run !== false });
    v.at = state.calendar.tick + 1 + Math.round(k * line.roundTrip / count / DT);
  }
  if (count === 0) state.ver.lines++;
  return line.id;
}

function addVehicle(sim, lineId, o = {}) {
  const state = sim.state, line = state.lines[lineId];
  const comps = o.comps || [{ mask: o.mask === undefined ? PAX_MASK : o.mask, cap: o.cap === undefined ? 20 : o.cap, used: 0 }];
  const v = {
    id: allocId(state, 'vehicle'), name: 'Vehicle', mode: line.mode, units: ['fake'], line: o.run === false ? 0 : lineId,
    comps, load: [], loadN: 0, capN: comps.reduce((a, c) => a + c.cap, 0), stop: 0, at: state.calendar.tick + 1,
    income: 0, loaded: 0, unloaded: 0,
  };
  tableAdd(state.vehicles, v);
  line.vehicles.push(v.id);
  line.headway = line.roundTrip / line.vehicles.length;
  state.ver.lines++;
  return v;
}

/** A vehicle the test drives by hand (the fake system ignores it). */
function handVehicle(sim, lineId, comps) {
  const v = addVehicle(sim, lineId, { comps: comps.map((c) => ({ mask: c.mask, cap: c.cap, used: 0 })), run: false });
  v.line = lineId; v.at = 1e12;
  return v;
}

function liveBuildings(state, townId) {
  const b = state.buildings, out = [];
  for (let i = 0; i < b.count; i++) if (b.level[i] !== 0 && (!townId || b.town[i] === townId)) out.push(i);
  return out;
}
function waitingUnits(se, pred) { let n = 0; for (const p of se.waiting) if (!pred || pred(p)) n += p.n; return n; }
function ledger(state, cat) { return state.company.ledger.year[cat] + state.company.ledger.lastYear[cat]; }
function settle(sim, ticks = 4) { sim.run(ticks); }

/** Put units straight into a station pool (what generation does), through a packet with every field. */
function inject(sim, stationId, o) {
  const state = sim.state, se = state.econ.stations[stationId];
  const s = state.net.stations[stationId], to = state.net.stations[o.to];
  se.waiting.push({
    cargo: o.cargo, n: o.n, to: o.to, next: o.next === undefined ? o.to : o.next, line: o.line,
    sk: o.sk || 0, si: o.si || 0, dk: o.dk || 0, di: o.di || 0,
    ox: o.ox === undefined ? Math.floor(s.x / TILE) : o.ox, oy: o.oy === undefined ? Math.floor(s.z / TILE) : o.oy,
    dx: o.dx !== undefined ? o.dx : to ? Math.floor(to.x / TILE) : 0, dy: o.dy !== undefined ? o.dy : to ? Math.floor(to.z / TILE) : 0,
    t0: o.t0 === undefined ? state.calendar.tick : o.t0, tw: o.tw === undefined ? state.calendar.tick : o.tw, hop: o.hop || 0, c: -1,
  });
  se.count += o.n; se.byCargo[o.cargo] += o.n;
}

const TWO_TOWNS = [{ name: 'Alder', tx: 24, ty: 24, size: 0.3 }, { name: 'Brook', tx: 72, ty: 72, size: 0.3 }];

/** Two towns with a bus stop at each centre and a passenger line between them. */
function paxGame(o = {}) {
  const sim = makeGame({ size: 96, towns: TWO_TOWNS, seed: o.seed, options: o.options });
  const [ta, tb] = [sim.state.towns[1], sim.state.towns[2]];
  const sa = addStation(sim, { tx: ta.tx, ty: ta.ty, capacity: o.capacity }), sb = addStation(sim, { tx: tb.tx, ty: tb.ty, capacity: o.capacity });
  const line = o.noLine ? 0 : addLine(sim, { stops: [sa, sb], legTime: o.legTime || 150, vehicles: o.vehicles === undefined ? 4 : o.vehicles, capacity: o.vehicleCap || 20, run: o.run });
  settle(sim);
  return { sim, ta, tb, sa, sb, line };
}

/** A lumber camp and a sawmill 40 tiles apart, each with a freight station, and a truck line. */
function freightGame(o = {}) {
  const sim = makeGame({
    size: 96, seed: o.seed, towns: o.towns || [],
    industries: [{ type: INDUSTRY_ID.LUMBER_CAMP, tx: 20, ty: 20, rot: 0 }, { type: INDUSTRY_ID.SAWMILL, tx: 60, ty: 20, rot: 0 }],
  });
  const st = sim.state, camp = st.industries[1], mill = st.industries[2];
  const opts = { kind: 'truck_station', cargo: STATION_CARGO.CARGO, w: 2, h: 2, radius: 3, capacity: o.capacity || 400 };
  const sa = addStation(sim, { ...opts, tx: 24, ty: 20 }), sb = addStation(sim, { ...opts, tx: 57, ty: 20 });
  const line = o.noLine ? 0 : addLine(sim, {
    stops: [sa, sb], legTime: o.legTime || 100, vehicles: o.vehicles === undefined ? 3 : o.vehicles, classMask: BIT(CARGO_CLASS.FLAT),
    capacity: o.vehicleCap || 30, run: o.run,
  });
  settle(sim);
  return { sim, camp, mill, sa, sb, line };
}

// =============================================================================================
// Tables
// =============================================================================================

test('economy data: chains are complete in every climate and era', () => {
  const freight = CARGO.filter((c) => c.id !== PAX);
  assert.ok(freight.length >= 16, 'at least 16 cargo types besides passengers');
  assert.ok(INDUSTRY_TYPES.length >= 14, 'at least 14 industry types');
  for (let climate = 0; climate < 3; climate++) {
    for (const year of [1850, 1900, 1950, 2000]) {
      const types = INDUSTRY_TYPES.filter((d) => industryAvailable(d.id, climate, year));
      const made = new Set();
      for (const d of types) for (const q of d.outputs) made.add(q.cargo);
      for (const d of types) {
        for (const q of d.inputs) assert.ok(made.has(q.cargo), `${d.key} can be supplied with ${CARGO[q.cargo].key} (climate ${climate}, ${year})`);
        for (const q of d.outputs) assert.ok(cargoAvailable(q.cargo, climate, year), `${CARGO[q.cargo].key} exists where ${d.key} does`);
      }
      const goods = townGoods(climate, year);
      assert.ok(goods.length >= 2, 'towns have at least two goods to ask for');
      for (const g of goods) assert.ok(made.has(g), `${CARGO[g].key} is produced in climate ${climate} in ${year}`);
    }
  }
  for (const c of CARGO) assert.equal(DEMAND_RATE[c.id] > 0, c.townZone >= 0, 'demand rate exactly for town goods: ' + c.key);
  for (const d of INDUSTRY_TYPES) {
    d.inputs.forEach((q, i) => assert.equal(IN_IDX[d.id][q.cargo], i));
    d.optional.forEach((q, i) => assert.equal(IN_IDX[d.id][q.cargo], d.inputs.length + i));
    d.outputs.forEach((q, i) => assert.equal(OUT_IDX[d.id][q.cargo], i));
  }
  for (const zone of [ZONE.RES, ZONE.COM, ZONE.IND]) {
    for (let lv = 1; lv < MAX_BUILDING_LEVEL; lv++) assert.ok(buildingPop(zone, lv + 1) > buildingPop(zone, lv));
  }
  assert.deepEqual([demandSlots(300), demandSlots(2000), demandSlots(9000)], [2, 3, 4]);
  assert.ok(levelYearCap(1850) < levelYearCap(1950));
  assert.ok(altSpeed(1850) < altSpeed(1950) && altSpeed(1950) < altSpeed(2010), 'the private alternative gets faster with the era');
  assert.ok(carEra(1850) < carEra(1980) && tripReach(1850) < tripReach(2000));
});

// =============================================================================================
// init: towns and industries
// =============================================================================================

test('init: towns get streets, zoned buildings, population and demand', () => {
  const sim = makeGame({
    size: 128,
    towns: [{ name: 'Alder', tx: 30, ty: 30, size: 0 }, { name: 'Brook', tx: 90, ty: 40, size: 0.5 }, { name: 'Cinder', tx: 60, ty: 95, size: 1 }],
  });
  const st = sim.state, b = st.buildings, w = st.world, N = w.size;
  assert.equal(st.towns.length, 4);
  assert.ok(sim.roadCommands > 20, 'streets are built through road.build');
  const pops = [];
  for (let id = 1; id <= 3; id++) {
    const town = st.towns[id];
    assert.equal(town.id, id);
    assert.equal(w.occ[town.ty * N + town.tx], OCC.ROAD, 'the centre is a road tile');
    const mine = liveBuildings(st, id);
    let res = 0, com = 0, ind = 0;
    const zones = [0, 0, 0];
    for (const i of mine) {
      zones[b.zone[i]]++;
      if (b.zone[i] === ZONE.RES) res += b.pop[i]; else if (b.zone[i] === ZONE.COM) com += b.pop[i]; else ind += b.pop[i];
      assert.ok(b.level[i] >= 1 && b.level[i] <= levelYearCap(st.calendar.year), 'levels respect the era');
      assert.equal(b.pop[i], buildingPop(b.zone[i], b.level[i]));
      const ti = b.ty[i] * N + b.tx[i];
      assert.equal(w.occ[ti], OCC.BUILDING);
      assert.equal(w.occId[ti], i);
      const fx = b.tx[i] + [1, 0, -1, 0][b.rot[i]], fy = b.ty[i] + [0, 1, 0, -1][b.rot[i]];
      assert.equal(w.occ[fy * N + fx], OCC.ROAD, 'every building faces a street');
      assert.ok(Math.max(Math.abs(b.tx[i] - town.tx), Math.abs(b.ty[i] - town.ty)) <= town.radius);
    }
    assert.equal(town.pop, res, 'population = residents of the residential buildings');
    assert.equal(town.jobsCom, com);
    assert.equal(town.jobsInd, ind);
    assert.deepEqual(town.zoneCount, zones);
    assert.ok(zones[ZONE.RES] > zones[ZONE.COM] && zones[ZONE.COM] > 0 && zones[ZONE.IND] > 0, 'all three zones exist: ' + zones);
    assert.ok(town.demand.length >= 2 && town.demand.length <= 4);
    const goods = townGoods(w.climate, st.calendar.year);
    for (const d of town.demand) {
      assert.ok(goods.includes(d.cargo));
      assert.ok(d.need >= 1 && d.got === 0);
    }
    assert.equal(new Set(town.demand.map((d) => d.cargo)).size, town.demand.length, 'no good is demanded twice');
    assert.deepEqual(town.history, [town.pop]);
    assert.ok(town.streets > 0 && town.radius > 2);
    pops.push(town.pop);
  }
  assert.ok(pops[0] >= START_POP_MIN && pops[0] < START_POP_MIN + 150, 'smallest site starts near 300: ' + pops[0]);
  assert.ok(pops[2] >= START_POP_MAX && pops[2] < START_POP_MAX + 150, 'largest site starts near 2500: ' + pops[2]);
  assert.ok(pops[0] < pops[1] && pops[1] < pops[2]);
  assert.equal(b.alive, liveBuildings(st).length);

  // Commercial buildings cluster in the centre, industry sits on the downwind edge.
  const big = st.towns[3];
  const meanDist = (zone) => {
    let sum = 0, n = 0;
    for (const i of liveBuildings(st, 3)) if (b.zone[i] === zone) { sum += Math.max(Math.abs(b.tx[i] - big.tx), Math.abs(b.ty[i] - big.ty)); n++; }
    return sum / n;
  };
  assert.ok(meanDist(ZONE.COM) < meanDist(ZONE.RES), 'commerce is more central than housing');
  assert.ok(meanDist(ZONE.IND) > meanDist(ZONE.RES), 'industry is on the edge');
  let downwind = 0, nInd = 0;
  for (const i of liveBuildings(st, 3)) {
    if (b.zone[i] !== ZONE.IND) continue;
    downwind += (b.tx[i] - big.tx) * [1, 0, -1, 0][st.econ.wind] + (b.ty[i] - big.ty) * [0, 1, 0, -1][st.econ.wind];
    nInd++;
  }
  assert.ok(downwind / nInd > 2, 'industrial buildings lie downwind of the centre');

  // Taller buildings stand nearer the centre.
  let inner = 0, nInner = 0, outer = 0, nOuter = 0;
  for (const i of liveBuildings(st, 3)) {
    const d = Math.max(Math.abs(b.tx[i] - big.tx), Math.abs(b.ty[i] - big.ty));
    if (d <= big.radius / 3) { inner += b.level[i]; nInner++; } else if (d >= big.radius * 2 / 3) { outer += b.level[i]; nOuter++; }
  }
  assert.ok(inner / nInner > outer / nOuter, 'density falls off towards the edge');

  // Progress reports are monotonic and end at 1.
  let last = 0;
  for (const p of sim.initProgress) {
    assert.equal(typeof p.phase, 'string');
    assert.ok(p.progress >= last && p.progress <= 1);
    last = p.progress;
  }
  assert.equal(last, 1);
  assert.equal(sim.api.economy.townAt(big.tx + 1, big.ty + 1), 3);
  assert.equal(sim.api.economy.townAt(1, 1), 0);
});

test('init: industries claim their footprints and are named after the nearest town', () => {
  const sim = makeGame({
    size: 96, towns: [{ name: 'Alder', tx: 24, ty: 24, size: 0.2 }],
    industries: [
      { type: INDUSTRY_ID.FARM, tx: 60, ty: 60, rot: 0 }, { type: INDUSTRY_ID.FARM, tx: 70, ty: 60, rot: 1 },
      { type: INDUSTRY_ID.MACHINE_FACTORY, tx: 50, ty: 20, rot: 1 }, { type: INDUSTRY_ID.CHEMICAL_PLANT, tx: 60, ty: 40, rot: 1 },
    ],
  });
  const st = sim.state, w = st.world, N = w.size;
  assert.equal(st.industries.length, 5);
  const names = new Set();
  for (let id = 1; id <= 4; id++) {
    const ind = st.industries[id], def = INDUSTRY_TYPES[ind.type];
    assert.equal(ind.id, id);
    assert.equal(ind.level, 1);
    assert.equal(ind.town, 1);
    assert.ok(ind.name.startsWith('Alder '), ind.name);
    names.add(ind.name);
    assert.equal(ind.inStock.length, def.inputs.length + def.optional.length);
    assert.equal(ind.got.length, ind.inStock.length);
    assert.equal(ind.outStock.length, def.outputs.length);
    assert.equal(ind.made.length, def.outputs.length);
    assert.equal(ind.sent.length, def.outputs.length);
    assert.equal(ind.supplied, def.inputs.length === 0 ? 1 : 0);
    for (let y = ind.ty; y < ind.ty + ind.h; y++) for (let x = ind.tx; x < ind.tx + ind.w; x++) {
      assert.equal(w.occ[y * N + x], OCC.INDUSTRY);
      assert.equal(w.occId[y * N + x], id);
      assert.equal(sim.api.economy.industryAt(x, y), id);
    }
    assert.equal(ind.x, (ind.tx + ind.w / 2) * TILE);
    assert.equal(ind.z, (ind.ty + ind.h / 2) * TILE);
  }
  assert.equal(names.size, 4, 'names are unique');
  const chem = st.industries[4];
  assert.deepEqual([chem.w, chem.h], [3, 4], 'odd rotations swap the footprint');
  assert.equal(sim.api.economy.industryAt(0, 0), 0);
  assert.equal(sim.api.economy.industryAt(-3, 500), 0);
});

test('init: the same seed gives the same towns, another seed different ones', () => {
  const sites = { towns: TWO_TOWNS, industries: [{ type: INDUSTRY_ID.QUARRY, tx: 50, ty: 20, rot: 0 }] };
  const a = makeGame({ ...sites, seed: 11 }), b = makeGame({ ...sites, seed: 11 }), c = makeGame({ ...sites, seed: 12 });
  assert.equal(stateHash(a.state), stateHash(b.state));
  assert.notEqual(stateHash(a.state), stateHash(c.state));
  a.runDays(200); b.runDays(200);
  assert.equal(stateHash(a.state), stateHash(b.state), 'and they stay identical while running');
});

test('init: a blocked site makes no town and an occupied footprint no industry', () => {
  const sim = makeGame({
    size: 64, world: { water: { x0: 0, y0: 0, x1: 30, y1: 63 } },
    towns: [{ name: 'Drowned', tx: 12, ty: 30, size: 0.5 }, { name: 'Dry', tx: 48, ty: 30, size: 0.1 }],
    industries: [{ type: INDUSTRY_ID.QUARRY, tx: 10, ty: 10, rot: 0 }, { type: INDUSTRY_ID.QUARRY, tx: 50, ty: 8, rot: 0 }],
  });
  const live = sim.state.towns.filter(Boolean);
  assert.equal(live.length, 1);
  assert.equal(live[0].name, 'Dry');
  assert.equal(sim.state.industries.filter(Boolean).length, 1);
  for (const i of liveBuildings(sim.state)) assert.ok(sim.state.buildings.tx[i] > 30, 'nothing is built in the water');
});

// =============================================================================================
// Bulldozers
// =============================================================================================

test('bulldoze: industries are protected, town buildings cost money and goodwill', () => {
  const sim = makeGame({
    size: 96, towns: [{ name: 'Alder', tx: 24, ty: 24, size: 0.3 }], industries: [{ type: INDUSTRY_ID.QUARRY, tx: 60, ty: 60, rot: 0 }],
    options: { sandbox: false },
  });
  const st = sim.state, b = st.buildings, town = st.towns[1];
  const r = sim.exec({ type: 'bulldoze', tx: 61, ty: 61 });
  assert.equal(r.ok, false);
  assert.equal(r.error, ERR.NOT_OWNER);
  assert.ok(st.industries[1], 'the industry stands');

  const i = liveBuildings(st, 1).find((k) => b.zone[k] === ZONE.RES);
  const tx = b.tx[i], ty = b.ty[i], level = b.level[i], pop = b.pop[i];
  const before = { money: st.company.money, pop: town.pop, rating: town.rating, count: town.zoneCount[ZONE.RES], lots: town.lots.length, ver: st.ver.buildings };
  const price = sim.money.price(DEMOLISH_COST * (1 + level));
  const dry = sim.exec({ type: 'bulldoze', tx, ty, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.cost, price);
  assert.equal(st.company.money, before.money, 'a dry run changes nothing');
  assert.equal(b.level[i], level);

  const real = sim.exec({ type: 'bulldoze', tx, ty });
  assert.equal(real.ok, true);
  assert.equal(real.cost, price);
  assert.equal(st.company.money, before.money - price);
  assert.equal(st.company.ledger.month[LEDGER.CONSTRUCTION], -price);
  assert.equal(b.level[i], 0);
  assert.equal(st.world.occ[ty * st.world.size + tx], OCC.NONE);
  assert.equal(town.pop, before.pop - pop);
  assert.equal(town.zoneCount[ZONE.RES], before.count - 1);
  assert.ok(town.rating < before.rating && town.penalty > 0, 'residents resent it');
  assert.equal(town.lots.length, before.lots + 1, 'the lot can be built on again');
  assert.ok(st.ver.buildings > before.ver);

  st.company.money = 10;
  const j = liveBuildings(st, 1)[0];
  const poor = sim.exec({ type: 'bulldoze', tx: b.tx[j], ty: b.ty[j] });
  assert.equal(poor.ok, false);
  assert.equal(poor.error, ERR.NO_MONEY);
  assert.notEqual(b.level[j], 0);
});

// =============================================================================================
// Coverage (SPEC 7.1)
// =============================================================================================

test('coverage: stationCargo lists what the catchment sinks and sources', () => {
  const sim = makeGame({
    size: 96, towns: [{ name: 'Alder', tx: 24, ty: 24, size: 0.6 }],
    industries: [{ type: INDUSTRY_ID.STEEL_MILL, tx: 60, ty: 60, rot: 0 }, { type: INDUSTRY_ID.COAL_MINE, tx: 70, ty: 20, rot: 0 }],
  });
  const st = sim.state, town = st.towns[1], eco = sim.api.economy;
  const stop = addStation(sim, { tx: town.tx, ty: town.ty });
  const yard = addStation(sim, { tx: 57, ty: 60, w: 2, h: 2, radius: 4, cargo: STATION_CARGO.CARGO, kind: 'truck_station' });
  const mixed = addStation(sim, { tx: town.tx + 2, ty: town.ty, w: 10, h: 2, radius: 9, cargo: STATION_CARGO.BOTH, kind: 'train_station', mode: MODE.RAIL });
  const nowhere = addStation(sim, { tx: 88, ty: 88, radius: 2, cargo: STATION_CARGO.BOTH });

  const a = eco.stationCargo(stop);
  assert.deepEqual(a.supplies, [PAX]);
  assert.deepEqual(a.accepts, [PAX]);
  assert.deepEqual(a.acceptsTown, [], 'a passenger stop takes no goods');

  const y = eco.stationCargo(yard);
  assert.deepEqual(y.supplies, [CARGO_ID.STEEL]);
  assert.deepEqual(y.accepts, [CARGO_ID.COAL, CARGO_ID.IRON_ORE]);
  assert.deepEqual(y.acceptsTown, []);

  const m = eco.stationCargo(mixed);
  assert.ok(m.supplies.includes(PAX) && m.accepts.includes(PAX));
  const wanted = town.demand.map((d) => d.cargo).sort((p, q) => p - q);
  assert.deepEqual(m.acceptsTown, wanted, 'a big freight station in town accepts every demanded good');
  for (const c of wanted) assert.ok(m.accepts.includes(c));

  assert.deepEqual(eco.stationCargo(nowhere), { acceptsTown: [], accepts: [], supplies: [] });
  assert.deepEqual(eco.stationCargo(999), { acceptsTown: [], accepts: [], supplies: [] });

  // A freight station that covers fewer than four buildings of the consuming zone accepts nothing for the town.
  const b = st.buildings;
  const edge = liveBuildings(st, 1).filter((i) => b.zone[i] === ZONE.RES)
    .sort((p, q) => Math.abs(b.tx[q] - town.tx) + Math.abs(b.ty[q] - town.ty) - Math.abs(b.tx[p] - town.tx) - Math.abs(b.ty[p] - town.ty))[0];
  const tiny = addStation(sim, { tx: b.tx[edge], ty: b.ty[edge], radius: 0, cargo: STATION_CARGO.CARGO });
  assert.deepEqual(eco.stationCargo(tiny).acceptsTown, []);
});

// =============================================================================================
// Routing (SPEC 7.2)
// =============================================================================================

/** A routing instance on a bare state with hand-made stations and lines. */
function routeKit(size = 128) {
  const sim = createTestSim({ size, install: [fakeNetwork, install] });
  fakeWorld(sim);
  sim.start();
  const cov = { ensure() {}, townPax: [], townFreight: [], indSt: [], st: [] };
  const route = createRouting({ sim, state: sim.state, cov });
  const finish = () => { let n = 0; do { route.update(); n++; } while (sim.state.econ.route.next !== null && n < 100000); return n; };
  return { sim, route, finish };
}

test('routing: ride cost is leg time + half the headway + boarding, walks join nearby stations', () => {
  const { sim, route, finish } = routeKit();
  const A = addStation(sim, { tx: 10, ty: 10 }), B = addStation(sim, { tx: 60, ty: 10 }), C = addStation(sim, { tx: 110, ty: 90 });
  const D = addStation(sim, { tx: 60, ty: 15 });      // five tiles from B: a walking transfer
  const L1 = addLine(sim, { stops: [A, B], legTime: [100, 100], vehicles: 2, run: false });
  const L2 = addLine(sim, { stops: [D, C], legTime: [200, 200], vehicles: 1, run: false, mode: MODE.RAIL });
  const before = sim.state.ver.routes;
  finish();
  assert.equal(sim.state.ver.routes, before + 1, 'ver.routes bumps once per rebuild');
  assert.equal(sim.state.econ.routeLinesVer, sim.state.ver.lines);

  const K = CARGO_CLASS.PAX;
  assert.equal(route.lookup(A, B, K), 100 + 50 + 60);
  assert.deepEqual({ ...route.R }, { next: B, line: L1 });
  const walk = Math.round((5 * TILE / WALK_SPEED + 30) * 100) / 100;
  assert.equal(route.lookup(B, D, K), walk);
  assert.deepEqual({ ...route.R }, { next: D, line: 0 });
  assert.equal(route.lookup(D, C, K), 200 + 200 + 60);
  // Multi-modal trip: bus A -> B, walk B -> D, train D -> C.
  assert.ok(Math.abs(route.lookup(A, C, K) - (210 + walk + 460)) < 1e-6);
  assert.deepEqual({ ...route.R }, { next: B, line: L1 });
  route.lookup(B, C, K);
  assert.deepEqual({ ...route.R }, { next: D, line: 0 }, 'at B the next hop is the walk to D');
  route.lookup(D, C, K);
  assert.deepEqual({ ...route.R }, { next: C, line: L2 });
  assert.equal(route.lookup(C, A, K), 460 + walk + 210, 'and the same way back');

  assert.equal(route.lookup(A, C, CARGO_CLASS.BULK), Infinity, 'passenger stations and lines carry no freight');
  assert.equal(route.lookup(A, 999, K), Infinity);
  assert.equal(route.lookup(0, A, K), Infinity);
  assert.equal(route.headwayAt(A), 100);
  assert.equal(route.headwayAt(C), 400);
  assert.ok(route.served(A, K) && !route.served(A, CARGO_CLASS.BULK));
  assert.deepEqual({ h: route.lineInfo(L1).h, c: route.lineInfo(L1).c }, { h: 100, c: 20 });
  assert.equal(route.lineInfo(999), null);
});

test('routing: picks the faster of two lines and respects cargo classes and station kinds', () => {
  const { sim, route, finish } = routeKit();
  const both = { cargo: STATION_CARGO.BOTH }, freight = { cargo: STATION_CARGO.CARGO };
  const A = addStation(sim, { tx: 10, ty: 10, ...both }), B = addStation(sim, { tx: 100, ty: 10, ...both });
  const F = addStation(sim, { tx: 100, ty: 100, ...freight }), P = addStation(sim, { tx: 10, ty: 100 });
  const slow = addLine(sim, { stops: [A, B], legTime: [900, 900], vehicles: 4, run: false, classMask: PAX_MASK | FREIGHT_MASK });
  const fast = addLine(sim, { stops: [A, B], legTime: [300, 300], vehicles: 1, run: false, classMask: PAX_MASK });
  const cargoLine = addLine(sim, { stops: [B, F, P], legTime: [100, 100, 100], vehicles: 1, run: false, classMask: PAX_MASK | BIT(CARGO_CLASS.BULK) });
  finish();
  // fast: 300 + 300 (half of the 600 s headway) + 60 = 660; slow: 900 + 225 + 60 = 1185.
  assert.equal(route.lookup(A, B, CARGO_CLASS.PAX), 660);
  assert.equal(route.R.line, fast);
  assert.equal(route.lookup(A, B, CARGO_CLASS.GENERAL), 1185, 'freight must take the line that carries it');
  assert.equal(route.R.line, slow);
  assert.equal(route.lookup(B, F, CARGO_CLASS.BULK), 100 + 150 + 60);
  assert.equal(route.R.line, cargoLine);
  assert.equal(route.lookup(B, F, CARGO_CLASS.PAX), Infinity, 'no passengers to a freight-only station');
  assert.equal(route.lookup(B, P, CARGO_CLASS.PAX), 200 + 150 + 60, 'passengers ride past the freight station');
  assert.equal(route.lookup(B, P, CARGO_CLASS.BULK), Infinity, 'no bulk to a passenger-only station');
  assert.equal(route.lookup(B, F, CARGO_CLASS.LIQUID), Infinity, 'no vehicle on the line carries liquids');
});

test('routing: a station that appears twice in a line only sells rides to its next calls', () => {
  const { sim, route, finish } = routeKit();
  const A = addStation(sim, { tx: 10, ty: 10 }), B = addStation(sim, { tx: 60, ty: 10 }), C = addStation(sim, { tx: 110, ty: 10 });
  addLine(sim, { stops: [A, B, C, B], legTime: [100, 100, 100, 100], vehicles: 1, run: false });   // out and back
  finish();
  const wait = 200 + 60;
  assert.equal(route.lookup(A, C, CARGO_CLASS.PAX), 200 + wait);
  assert.equal(route.lookup(B, C, CARGO_CLASS.PAX), 100 + wait);
  assert.equal(route.lookup(B, A, CARGO_CLASS.PAX), 100 + wait, 'from B the vehicle is taken in the right direction');
  assert.equal(route.lookup(C, A, CARGO_CLASS.PAX), 200 + wait);
});

test('routing: invalid, empty and unmeasured lines', () => {
  const { sim, route, finish } = routeKit();
  const A = addStation(sim, { tx: 10, ty: 10 }), B = addStation(sim, { tx: 60, ty: 10 }), C = addStation(sim, { tx: 110, ty: 10 });
  const broken = addLine(sim, { stops: [A, B], legTime: 100, vehicles: 1, run: false });
  const empty = addLine(sim, { stops: [A, B], legTime: 100, vehicles: 0, run: false });
  sim.state.lines[broken].valid = false;
  finish();
  assert.equal(route.lookup(A, B, CARGO_CLASS.PAX), Infinity, 'invalid lines and lines without vehicles carry nobody');
  assert.equal(route.lineInfo(empty), null);
  // No measurement yet: the leg time is estimated from the path length and the headway from the round trip.
  const fresh = addLine(sim, { stops: [B, C], legTime: [0, 0], vehicles: 2, run: false });
  const L = sim.state.lines[fresh];
  L.legDist = [800, 800]; L.headway = 0; L.capacity = 0;
  finish();
  const leg = 800 / 10 + 30;
  assert.equal(route.lookup(B, C, CARGO_CLASS.PAX), leg + leg / 2 + 60);
  assert.equal(route.lineInfo(fresh).c, 20, 'a default vehicle size until the vehicles module measured one');
});

test('routing: rebuilds are spread over ticks and answers stay on the old tables meanwhile', () => {
  const { sim, route, finish } = routeKit(256);
  const ids = [];
  for (let i = 0; i < 120; i++) ids.push(addStation(sim, { tx: 10 + (i % 12) * 20, ty: 10 + Math.floor(i / 12) * 22, cargo: STATION_CARGO.BOTH }));
  for (let l = 0; l < 60; l++) {
    const stops = [];
    for (let k = 0; k < 6; k++) stops.push(ids[(l * 7 + k * 11) % ids.length]);
    addLine(sim, { stops: [...new Set(stops)], legTime: 100 + l, vehicles: 2, run: false, classMask: PAX_MASK | FREIGHT_MASK });
  }
  const first = finish();
  assert.ok(first > 3, 'a big network takes several ticks to route: ' + first);
  const v0 = sim.state.ver.routes;
  const t0 = route.lookup(ids[0], ids[50], CARGO_CLASS.PAX);
  assert.ok(t0 < Infinity);

  // One more line makes a shortcut; until the new tables are complete the old answer is served.
  addLine(sim, { stops: [ids[0], ids[50]], legTime: 10, vehicles: 1, run: false });
  route.update();
  assert.notEqual(sim.state.econ.route.next, null, 'the rebuild is in progress');
  assert.equal(sim.state.ver.routes, v0);
  assert.equal(route.lookup(ids[0], ids[50], CARGO_CLASS.PAX), t0);
  let worst = 0;
  for (let n = 0; sim.state.econ.route.next !== null && n < 10000; n++) {
    const a = performance.now();
    route.update();
    worst = Math.max(worst, performance.now() - a);
  }
  assert.equal(sim.state.ver.routes, v0 + 1);
  assert.equal(route.lookup(ids[0], ids[50], CARGO_CLASS.PAX), 10 + 10 + 60);
  assert.ok(worst < 8, 'no rebuild step blocks a tick: ' + worst.toFixed(2) + ' ms');
});

test('routing: measured times drifting away from the tables trigger a rebuild', () => {
  const { sim, route, finish } = routeKit();
  const A = addStation(sim, { tx: 10, ty: 10 }), B = addStation(sim, { tx: 60, ty: 10 });
  const L = addLine(sim, { stops: [A, B], legTime: [100, 100], vehicles: 1, run: false });
  finish();
  assert.equal(route.lookup(A, B, CARGO_CLASS.PAX), 100 + 100 + 60);
  const line = sim.state.lines[L];
  line.legTime = [105, 105]; line.roundTrip = 210; line.headway = 210;
  sim.state.calendar.day += 20;
  finish();
  assert.equal(route.lookup(A, B, CARGO_CLASS.PAX), 260, 'small changes are ignored');
  line.legTime = [160, 160]; line.roundTrip = 320; line.headway = 320;
  sim.state.calendar.day += 20;
  finish();
  assert.equal(route.lookup(A, B, CARGO_CLASS.PAX), 160 + 160 + 60);
});

test('routing: connections and econ.links list the towns joined by passenger service', () => {
  const sim = makeGame({
    size: 128, towns: [{ name: 'Alder', tx: 24, ty: 24, size: 0.2 }, { name: 'Brook', tx: 100, ty: 24, size: 0.2 }, { name: 'Cinder', tx: 60, ty: 100, size: 0.2 }],
  });
  const st = sim.state, eco = sim.api.economy;
  const [a, b, c] = [1, 2, 3].map((id) => addStation(sim, { tx: st.towns[id].tx, ty: st.towns[id].ty }));
  assert.deepEqual(eco.connections(1), []);
  const bus = addLine(sim, { stops: [a, b], legTime: 200, vehicles: 2, run: false });
  settle(sim);
  assert.deepEqual(st.econ.links, [{ a: 1, b: 2 }]);
  assert.deepEqual(eco.connections(1), [{ town: 2, mode: MODE.ROAD, line: bus, time: 200 + 100 + 60 }]);
  assert.deepEqual(eco.connections(3), []);
  const boat = addLine(sim, { stops: [b, c], legTime: 300, vehicles: 1, run: false, mode: MODE.WATER });
  settle(sim);
  assert.deepEqual(st.econ.links, [{ a: 1, b: 2 }, { a: 1, b: 3 }, { a: 2, b: 3 }]);
  const fromC = eco.connections(3);
  assert.deepEqual(fromC.map((x) => x.town), [1, 2]);
  assert.ok(fromC.every((x) => x.line === boat && x.mode === MODE.WATER), 'the first leg from Cinder is the boat');
  assert.equal(eco.connections(99).length, 0);
});

// =============================================================================================
// Passengers (SPEC 7.3)
// =============================================================================================

test('passengers: trips appear at covered stations, each with a destination and a next hop', () => {
  const { sim, ta, tb, sa, sb, line } = paxGame({ run: false });
  const st = sim.state;
  sim.runDays(40);
  for (const [from, to, origin, dest] of [[sa, sb, ta, tb], [sb, sa, tb, ta]]) {
    const se = st.econ.stations[from];
    assert.ok(se.count > 0, 'passengers wait at station ' + from);
    assert.equal(se.count, waitingUnits(se));
    assert.equal(se.byCargo[PAX], se.count);
    for (const p of se.waiting) {
      assert.equal(p.cargo, PAX);
      assert.ok(Number.isInteger(p.n) && p.n > 0);
      assert.equal(p.to, to);
      assert.equal(p.next, to);
      assert.equal(p.line, line);
      assert.deepEqual([p.sk, p.si, p.dk, p.di], [0, origin.id, 0, dest.id]);
      assert.deepEqual([p.ox, p.oy, p.dx, p.dy], [origin.tx, origin.ty, dest.tx, dest.ty]);
      assert.ok(p.t0 > 0 && p.t0 <= st.calendar.tick && p.tw <= st.calendar.tick);
      assert.equal(p.hop, 0);
    }
    assert.ok(se.waiting.length <= 12, 'identical trips are merged into few packets: ' + se.waiting.length);
    assert.equal(sim.api.economy.waitingFor(from, line), se.count);
    assert.equal(sim.api.economy.waitingFor(from, line, PAX_MASK), se.count);
    assert.equal(sim.api.economy.waitingFor(from, line, FREIGHT_MASK), 0);
    assert.equal(sim.api.economy.waitingFor(from, line + 5), 0);
  }
  assert.ok(ta.paxMade > 0 && tb.paxMade > 0);
  const rows = sim.api.economy.stationWaiting(sa);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { cargo: PAX, n: st.econ.stations[sa].count, to: sb, next: sb, line });
});

test('passengers: nobody is generated without a route, an uncovered town or a full station', () => {
  // No line at all.
  const none = paxGame({ noLine: true });
  none.sim.runDays(60);
  assert.equal(none.ta.paxMade + none.ta.lastPaxMade, 0);
  for (const id of [none.sa, none.sb]) assert.ok(!none.sim.state.econ.stations[id] || none.sim.state.econ.stations[id].count === 0);

  // A line whose other end covers nothing.
  const sim = makeGame({ size: 96, towns: [TWO_TOWNS[0]] });
  const sa = addStation(sim, { tx: 24, ty: 24 }), far = addStation(sim, { tx: 80, ty: 80 });
  addLine(sim, { stops: [sa, far], legTime: 150, vehicles: 4, run: false });
  sim.runDays(60);
  assert.equal(sim.state.econ.stations[sa].count, 0, 'an empty field attracts nobody');

  // The pool never exceeds the station capacity, whatever the service.
  const tight = paxGame({ capacity: 15, vehicleCap: 200, vehicles: 12, run: false });
  for (let d = 0; d < 80; d++) {
    tight.sim.runDays(1);
    assert.ok(tight.sim.state.econ.stations[tight.sa].byCargo[PAX] <= 15);
  }
  assert.equal(tight.sim.state.econ.stations[tight.sa].byCargo[PAX], 15, 'it fills to the brim and stops');
});

test('passengers: demand follows service frequency, speed against the private alternative, and the era', () => {
  const made = (o) => {
    const g = paxGame({ seed: 5, ...o });
    g.sim.runDays(360);
    return g.ta.paxMade + g.ta.lastPaxMade + g.sim.state.econ.stations[g.sa].in + g.sim.state.econ.stations[g.sa].lastIn;
  };
  const delivered = (o) => {
    const g = paxGame({ seed: 5, ...o });
    g.sim.runDays(720);
    return g.sim.state.econ.delivered[PAX];
  };
  const base = delivered({ vehicles: 4 }), frequent = delivered({ vehicles: 8 });
  assert.ok(base > 50, 'a served pair of towns moves passengers: ' + base);
  assert.ok(frequent > base * 1.3, `more vehicles carry more people (${base} -> ${frequent})`);
  const crawl = delivered({ vehicles: 4, legTime: 1500 });
  assert.ok(crawl < base * 0.35, `a line far slower than walking is hardly used (${base} -> ${crawl})`);
  const modern = made({ vehicles: 4, options: { startYear: 1990 } }), early = made({ vehicles: 4 });
  assert.ok(modern < early, `private cars take trips away in later eras (${early} -> ${modern})`);
});

test('passengers: residents covered by two stations are not counted twice', () => {
  const one = paxGame({ seed: 9, vehicles: 6, vehicleCap: 60, run: false });
  const two = paxGame({ seed: 9, vehicles: 6, vehicleCap: 60, run: false });
  // A second stop on the same tile area, served by the same line pattern.
  const extra = addStation(two.sim, { tx: two.ta.tx + 1, ty: two.ta.ty });
  addLine(two.sim, { stops: [extra, two.sb], legTime: 150, vehicles: 6, capacity: 60, run: false });
  one.sim.runDays(30); two.sim.runDays(30);
  const a = one.ta.paxMade, b = two.ta.paxMade;
  assert.ok(a > 0);
  assert.ok(b < a * 1.25, `two stops over the same houses do not double the trips (${a} vs ${b})`);
});

test('passengers: trips turned away by a full station still count as wanted', () => {
  const g = paxGame({ seed: 2, capacity: 8, vehicles: 6, vehicleCap: 60, run: false });
  const st = g.sim.state;
  g.sim.runDays(40);                                            // 10 Feb: Alder's month started on the 6th
  const se = st.econ.stations[g.sa];
  assert.equal(se.byCargo[PAX], 8, 'the stop is full');
  const made0 = g.ta.paxMade, in0 = se.in;
  g.sim.runDays(12);
  const wanted = g.ta.paxMade - made0, placed = se.in - in0;
  assert.ok(wanted > placed + 5, `residents keep wanting to travel (${wanted} wanted, ${placed} could wait)`);
  assert.ok(se.byCargo[PAX] <= 8);
});

// =============================================================================================
// Loading and unloading (SPEC 7.4)
// =============================================================================================

test('loadVehicle: fills compartments by class, oldest first, within space and the unit budget', () => {
  const { sim, sa, sb, line } = freightGame({ run: false, vehicles: 1 });
  const st = sim.state, eco = sim.api.economy, se = st.econ.stations[sa] || (sim.runDays(1), st.econ.stations[sa]);
  se.waiting.length = 0; se.count = 0; se.byCargo.fill(0);
  const tick = st.calendar.tick;
  inject(sim, sa, { cargo: CARGO_ID.LOGS, n: 30, to: sb, line, sk: 1, si: 1, dk: 1, di: 2, tw: tick - 50, t0: tick - 50 });
  inject(sim, sa, { cargo: CARGO_ID.PLANKS, n: 10, to: sb, line, dk: 1, di: 2, tw: tick - 10, t0: tick - 10 });
  inject(sim, sa, { cargo: CARGO_ID.COAL, n: 25, to: sb, line, dk: 1, di: 2 });
  inject(sim, sa, { cargo: CARGO_ID.LOGS, n: 7, to: sb, line: line + 1, dk: 1, di: 2 });        // waits for another line
  inject(sim, sa, { cargo: CARGO_ID.LOGS, n: 5, to: 77, next: 77, line, dk: 1, di: 2 });       // next stop is not on the line

  const v = handVehicle(sim, line, [{ mask: BIT(CARGO_CLASS.FLAT), cap: 24 }, { mask: BIT(CARGO_CLASS.FLAT) | BIT(CARGO_CLASS.BULK), cap: 20 }]);
  const sentBefore = st.industries[1].sent[0];
  assert.equal(eco.loadVehicle(v, sa, line, 0, 10), 10, 'the unit budget limits one call');
  assert.equal(v.loadN, 10);
  assert.deepEqual(v.comps.map((c) => c.used), [10, 0]);
  assert.equal(eco.loadVehicle(v, sa, line, 0, 0.4), 1, 'slow loaders still move one unit per call');
  assert.equal(eco.loadVehicle(v, sa, line, 0, 1000), 33);
  assert.equal(v.loadN, 44);
  assert.equal(v.capN, 44);
  assert.deepEqual(v.comps.map((c) => c.used), [24, 20]);
  assert.equal(eco.loadVehicle(v, sa, line, 0, 1000), 0, 'full');

  const on = (cargo) => v.load.filter((p) => p.cargo === cargo).reduce((a, p) => a + p.n, 0);
  assert.equal(on(CARGO_ID.LOGS), 30, 'the oldest packet boards first, across both compartments');
  assert.equal(on(CARGO_ID.PLANKS), 10, 'mixed cargo of one class shares a compartment');
  assert.equal(on(CARGO_ID.COAL), 4, 'bulk only fits the compartment that takes it');
  for (const p of v.load) {
    assert.ok(p.c === 0 || p.c === 1);
    assert.ok(v.comps[p.c].mask & BIT(CARGO[p.cargo].cls));
    assert.equal(p.next, sb);
  }
  assert.equal(se.byCargo[CARGO_ID.LOGS], 12, 'units for other lines and other stops stay');
  assert.equal(se.byCargo[CARGO_ID.COAL], 21);
  assert.equal(se.count, waitingUnits(se));
  assert.equal(se.out, 44);
  assert.equal(st.industries[1].sent[0], sentBefore + 30, 'the producer counts what left on a vehicle');
  assert.equal(se.lastVisit, st.calendar.tick);
  const flow = st.econ.flowsCur.find((f) => f.cargo === CARGO_ID.LOGS && f.from === sa);
  assert.deepEqual(flow, { from: sa, to: sb, line, cargo: CARGO_ID.LOGS, n: 30 });

  eco.dropLoad(v);
  assert.equal(v.loadN, 0);
  assert.equal(v.load.length, 0);
  assert.deepEqual(v.comps.map((c) => c.used), [0, 0]);
  assert.equal(eco.loadVehicle(v, 999, line, 0, 10), 0, 'unknown station');
});

test('unloadVehicle: delivers at the final station, pays by the formula and feeds the industry', () => {
  const { sim, camp, mill, sa, sb, line } = freightGame({ run: false, vehicles: 1 });
  const st = sim.state, eco = sim.api.economy;
  sim.runDays(1);
  const v = handVehicle(sim, line, [{ mask: BIT(CARGO_CLASS.FLAT), cap: 40 }]);
  v.mode = MODE.RAIL;
  const se = st.econ.stations[sa];
  se.waiting.length = 0; se.count = 0; se.byCargo.fill(0);
  const ox = camp.tx + 1, oy = camp.ty + 1, dx = mill.tx + 1, dy = mill.ty + 1;
  inject(sim, sa, { cargo: CARGO_ID.LOGS, n: 40, to: sb, line, sk: 1, si: camp.id, dk: 1, di: mill.id, ox, oy, dx, dy });
  assert.equal(eco.loadVehicle(v, sa, line, 0, 100), 40);
  sim.run(600);                                                // one sim minute on the road

  const nothing = eco.unloadVehicle(v, sa, 100, UNLOAD.AUTO);
  assert.deepEqual({ ...nothing }, { moved: 0, income: 0, remaining: 0 }, 'nothing gets off where it boarded');
  assert.deepEqual({ ...eco.unloadVehicle(v, sb, 100, UNLOAD.NONE) }, { moved: 0, income: 0, remaining: 0 });

  const money = st.company.money, stock = mill.inStock[0];
  const r1 = eco.unloadVehicle(v, sb, 15, UNLOAD.AUTO);
  assert.equal(r1.moved, 15);
  assert.equal(r1.remaining, 25);
  const distM = Math.hypot(dx - ox, dy - oy) * TILE, seconds = 600 * DT;
  const expected = eco.payment(CARGO_ID.LOGS, 15, distM, seconds);
  assert.equal(r1.income, expected);
  assert.ok(expected > 0);
  assert.equal(st.company.money, money + expected);
  assert.equal(st.company.ledger.month[LEDGER.INCOME_RAIL], expected, 'income is booked under the mode of the delivering vehicle');
  assert.equal(v.loadN, 25);
  assert.equal(v.comps[0].used, 25);
  const r2 = eco.unloadVehicle(v, sb, 100, UNLOAD.AUTO);
  assert.equal(r2.moved, 25);
  assert.equal(r2.remaining, 0);
  assert.equal(r2, r1, 'the result object is shared');
  assert.equal(v.load.length, 0);
  assert.equal(st.econ.delivered[CARGO_ID.LOGS], 40);
  assert.equal(st.econ.deliveredYear[CARGO_ID.LOGS], 40);
  assert.equal(mill.got[0], 40);
  assert.equal(mill.inStock[0], stock + 40);
  assert.equal(st.econ.stations[sb].byCargo[CARGO_ID.LOGS], 0, 'delivered cargo does not sit in the pool');

  let event = null;
  sim.on('cargo:delivered', (e) => { event = { ...e }; });
  sim.runDays(1);
  assert.deepEqual(event, { station: sb, n: 40, income: st.company.ledger.month[LEDGER.INCOME_RAIL] });
});

test('unloadVehicle: transfers wait for their next line, forced unloading re-routes, full stations lose cargo', () => {
  const sim = makeGame({ size: 128, towns: [{ name: 'Alder', tx: 20, ty: 20, size: 0.2 }, { name: 'Cinder', tx: 100, ty: 100, size: 0.2 }] });
  const st = sim.state, eco = sim.api.economy;
  const A = addStation(sim, { tx: 20, ty: 20 }), B = addStation(sim, { tx: 60, ty: 20, capacity: 12 }), C = addStation(sim, { tx: 100, ty: 100 });
  const L1 = addLine(sim, { stops: [A, B], legTime: 100, vehicles: 1, run: false });
  const L2 = addLine(sim, { stops: [B, C], legTime: 100, vehicles: 1, run: false });
  settle(sim);
  sim.runDays(1);
  const v = handVehicle(sim, L1, [{ mask: PAX_MASK, cap: 50 }]);
  const seA = st.econ.stations[A];
  seA.waiting.length = 0; seA.count = 0; seA.byCargo.fill(0);
  inject(sim, A, { cargo: PAX, n: 20, to: C, next: B, line: L1, sk: 0, si: 1, dk: 0, di: 2 });
  assert.equal(eco.loadVehicle(v, A, L1, 0, 100), 20);
  const t0 = v.load[0].t0;
  sim.run(100);

  const r = eco.unloadVehicle(v, B, 100, UNLOAD.AUTO);
  assert.equal(r.moved, 20);
  assert.equal(r.income, 0, 'a transfer pays nothing yet');
  const seB = st.econ.stations[B];
  assert.equal(seB.byCargo[PAX], 12, 'the station holds what fits');
  assert.equal(seB.lost, 8, 'and the rest is lost');
  const p = seB.waiting[0];
  assert.deepEqual([p.to, p.next, p.line, p.hop, p.t0], [C, C, L2, 1, t0], 'it waits for the second line and keeps its start time');
  assert.equal(p.tw, st.calendar.tick, 'the give-up timer restarts at the transfer');
  assert.equal(st.econ.delivered[PAX], 0);

  // The second vehicle completes the journey and is paid for all of it.
  const v2 = handVehicle(sim, L2, [{ mask: PAX_MASK, cap: 50 }]);
  assert.equal(eco.loadVehicle(v2, B, L2, 0, 100), 12);
  sim.run(200);
  const done = eco.unloadVehicle(v2, C, 100, UNLOAD.AUTO);
  assert.equal(done.moved, 12);
  const dist = Math.hypot(100 - 20, 100 - 20) * TILE;
  assert.equal(done.income, eco.payment(PAX, 12, dist, (st.calendar.tick - t0) * DT), 'origin to destination, door to door');
  assert.equal(st.towns[1].paxMoved, 12, 'the origin town counts the completed trips');

  // UNLOAD.ALL puts through-passengers off; they are routed onwards from where they stand.
  seA.waiting.length = 0; seA.count = 0; seA.byCargo.fill(0);
  inject(sim, A, { cargo: PAX, n: 5, to: B, line: L1, sk: 0, si: 1, dk: 0, di: 2 });
  assert.equal(eco.loadVehicle(v, A, L1, 0, 100), 5);
  const forced = eco.unloadVehicle(v, A, 100, UNLOAD.ALL);
  assert.equal(forced.moved, 5);
  assert.equal(v.loadN, 0);
  const back = seA.waiting[seA.waiting.length - 1];
  assert.deepEqual([back.n, back.to, back.next, back.line, back.hop], [5, B, B, L1, 1]);
});

test('unloadVehicle: goods for a town count towards its demand', () => {
  const sim = makeGame({ size: 96, towns: [{ name: 'Alder', tx: 24, ty: 24, size: 0.6 }], industries: [{ type: INDUSTRY_ID.QUARRY, tx: 70, ty: 70, rot: 0 }] });
  const st = sim.state, eco = sim.api.economy, town = st.towns[1];
  const yard = addStation(sim, { tx: town.tx, ty: town.ty, radius: 9, cargo: STATION_CARGO.CARGO, capacity: 300 });
  const far = addStation(sim, { tx: 67, ty: 70, radius: 4, cargo: STATION_CARGO.CARGO, capacity: 300 });
  const line = addLine(sim, { stops: [far, yard], legTime: 100, vehicles: 1, run: false, classMask: FREIGHT_MASK });
  settle(sim);
  sim.runDays(1);
  const demand = town.demand[0];
  const v = handVehicle(sim, line, [{ mask: FREIGHT_MASK, cap: 60 }]);
  inject(sim, far, { cargo: demand.cargo, n: 9, to: yard, line, sk: 1, si: 1, dk: 0, di: 1, dx: town.tx, dy: town.ty });
  assert.equal(eco.loadVehicle(v, far, line, 0, 100), 9);
  sim.run(50);
  const r = eco.unloadVehicle(v, yard, 100, UNLOAD.AUTO);
  assert.equal(r.moved, 9);
  assert.ok(r.income > 0);
  assert.equal(demand.got, 9);
  assert.equal(st.econ.delivered[demand.cargo], 9);
});

// =============================================================================================
// Payment (SPEC 7.5)
// =============================================================================================

test('payment: distance, speed factor, minimum distance, difficulty and inflation', () => {
  const sim = makeGame({ size: 64 });
  const pay = sim.api.economy.payment, c = CARGO[PAX];
  // 2 km in 200 s = 10 m/s against a reference of 14 m/s.
  const speedF = 0.5 + 0.5 * (10 / c.refSpeed);
  assert.equal(pay(PAX, 10, 2000, 200), Math.round(10 * c.value * 2 * speedF * PAY_SCALE));
  assert.equal(pay(PAX, 10, 2000, 20), Math.round(10 * c.value * 2 * 1.5 * PAY_SCALE), 'the speed bonus is capped at 1.5');
  assert.equal(pay(PAX, 10, 2000, 1e7), Math.round(10 * c.value * 2 * 0.5 * PAY_SCALE), 'and never falls below 0.5');
  assert.equal(pay(PAX, 10, 20, 1e7), Math.round(10 * c.value * PAY_MIN_DIST_KM * 0.5 * PAY_SCALE), 'short hops pay the minimum distance');
  assert.equal(pay(PAX, 10, 2000, 0), pay(PAX, 10, 2000, 1), 'time is at least one second');
  assert.equal(pay(PAX, 0, 2000, 200), 0);
  assert.equal(pay(999, 5, 2000, 200), 0);
  assert.ok(pay(CARGO_ID.MACHINES, 10, 5000, 600) > pay(CARGO_ID.STONE, 10, 5000, 600), 'valuable cargo pays more');
  assert.ok(pay(PAX, 10, 4000, 400) > 1.9 * pay(PAX, 10, 2000, 200), 'pay grows with distance');
  const base = pay(PAX, 10, 2000, 200);
  sim.state.company.inflation = 1.5;
  assert.equal(pay(PAX, 10, 2000, 200), Math.round(10 * c.value * 2 * speedF * PAY_SCALE * 1.5));
  const hard = makeGame({ size: 64, options: { difficulty: 'hard' } });
  assert.equal(hard.api.economy.payment(PAX, 10, 2000, 200), Math.round(10 * c.value * 2 * speedF * PAY_SCALE * DIFFICULTY.hard.income));
  assert.ok(hard.api.economy.payment(PAX, 10, 2000, 200) < base);
});

// =============================================================================================
// Waiting limits and ratings (SPEC 7.4)
// =============================================================================================

test('give-up: units that wait too long are lost, with one cargo:lost event per station and day', () => {
  const { sim, sa, sb, line } = paxGame({ run: false, vehicles: 1, legTime: 400 });
  const st = sim.state;
  sim.runDays(1);
  const se = st.econ.stations[sa];
  se.waiting.length = 0; se.count = 0; se.byCargo.fill(0); se.acc = 0;
  const tpd = st.calendar.ticksPerDay, tick = st.calendar.tick;
  const limit = CARGO[PAX].maxWaitDays;
  inject(sim, sa, { cargo: PAX, n: 6, to: sb, line, tw: tick - (limit - 3) * tpd });   // three days of patience left
  inject(sim, sa, { cargo: PAX, n: 4, to: sb, line, tw: tick - (limit - 3) * tpd, dk: 0, di: 2 });
  const events = [];
  sim.on('cargo:lost', (e) => events.push({ ...e, day: st.calendar.day }));
  sim.runDays(2);
  assert.equal(events.length, 0, 'still inside the limit');
  const before = se.count;
  assert.ok(before >= 10);
  sim.runDays(3);
  assert.equal(events.length, 1, 'both packets go in one event');
  assert.deepEqual({ station: events[0].station, cargo: events[0].cargo, n: events[0].n }, { station: sa, cargo: PAX, n: 10 });
  assert.equal(se.lost, 10);
  assert.ok(!se.waiting.some((p) => p.tw < tick), 'the expired packets are gone');
  assert.equal(se.count, waitingUnits(se));
  assert.equal(se.byCargo[PAX], se.count);
});

test('give-up: freight waits by its own cargo limit and stranded units expire too', () => {
  const { sim, sa, sb, line } = freightGame({ run: false, vehicles: 1 });
  const st = sim.state;
  sim.runDays(1);
  const se = st.econ.stations[sa];
  const tpd = st.calendar.ticksPerDay, tick = st.calendar.tick;
  inject(sim, sa, { cargo: CARGO_ID.FRUIT, n: 5, to: sb, line, tw: tick - (CARGO[CARGO_ID.FRUIT].maxWaitDays + 1) * tpd });
  inject(sim, sa, { cargo: CARGO_ID.STONE, n: 5, to: sb, line, tw: tick - (CARGO[CARGO_ID.FRUIT].maxWaitDays + 1) * tpd });
  inject(sim, sa, { cargo: CARGO_ID.STONE, n: 3, to: 0, next: 0, line: -1, tw: tick - (CARGO[CARGO_ID.STONE].maxWaitDays + 1) * tpd });
  sim.runDays(1);
  assert.equal(se.byCargo[CARGO_ID.FRUIT], 0, 'fruit spoils after its short limit');
  assert.equal(se.byCargo[CARGO_ID.STONE], 5, 'stone is patient');
  assert.equal(se.lost, 8);
});

test('rating: frequent, uncrowded service is rated higher than a rare or overcrowded one', () => {
  const rate = (o) => {
    const g = paxGame({ seed: 3, ...o });
    g.sim.runDays(500);
    return g.sim.state.econ.stations[g.sa].rating;
  };
  const good = rate({ vehicles: 8, vehicleCap: 40 }), rare = rate({ vehicles: 1, vehicleCap: 40, legTime: 600 });
  assert.ok(good > 0.6, 'good service: ' + good.toFixed(2));
  assert.ok(rare < good - 0.1, `rare service rates lower (${rare.toFixed(2)} vs ${good.toFixed(2)})`);
  const none = paxGame({ noLine: true });
  none.sim.runDays(200);
  const idle = none.sim.state.econ.stations[none.sa].rating;
  assert.ok(idle < 0.35, 'a station no line calls at sinks to the floor: ' + idle.toFixed(2));
  for (const r of [good, rare, idle]) assert.ok(r >= 0 && r <= 1);
});

test('stations: a removed station drops its pool, waiting units are re-routed when lines change', () => {
  const sim = makeGame({ size: 128, towns: [{ name: 'Alder', tx: 20, ty: 20, size: 0.2 }, { name: 'Brook', tx: 100, ty: 20, size: 0.2 }] });
  const st = sim.state;
  const A = addStation(sim, { tx: 20, ty: 20 }), B = addStation(sim, { tx: 100, ty: 20 }), B2 = addStation(sim, { tx: 100, ty: 22 });
  const L1 = addLine(sim, { stops: [A, B], legTime: 200, vehicles: 2, run: false });
  settle(sim);
  sim.runDays(30);
  const se = st.econ.stations[A];
  assert.ok(se.count > 0 && se.waiting.every((p) => p.line === L1 && p.to === B));

  // The line is rerouted to another stop in the same town: waiting passengers follow it there.
  st.lines[L1].stops[1].station = B2;
  st.ver.lines++;
  sim.runDays(2);
  assert.ok(se.count > 0);
  for (const p of se.waiting) assert.deepEqual([p.to, p.next, p.line], [B2, B2, L1]);

  // No line any more: they are stranded (line -1) until they give up.
  st.lines[L1].valid = false;
  st.ver.lines++;
  sim.runDays(2);
  assert.ok(se.waiting.length > 0 && se.waiting.every((p) => p.line === -1 && p.next === 0));
  assert.equal(sim.api.economy.stationWaiting(A)[0].line, 0, 'the station window shows them without a line');

  removeStation(sim, A);
  sim.runDays(2);
  assert.equal(st.econ.stations[A], null);
  assert.deepEqual(sim.api.economy.stationWaiting(A), []);
});

test('stations: monthly counters roll over and last month\'s flows are published', () => {
  const { sim, sa, sb, line } = paxGame({ vehicles: 4 });
  const st = sim.state;
  sim.runDays(31 + 28 + 31 + 5);
  const se = st.econ.stations[sa];
  assert.ok(se.lastIn > 0 && se.lastOut > 0, 'last month saw traffic');
  assert.ok(st.econ.flows.length > 0);
  const f = st.econ.flows.find((x) => x.from === sa);
  assert.deepEqual(Object.keys(f).sort(), ['cargo', 'from', 'line', 'n', 'to']);
  assert.deepEqual([f.to, f.line, f.cargo], [sb, line, PAX]);
  assert.ok(f.n > 0);
  sim.runDays(365);
  assert.ok(st.econ.deliveredLastYear[PAX] > 0);
  assert.equal(st.econ.delivered[PAX], st.econ.deliveredLastYear[PAX] + st.econ.deliveredYear[PAX]);
});

// =============================================================================================
// Freight (SPEC 7.3) and industries (SPEC 7.6)
// =============================================================================================

test('freight: output is offered to a station with a route to a consumer and carried to it', () => {
  // Six trucks of 30 on a 100 s leg carry about 54 logs a month: most of the camp's output.
  const { sim, camp, mill, sa, sb, line } = freightGame({ vehicles: 6 });
  const st = sim.state, def = INDUSTRY_TYPES[camp.type];
  sim.runDays(20);
  const se = st.econ.stations[sa];
  const p = se.waiting.find((q) => q.cargo === CARGO_ID.LOGS) || st.vehicles.find((v) => v && v.load.length).load[0];
  assert.deepEqual([p.cargo, p.to, p.next, p.sk, p.si, p.dk, p.di], [CARGO_ID.LOGS, sb, sb, 1, camp.id, 1, mill.id]);
  assert.deepEqual([p.ox, p.oy, p.dx, p.dy], [camp.tx + 1, camp.ty + 1, mill.tx + 1, mill.ty + 1]);
  assert.ok(Number.isInteger(p.n));

  sim.runDays(345);
  assert.ok(st.econ.delivered[CARGO_ID.LOGS] > 300, 'logs reach the sawmill: ' + st.econ.delivered[CARGO_ID.LOGS]);
  assert.ok(ledger(st, LEDGER.INCOME_ROAD) > 0);
  assert.ok(mill.lastGot[0] > 0 && mill.lastMade[0] > 0, 'the sawmill works with what it gets');
  assert.ok(camp.lastSent[0] > 0.7 * camp.lastMade[0], 'the camp ships most of its output');
  assert.ok(camp.shipped > 0.6 && camp.shipped <= 1);
  assert.ok(mill.supplied > 0.5 && mill.supplied <= 1);
  const monthly = def.base * INDUSTRY_LEVEL_MULT[1];
  assert.ok(Math.abs(camp.lastMade[0] - monthly) < monthly * 0.15, 'a level 1 camp makes about its base output a month: ' + camp.lastMade[0]);
  // Planks pile up at the mill: nobody takes them.
  assert.ok(mill.outStock[0] > 0);
  assert.equal(mill.lastSent[0], 0);
});

test('freight: without a route the stock piles up to two months of output and production stops', () => {
  const { sim, camp, mill, sa } = freightGame({ noLine: true });
  const st = sim.state, def = INDUSTRY_TYPES[camp.type];
  sim.runDays(400);
  const cap = STOCK_MONTHS * def.base * INDUSTRY_LEVEL_MULT[1];
  assert.ok(Math.abs(camp.outStock[0] - cap) < 0.01 * cap, 'the store holds two months: ' + camp.outStock[0]);
  assert.ok(camp.lastMade[0] < 1, 'production has throttled');
  assert.equal(camp.lastSent[0], 0);
  assert.ok(camp.shipped < 0.05);
  assert.ok(!st.econ.stations[sa] || st.econ.stations[sa].count === 0, 'nothing is handed to a station without a route');
  assert.equal(mill.outStock[0], 0, 'a processor without input makes nothing');
  assert.equal(mill.supplied, 0);
});

test('freight: the pool respects station capacity and the line it waits for', () => {
  const { sim, sa } = freightGame({ run: false, capacity: 40, vehicleCap: 500, vehicles: 6 });
  for (let d = 0; d < 120; d++) {
    sim.runDays(1);
    assert.ok(sim.state.econ.stations[sa].byCargo[CARGO_ID.LOGS] <= 40);
  }
  assert.equal(sim.state.econ.stations[sa].byCargo[CARGO_ID.LOGS], 40);

  // A weak line gets a queue it can carry, not the whole output of the industry.
  const weak = freightGame({ run: false, vehicleCap: 6, vehicles: 1, legTime: 300 });
  weak.sim.runDays(200);
  const queued = weak.sim.state.econ.stations[weak.sa].byCargo[CARGO_ID.LOGS];
  assert.ok(queued > 0 && queued < 150, 'the queue is sized to the service: ' + queued);
  assert.ok(weak.camp.outStock[0] > 60, 'the rest stays at the industry');
});

test('freight: goods go to the consumer that needs them, towns included', () => {
  // A cannery with stock, a town that wants food and a sawmill that does not.
  const sim = makeGame({
    size: 96, options: { climate: 2 },
    towns: [{ name: 'Alder', tx: 24, ty: 60, size: 0.5 }],
    industries: [{ type: INDUSTRY_ID.CANNERY, tx: 60, ty: 20, rot: 0 }, { type: INDUSTRY_ID.SAWMILL, tx: 80, ty: 60, rot: 0 }],
  });
  const st = sim.state, town = st.towns[1], cannery = st.industries[1];
  if (!town.demand.some((d) => d.cargo === CARGO_ID.FOOD)) town.demand[0].cargo = CARGO_ID.FOOD;
  const opts = { cargo: STATION_CARGO.CARGO, capacity: 400 };
  const src = addStation(sim, { ...opts, tx: 64, ty: 20, radius: 3 }), dst = addStation(sim, { ...opts, tx: town.tx, ty: town.ty, radius: 8 });
  const mill = addStation(sim, { ...opts, tx: 84, ty: 60, radius: 3 });
  addLine(sim, { stops: [src, dst], legTime: 100, vehicles: 3, classMask: FREIGHT_MASK, capacity: 30 });
  addLine(sim, { stops: [src, mill], legTime: 50, vehicles: 3, classMask: FREIGHT_MASK, capacity: 30 });
  settle(sim);
  cannery.inStock[0] = 200;
  sim.runDays(240);
  const need = town.demand.find((d) => d.cargo === CARGO_ID.FOOD);
  assert.ok(st.econ.delivered[CARGO_ID.FOOD] > 20, 'food was delivered: ' + st.econ.delivered[CARGO_ID.FOOD]);
  assert.ok(need.lastGot + need.got > 0);
  assert.ok(need.sat > 0, 'satisfaction rises');
  assert.equal(st.econ.stations[mill].in + st.econ.stations[mill].lastIn, 0, 'nothing is sent where nobody wants it');
  assert.ok(st.towns[1].growth.goods > 0);
});

test('industries: production is limited by the scarcest input and boosted by optional ones', () => {
  const sim = makeGame({
    size: 96,
    industries: [{ type: INDUSTRY_ID.STEEL_MILL, tx: 20, ty: 20, rot: 0 }, { type: INDUSTRY_ID.MACHINE_FACTORY, tx: 60, ty: 20, rot: 0 }, { type: INDUSTRY_ID.MACHINE_FACTORY, tx: 60, ty: 60, rot: 0 }],
  });
  const st = sim.state, [steel, plain, boosted] = [st.industries[1], st.industries[2], st.industries[3]];
  steel.inStock[0] = 40; steel.inStock[1] = 10;                 // plenty of ore, little coal
  plain.inStock[0] = 30;
  boosted.inStock[0] = 30; boosted.inStock[1] = 30;             // steel and plastics
  sim.runDays(60);
  assert.ok(Math.abs(steel.outStock[0] - 10) < 1e-6, 'steel made = coal available: ' + steel.outStock[0]);
  assert.ok(Math.abs(steel.inStock[0] - 30) < 1e-6 && steel.inStock[1] === 0);
  assert.ok(Math.abs(plain.outStock[0] - 30) < 1e-6);
  assert.ok(Math.abs(boosted.outStock[0] - 45) < 1e-6, 'plastics add half again: ' + boosted.outStock[0]);
  assert.ok(Math.abs(boosted.inStock[1] - 15) < 1e-6, 'and are used up at half a unit per batch');
  // Raw producers make base x level multiplier a month.
  const quarry = makeGame({ size: 64, industries: [{ type: INDUSTRY_ID.QUARRY, tx: 30, ty: 30, rot: 0 }] });
  quarry.state.industries[1].level = 3;
  quarry.runDays(30);
  const made = quarry.state.industries[1].made[0] + quarry.state.industries[1].lastMade[0];
  assert.ok(Math.abs(made - INDUSTRY_TYPES[INDUSTRY_ID.QUARRY].base * INDUSTRY_LEVEL_MULT[3]) < 12, 'level 3 output: ' + made);
});

test('industries: a processor keeps taking input when nobody collects its output', () => {
  const sim = makeGame({ size: 64, industries: [{ type: INDUSTRY_ID.SAWMILL, tx: 30, ty: 30, rot: 0 }] });
  const mill = sim.state.industries[1], monthly = INDUSTRY_TYPES[mill.type].base * INDUSTRY_LEVEL_MULT[1];
  sim.on('calendar:day', () => { mill.inStock[0] += monthly / 30; });  // a steady supply of logs
  sim.runDays(200);
  assert.ok(Math.abs(mill.outStock[0] - STOCK_MONTHS * monthly) < 1e-6, 'uncollected planks fill the store: ' + mill.outStock[0]);
  assert.ok(mill.inStock[0] < monthly, 'the logs do not back up: ' + mill.inStock[0]);
  assert.ok(mill.lastMade[0] > 0.8 * monthly, 'it keeps sawing: ' + mill.lastMade[0]);
  assert.equal(mill.lastSent[0], 0);
});

test('industries: a well served industry levels up after about a year, a neglected one falls back', () => {
  const { sim, camp, mill } = freightGame({ vehicles: 6, vehicleCap: 40 });
  const st = sim.state;
  const events = [], news = [];
  sim.on('industry:level', (e) => events.push({ ...e, year: st.calendar.year }));
  sim.on('news', (n) => news.push({ ...n }));
  sim.runDays(365 + 120);
  assert.equal(camp.level, 2, 'twelve good months raise the level');
  const up = events.find((e) => e.industry === camp.id);
  assert.deepEqual({ level: up.level, dir: up.dir }, { level: 2, dir: 1 });
  assert.ok(news.some((n) => n.kind === 'industry' && n.ref.kind === 'industry' && n.ref.id === camp.id && /expanding/.test(n.text)));
  assert.equal(mill.level, 1, 'the sawmill ships nothing, so it does not grow');
  const verBefore = st.ver.industries;

  // Service stops: after about eighteen bad months the level drops again, but never below 1.
  for (const v of st.vehicles) if (v) v.line = 0;
  st.lines[1].valid = false; st.ver.lines++;
  sim.runDays(31 * (LEVEL_DOWN_MONTHS + 4));
  assert.equal(camp.level, 1);
  const down = events.filter((e) => e.industry === camp.id).pop();
  assert.deepEqual({ level: down.level, dir: down.dir }, { level: 1, dir: -1 });
  assert.ok(st.ver.industries > verBefore);
  assert.ok(news.some((n) => /cut back/.test(n.text)));
  sim.runDays(31 * (LEVEL_DOWN_MONTHS + 4));
  assert.equal(camp.level, 1, 'level 1 is the floor');
  assert.ok(camp.level <= MAX_INDUSTRY_LEVEL && LEVEL_UP_MONTHS === 12);
});

test('industries: new types open when their year comes, never-served ones may close', () => {
  const sim = makeGame({
    size: 128, options: { startYear: 1868 },
    towns: [{ name: 'Alder', tx: 30, ty: 30, size: 0.2 }, { name: 'Brook', tx: 96, ty: 96, size: 0.2 }],
    industries: [{ type: INDUSTRY_ID.QUARRY, tx: 60, ty: 20, rot: 0 }, { type: INDUSTRY_ID.QUARRY, tx: 20, ty: 80, rot: 0 }],
  });
  const st = sim.state, added = [], closed = [], news = [];
  sim.on('industry:added', (e) => added.push(e.industry));
  sim.on('industry:closed', (e) => closed.push(e.industry));
  sim.on('news', (n) => news.push(n.text));
  sim.runDays(365 * 3);
  assert.ok(st.calendar.year >= 1871);
  const types = st.industries.filter(Boolean).map((i) => i.type);
  assert.ok(types.includes(INDUSTRY_ID.OIL_WELL), 'oil wells appear in 1870');
  assert.ok(added.length > 0 && news.some((t) => /has opened/.test(t)));
  for (const id of added) {
    const ind = st.industries[id];
    if (!ind) continue;
    for (let y = ind.ty; y < ind.ty + ind.h; y++) for (let x = ind.tx; x < ind.tx + ind.w; x++) assert.equal(st.world.occ[y * st.world.size + x], OCC.INDUSTRY);
    for (const town of st.towns.filter(Boolean)) {
      assert.ok(Math.max(Math.abs(town.tx - ind.tx), Math.abs(town.ty - ind.ty)) >= 8, 'new industries keep clear of towns');
    }
  }
  // Decades without any transport: a duplicate level 1 industry may shut, the last of its type never does.
  sim.runDays(365 * 60);
  assert.ok(closed.length > 0, 'some unserved industry closed');
  assert.ok(news.some((t) => /closed down/.test(t)));
  for (const id of closed) assert.equal(st.industries[id], null);
  const left = st.industries.filter(Boolean);
  assert.ok(left.some((i) => i.type === INDUSTRY_ID.QUARRY), 'the map keeps at least one of each type it had');
  for (let ti = 0; ti < st.world.occ.length; ti++) {
    if (st.world.occ[ti] === OCC.INDUSTRY) assert.ok(st.industries[st.world.occId[ti]], 'closed industries free their tiles');
  }
});

// =============================================================================================
// Towns (SPEC 7.6)
// =============================================================================================

test('towns: service, goods and connections make a town grow faster than neglect', () => {
  const run = (served) => {
    const g = paxGame({ seed: 21, vehicles: served ? 8 : 0, vehicleCap: 30, noLine: !served });
    const st = g.sim.state;
    if (served) {
      // Keep every demanded good satisfied.
      g.sim.on('calendar:day', () => { for (const d of g.ta.demand) d.got = Math.max(d.got, d.need); });
    }
    const start = g.ta.pop, buildings = liveBuildings(st, 1).length, streets = g.ta.streets;
    g.sim.runDays(365 * 12);
    return { g, start, pop: g.ta.pop, buildings, streets };
  };
  const good = run(true), bad = run(false);
  const tg = good.g.ta, tn = bad.g.ta;
  assert.ok(tg.growth.pax > 0.3, 'passenger factor: ' + tg.growth.pax.toFixed(2));
  assert.ok(tg.growth.goods > 0.9, 'goods factor: ' + tg.growth.goods.toFixed(2));
  assert.ok(tg.growth.reach > 0, 'reach factor');
  assert.equal(tn.growth.pax, 0);
  assert.equal(tn.growth.goods, 0);
  assert.equal(tn.growth.reach, 0);
  assert.ok(tg.growth.rate > 2.5 * tn.growth.rate, `rate ${tg.growth.rate.toFixed(5)} vs ${tn.growth.rate.toFixed(5)}`);
  const gainGood = good.pop - good.start, gainBad = bad.pop - bad.start;
  assert.ok(gainGood > 2 * gainBad && gainGood > 0.3 * good.start, `growth ${gainGood} vs ${gainBad} from ${good.start}`);
  assert.ok(gainBad >= 0, 'an unserved town still grows a little');
  assert.ok(tg.rating > tn.rating, 'residents rate the service');
  assert.ok(tg.traffic < tn.traffic * 1.2, 'good transit keeps traffic in check');
  assert.equal(tg.history.length, 13);
  assert.ok(tg.history[12] > tg.history[0]);
  assert.ok(tg.lastPaxMade > 0 && tg.lastPaxMoved > 0);
  for (const f of ['pax', 'goods', 'reach', 'emissions', 'traffic']) assert.ok(tg.growth[f] >= 0 && tg.growth[f] <= 1, f);

  // The bookkeeping still matches the buildings after twelve years of growth.
  const st = good.g.sim.state, b = st.buildings;
  let res = 0;
  const zones = [0, 0, 0];
  for (const i of liveBuildings(st, 1)) { zones[b.zone[i]]++; if (b.zone[i] === ZONE.RES) res += b.pop[i]; }
  assert.equal(tg.pop, res);
  assert.deepEqual(tg.zoneCount, zones);
  assert.ok(liveBuildings(st, 1).length > good.buildings, 'new buildings were added');
});

test('towns: growth upgrades buildings, extends streets, raises demand and reports milestones', () => {
  const sim = makeGame({ size: 96, towns: [{ name: 'Alder', tx: 48, ty: 48, size: 0.28 }], options: { startYear: 1900 } });
  const st = sim.state, town = st.towns[1], b = st.buildings;
  const grew = [], news = [];
  sim.on('town:grew', (e) => grew.push({ ...e }));
  sim.on('news', (n) => news.push({ ...n }));
  const start = { pop: town.pop, streets: town.streets, radius: town.radius, demand: town.demand.length, roads: sim.roadCommands };
  const levelSum = () => liveBuildings(st, 1).reduce((a, i) => a + b.level[i], 0) / liveBuildings(st, 1).length;
  const meanLevel = levelSum();
  assert.ok(start.pop < 1000 && start.demand === 2);
  // Ideal conditions every month.
  sim.on('calendar:day', () => {
    town.growth.pax = 1; town.growth.reach = 1;
    for (const d of town.demand) d.got = d.need;
  });
  sim.runDays(365 * 40);
  assert.ok(town.pop > 2 * start.pop, `population ${start.pop} -> ${town.pop}`);
  assert.ok(town.streets > start.streets && sim.roadCommands > start.roads, 'the street grid was extended');
  assert.ok(town.radius >= start.radius);
  assert.ok(levelSum() > meanLevel, 'buildings were upgraded');
  assert.ok(town.demand.length >= 3, 'a bigger town asks for more goods');
  assert.equal(new Set(town.demand.map((d) => d.cargo)).size, town.demand.length);
  assert.ok(grew.length >= 1 && grew[0].town === 1 && grew[0].pop >= 1000);
  const item = news.find((n) => n.kind === 'town');
  assert.ok(item && /Alder has grown to 1,000 residents/.test(item.text), item && item.text);
  assert.deepEqual(item.ref, { kind: 'town', id: 1 });
  assert.ok(TOWN_MILESTONES.includes(1000));
  for (const i of liveBuildings(st, 1)) {
    assert.equal(b.pop[i], buildingPop(b.zone[i], b.level[i]));
    assert.ok(b.level[i] <= MAX_BUILDING_LEVEL);
  }
  // Demand scales with the population.
  for (const d of town.demand) assert.equal(d.need, Math.max(1, Math.round(DEMAND_RATE[d.cargo] * town.pop / 100)));
});

test('towns: goods delivered in big loads keep a town supplied between deliveries', () => {
  const sim = makeGame({ size: 96, towns: [{ name: 'Alder', tx: 48, ty: 48, size: 0.5 }] });
  const town = sim.state.towns[1], d = town.demand[0], other = town.demand[1];
  let day = 0;
  sim.on('calendar:day', () => { if (day++ % 91 === 0) d.got += 3 * d.need; });   // a quarter's need every quarter
  sim.runDays(365 * 2);
  assert.ok(d.sat > 0.7, 'satisfaction holds between loads: ' + d.sat.toFixed(2));
  assert.ok(d.store >= 0 && d.store <= 3 * d.need, 'the store is bounded: ' + d.store);
  assert.equal(other.sat, 0, 'goods nobody brings stay unsatisfied');
  assert.ok(town.growth.goods > 0.3 && town.growth.goods < 0.6, 'one of two goods supplied: ' + town.growth.goods.toFixed(2));
});

test('towns: pollution and traffic slow growth, heavy pollution shrinks a town', () => {
  const run = (dirty) => {
    const sim = makeGame({ size: 96, seed: 4, towns: [{ name: 'Alder', tx: 48, ty: 48, size: 0.4 }] });
    const town = sim.state.towns[1];
    if (dirty) {
      sim.on('calendar:day', () => {
        for (let dx = -16; dx <= 16; dx += 8) for (let dy = -16; dy <= 16; dy += 8) sim.api.economy.addEmission((town.tx + dx) * TILE, (town.ty + dy) * TILE, 400);
      });
    }
    const start = town.pop;
    sim.runDays(365 * 8);
    return { town, start };
  };
  const clean = run(false), dirty = run(true);
  assert.ok(dirty.town.emissions > 0.5, 'emissions factor: ' + dirty.town.emissions.toFixed(2));
  assert.ok(clean.town.emissions < 0.1);
  assert.ok(dirty.town.growth.rate < 0 && clean.town.growth.rate > 0);
  assert.ok(dirty.town.pop < dirty.start, `a smog-bound town loses residents (${dirty.start} -> ${dirty.town.pop})`);
  assert.ok(clean.town.pop > clean.start);
  // Traffic: population per street tile, scaled by the car era.
  const early = makeGame({ size: 96, seed: 4, towns: [{ name: 'Alder', tx: 48, ty: 48, size: 0.8 }] });
  const late = makeGame({ size: 96, seed: 4, towns: [{ name: 'Alder', tx: 48, ty: 48, size: 0.8 }], options: { startYear: 1980 } });
  early.runDays(60); late.runDays(60);
  const te = early.state.towns[1], tl = late.state.towns[1];
  assert.ok(tl.traffic > 2 * te.traffic && tl.traffic <= 1, `traffic ${te.traffic.toFixed(2)} in 1850, ${tl.traffic.toFixed(2)} in 1980`);
  assert.equal(late.api.economy.trafficAt(tl.tx, tl.ty), tl.traffic);
  assert.equal(late.api.economy.trafficAt(2, 2), 0, 'no traffic outside towns');
  assert.equal(late.api.economy.trafficAt(-5, 9999), 0);
});

// =============================================================================================
// Pollution
// =============================================================================================

test('pollution: emissions land in their cell, spread a little and decay', () => {
  const sim = makeGame({ size: 96 });
  const econ = sim.state.econ, cps = econ.pollutionCells;
  assert.equal(cps, Math.ceil(96 / POLLUTION_CELL));
  assert.equal(econ.pollution.length, cps * cps);
  const cell = 5 * cps + 6;
  sim.api.economy.addEmission((6 * POLLUTION_CELL + 3) * TILE, (5 * POLLUTION_CELL + 3) * TILE, 2000);
  const v0 = econ.pollution[cell];
  assert.ok(v0 > 0);
  for (let i = 0; i < econ.pollution.length; i++) if (i !== cell) assert.equal(econ.pollution[i], 0);
  sim.api.economy.addEmission(-50, 20, 100);
  sim.api.economy.addEmission(1e9, 20, 100);
  sim.api.economy.addEmission(100, 100, -5);
  assert.equal(econ.pollution.reduce((a, b) => a + b, 0), v0, 'out-of-map and negative amounts are ignored');
  sim.runDays(20);
  assert.ok(econ.pollution[cell] < v0 && econ.pollution[cell] > 0.4 * v0, 'it decays slowly');
  assert.ok(econ.pollution[cell + 1] > 0 && econ.pollution[cell - cps] > 0, 'and spreads to the neighbours');
  sim.runDays(365 * 3);
  assert.ok(econ.pollution[cell] < 0.001 * v0, 'after years it is gone');
  for (const v of econ.pollution) assert.ok(Number.isFinite(v) && v >= 0);
});

test('pollution: industries emit while they produce', () => {
  const sim = makeGame({ size: 96, industries: [{ type: INDUSTRY_ID.COAL_MINE, tx: 40, ty: 40, rot: 0 }, { type: INDUSTRY_ID.FARM, tx: 70, ty: 70, rot: 0 }] });
  const econ = sim.state.econ, cps = econ.pollutionCells;
  sim.runDays(30);
  const at = (ind) => econ.pollution[Math.floor(ind.z / (TILE * POLLUTION_CELL)) * cps + Math.floor(ind.x / (TILE * POLLUTION_CELL))];
  assert.ok(at(sim.state.industries[1]) > 0.01, 'the mine pollutes its cell');
  assert.ok(at(sim.state.industries[2]) < at(sim.state.industries[1]) / 20, 'the farm does not');
});

// =============================================================================================
// Whole-flow behaviour, determinism, saving
// =============================================================================================

test('flow: a coach line between two towns moves people and pays for itself', () => {
  // Six 8-seat coaches between towns 1.1 km apart (SPEC 14 reference line).
  const { sim, ta, tb, sa, sb } = paxGame({ vehicles: 6, vehicleCap: 8, legTime: 150, options: { sandbox: false, difficulty: 'medium' } });
  const st = sim.state;
  sim.runDays(365 * 2);
  const delivered = st.econ.delivered[PAX], income = ledger(st, LEDGER.INCOME_ROAD);
  assert.ok(delivered > 150, 'passengers delivered in two years: ' + delivered);
  assert.equal(income, st.vehicles.filter(Boolean).reduce((a, v) => a + v.income, 0), 'every crown was credited to a vehicle');
  const perYear = income / 2;
  assert.ok(perYear > 6 * 1500, 'income covers the running cost of six coaches: ' + Math.round(perYear));
  assert.ok(perYear < 6 * 9000 * 1.5, 'but does not repay them within months: ' + Math.round(perYear));
  assert.ok(ta.lastPaxMoved + ta.paxMoved > 0 && tb.lastPaxMoved + tb.paxMoved > 0);
  // Coaches leave mostly full and few passengers give up.
  const carried = st.vehicles.filter(Boolean).reduce((a, v) => a + v.loaded, 0);
  const lost = st.econ.stations[sa].lost + st.econ.stations[sa].lastLost + st.econ.stations[sb].lost + st.econ.stations[sb].lastLost;
  assert.ok(carried >= delivered);
  assert.ok(lost < 0.2 * (st.econ.stations[sa].lastIn + st.econ.stations[sb].lastIn + 1), 'queues are sized so that few give up: ' + lost);
  // Unit conservation: everything generated is waiting, on board, delivered or lost.
  assert.equal(st.econ.stations[sa].count, waitingUnits(st.econ.stations[sa]));
  for (const v of st.vehicles) if (v) assert.equal(v.loadN, v.load.reduce((a, p) => a + p.n, 0));
});

test('flow: a three-leg chain with a transfer delivers goods to a town', () => {
  // quarry --truck--> works (materials) --truck--> rail yard ~~walk~~ rail station --train--> town
  const sim = makeGame({
    size: 128, towns: [{ name: 'Alder', tx: 100, ty: 100, size: 0.6 }],
    industries: [{ type: INDUSTRY_ID.QUARRY, tx: 16, ty: 16, rot: 0 }, { type: INDUSTRY_ID.MATERIALS_PLANT, tx: 60, ty: 16, rot: 0 }],
  });
  const st = sim.state, town = st.towns[1];
  if (!town.demand.some((d) => d.cargo === CARGO_ID.CMAT)) town.demand[0].cargo = CARGO_ID.CMAT;
  const cargoSt = { cargo: STATION_CARGO.CARGO, capacity: 600, radius: 3 };
  const q = addStation(sim, { ...cargoSt, tx: 20, ty: 16 }), w = addStation(sim, { ...cargoSt, tx: 57, ty: 16 });
  const w2 = addStation(sim, { ...cargoSt, tx: 64, ty: 16 });
  const yard = addStation(sim, { ...cargoSt, tx: 64, ty: 60, radius: 1 }), rail = addStation(sim, { ...cargoSt, tx: 64, ty: 66, radius: 1, mode: MODE.RAIL, kind: 'train_station' });
  const goodsYard = addStation(sim, { ...cargoSt, tx: town.tx - 4, ty: town.ty, radius: 9, mode: MODE.RAIL, kind: 'train_station' });
  addLine(sim, { stops: [q, w], legTime: 80, vehicles: 3, classMask: BIT(CARGO_CLASS.BULK), capacity: 30 });
  addLine(sim, { stops: [w2, yard], legTime: 90, vehicles: 3, classMask: BIT(CARGO_CLASS.FLAT), capacity: 30 });
  addLine(sim, { stops: [rail, goodsYard], legTime: 120, vehicles: 1, classMask: BIT(CARGO_CLASS.FLAT), capacity: 120, mode: MODE.RAIL });
  settle(sim);
  sim.runDays(365 * 2);
  const works = st.industries[2];
  assert.ok(st.econ.delivered[CARGO_ID.STONE] > 200, 'stone reaches the works');
  assert.ok(works.lastMade[0] > 0);
  assert.ok(st.econ.delivered[CARGO_ID.CMAT] > 100, 'materials reach the town: ' + st.econ.delivered[CARGO_ID.CMAT]);
  assert.ok(ledger(st, LEDGER.INCOME_RAIL) > 0, 'the train is paid for the final delivery');
  const need = town.demand.find((d) => d.cargo === CARGO_ID.CMAT);
  assert.ok(need.sat > 0.3, 'the town is being supplied: ' + need.sat.toFixed(2));
  assert.ok(st.econ.stations[yard].lastOut + st.econ.stations[yard].out === 0, 'nothing boards at the truck yard: it walks to the rail station');
  assert.ok(st.econ.stations[rail].lastOut > 0);
  assert.ok(st.econ.flows.some((f) => f.cargo === CARGO_ID.CMAT && f.from === rail && f.to === goodsYard));
});

/** A busy little world: two towns, a freight chain, lines of two modes and running fake vehicles. */
function busyGame(seed) {
  const sim = makeGame({
    size: 128, seed,
    towns: [{ name: 'Alder', tx: 28, ty: 28, size: 0.4 }, { name: 'Brook', tx: 96, ty: 36, size: 0.3 }, { name: 'Cinder', tx: 60, ty: 100, size: 0.5 }],
    industries: [
      { type: INDUSTRY_ID.LUMBER_CAMP, tx: 60, ty: 10, rot: 0 }, { type: INDUSTRY_ID.SAWMILL, tx: 110, ty: 80, rot: 0 },
      { type: INDUSTRY_ID.FURNITURE_FACTORY, tx: 20, ty: 70, rot: 1 }, { type: INDUSTRY_ID.FARM, tx: 100, ty: 110, rot: 0 },
    ],
  });
  const st = sim.state, t = st.towns;
  const stops = [1, 2, 3].map((id) => addStation(sim, { tx: t[id].tx, ty: t[id].ty }));
  const extra = addStation(sim, { tx: t[1].tx + 4, ty: t[1].ty, cargo: STATION_CARGO.BOTH, radius: 8, capacity: 200, kind: 'train_station', mode: MODE.RAIL });
  const rail3 = addStation(sim, { tx: t[3].tx - 5, ty: t[3].ty, cargo: STATION_CARGO.BOTH, radius: 8, capacity: 200, kind: 'train_station', mode: MODE.RAIL });
  const f = { cargo: STATION_CARGO.CARGO, radius: 4, capacity: 300 };
  const camp = addStation(sim, { ...f, tx: 64, ty: 10 }), mill = addStation(sim, { ...f, tx: 107, ty: 80 }), fact = addStation(sim, { ...f, tx: 24, ty: 70 });
  addLine(sim, { stops: [stops[0], stops[1]], legTime: 170, vehicles: 4 });
  addLine(sim, { stops: [stops[1], stops[2], stops[1], stops[0]], legTime: 160, vehicles: 3 });
  addLine(sim, { stops: [extra, rail3], legTime: 140, vehicles: 2, classMask: PAX_MASK | FREIGHT_MASK, capacity: 80, mode: MODE.RAIL });
  addLine(sim, { stops: [camp, mill], legTime: 180, vehicles: 3, classMask: BIT(CARGO_CLASS.FLAT), capacity: 30 });
  addLine(sim, { stops: [mill, fact], legTime: 200, vehicles: 3, classMask: BIT(CARGO_CLASS.FLAT), capacity: 30 });
  addLine(sim, { stops: [fact, extra], legTime: 60, vehicles: 2, classMask: BIT(CARGO_CLASS.GENERAL), capacity: 20 });
  return sim;
}

test('determinism: two runs agree, and a saved game continues exactly like the original', () => {
  const a = busyGame(77), b = busyGame(77);
  a.runDays(500); b.runDays(500);
  assert.equal(stateHash(a.state), stateHash(b.state), 'same seed, same commands, same state');
  const st = a.state;
  assert.ok(st.econ.delivered[PAX] > 0 && st.econ.delivered[CARGO_ID.LOGS] > 0, 'the world is busy when it is saved');
  assert.ok(st.econ.stations.some((se) => se && se.waiting.length > 0));

  const text = encodeState(st, true);                           // strict: throws on NaN / Infinity anywhere
  assert.ok(text.length > 1000);
  const c = resume(text);
  assert.equal(stateHash(c.state), stateHash(a.state), 'loading changes nothing');
  for (const days of [1, 13, 200, 600]) {
    a.runDays(days); c.runDays(days);
    assert.equal(stateHash(c.state), stateHash(a.state), 'identical ' + days + ' more days after the load');
  }
  assert.ok(a.state.econ.delivered[CARGO_ID.PLANKS] > 0, 'the chain kept running');

  // The UI queries allocate but never change the state.
  const h = stateHash(a.state);
  a.api.economy.stationWaiting(1); a.api.economy.stationCargo(4); a.api.economy.connections(1);
  a.api.economy.townAt(30, 30); a.api.economy.trafficAt(30, 30); a.api.economy.waitingFor(1, 1); a.api.economy.payment(PAX, 5, 900, 90);
  assert.equal(stateHash(a.state), h);
});

test('state: everything the economy stores is plain finite data', () => {
  const sim = busyGame(5);
  sim.runDays(400);
  const st = sim.state;
  const check = (v, path) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
    if (typeof v === 'number') { assert.ok(Number.isFinite(v), 'finite: ' + path); return; }
    if (ArrayBuffer.isView(v)) { for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i])) assert.fail('non-finite in ' + path); return; }
    assert.equal(typeof v, 'object', 'plain data: ' + path);
    const proto = Object.getPrototypeOf(v);
    assert.ok(proto === Object.prototype || proto === Array.prototype, 'plain object or array: ' + path);
    for (const k of Object.keys(v)) check(v[k], path + '.' + k);
  };
  check(st.towns, 'towns'); check(st.industries, 'industries'); check(st.econ, 'econ'); check(st.buildings, 'buildings');
  for (const v of st.vehicles) if (v) check(v.load, 'vehicle.load');
  for (const town of st.towns) if (town) assert.ok(town.id <= 255);
  // Contracted fields exist.
  const se = st.econ.stations.find(Boolean);
  for (const k of ['waiting', 'count', 'byCargo', 'rating', 'lastVisit', 'in', 'out', 'lost', 'lastIn', 'lastOut', 'lastLost']) assert.ok(k in se, 'StationEcon.' + k);
  assert.equal(se.byCargo.length, CARGO_COUNT);
  const town = st.towns[1];
  for (const k of ['id', 'name', 'tx', 'ty', 'pop', 'zoneCount', 'radius', 'demand', 'growth', 'paxMade', 'paxMoved', 'lastPaxMade', 'lastPaxMoved', 'rating', 'traffic', 'emissions', 'history']) assert.ok(k in town, 'Town.' + k);
  assert.deepEqual(Object.keys(town.growth).sort(), ['emissions', 'goods', 'pax', 'rate', 'reach', 'traffic']);
  assert.deepEqual(Object.keys(town.demand[0]).sort(), ['cargo', 'got', 'lastGot', 'need', 'sat', 'store']);
  const ind = st.industries[1];
  for (const k of ['id', 'type', 'name', 'tx', 'ty', 'w', 'h', 'rot', 'x', 'y', 'z', 'level', 'inStock', 'outStock', 'made', 'lastMade', 'sent', 'lastSent', 'got', 'lastGot', 'shipped', 'supplied', 'trend', 'town', 'year']) assert.ok(k in ind, 'Industry.' + k);
  for (const k of ['stations', 'delivered', 'deliveredYear', 'deliveredLastYear', 'pollution', 'pollutionCells', 'flows', 'links', 'routeLinesVer']) assert.ok(k in st.econ, 'econ.' + k);
  const packet = st.econ.stations.find((x) => x && x.waiting.length).waiting[0];
  for (const k of ['cargo', 'n', 'to', 'next', 'line', 'sk', 'si', 'dk', 'di', 'ox', 'oy', 'dx', 'dy', 't0', 'tw']) assert.ok(Number.isFinite(packet[k]), 'Packet.' + k);
});

test('api: the contracted functions exist and cope with nonsense', () => {
  const sim = makeGame({ size: 64 });
  const eco = sim.api.economy;
  for (const k of ['init', 'loadVehicle', 'unloadVehicle', 'waitingFor', 'stationWaiting', 'dropLoad', 'payment', 'townAt', 'industryAt', 'connections', 'trafficAt', 'addEmission', 'stationCargo']) {
    assert.equal(typeof eco[k], 'function', k);
  }
  assert.equal(typeof eco.init()[Symbol.iterator], 'function', 'init is a generator');
  const v = { mode: MODE.ROAD, line: 0, comps: [{ mask: PAX_MASK, cap: 5, used: 0 }], load: [], loadN: 0, capN: 5 };
  assert.equal(eco.loadVehicle(v, 3, 1, 0, 10), 0);
  assert.deepEqual({ ...eco.unloadVehicle(v, 3, 10, UNLOAD.AUTO) }, { moved: 0, income: 0, remaining: 0 });
  assert.equal(eco.waitingFor(3, 1), 0);
  assert.deepEqual(eco.stationWaiting(3), []);
  assert.deepEqual(eco.connections(1), []);
  assert.equal(eco.townAt(5, 5), 0);
  eco.dropLoad(v);
  eco.dropLoad(null);
  sim.runDays(40);                                              // an empty world ticks without towns or industries
  const names = sim.systems.map((s) => s.name);
  for (const n of ['economy.generate', 'economy.stations', 'economy.routing', 'economy.towns', 'economy.industries', 'economy.pollution']) assert.ok(names.includes(n), n);
  const order = (n) => sim.systems.find((s) => s.name === n).order;
  assert.deepEqual(['generate', 'stations', 'routing', 'towns', 'industries', 'pollution'].map((n) => order('economy.' + n)), [400, 410, 420, 430, 440, 450]);
});

// =============================================================================================
// Performance (SPEC 13)
// =============================================================================================

test('performance: a large, busy map stays far inside the tick budget', () => {
  const N = 384, towns = [];
  for (let k = 0; k < 20; k++) towns.push({ name: 'Town' + k, tx: 40 + (k % 5) * 76, ty: 44 + Math.floor(k / 5) * 98, size: 0.25 + 0.75 * ((k * 7) % 10) / 10 });
  const industries = [];
  const kinds = [INDUSTRY_ID.LUMBER_CAMP, INDUSTRY_ID.SAWMILL, INDUSTRY_ID.FURNITURE_FACTORY, INDUSTRY_ID.COAL_MINE, INDUSTRY_ID.IRON_MINE, INDUSTRY_ID.STEEL_MILL, INDUSTRY_ID.FARM, INDUSTRY_ID.FLOUR_MILL, INDUSTRY_ID.BAKERY, INDUSTRY_ID.QUARRY, INDUSTRY_ID.MATERIALS_PLANT, INDUSTRY_ID.RANCH, INDUSTRY_ID.FOOD_PLANT];
  for (let k = 0; k < 52; k++) industries.push({ type: kinds[k % kinds.length], tx: 78 + (k % 4) * 76, ty: 20 + Math.floor(k / 4) * 28, rot: 0 });
  const t0 = performance.now();
  const sim = makeGame({ size: N, seed: 31, towns, industries });
  const initMs = performance.now() - t0;
  const st = sim.state;
  assert.equal(st.towns.filter(Boolean).length, 20);
  assert.ok(st.industries.filter(Boolean).length >= 45);

  // Three passenger stops per town, a freight yard per industry, 60 passenger lines, 40 freight lines, 300 vehicles.
  const stops = [];
  for (let id = 1; id <= 20; id++) {
    const t = st.towns[id];
    stops.push([addStation(sim, { tx: t.tx, ty: t.ty }), addStation(sim, { tx: t.tx + 6, ty: t.ty, cargo: STATION_CARGO.BOTH, radius: 9, capacity: 300 }), addStation(sim, { tx: t.tx, ty: t.ty - 6 })]);
  }
  const yards = [];
  for (const ind of st.industries) if (ind) yards.push(addStation(sim, { tx: ind.tx + ind.w, ty: ind.ty, cargo: STATION_CARGO.CARGO, radius: 4, capacity: 300 }));
  let vehicles = 0;
  for (let l = 0; l < 60; l++) {
    const a = l % 20, b = (a + 1 + (l % 3) * 4) % 20;
    addLine(sim, { stops: [stops[a][l % 3], stops[b][(l + 1) % 3], stops[(b + 5) % 20][1]], legTime: 150 + l, vehicles: 3, capacity: 30 });
    vehicles += 3;
  }
  for (let l = 0; l < 40; l++) {
    const a = yards[l % yards.length], b = yards[(l + 1) % yards.length], c = stops[l % 20][1];
    addLine(sim, { stops: [a, b, c], legTime: 200 + l, vehicles: 3, classMask: FREIGHT_MASK, capacity: 40 });
    vehicles += 3;
  }
  assert.equal(vehicles, 300);
  sim.runDays(400);                                             // warm up: routes, queues, vehicles in motion
  assert.ok(st.econ.delivered[PAX] > 1000, 'the big map is alive: ' + st.econ.delivered[PAX]);
  assert.ok(st.econ.delivered.reduce((a, b) => a + b, 0) > st.econ.delivered[PAX], 'freight moves too');

  // Time only the economy systems.
  const mine = sim.systems.filter((s) => s.name.startsWith('economy.'));
  const others = sim.systems.filter((s) => !s.name.startsWith('economy.'));
  const ticks = 365 * st.calendar.ticksPerDay;
  let total = 0, worst = 0;
  const cal = st.calendar;
  for (let i = 0; i < ticks; i++) {
    // Same order as sim.step(), with the economy systems timed apart from the fake vehicles.
    const before = sim.systems.length;
    sim.systems.length = 0;
    sim.step();                                                 // calendar and its listeners only
    for (const s of others) s.update(sim, st);
    const a = performance.now();
    for (const s of mine) s.update(sim, st);
    const ms = performance.now() - a;
    total += ms; if (ms > worst) worst = ms;
    for (const s of [...others, ...mine].sort((p, q) => p.order - q.order)) sim.systems.push(s);
    assert.equal(sim.systems.length, before);
    void cal;
  }
  const avg = total / ticks;
  const info = `init ${initMs.toFixed(0)} ms, economy tick avg ${(avg * 1000).toFixed(1)} us, worst ${worst.toFixed(2)} ms, ` +
    `${st.buildings.alive} buildings, ${st.net.stations.filter(Boolean).length} stations, ${st.lines.filter(Boolean).length} lines`;
  console.log('    ' + info);
  assert.ok(avg < 0.4, 'economy average per tick under 0.4 ms: ' + info);
  assert.ok(worst < 4, 'no economy tick over 4 ms: ' + info);
  assert.ok(initMs < 4000, 'towns and industries are created quickly: ' + info);

  // A station change (catchment cache rebuild) and a line change (route rebuild) cause no hitch either.
  addStation(sim, { tx: st.towns[1].tx - 6, ty: st.towns[1].ty, radius: 9, cargo: STATION_CARGO.BOTH });
  addLine(sim, { stops: [stops[0][0], stops[19][2]], legTime: 400, vehicles: 2 });
  let spike = 0;
  for (let i = 0; i < 600; i++) {
    const a = performance.now();
    sim.step();
    spike = Math.max(spike, performance.now() - a);
  }
  assert.ok(spike < 6, 'worst whole tick after a network change: ' + spike.toFixed(2) + ' ms');
  assert.equal(st.econ.routeLinesVer, st.ver.lines, 'the route tables caught up');
});

test('performance: the hot load/unload path does not allocate when nothing moves', () => {
  const { sim, sa, sb, line } = paxGame({ run: false, vehicles: 1 });
  sim.runDays(5);
  const eco = sim.api.economy;
  const v = handVehicle(sim, line, [{ mask: PAX_MASK, cap: 0 }]);   // no room: nothing can board
  const idle = handVehicle(sim, line, [{ mask: BIT(CARGO_CLASS.BULK), cap: 50 }]);
  for (let i = 0; i < 2000; i++) { eco.loadVehicle(idle, sa, line, 0, 5); eco.unloadVehicle(idle, sb, 5, UNLOAD.AUTO); }
  if (typeof globalThis.gc !== 'function') return;                  // exact heap numbers need --expose-gc
  globalThis.gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 200000; i++) {
    eco.loadVehicle(v, sa, line, 0, 5);
    eco.loadVehicle(idle, sa, line, 0, 5);
    eco.unloadVehicle(idle, sb, 5, UNLOAD.AUTO);
    eco.waitingFor(sa, line, PAX_MASK);
  }
  const grown = process.memoryUsage().heapUsed - before;
  assert.ok(grown < 512 * 1024, 'heap growth over 800k calls: ' + grown + ' bytes');
});
