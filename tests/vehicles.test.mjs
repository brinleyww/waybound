// Vehicles module: catalogue, consists and physics, line editing, purchase and sale, movement of all five
// modes on hand-built networks (fake network and economy APIs), reservations and collision freedom,
// load rules, aging and replacement, render data, determinism across save and resume.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MODE, NET, VSTATE, AIRPHASE, LOAD, UNLOAD, ERR, LEDGER, BODY, VKIND, CARGO_CLASS, SIGNAL, TRAM, TILE,
  MAX_TRAIN_UNITS, MAX_VEHICLES, END_YEAR, MIN_YEAR, AIRPORT_SIZES, COUPLING_GAP,
  createSim, encodeState, decodeState, stateHash, dir8Of, kmh, MinHeap, SQRT2,
} from '../src/sim/core/index.js';
import { createTestSim } from '../src/sim/core/testkit.js';
import {
  install, VEHICLE_MODELS, modelByKey, RFLAG, RENDER_STRIDE, successorOf, consistSummary,
} from '../src/sim/vehicles/index.js';
import { tractionAccel } from '../src/sim/vehicles/physics.js';

const P = 1 << CARGO_CLASS.PAX;

// =============================================================================================
// Fakes: a hand-built network on state.net with a small pathfinder, and a passenger economy
// =============================================================================================

function fakeNetwork(sim) {
  const st = sim.state, net = st.net, N = st.world.size;
  function node(netId, tx, ty, y = 8) {
    const tab = netId === NET.ROAD ? net.tileNode : net.tileRail;
    const have = tab[ty * N + tx];
    if (have) return have;
    const id = net.nodes.length;
    net.nodes.push({ id, net: netId, tx, ty, y, lvl: 0, edges: [], station: 0, term: -1, depot: 0, crossing: 0, owner: 1, x: (tx + 0.5) * TILE, z: (ty + 0.5) * TILE });
    tab[ty * N + tx] = id;
    return id;
  }
  function edge(a, b, o = {}) {
    const A = net.nodes[a], B = net.nodes[b];
    const id = net.edges.length;
    const rail = A.net === NET.RAIL;
    const e = {
      id, net: A.net, a, b, dir: dir8Of(B.tx - A.tx, B.ty - A.ty), h: dir8Of(B.tx - A.tx, B.ty - A.ty) * 32, hl: Math.hypot(B.tx - A.tx, B.ty - A.ty) * TILE, free: false, len: Math.hypot(B.tx - A.tx, B.ty - A.ty) * TILE,
      type: 0, lvl: o.lvl || 0, bridge: -1, speed: o.speed || kmh(rail ? 120 : 50), lanes: o.lanes || 1, oneWay: !!o.oneWay,
      busLane: !!o.busLane, tram: o.tram || 0, elec: !!o.elec, sigAB: 0, sigBA: 0, owner: 1, year: 1850, part: 0,
    };
    net.edges.push(e);
    A.edges.push(id); B.edges.push(id);
    if (rail) st.ver.rail++; else st.ver.road++;
    return id;
  }
  /** Nodes along 8-aligned waypoints, joined by unit edges. Returns the node ids. */
  function chain(netId, pts, o = {}) {
    const ids = [node(netId, pts[0][0], pts[0][1])];
    for (let i = 1; i < pts.length; i++) {
      let [x, y] = pts[i - 1];
      const [bx, by] = pts[i];
      const dx = Math.sign(bx - x), dy = Math.sign(by - y);
      while (x !== bx || y !== by) {
        x += dx; y += dy;
        const n = node(netId, x, y);
        const prev = ids[ids.length - 1];
        const exists = net.nodes[prev].edges.some((eid) => { const e = net.edges[eid]; return (e.a === prev && e.b === n) || (e.b === prev && e.a === n); });
        if (!exists) edge(prev, n, o);
        ids.push(n);
      }
    }
    return ids;
  }
  function edgeBetween(a, b) {
    for (const eid of net.nodes[a].edges) { const e = net.edges[eid]; if ((e.a === a && e.b === b) || (e.a === b && e.b === a)) return e; }
    return null;
  }
  let nextStation = 1, nextDepot = 1;
  function addStation(kind, mode, terminals, extra = {}) {
    const id = nextStation++;
    const t0 = terminals[0];
    const s = Object.assign({
      id, name: kind + ' ' + id, kind, mode, cargo: 2, tx: 0, ty: 0, w: 1, h: 1, rot: 0, tiles: [], x: t0.x, y: t0.y, z: t0.z,
      radius: 6, capacity: 200, terminals, size: terminals.length, lenTiles: 0, terminus: false, runway: null, town: 0,
      year: 1850, owner: 1, maint: 0, access: 0,
    }, extra);
    while (net.stations.length <= id) net.stations.push(null);
    net.stations[id] = s;
    st.ver.stations++;
    return s;
  }
  function term(idx, nodeId, nodes = []) {
    const n = net.nodes[nodeId];
    return { idx, node: nodeId, nodes, tile: -1, x: (n.tx + 0.5) * TILE, y: n.y, z: (n.ty + 0.5) * TILE, heading: 0, lenM: Math.max(16, nodes.length * TILE) };
  }
  function stop(kind, nodeId) {
    const mode = kind === 'tram_stop' ? MODE.TRAM : MODE.ROAD;
    const s = addStation(kind, mode, [term(0, nodeId)]);
    net.nodes[nodeId].station = s.id; net.nodes[nodeId].term = 0;
    return s;
  }
  function trainStation(platforms) {
    const s = addStation('train_station', MODE.RAIL, platforms.map((nodes, i) => term(i, nodes[nodes.length - 1], nodes)), { lenTiles: platforms[0].length });
    platforms.forEach((nodes, i) => nodes.forEach((n) => { net.nodes[n].station = s.id; net.nodes[n].term = i; }));
    return s;
  }
  function truckStation(access, bays) {
    const s = addStation('truck_station', MODE.ROAD, bays.map((b, i) => term(i, b)), { access });
    bays.forEach((b, i) => { net.nodes[b].station = s.id; net.nodes[b].term = i; });
    net.nodes[access].station = s.id;
    return s;
  }
  function harbour(berths) {
    return addStation('harbour', MODE.WATER, berths.map((t, i) => ({ idx: i, node: 0, nodes: [], tile: t, x: (t % N + 0.5) * TILE, y: 0, z: (((t / N) | 0) + 0.5) * TILE, heading: 0, lenM: 90 })));
  }
  function airport(cx, cz, size = 0, gates = 2) {
    const len = AIRPORT_SIZES[size].runway * TILE;
    const runway = { ax: cx - len / 2, az: cz, bx: cx + len / 2, bz: cz, y: 8, len };
    const t = [];
    for (let i = 0; i < gates; i++) t.push({ idx: i, node: 0, nodes: [], tile: -1, x: cx + (i - (gates - 1) / 2) * 40, y: 8, z: cz + 60, heading: Math.PI / 2, lenM: 40 });
    return addStation('airport', MODE.AIR, t, { runway, size });
  }
  function depot(mode, o) {
    const id = nextDepot++;
    const d = Object.assign({ id, name: 'Depot ' + id, mode, tx: 0, ty: 0, w: 1, h: 1, rot: 0, tiles: [], node: 0, tile: -1, station: 0, x: 0, y: 8, z: 0, heading: 0, year: 1850, maint: 0 }, o);
    if (d.node) { const n = net.nodes[d.node]; n.depot = id; d.x = (n.tx + 0.5) * TILE; d.z = (n.ty + 0.5) * TILE; d.y = n.y; }
    while (net.depots.length <= id) net.depots.push(null);
    net.depots[id] = d;
    st.ver.depots++;
    return d;
  }

  // ---- pathfinding (Dijkstra; rail over directed edges with the 45 degree rule)
  let queries = 0;
  function makePath(nodes, edges) {
    const cum = new Float32Array(nodes.length);
    let time = 0;
    for (let i = 0; i < edges.length; i++) { const e = net.edges[edges[i]]; cum[i + 1] = cum[i] + e.len; time += e.len / Math.min(e.speed, kmh(200)); }
    return Object.freeze({ nodes: Int32Array.from(nodes), edges: Int32Array.from(edges), cum, total: cum[cum.length - 1], time, ver: 0 });
  }
  function findPath(mode, from, to, opts = {}) {
    queries++;
    const A = net.nodes[from], B = net.nodes[to];
    if (!A || !B || from === to) return from === to && A ? makePath([from], []) : null;
    const rail = mode === MODE.RAIL;
    const heap = new MinHeap(64), dist = new Map(), prev = new Map();
    if (!rail) {
      const tramNeed = mode === MODE.TRAM ? (opts.electric ? TRAM.ELECTRIC : TRAM.TRACK) : 0;
      dist.set(from, 0); heap.push(0, from);
      while (heap.size) {
        const cur = heap.pop();
        if (cur === to) break;
        const g = dist.get(cur);
        for (const eid of net.nodes[cur].edges) {
          const e = net.edges[eid];
          const fwd = e.a === cur;
          if (e.oneWay && !fwd) continue;
          if (e.tram < tramNeed) continue;
          const m = fwd ? e.b : e.a;
          const ng = g + e.len / e.speed;
          if (dist.has(m) && dist.get(m) <= ng) continue;
          dist.set(m, ng); prev.set(m, [cur, eid]); heap.push(ng, m);
        }
      }
      if (!dist.has(to)) return null;
      const nodes = [to], edges = [];
      for (let c = to; c !== from;) { const [p, e] = prev.get(c); nodes.push(p); edges.push(e); c = p; }
      return makePath(nodes.reverse(), edges.reverse());
    }
    const dirIn = Number.isInteger(opts.fromH) ? (opts.fromH >> 5) & 7 : Number.isInteger(opts.fromDir) ? opts.fromDir & 7 : -1;
    const expand = (nodeId, dIn, g, ps) => {
      for (const eid of net.nodes[nodeId].edges) {
        const e = net.edges[eid];
        const fwd = e.a === nodeId;
        if (dIn >= 0) { let t = ((fwd ? e.dir : e.dir + 4) - dIn) & 7; if (t > 4) t = 8 - t; if (t > 1) continue; }
        if ((fwd ? e.sigBA : e.sigAB) === SIGNAL.ONEWAY) continue;
        if (opts.electric && !e.elec) continue;
        const s = e.id * 2 + (fwd ? 0 : 1);
        const ng = g + e.len / e.speed;
        if (dist.has(s) && dist.get(s) <= ng) continue;
        dist.set(s, ng); prev.set(s, ps); heap.push(ng, s);
      }
    };
    expand(from, dirIn, 0, -1);
    const done = new Set();
    let goal = -1;
    while (heap.size) {
      const s = heap.pop();
      if (done.has(s)) continue;
      done.add(s);
      const e = net.edges[s >> 1], at = s & 1 ? e.a : e.b;
      if (at === to) { goal = s; break; }
      expand(at, s & 1 ? (e.dir + 4) & 7 : e.dir, dist.get(s), s);
    }
    if (goal < 0) return null;
    const edges = [], nodes = [];
    for (let s = goal; s >= 0; s = prev.get(s)) { const e = net.edges[s >> 1]; edges.push(e.id); nodes.push(s & 1 ? e.a : e.b); }
    nodes.push(from);
    return makePath(nodes.reverse(), edges.reverse());
  }
  function findWaterPath(from, to) {
    const nav = st.world.nav;
    if (!nav[from] || !nav[to]) return null;
    const prev = new Map([[from, -1]]), q = [from];
    const DX = [1, 1, 0, -1, -1, -1, 0, 1], DY = [0, 1, 1, 1, 0, -1, -1, -1];
    while (q.length) {
      const c = q.shift();
      if (c === to) break;
      const cx = c % N, cy = (c / N) | 0;
      for (let d = 0; d < 8; d++) {
        const x = cx + DX[d], y = cy + DY[d], i = y * N + x;
        if (x < 0 || y < 0 || x >= N || y >= N || !nav[i] || prev.has(i)) continue;
        if ((d & 1) && (!nav[cy * N + x] || !nav[y * N + cx])) continue;
        prev.set(i, c); q.push(i);
      }
    }
    if (!prev.has(to)) return null;
    const tiles = [];
    for (let c = to; c !== -1; c = prev.get(c)) tiles.push(c);
    tiles.reverse();
    const cum = new Float32Array(tiles.length);
    for (let i = 1; i < tiles.length; i++) { const d = Math.abs(tiles[i] - tiles[i - 1]); cum[i] = cum[i - 1] + (d === 1 || d === N ? TILE : TILE * SQRT2); }
    return Object.freeze({ tiles: Int32Array.from(tiles), cum, total: cum[cum.length - 1], ver: 0 });
  }
  const api = { findPath, findWaterPath, queries: () => queries };
  sim.api.network = api;
  return { node, edge, chain, edgeBetween, stop, trainStation, truckStation, harbour, airport, depot, api };
}

/** Passenger pools per station and line; vehicles carry packets {cargo:0, n, to, c}. */
function fakeEconomy(sim) {
  const pools = new Map();
  let delivered = 0, emitted = 0;
  const res = { moved: 0, income: 0, remaining: 0 };
  const eco = {
    add(station, line, n, to) { const k = station; if (!pools.has(k)) pools.set(k, []); pools.get(k).push({ line, n, to }); },
    waiting(station) { return (pools.get(station) || []).reduce((a, p) => a + p.n, 0); },
    delivered: () => delivered, emitted: () => emitted,
    loadVehicle(v, sid, lineId, si, max) {
      const list = pools.get(sid) || [];
      let moved = 0;
      for (const p of list) {
        if (p.line !== lineId || p.n <= 0) continue;
        for (let ci = 0; ci < v.comps.length && p.n > 0 && moved < max; ci++) {
          const c = v.comps[ci];
          if (!(c.mask & 1)) continue;
          const k = Math.min(c.cap - c.used, p.n, max - moved);
          if (k <= 0) continue;
          c.used += k; v.loadN += k; p.n -= k; moved += k;
          v.load.push({ cargo: 0, n: k, to: p.to, c: ci });
        }
      }
      return moved;
    },
    unloadVehicle(v, sid, max, rule) {
      res.moved = 0; res.income = 0; res.remaining = 0;
      if (rule === UNLOAD.NONE) return res;
      let w = 0;
      for (const p of v.load) {
        const off = rule === UNLOAD.ALL || p.to === sid;
        if (!off) { v.load[w++] = p; continue; }
        const k = Math.min(p.n, Math.max(0, Math.floor(max) - res.moved));
        p.n -= k; res.moved += k; v.loadN -= k; v.comps[p.c].used -= k;
        if (p.to === sid) { res.income += k * 10; delivered += k; sim.money.earn(LEDGER.INCOME_ROAD + v.mode, k * 10); }
        if (p.n > 0) { res.remaining += p.n; v.load[w++] = p; }
      }
      v.load.length = w;
      return res;
    },
    dropLoad(v) { v.load.length = 0; v.loadN = 0; for (const c of v.comps) c.used = 0; },
    trafficAt: () => 0,
    addEmission: (x, z, a) => { emitted += a; },
  };
  sim.api.economy = eco;
  return eco;
}

function rig(o = {}) {
  const sim = createTestSim({ size: o.size || 64, world: o.world, options: Object.assign({ startYear: o.year || 1850 }, o.options), install: [install] });
  const net = fakeNetwork(sim);
  const eco = o.noEconomy ? null : fakeEconomy(sim);
  sim.start();
  return { sim, st: sim.state, net, eco };
}

function run(sim, cmd) {
  const r = sim.exec(cmd);
  assert.ok(r.ok, cmd.type + ' failed: ' + r.error + ' ' + r.message);
  return r;
}

function busRoad(o = {}) {
  const R = rig(o);
  const road = R.net.chain(NET.ROAD, [[4, 10], [44, 10]], o.road);
  const dn = R.net.node(NET.ROAD, 6, 11);
  R.net.edge(dn, R.net.node(NET.ROAD, 6, 10));
  const depot = R.net.depot(MODE.ROAD, { node: dn });
  const a = R.net.stop('bus_stop', R.net.node(NET.ROAD, 10, 10));
  const b = R.net.stop('bus_stop', R.net.node(NET.ROAD, 38, 10));
  return Object.assign(R, { road, depot, a, b });
}

function openLine(sim, mode, stations, depot, units, count = 1, stopOpts = {}) {
  const line = run(sim, { type: 'line.create', mode }).line;
  for (const s of stations) run(sim, Object.assign({ type: 'line.addStop', line, station: s }, stopOpts));
  const ids = count ? run(sim, { type: 'vehicle.buy', depot, units, line, count }).vehicles : [];
  return { line, ids };
}

const COACH = 'wayfarer_stage';

// =============================================================================================
// Catalogue
// =============================================================================================

test('catalogue: at least 90 well-formed models with unique keys and names', () => {
  assert.ok(VEHICLE_MODELS.length >= 90, 'models: ' + VEHICLE_MODELS.length);
  const keys = new Set(), names = new Set();
  VEHICLE_MODELS.forEach((m, i) => {
    assert.equal(m.idx, i);
    assert.match(m.key, /^[a-z0-9_]+$/);
    assert.ok(!keys.has(m.key), 'duplicate key ' + m.key); keys.add(m.key);
    assert.ok(!names.has(m.name), 'duplicate name ' + m.name); names.add(m.name);
    assert.equal(modelByKey(m.key), m);
    assert.ok(BODY.includes(m.body), m.key + ' body ' + m.body);
    assert.ok(Object.values(VKIND).includes(m.kind), m.key);
    assert.ok(m.yearFrom >= MIN_YEAR && m.yearTo >= m.yearFrom, m.key + ' years');
    for (const f of ['topSpeed', 'power', 'te', 'weight', 'lenM', 'capacity', 'price', 'runCost', 'lifetime', 'emissions', 'loadSpeed', 'runway', 'color']) {
      assert.ok(Number.isFinite(m[f]) && m[f] >= 0, m.key + '.' + f);
    }
    assert.ok(m.lifetime >= 20 && m.lifetime <= 40, m.key + ' lifetime');
    const share = m.runCost / m.price;
    assert.ok(share >= 0.07 && share <= 0.16, m.key + ' running cost share ' + share);
    if (m.capacity > 0) assert.ok(m.classes > 0 && m.loadSpeed > 0, m.key + ' carries something');
    else assert.equal(m.classes, 0);
    assert.ok(m.runway >= 0 && m.runway < AIRPORT_SIZES.length);
    if (m.mode !== MODE.AIR) assert.equal(m.runway, 0);
    assert.ok(Object.isFrozen(m));
  });
  assert.equal(modelByKey('no_such_model'), null);
});

test('catalogue: names are invented (no real makers or famous model names)', () => {
  const banned = /\b(ford|boeing|airbus|douglas|lockheed|fokker|junkers|siemens|alstom|bombardier|volvo|scania|mercedes|benz|daf|iveco|leyland|routemaster|tgv|shinkansen|eurostar|concorde|jumbo|dakota|comet|rocket|mallard|flying scotsman|pullman|cessna|piper|tupolev|ilyushin|antonov|caterpillar|kenworth|peterbilt|mack|stratocruiser|condor|albatross|zeppelin)\b/i;
  for (const m of VEHICLE_MODELS) assert.ok(!banned.test(m.name), 'name looks borrowed: ' + m.name);
});

test('catalogue: every body style, every mode in every era it exists', () => {
  for (const b of BODY) assert.ok(VEHICLE_MODELS.some((m) => m.body === b), 'unused body ' + b);
  const firstYear = [1850, 1860, 1850, 1850, 1920];
  for (let mode = 0; mode < 5; mode++) {
    for (let y = firstYear[mode]; y <= END_YEAR; y++) {
      assert.ok(VEHICLE_MODELS.some((m) => m.mode === mode && y >= m.yearFrom && y <= m.yearTo), 'mode ' + mode + ' has nothing in ' + y);
    }
  }
});

test('catalogue: every role is purchasable from its first year to 2050', () => {
  const avail = (y, f) => VEHICLE_MODELS.some((m) => y >= m.yearFrom && y <= m.yearTo && f(m));
  const roles = [];
  for (let c = 0; c < 6; c++) {
    const bit = 1 << c;
    if (c !== CARGO_CLASS.PAX) roles.push(['road freight ' + c, 1850, (m) => m.mode === MODE.ROAD && m.kind === VKIND.TRUCK && (m.classes & bit)]);
    roles.push(['rail carriage ' + c, 1850, (m) => m.mode === MODE.RAIL && m.kind === VKIND.WAGON && !m.hs && (m.classes & bit)]);
    roles.push(['ship ' + c, 1850, (m) => m.mode === MODE.WATER && (m.classes & bit)]);
  }
  roles.push(['bus', 1850, (m) => m.kind === VKIND.BUS]);
  roles.push(['tram', 1860, (m) => m.kind === VKIND.TRAM]);
  roles.push(['tram without wire', 1860, (m) => m.kind === VKIND.TRAM && !m.electric]);
  roles.push(['locomotive', 1850, (m) => m.kind === VKIND.LOCO && !m.hs]);
  roles.push(['locomotive without wire', 1850, (m) => m.kind === VKIND.LOCO && !m.electric]);
  roles.push(['electric locomotive', 1905, (m) => m.kind === VKIND.LOCO && m.electric && !m.hs]);
  roles.push(['multiple unit', 1925, (m) => m.kind === VKIND.MU]);
  roles.push(['high-speed power car', 1975, (m) => m.hs && m.power > 0]);
  roles.push(['high-speed trailer', 1975, (m) => m.hs && m.capacity > 0]);
  roles.push(['airliner for airfields', 1920, (m) => m.mode === MODE.AIR && m.runway === 0 && (m.classes & P)]);
  roles.push(['air freight', 1922, (m) => m.mode === MODE.AIR && (m.classes & (1 << CARGO_CLASS.GENERAL))]);
  roles.push(['air freight for airfields', 1922, (m) => m.mode === MODE.AIR && m.runway === 0 && (m.classes & (1 << CARGO_CLASS.GENERAL))]);
  for (const [name, from, f] of roles) {
    for (let y = from; y <= END_YEAR; y++) assert.ok(avail(y, f), name + ': nothing to buy in ' + y);
  }
  assert.ok(VEHICLE_MODELS.filter((m) => m.hs).every((m) => m.yearFrom >= 1975), 'high-speed sets start in 1975');
});

test('catalogue: stats follow the balance guidelines', () => {
  const within = (m, f, lo, hi) => assert.ok(m[f] >= lo && m[f] <= hi, m.key + '.' + f + ' = ' + m[f] + ' not in ' + lo + '..' + hi);
  for (const m of VEHICLE_MODELS) {
    if (m.traction === 'horse') { within(m, 'topSpeed', 12, 16); within(m, 'price', 8000, 16000); }
    if (m.kind === VKIND.BUS) within(m, 'capacity', 8, 90);
    if (m.kind === VKIND.TRUCK) { within(m, 'capacity', 5, 30); within(m, 'topSpeed', 12, 90); }
    if (m.kind === VKIND.TRAM) { within(m, 'capacity', 20, 220); within(m, 'topSpeed', 16, 70); within(m, 'price', 16000, 280000); }
    if (m.kind === VKIND.LOCO && m.traction === 'steam') { within(m, 'topSpeed', 45, 140); within(m, 'price', 90000, 450000); }
    if (m.kind === VKIND.LOCO && !m.hs && m.traction !== 'steam') { within(m, 'price', 500000, 1800000); within(m, 'topSpeed', 70, 230); }
    if (m.kind === VKIND.WAGON && !m.hs) { within(m, 'price', 7000, 70000); within(m, 'capacity', 12, 90); }
    if (m.kind === VKIND.MU) within(m, 'price', 600000, 2500000);
    if (m.hs && m.power > 0) within(m, 'topSpeed', 250, 330);
    if (m.kind === VKIND.SHIP) { within(m, 'topSpeed', 12, 70); within(m, 'capacity', 60, 900); within(m, 'price', 70000, 2500000); }
    if (m.kind === VKIND.PLANE) { within(m, 'topSpeed', 160, 920); within(m, 'capacity', 10, 400); within(m, 'price', 120000, 9000000); within(m, 'lenM', 9, 60); }
    if (m.electric) assert.ok(m.mode === MODE.RAIL || m.mode === MODE.TRAM, m.key + ' electric outside rail/tram');
  }
  // A high-speed set of two power cars and six trailers costs 4-9 M.
  for (const [head, car] of [['arrowline_power', 'arrowline_trailer'], ['zephyr_power', 'zephyr_trailer']]) {
    const p = modelByKey(head).price * 2 + modelByKey(car).price * 6;
    assert.ok(p >= 4e6 && p <= 9e6, head + ' set price ' + p);
  }
});

test('catalogue: successors replace retired models with newer ones of the same role', () => {
  const coach = modelByKey(COACH);
  assert.equal(successorOf(coach, 1900), coach, 'still built: itself');
  const next = successorOf(coach, 1930);
  assert.ok(next && next.kind === VKIND.BUS && next.yearFrom <= 1930 && next.yearTo >= 1930);
  const steamFreight = modelByKey('thornbury_goods');
  const s = successorOf(steamFreight, 1960);
  assert.ok(s && s.kind === VKIND.LOCO && !s.electric, 'a non-electric loco replaces a steam loco: ' + (s && s.key));
  const tub = modelByKey('mineral_tub');
  const t = successorOf(tub, 2020);
  assert.ok(t && (t.classes & tub.classes) === tub.classes);
  const plane = modelByKey('kestrel_biplane');
  const q = successorOf(plane, 2020);
  assert.ok(q && q.runway <= plane.runway, 'replacement fits the same airports');
  for (const m of VEHICLE_MODELS) {
    for (const y of [1900, 1950, 2000, 2049]) {
      if (y < m.yearFrom) continue;
      const r = successorOf(m, y);
      if (r) assert.ok(r.mode === m.mode && r.kind === m.kind && y >= r.yearFrom && y <= r.yearTo, m.key + ' -> ' + r.key + ' in ' + y);
    }
  }
});

// =============================================================================================
// Consists and physics
// =============================================================================================

test('consistInfo validates and sums a consist', () => {
  const { sim } = rig({ year: 1880 });
  const api = sim.api.vehicles;
  assert.equal(api.consistInfo([]).ok, false);
  assert.equal(api.consistInfo(['nope']).error, ERR.INVALID);
  assert.equal(api.consistInfo(['compartment_coach', 'compartment_coach']).error, ERR.INVALID, 'no power');
  assert.equal(api.consistInfo(['ironvale_express', COACH]).error, ERR.INVALID, 'mixed modes');
  assert.equal(api.consistInfo([COACH, COACH]).error, ERR.INVALID, 'road vehicles are single units');
  const long = ['ironvale_express'].concat(new Array(MAX_TRAIN_UNITS).fill('compartment_coach'));
  assert.equal(api.consistInfo(long).error, ERR.LIMIT);
  assert.equal(api.consistInfo(['meteor_streamliner']).error, ERR.NOT_AVAILABLE, 'not built yet in 1880');
  const units = ['ironvale_express', 'compartment_coach', 'compartment_coach', 'covered_van'];
  const info = api.consistInfo(units);
  assert.ok(info.ok, info.message);
  const ms = units.map(modelByKey);
  assert.equal(info.mode, MODE.RAIL);
  assert.equal(info.power, 260);
  assert.equal(info.capN, 24 + 24 + 14);
  assert.equal(info.capacity[CARGO_CLASS.PAX], 48);
  assert.equal(info.capacity[CARGO_CLASS.GENERAL], 14);
  assert.equal(info.topSpeed, Math.min(...ms.map((m) => m.topSpeed)));
  assert.ok(Math.abs(info.lenM - (ms.reduce((a, m) => a + m.lenM, 0) + 3 * COUPLING_GAP)) < 0.05);
  assert.equal(info.price, ms.reduce((a, m) => a + sim.money.price(m.price), 0));
  assert.ok(info.runCost > 0 && info.accel > 0);
  const heavy = api.consistInfo(['ironvale_express'].concat(new Array(10).fill('covered_van')));
  assert.ok(heavy.accel > info.accel, 'a heavier train accelerates more slowly');
  assert.equal(api.consistInfo(['dobbin_tram']).ok, true);
});

test('physics: tractive force, weight and gradient shape acceleration', () => {
  const a0 = tractionAccel(MODE.RAIL, 1000, 150, 200, 6, 5, 0);
  assert.ok(a0 > 0);
  assert.ok(tractionAccel(MODE.RAIL, 1000, 150, 400, 6, 5, 0) < a0, 'heavier');
  assert.ok(tractionAccel(MODE.RAIL, 1000, 150, 200, 6, 5, 0.02) < a0, 'uphill');
  assert.ok(tractionAccel(MODE.RAIL, 1000, 150, 200, 6, 5, -0.02) > a0, 'downhill');
  assert.ok(tractionAccel(MODE.RAIL, 1000, 150, 200, 6, 30, 0) < a0, 'power limits at speed');
  // Tractive effort caps the force at low speed: more power does not help at 1 m/s.
  assert.equal(tractionAccel(MODE.RAIL, 1000, 50, 200, 6, 1, 0), tractionAccel(MODE.RAIL, 5000, 50, 200, 6, 1, 0));
  // Equilibrium speed exists: far above it the train decelerates.
  assert.ok(tractionAccel(MODE.RAIL, 260, 42, 70, 4, 60, 0) < 0);
  const s = consistSummary(['thornbury_goods', ...new Array(8).fill('mineral_tub')]);
  assert.ok(s.ok && s.weight === 50 + 8 * 5);
});

// =============================================================================================
// Lines
// =============================================================================================

test('lines: create, edit stops, rules, rename, colour, delete; dry runs change nothing', () => {
  const R = busRoad();
  const { sim, st, a, b } = R;
  const hash0 = stateHash(st);
  assert.ok(sim.exec({ type: 'line.create', mode: MODE.ROAD, dryRun: true }).ok);
  assert.equal(stateHash(st), hash0, 'dry run');
  assert.equal(sim.exec({ type: 'line.create', mode: 9 }).error, ERR.BAD_ARGS);
  const line = run(sim, { type: 'line.create', mode: MODE.ROAD, name: '  Coastal   Coach ' }).line;
  const L = st.lines[line];
  assert.equal(L.name, 'Coastal Coach');
  assert.equal(L.valid, false);
  assert.equal(sim.exec({ type: 'line.addStop', line, station: 999 }).error, ERR.NOT_FOUND);
  const tram = R.net.stop('tram_stop', R.net.node(NET.ROAD, 20, 10));
  assert.equal(sim.exec({ type: 'line.addStop', line, station: tram.id }).error, ERR.WRONG_MODE);
  assert.equal(sim.exec({ type: 'line.addStop', line, station: a.id, terminal: 3 }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'line.addStop', line, station: a.id, load: 7 }).error, ERR.BAD_ARGS);
  let r = run(sim, { type: 'line.addStop', line, station: a.id });
  assert.deepEqual([r.index, r.valid], [0, false]);
  assert.equal(sim.exec({ type: 'line.addStop', line, station: a.id }).error, ERR.INVALID, 'twice in a row');
  r = run(sim, { type: 'line.addStop', line, station: b.id, load: LOAD.FULL_ANY });
  assert.deepEqual([r.index, r.valid], [1, true]);
  assert.equal(L.legDist.length, 2);
  assert.ok(L.legDist[0] > 400 && L.legDist[0] === L.legDist[1], 'legs: ' + L.legDist);
  assert.ok(L.legTime[0] > 0 && L.roundTrip === L.legTime[0] + L.legTime[1]);
  assert.deepEqual(L.stops[1], { station: b.id, terminal: -1, load: LOAD.FULL_ANY, unload: UNLOAD.AUTO });
  const c = R.net.stop('bus_stop', R.net.node(NET.ROAD, 24, 10));
  r = run(sim, { type: 'line.addStop', line, station: c.id, index: 1 });
  assert.equal(r.index, 1);
  assert.deepEqual(L.stops.map((s) => s.station), [a.id, c.id, b.id]);
  run(sim, { type: 'line.moveStop', line, from: 2, to: 0 });
  assert.deepEqual(L.stops.map((s) => s.station), [b.id, a.id, c.id]);
  assert.equal(sim.exec({ type: 'line.moveStop', line, from: 0, to: 5 }).error, ERR.BAD_ARGS);
  run(sim, { type: 'line.setStop', line, index: 0, load: LOAD.NONE, unload: UNLOAD.ALL });
  assert.equal(L.stops[0].load, LOAD.NONE);
  assert.equal(L.stops[0].unload, UNLOAD.ALL);
  r = run(sim, { type: 'line.removeStop', line, index: 2 });
  assert.equal(r.valid, true);
  assert.deepEqual(L.stops.map((s) => s.station), [b.id, a.id]);
  run(sim, { type: 'line.rename', line, name: 'Shore Line' });
  run(sim, { type: 'line.setColor', line, color: 0x123456 });
  run(sim, { type: 'line.setAutoReplace', line, on: true });
  assert.equal(L.name, 'Shore Line'); assert.equal(L.color, 0x123456); assert.equal(L.autoReplace, true);
  const v0 = st.ver.lines;
  run(sim, { type: 'line.delete', line });
  assert.equal(st.lines[line], null);
  assert.ok(st.ver.lines > v0);
});

test('lines: a leg without a path makes the line invalid and its vehicles wait in the depot', () => {
  const R = busRoad();
  const { sim, st, a, depot } = R;
  const far = R.net.stop('bus_stop', R.net.chain(NET.ROAD, [[20, 40], [30, 40]])[3]);
  const { line, ids } = openLine(sim, MODE.ROAD, [a.id, far.id], depot.id, [COACH], 1);
  assert.equal(st.lines[line].valid, false);
  sim.run(200);
  assert.equal(st.vehicles[ids[0]].state, VSTATE.IN_DEPOT);
  // Join the islands: the line becomes valid on the next line pass and the coach leaves.
  R.net.chain(NET.ROAD, [[30, 40], [44, 40], [44, 10]]);
  sim.run(20);
  assert.equal(st.lines[line].valid, true);
  sim.run(200);
  assert.notEqual(st.vehicles[ids[0]].state, VSTATE.IN_DEPOT);
});

// =============================================================================================
// Purchase, sale, depots
// =============================================================================================

test('vehicle.buy: validation, price, ledger, line assignment and spacing', () => {
  const R = busRoad({ options: { sandbox: false } });
  const { sim, st, a, b, depot } = R;
  const { line } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, [COACH], 0);
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: 99, units: [COACH] }).error, ERR.NOT_FOUND);
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: depot.id, units: ['sparrowhawk_tank'] }).error, ERR.WRONG_MODE);
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: depot.id, units: ['farrow_express'] }).error, ERR.NOT_AVAILABLE);
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: depot.id, units: [COACH], count: 0 }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: depot.id, units: COACH }).error, ERR.BAD_ARGS);
  const price = sim.money.price(modelByKey(COACH).price);
  const dry = sim.exec({ type: 'vehicle.buy', depot: depot.id, units: [COACH], count: 3, dryRun: true });
  assert.equal(dry.cost, 3 * price);
  assert.equal(st.vehicles.length, 1, 'dry run made nothing');
  const money = st.company.money;
  let bought = 0;
  sim.on('vehicle:bought', () => bought++);
  const r = run(sim, { type: 'vehicle.buy', depot: depot.id, units: [COACH], count: 3, line });
  assert.equal(r.vehicles.length, 3);
  assert.equal(bought, 3);
  assert.equal(st.company.money, money - 3 * price);
  assert.equal(st.company.ledger.month[LEDGER.VEHICLES], -3 * price);
  assert.deepEqual(st.lines[line].vehicles, r.vehicles);
  const vs = r.vehicles.map((id) => st.vehicles[id]);
  for (const v of vs) {
    assert.equal(v.state, VSTATE.IN_DEPOT);
    assert.equal(v.line, line);
    assert.equal(v.depot, depot.id);
    assert.equal(v.price, price);
    assert.equal(v.capN, 8);
    assert.deepEqual(v.comps, [{ mask: P, cap: 8, used: 0 }]);
  }
  assert.ok(vs[1].pos.depart > vs[0].pos.depart && vs[2].pos.depart > vs[1].pos.depart, 'departures are spaced');
  assert.equal(st.lines[line].classMask, P);
  assert.equal(st.lines[line].capacity, 8);
  st.company.money = 10;
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: depot.id, units: [COACH] }).error, ERR.NO_MONEY);
  assert.equal(sim.api.vehicles.depotVehicleCount(depot.id), 3);
  assert.equal(sim.api.vehicles.canBuy(depot.id, [COACH]).ok, true);
  assert.equal(sim.api.vehicles.canBuy(depot.id, ['dobbin_tram']).error, ERR.WRONG_MODE);
});

test('vehicle.buy: electric units need wire at the depot; MAX_VEHICLES is enforced', () => {
  const R = rig({ year: 1950 });
  const { sim, st, net } = R;
  const track = net.chain(NET.RAIL, [[4, 20], [30, 20]]);
  const dn = net.node(NET.RAIL, 3, 20);
  net.edge(dn, track[0]);
  const depot = net.depot(MODE.RAIL, { node: dn });
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: depot.id, units: ['corona_e2', 'saloon_coach'] }).error, ERR.NEED_ELECTRIC);
  for (const eid of st.net.nodes[dn].edges) st.net.edges[eid].elec = true;
  assert.ok(sim.exec({ type: 'vehicle.buy', depot: depot.id, units: ['corona_e2', 'saloon_coach'], dryRun: true }).ok);
  const tramDepotNode = net.node(NET.ROAD, 10, 30);
  net.edge(tramDepotNode, net.node(NET.ROAD, 11, 30), { tram: TRAM.TRACK });
  const td = net.depot(MODE.TRAM, { node: tramDepotNode });
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: td.id, units: ['boulevard_car'] }).error, ERR.NEED_ELECTRIC);
  assert.ok(sim.exec({ type: 'vehicle.buy', depot: td.id, units: ['gaslamp_motor'] }).ok);
  for (let i = 1; i < MAX_VEHICLES; i++) st.vehicles.push({ id: st.vehicles.length, depot: 0, state: VSTATE.IN_DEPOT, units: [], pos: {} });
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: td.id, units: ['gaslamp_motor'] }).error, ERR.LIMIT);
});

test('vehicle.sell, assign, toDepot, start, rename, autoReplace', () => {
  const R = busRoad({ options: { sandbox: false } });
  const { sim, st, a, b, depot } = R;
  const { line, ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, [COACH], 2);
  const [v1, v2] = ids.map((id) => st.vehicles[id]);
  sim.run(400);
  assert.notEqual(v1.state, VSTATE.IN_DEPOT, 'out on the road');
  run(sim, { type: 'vehicle.rename', vehicle: v1.id, name: 'Old Faithful' });
  assert.equal(v1.name, 'Old Faithful');
  run(sim, { type: 'vehicle.setAutoReplace', vehicle: v1.id, on: true });
  assert.equal(v1.autoReplace, true);
  const money = st.company.money, value = v1.value;
  let sold = null;
  sim.on('vehicle:sold', (e) => { sold = { ...e }; });
  const r = run(sim, { type: 'vehicle.sell', vehicle: v1.id });
  assert.equal(r.cost, -value);
  assert.equal(st.company.money, money + value);
  assert.deepEqual(sold, { id: v1.id, value });
  assert.equal(st.vehicles[v1.id], null);
  assert.deepEqual(st.lines[line].vehicles, [v2.id]);
  // To the depot and stay there; start again.
  run(sim, { type: 'vehicle.toDepot', vehicle: v2.id });
  assert.ok(v2.state === VSTATE.TO_DEPOT || v2.state === VSTATE.IN_DEPOT || v2.state === VSTATE.AT_STOP);
  sim.run(3000);
  assert.equal(v2.state, VSTATE.IN_DEPOT);
  sim.run(300);
  assert.equal(v2.state, VSTATE.IN_DEPOT, 'stays home');
  run(sim, { type: 'vehicle.start', vehicle: v2.id });
  sim.run(100);
  assert.notEqual(v2.state, VSTATE.IN_DEPOT);
  // Unassign: back to the depot; assign to another line.
  run(sim, { type: 'vehicle.assign', vehicle: v2.id, line: 0 });
  assert.equal(v2.line, 0);
  assert.deepEqual(st.lines[line].vehicles, []);
  const other = run(sim, { type: 'line.create', mode: MODE.ROAD }).line;
  assert.equal(sim.exec({ type: 'vehicle.assign', vehicle: v2.id, line: 999 }).error, ERR.NOT_FOUND);
  run(sim, { type: 'vehicle.assign', vehicle: v2.id, line: other });
  assert.deepEqual(st.lines[other].vehicles, [v2.id]);
  const trainLine = run(sim, { type: 'line.create', mode: MODE.RAIL }).line;
  assert.equal(sim.exec({ type: 'vehicle.assign', vehicle: v2.id, line: trainLine }).error, ERR.WRONG_MODE);
});

test('line.setVehicleCount buys copies and retires the newest vehicles through the depot', () => {
  const R = busRoad();
  const { sim, st, a, b, depot } = R;
  const { line } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, [COACH], 0);
  assert.equal(sim.exec({ type: 'line.setVehicleCount', line, count: 2 }).error, ERR.BAD_ARGS, 'needs a model and a depot first');
  let r = run(sim, { type: 'line.setVehicleCount', line, count: 3, depot: depot.id, units: [COACH] });
  assert.equal(r.vehicles.length, 3);
  assert.equal(st.lines[line].vehicles.length, 3);
  r = run(sim, { type: 'line.setVehicleCount', line, count: 5 });
  assert.equal(r.vehicles.length, 2, 'copies of the first vehicle');
  assert.ok(r.vehicles.every((id) => st.vehicles[id].units[0] === COACH && st.vehicles[id].depot === depot.id));
  sim.run(2000);
  const out = st.lines[line].vehicles.filter((id) => st.vehicles[id].state !== VSTATE.IN_DEPOT).length;
  assert.ok(out >= 3, 'vehicles left the depot: ' + out);
  const newest = st.lines[line].vehicles.slice().sort((x, y) => y - x).slice(0, 2);
  r = run(sim, { type: 'line.setVehicleCount', line, count: 3 });
  assert.deepEqual(r.removing.slice().sort(), newest.slice().sort());
  assert.equal(st.lines[line].vehicles.length, 3);
  sim.run(6000);
  for (const id of newest) assert.equal(st.vehicles[id], null, 'retired vehicle ' + id + ' was sold at the depot');
});

// =============================================================================================
// Road movement
// =============================================================================================

test('road: coaches serve both stops, carry and get paid, legs are measured', () => {
  const R = busRoad();
  const { sim, st, a, b, depot, eco } = R;
  const { line, ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, [COACH], 2);
  eco.add(a.id, line, 200, b.id);
  eco.add(b.id, line, 200, a.id);
  const arrivals = [], departures = [];
  sim.on('vehicle:arrived', (e) => arrivals.push({ ...e }));
  sim.on('vehicle:departed', (e) => departures.push({ ...e }));
  sim.runDays(500);
  assert.ok(arrivals.some((e) => e.station === a.id) && arrivals.some((e) => e.station === b.id), 'called at both stops');
  assert.ok(departures.some((e) => e.income > 0 && e.unloaded > 0), 'money pop-up data');
  assert.ok(departures.every((e) => e.line === line && Number.isFinite(e.x) && Number.isFinite(e.z)));
  assert.ok(eco.delivered() > 0);
  const L = st.lines[line];
  assert.ok(L.legMeasured.some(Boolean), 'a leg time was measured');
  assert.ok(L.stats.income[0] > 0 && L.stats.carried[0] > 0);
  assert.ok(L.headway > 0 && Math.abs(L.headway - L.roundTrip / 2) < 0.2);
  for (const id of ids) {
    const v = st.vehicles[id];
    assert.ok(v.stats.km > 1, 'drove ' + v.stats.km);
    assert.ok(v.stats.income[0] > 0);
    assert.ok(v.stats.cost[0] > 0, 'running costs');
  }
  assert.ok(st.company.ledger.year[LEDGER.RUN_ROAD] < 0);
  assert.ok(eco.emitted() === 0, 'horses do not pollute');
});

test('road: vehicles queue in their lane and never overlap', () => {
  const R = busRoad({ year: 1920 });
  const { sim, st, a, b, depot } = R;
  const { ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, ['harbinger_chara'], 12);
  run(sim, { type: 'vehicle.buy', depot: depot.id, units: ['harbinger_chara'], count: 4, line: st.vehicles[ids[0]].line });
  let checks = 0;
  for (let t = 0; t < 6000; t++) {
    sim.step();
    if (t % 5) continue;
    const onEdge = new Map();
    for (const v of st.vehicles) {
      if (!v || v.state === VSTATE.IN_DEPOT || !v.pos.edge) continue;
      const k = v.pos.edge * 2 + v.pos.ds + ':' + v.pos.lane;
      if (!onEdge.has(k)) onEdge.set(k, []);
      onEdge.get(k).push(v);
    }
    for (const list of onEdge.values()) {
      list.sort((x, y) => y.pos.off - x.pos.off);
      for (let i = 1; i < list.length; i++) {
        const gap = list[i - 1].pos.off - list[i - 1].lenM - list[i].pos.off;
        assert.ok(gap > -0.05, 'vehicles ' + list[i - 1].id + ' and ' + list[i].id + ' overlap by ' + (-gap).toFixed(2));
        checks++;
      }
    }
  }
  assert.ok(checks > 20, 'vehicles actually followed each other: ' + checks);
});

test('road: lorries share truck bays one at a time and wait at the yard entrance', () => {
  const R = rig();
  const { sim, st, net } = R;
  const road = net.chain(NET.ROAD, [[4, 10], [40, 10]]);
  void road;
  const dn = net.node(NET.ROAD, 6, 11); net.edge(dn, net.node(NET.ROAD, 6, 10));
  const depot = net.depot(MODE.ROAD, { node: dn });
  const mkYard = (x) => {
    const access = net.node(NET.ROAD, x, 11);
    net.edge(net.node(NET.ROAD, x, 10), access);
    const bays = [net.node(NET.ROAD, x - 1, 12), net.node(NET.ROAD, x + 1, 12)];
    for (const bn of bays) net.edge(access, bn);
    return net.truckStation(access, bays);
  };
  const ya = mkYard(10), yb = mkYard(34);
  const { ids } = openLine(sim, MODE.ROAD, [ya.id, yb.id], depot.id, ['pebblewain_cart'], 5);
  let waited = false, claimed = 0;
  for (let t = 0; t < 8000; t++) {
    sim.step();
    const atBay = new Map();
    for (const id of ids) {
      const v = st.vehicles[id];
      if (v.pos.bayWait === 2) waited = true;
      if (v.state === VSTATE.AT_STOP) {
        const k = v.pos.tsid + ':' + v.pos.tidx;
        assert.ok(!atBay.has(k), 'two lorries at bay ' + k);
        atBay.set(k, id);
        assert.equal(st.fleet.termOcc[k], id, 'the bay is claimed by the lorry standing in it');
        claimed++;
      }
    }
  }
  assert.ok(claimed > 0, 'lorries used the bays');
  assert.ok(waited, 'with five lorries and two bays somebody waited at the entrance');
});

test('road: vehicles stop at a closed level crossing', () => {
  const R = busRoad({ year: 1920 });
  const { sim, st, a, b, depot, net } = R;
  const roadNode = net.node(NET.ROAD, 24, 10);
  const railNode = net.node(NET.RAIL, 24, 10);
  net.chain(NET.RAIL, [[24, 4], [24, 16]]);
  st.net.nodes[roadNode].crossing = railNode;
  st.net.nodes[railNode].crossing = roadNode;
  const { ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, ['harbinger_chara'], 1);
  st.fleet.railRes[railNode] = 777;
  const v = st.vehicles[ids[0]];
  let minDist = Infinity;
  for (let t = 0; t < 5000; t++) {
    sim.step();
    if (v.state === VSTATE.IN_DEPOT) continue;
    const dx = v.x - (24.5 * TILE);
    if (v.pos.goal === st.net.stations[b.id].terminals[0].node && dx < 0) minDist = Math.min(minDist, -dx);
    assert.ok(!(v.x > 24.5 * TILE + 1 && v.pos.goal === st.net.stations[b.id].terminals[0].node), 'drove over a closed crossing');
  }
  assert.ok(minDist < 12, 'waited right in front of the crossing: ' + minDist);
  st.fleet.railRes[railNode] = 0;
  let crossed = false;
  for (let t = 0; t < 3000 && !crossed; t++) { sim.step(); if (v.x > 25 * TILE) crossed = true; }
  assert.ok(crossed, 'drives on once the train is gone');
});

test('tram: electric trams need wired track; trams run on tram track only', () => {
  const R = rig({ year: 1930 });
  const { sim, st, net } = R;
  const tr = net.chain(NET.ROAD, [[4, 10], [30, 10]], { tram: TRAM.ELECTRIC });
  const plain = net.chain(NET.ROAD, [[30, 10], [40, 10]]);
  const dn = net.node(NET.ROAD, 6, 11); net.edge(dn, tr[2], { tram: TRAM.ELECTRIC });
  const depot = net.depot(MODE.TRAM, { node: dn });
  const a = net.stop('tram_stop', tr[6]), b = net.stop('tram_stop', tr[22]), c = net.stop('tram_stop', plain[6]);
  const bad = openLine(sim, MODE.TRAM, [a.id, c.id], depot.id, ['boulevard_car'], 1);
  assert.equal(st.lines[bad.line].valid, false, 'no tram track to the last stop');
  const { line, ids } = openLine(sim, MODE.TRAM, [a.id, b.id], depot.id, ['boulevard_car'], 2);
  assert.equal(st.lines[line].valid, true);
  let calls = 0;
  sim.on('vehicle:arrived', (e) => { if (e.line === line) calls++; });
  sim.runDays(300);
  assert.ok(calls >= 4, 'tram calls ' + calls);
  assert.ok(ids.every((id) => st.vehicles[id].stats.km > 0.5));
});

// =============================================================================================
// Rail movement
// =============================================================================================

function railRig(o = {}) {
  const R = rig({ size: 96, year: o.year || 1900 });
  const { net } = R;
  // Two stations with two platforms each, joined by one single track. Platforms run west -> east.
  const pa = [net.chain(NET.RAIL, [[10, 20], [14, 20]]), net.chain(NET.RAIL, [[10, 22], [14, 22]])];
  const pb = [net.chain(NET.RAIL, [[70, 20], [74, 20]]), net.chain(NET.RAIL, [[70, 22], [74, 22]])];
  // Throat at each end: platform ends join a switch node, then the single track.
  net.chain(NET.RAIL, [[14, 20], [15, 21]]); net.chain(NET.RAIL, [[14, 22], [15, 21]]);
  net.chain(NET.RAIL, [[69, 21], [70, 20]]); net.chain(NET.RAIL, [[69, 21], [70, 22]]);
  const line = net.chain(NET.RAIL, [[15, 21], [69, 21]]);
  // Also open the west ends so trains can come from the depot.
  net.chain(NET.RAIL, [[9, 21], [10, 20]]); net.chain(NET.RAIL, [[9, 21], [10, 22]]);
  const dn = net.node(NET.RAIL, 7, 21);
  net.chain(NET.RAIL, [[7, 21], [9, 21]]);
  const depot = net.depot(MODE.RAIL, { node: dn });
  const A = net.trainStation(pa), B = net.trainStation(pb);
  return Object.assign(R, { A, B, depot, single: line });
}

/** No rail node is held by two trains, and no edge carries the bodies of two trains. */
function assertNoCollision(st, trainIds) {
  const owner = new Map();
  for (const id of trainIds) {
    const v = st.vehicles[id];
    if (!v || v.state === VSTATE.IN_DEPOT) continue;
    const edges = [];
    if (v.pos.edge) edges.push(v.pos.edge);
    for (let k = 0; k < v.pos.trail.length; k += 3) edges.push(v.pos.trail[k]);
    for (const e of edges) {
      const o = owner.get(e);
      assert.ok(o === undefined || o === id, 'trains ' + o + ' and ' + id + ' share edge ' + e);
      owner.set(e, id);
      const E = st.net.edges[e];
      // Every node under the train (and the one its head drives to) is reserved by it.
      for (const n of [E.a, E.b]) {
        const r = st.fleet.railRes[n] || 0;
        assert.equal(r, id, 'node ' + n + ' under train ' + id + ' is held by ' + r);
      }
    }
  }
}

test('rail: two trains on a single track never collide and both keep running', () => {
  const R = railRig();
  const { sim, st, A, B, depot } = R;
  const units = ['larkspur_express', 'clerestory_coach', 'clerestory_coach'];
  const { line, ids } = openLine(sim, MODE.RAIL, [A.id, B.id], depot.id, units, 2);
  assert.equal(st.lines[line].valid, true);
  const calls = new Map(ids.map((id) => [id, new Set()]));
  let n = 0;
  sim.on('vehicle:arrived', (e) => { if (calls.has(e.vehicle)) { calls.get(e.vehicle).add(e.station); n++; } });
  for (let t = 0; t < 30000; t++) {
    sim.step();
    if (t % 3 === 0) assertNoCollision(st, ids);
  }
  for (const id of ids) assert.ok(calls.get(id).has(A.id) && calls.get(id).has(B.id), 'train ' + id + ' served both stations');
  assert.ok(n >= 8, 'arrivals: ' + n);
  // Platforms: a train always stands in a platform of its target station when it is at a stop.
  for (const id of ids) {
    const v = st.vehicles[id];
    if (v.state !== VSTATE.AT_STOP) continue;
    const head = st.net.nodes[st.net.edges[v.pos.edge].a === v.pos.enter ? st.net.edges[v.pos.edge].b : st.net.edges[v.pos.edge].a];
    assert.equal(head.station, v.pos.tsid);
  }
});

test('rail: trains reverse at a terminus and run back', () => {
  const R = railRig();
  const { sim, st, A, B, depot } = R;
  const { ids } = openLine(sim, MODE.RAIL, [A.id, B.id], depot.id, ['larkspur_express', 'clerestory_coach'], 1);
  const v = st.vehicles[ids[0]];
  const revs = new Set();
  let visits = 0;
  sim.on('vehicle:arrived', (e) => { if (e.vehicle === v.id) visits++; });
  for (let t = 0; t < 20000; t++) { sim.step(); if (v.state !== VSTATE.IN_DEPOT) revs.add(v.pos.rev); }
  assert.ok(visits >= 3, 'visits ' + visits);
  assert.ok(revs.has(0) && revs.has(1), 'the train ran both ways round');
  // The render data turns the units around with the train.
  const s = sim.api.vehicles.partStart(v.id);
  assert.ok(s >= 0);
});

test('rail: block signals let several trains follow each other on a loop without collisions', () => {
  const R = rig({ size: 96, year: 1900 });
  const { sim, st, net } = R;
  // A rectangular loop with one station side; trains run clockwise.
  const top = net.chain(NET.RAIL, [[10, 10], [60, 10]]);
  const right = net.chain(NET.RAIL, [[60, 10], [64, 14], [64, 30], [60, 34]]);
  const bottom = net.chain(NET.RAIL, [[60, 34], [10, 34]]);
  const left = net.chain(NET.RAIL, [[10, 34], [6, 30], [6, 14], [10, 10]]);
  const plat = top.slice(5, 11), plat2 = bottom.slice(20, 26);
  const S1 = net.trainStation([plat]), S2 = net.trainStation([plat2.slice().reverse()]);
  // Depot spur joining the left side at 45 degrees, facing the direction of travel (north).
  const dn = net.node(NET.RAIL, 3, 25);
  net.chain(NET.RAIL, [[3, 25], [6, 22]]);
  const depot = net.depot(MODE.RAIL, { node: dn });
  // One-way signals every 8 edges in the clockwise direction (a->b along the chains).
  const all = top.concat(right.slice(1), bottom.slice(1), left.slice(1));
  let signals = 0;
  for (let i = 0; i + 1 < all.length; i += 8) {
    const e = net.edgeBetween(all[i], all[i + 1]);
    if (!e || st.net.nodes[all[i]].station || st.net.nodes[all[i + 1]].station) continue;
    if (e.a === all[i]) e.sigAB = SIGNAL.ONEWAY; else e.sigBA = SIGNAL.ONEWAY;
    signals++;
  }
  st.ver.rail++;
  assert.ok(signals >= 10);
  const { ids } = openLine(sim, MODE.RAIL, [S1.id, S2.id], depot.id, ['larkspur_express', 'clerestory_coach'], 3);
  const calls = new Map(ids.map((id) => [id, 0]));
  sim.on('vehicle:arrived', (e) => { if (calls.has(e.vehicle)) calls.set(e.vehicle, calls.get(e.vehicle) + 1); });
  let maxRes = 0;
  for (let t = 0; t < 30000; t++) {
    sim.step();
    if (t % 3 === 0) assertNoCollision(st, ids);
    const held = st.fleet.railRes.filter((x) => x === ids[0]).length;
    if (held > maxRes) maxRes = held;
  }
  for (const id of ids) assert.ok(calls.get(id) >= 2, 'train ' + id + ' calls: ' + calls.get(id));
  assert.ok(maxRes < all.length, 'with signals a train holds only part of the loop (' + maxRes + ' of ' + all.length + ')');
});

test('rail: a heavier train needs longer for the same run', () => {
  const time = (wagons) => {
    const R = railRig();
    const { sim, st, A, B, depot } = R;
    const units = ['thornbury_goods'].concat(new Array(wagons).fill('mineral_tub'));
    const { ids } = openLine(sim, MODE.RAIL, [A.id, B.id], depot.id, units, 1);
    const v = st.vehicles[ids[0]];
    let at = 0;
    sim.on('vehicle:arrived', (e) => { if (e.vehicle === v.id && e.station === B.id && !at) at = st.calendar.tick; });
    for (let t = 0; t < 20000 && !at; t++) sim.step();
    assert.ok(at > 0, 'arrived');
    return at;
  };
  assert.ok(time(12) > time(1), 'more wagons, slower run');
});

test('rail: electric trains only use electrified track; high-speed sets reach their speed', () => {
  const R = rig({ size: 256, year: 2005 });
  const { sim, st, net } = R;
  const pa = net.chain(NET.RAIL, [[10, 20], [14, 20]], { elec: true });
  const mid = net.chain(NET.RAIL, [[14, 20], [240, 20]], { elec: true, speed: kmh(330) });
  const pb = net.chain(NET.RAIL, [[240, 20], [244, 20]], { elec: true });
  void mid;
  const dn = net.node(NET.RAIL, 8, 20);
  net.chain(NET.RAIL, [[8, 20], [10, 20]], { elec: true });
  const depot = net.depot(MODE.RAIL, { node: dn });
  const A = net.trainStation([pa]), B = net.trainStation([pb]);
  const set = ['zephyr_power', 'zephyr_trailer', 'zephyr_trailer', 'zephyr_power'];
  const { ids } = openLine(sim, MODE.RAIL, [A.id, B.id], depot.id, set, 1);
  const v = st.vehicles[ids[0]];
  assert.ok(v.hs && v.electric);
  let top = 0;
  for (let t = 0; t < 8000; t++) { sim.step(); if (v.speed > top) top = v.speed; }
  assert.ok(top > kmh(205), 'high-speed set ran at ' + (top * 3.6).toFixed(0) + ' km/h');
  // A conventional train on the same track is held at 200 km/h.
  const hsLine = v.line;
  run(sim, { type: 'vehicle.sell', vehicle: v.id });
  const ec = run(sim, { type: 'vehicle.buy', depot: depot.id, units: ['aurora_e5', 'panorama_coach'], line: hsLine }).vehicles[0];
  let topE = 0;
  for (let t = 0; t < 8000; t++) { sim.step(); if (st.vehicles[ec].speed > topE) topE = st.vehicles[ec].speed; }
  assert.ok(topE <= kmh(200) + 0.01 && topE > kmh(120), 'conventional top ' + topE * 3.6);
  // Take the wire off one edge: the line is no longer valid for these trains.
  st.net.edges[st.net.nodes[pb[0]].edges[0]].elec = false;
  st.ver.rail++;
  sim.run(20);
  assert.equal(st.lines[st.vehicles[ec].line].valid, false);
});

// =============================================================================================
// Load rules
// =============================================================================================

test('load rules: full load waits, available leaves, none never loads, unload all transfers', () => {
  const R = busRoad({ year: 1940 });
  const { sim, st, a, b, depot, eco } = R;
  const { line, ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, ['civic_forty'], 1);
  run(sim, { type: 'line.setStop', line, index: 0, load: LOAD.FULL_ANY });
  const v = st.vehicles[ids[0]];
  let left = false;
  sim.on('vehicle:departed', (e) => { if (e.station === a.id) left = true; });
  eco.add(a.id, line, 10, b.id);
  for (let t = 0; t < 1000; t++) sim.step();
  assert.equal(v.state, VSTATE.AT_STOP, 'waits for a full load');
  assert.equal(v.loadN, 10);
  assert.equal(left, false);
  eco.add(a.id, line, 100, b.id);
  for (let t = 0; t < 400 && !left; t++) sim.step();
  assert.ok(left, 'leaves once full');
  assert.equal(v.loadN, v.capN);
  // AVAILABLE at b: unloads, takes what waits, leaves.
  eco.add(b.id, line, 5, a.id);
  let fromB = null;
  sim.on('vehicle:departed', (e) => { if (e.station === b.id && !fromB) fromB = { ...e }; });
  for (let t = 0; t < 5000 && !fromB; t++) sim.step();
  assert.ok(fromB, 'left b');
  assert.equal(fromB.unloaded, 40);
  assert.equal(fromB.loaded, 5);
  assert.equal(fromB.income, 400);
  // NONE: nothing boards.
  run(sim, { type: 'line.setStop', line, index: 0, load: LOAD.NONE, unload: UNLOAD.ALL });
  eco.add(a.id, line, 50, b.id);
  let fromA = null;
  sim.on('vehicle:departed', (e) => { if (e.station === a.id && !fromA) fromA = { ...e }; });
  for (let t = 0; t < 5000 && !fromA; t++) sim.step();
  assert.ok(fromA);
  assert.equal(fromA.loaded, 0);
  assert.equal(fromA.unloaded, 5, 'unload all at a');
  assert.equal(v.loadN, 0);
});

test('load rules: full load gives up after MAX_FULL_LOAD_WAIT_DAYS', () => {
  const R = busRoad({ year: 1940 });
  const { sim, st, a, b, depot } = R;
  const { line, ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, ['civic_forty'], 1);
  run(sim, { type: 'line.setStop', line, index: 0, load: LOAD.FULL_ALL });
  const v = st.vehicles[ids[0]];
  let arrivedAt = 0, leftAt = 0;
  sim.on('vehicle:arrived', (e) => { if (e.station === a.id && !arrivedAt) arrivedAt = st.calendar.tick; });
  sim.on('vehicle:departed', (e) => { if (e.station === a.id && !leftAt) leftAt = st.calendar.tick; });
  sim.runDays(80);
  assert.ok(arrivedAt && leftAt, 'arrived and left');
  const days = (leftAt - arrivedAt) / st.calendar.ticksPerDay;
  assert.ok(days >= 60 && days < 62, 'waited ' + days + ' days');
  void v;
});

// =============================================================================================
// Water and air
// =============================================================================================

function waterRig() {
  const R = rig({ size: 64, world: { height: 2, water: { x0: 8, y0: 8, x1: 56, y1: 40 } } });
  const { net, st } = R;
  const N = st.world.size;
  const A = net.harbour([12 * N + 12]);
  const B = net.harbour([36 * N + 50, 34 * N + 50]);
  const depot = net.depot(MODE.WATER, { tile: 14 * N + 12, x: 12.5 * TILE, z: 14.5 * TILE, y: 0 });
  return Object.assign(R, { A, B, depot });
}

test('water: ships sail between harbours, one ship per dock', () => {
  const R = waterRig();
  const { sim, st, A, B, depot } = R;
  const { line, ids } = openLine(sim, MODE.WATER, [A.id, B.id], depot.id, ['paddlewheel_barge'], 3);
  assert.equal(st.lines[line].valid, true);
  assert.ok(st.lines[line].legDist[0] > 400);
  const visits = new Map();
  sim.on('vehicle:arrived', (e) => visits.set(e.station, (visits.get(e.station) || 0) + 1));
  let waited = false;
  for (let t = 0; t < 40000; t++) {
    sim.step();
    const docks = new Map();
    for (const id of ids) {
      const v = st.vehicles[id];
      if (v.pos.dockWait) waited = true;
      if (v.state !== VSTATE.AT_STOP) continue;
      const k = v.pos.tsid + ':' + v.pos.tidx;
      assert.ok(!docks.has(k), 'two ships at dock ' + k);
      docks.set(k, id);
    }
  }
  assert.ok(visits.get(A.id) >= 2 && visits.get(B.id) >= 2, 'visits ' + JSON.stringify([...visits]));
  assert.ok(waited, 'three ships and one dock at A: somebody waited');
  const v = st.vehicles[ids[0]];
  assert.ok(v.stats.km > 1);
  assert.ok(Math.abs(v.y - 0) < 0.01, 'ships float at the water surface');
});

test('air: planes taxi, take off, fly, land and use the runway one at a time', () => {
  const R = rig({ size: 128, year: 1930 });
  const { sim, st, net } = R;
  const A = net.airport(300, 400, 0, 2), B = net.airport(1600, 1500, 0, 2);
  const depot = net.depot(MODE.AIR, { station: A.id, x: 300, z: 520, y: 8 });
  const { line, ids } = openLine(sim, MODE.AIR, [A.id, B.id], depot.id, ['kestrel_biplane'], 3);
  assert.equal(st.lines[line].valid, true);
  const phases = new Set();
  const visits = new Map();
  sim.on('vehicle:arrived', (e) => visits.set(e.station, (visits.get(e.station) || 0) + 1));
  let maxAlt = 0, held = false;
  for (let t = 0; t < 30000; t++) {
    sim.step();
    for (const s of [A, B]) {
      const on = ids.filter((id) => { const p = st.vehicles[id].pos; return (p.phase === AIRPHASE.TAKEOFF && p.ap === s.id) || (p.phase === AIRPHASE.LANDING && p.dst === s.id); });
      assert.ok(on.length <= 1, 'two planes on the runway of ' + s.id);
      if (on.length) assert.equal(st.fleet.runway[s.id], on[0], 'runway reserved by the plane on it');
    }
    for (const id of ids) {
      const v = st.vehicles[id];
      if (v.state === VSTATE.IN_DEPOT) continue;
      phases.add(v.pos.phase);
      if (v.pos.phase === AIRPHASE.HOLD) held = true;
      maxAlt = Math.max(maxAlt, v.y);
    }
  }
  for (const ph of [AIRPHASE.GATE, AIRPHASE.TAXI_OUT, AIRPHASE.TAKEOFF, AIRPHASE.CLIMB, AIRPHASE.CRUISE, AIRPHASE.DESCEND, AIRPHASE.LANDING, AIRPHASE.TAXI_IN]) {
    assert.ok(phases.has(ph), 'phase ' + ph + ' seen');
  }
  assert.ok(visits.get(A.id) >= 2 && visits.get(B.id) >= 2, JSON.stringify([...visits]));
  assert.ok(maxAlt > 100, 'flew at ' + maxAlt);
  void held;
  for (const id of ids) assert.ok(st.vehicles[id].stats.km > 1);
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: depot.id, units: ['highcloud_liner'] }).error, ERR.NOT_AVAILABLE);
});

test('air: aircraft need airports with a long enough runway', () => {
  const R = rig({ size: 128, year: 1960 });
  const { sim, st, net } = R;
  const A = net.airport(300, 400, 0, 2), B = net.airport(1600, 1500, 1, 4), C = net.airport(1600, 300, 1, 4);
  const small = net.depot(MODE.AIR, { station: A.id, x: 300, z: 520, y: 8 });
  const big = net.depot(MODE.AIR, { station: B.id, x: 1600, z: 1620, y: 8 });
  assert.equal(sim.exec({ type: 'vehicle.buy', depot: small.id, units: ['highcloud_liner'] }).error, ERR.INVALID, 'hangar at an airfield');
  const ok1 = openLine(sim, MODE.AIR, [B.id, C.id], big.id, ['highcloud_liner'], 1);
  assert.equal(st.lines[ok1.line].valid, true);
  const bad = openLine(sim, MODE.AIR, [B.id, A.id], big.id, ['highcloud_liner'], 1);
  assert.equal(st.lines[bad.line].valid, false, 'the airfield is too small for the aircraft of this line');
  sim.run(400);
  assert.equal(st.vehicles[bad.ids[0]].state, VSTATE.IN_DEPOT);
  assert.notEqual(st.vehicles[ok1.ids[0]].state, VSTATE.IN_DEPOT);
});

test('air: a busy destination runway sends arrivals into the holding circle', () => {
  const R = rig({ size: 128, year: 1930 });
  const { sim, st, net } = R;
  const A = net.airport(300, 400, 0, 4), B = net.airport(1700, 1700, 0, 4);
  const depot = net.depot(MODE.AIR, { station: A.id, x: 300, z: 520, y: 8 });
  const { ids } = openLine(sim, MODE.AIR, [A.id, B.id], depot.id, ['kestrel_biplane'], 2);
  st.fleet.runway[B.id] = 999;      // something occupies B's runway
  let held = false;
  for (let t = 0; t < 20000 && !held; t++) { sim.step(); held = ids.some((id) => st.vehicles[id].pos.phase === AIRPHASE.HOLD); }
  assert.ok(held, 'a plane holds');
  delete st.fleet.runway[B.id];
  let landed = false;
  sim.on('vehicle:arrived', (e) => { if (e.station === B.id) landed = true; });
  for (let t = 0; t < 20000 && !landed; t++) sim.step();
  assert.ok(landed, 'lands once the runway is free');
});

// =============================================================================================
// Aging, costs, breakdowns, replacement
// =============================================================================================

test('aging: condition and value fall, running cost rises, vehicle:old once', () => {
  const R = busRoad({ options: { sandbox: false } });
  const { sim, st, a, b, depot } = R;
  const { ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, [COACH], 1);
  const v = st.vehicles[ids[0]];
  let old = 0, oldNews = 0;
  sim.on('vehicle:old', (e) => { if (e.vehicle === v.id) old++; });
  sim.on('news', (e) => { if (e.kind === 'vehicle_old' && e.ref.id === v.id) oldNews++; });
  sim.runDays(30);
  const c30 = v.condition, cost30 = v.stats.cost[0];
  assert.ok(v.age >= 29 && v.age <= 31);
  assert.ok(c30 < 1 && c30 > 0.9);
  assert.ok(v.value < v.price);
  // Jump to the end of its life.
  v.age = v.life - 2;
  sim.runDays(5);
  assert.equal(old, 1);
  assert.equal(oldNews, 1);
  assert.ok(v.condition <= 0.26);
  assert.equal(v.value, Math.round(v.price * 0.1));
  const before = v.stats.cost[0];
  sim.runDays(30);
  const perDayOld = (v.stats.cost[0] - before) / 30, perDayNew = cost30 / 30;
  assert.ok(perDayOld > perDayNew * 1.6, 'old vehicles cost more to run: ' + perDayOld + ' vs ' + perDayNew);
  sim.runDays(30);
  assert.equal(old, 1, 'announced once');
});

test('breakdowns happen to worn vehicles and they recover', () => {
  const R = busRoad({ options: { difficulty: 'hard' } });
  const { sim, st, a, b, depot } = R;
  const { ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, [COACH], 3);
  for (const id of ids) { st.vehicles[id].age = st.vehicles[id].life; st.vehicles[id].pos.wear = 0.2; }
  const states = [];
  sim.on('vehicle:state', (e) => states.push({ ...e }));
  sim.runDays(400);
  const broke = ids.reduce((s, id) => s + st.vehicles[id].stats.breakdowns, 0);
  assert.ok(broke > 0, 'breakdowns: ' + broke);
  assert.ok(states.some((e) => e.state === VSTATE.BROKEN));
  assert.ok(states.some((e) => e.state !== VSTATE.BROKEN), 'and back');
});

test('vehicle.replace: successors, cost = new price - resale, age reset; auto-replace when old', () => {
  const R = busRoad({ year: 1914, options: { sandbox: false } });
  const { sim, st, a, b, depot } = R;
  const { line, ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, [COACH], 2);
  const v = st.vehicles[ids[0]];
  sim.runDays(800);   // 1916: the stagecoach is no longer built
  assert.ok(st.calendar.year >= 1916);
  const units = sim.api.vehicles.replacementUnits(v.id);
  assert.ok(units && units[0] !== COACH, 'a successor: ' + units);
  const newPrice = sim.money.price(modelByKey(units[0]).price);
  const dry = sim.exec({ type: 'vehicle.replace', vehicle: v.id, dryRun: true });
  assert.ok(dry.ok);
  assert.equal(dry.cost, newPrice - v.value);
  assert.equal(sim.api.vehicles.replaceCost(v.id), dry.cost);
  let replaced = 0;
  sim.on('vehicle:replaced', () => replaced++);
  const r = run(sim, { type: 'vehicle.replace', vehicle: v.id });
  assert.equal(r.cost, dry.cost);
  assert.deepEqual(v.units, units);
  assert.equal(v.age, 0);
  assert.equal(v.condition, 1);
  assert.equal(v.line, line);
  assert.equal(replaced, 1);
  assert.equal(sim.exec({ type: 'vehicle.replace', vehicle: v.id, units: ['sparrowhawk_tank'] }).error, ERR.WRONG_MODE);
  // Auto-replace through the line.
  run(sim, { type: 'line.setAutoReplace', line, on: true });
  const w = st.vehicles[ids[1]];
  w.age = w.life + 1;
  w.pos.old = 1;
  for (let d = 0; d < 400 && w.units[0] === COACH; d++) sim.runDays(1);
  assert.notEqual(w.units[0], COACH, 'replaced automatically');
  assert.equal(w.age < 400, true);
});

// =============================================================================================
// Render data, queries, news
// =============================================================================================

test('render data: one part per unit, prev/cur, teleport on leaving the depot, partStart', () => {
  const R = railRig();
  const { sim, st, A, B, depot } = R;
  const api = sim.api.vehicles;
  assert.equal(api.render.count, 0);
  const units = ['larkspur_express', 'clerestory_coach', 'clerestory_coach'];
  const { ids } = openLine(sim, MODE.RAIL, [A.id, B.id], depot.id, units, 1);
  const v = st.vehicles[ids[0]];
  let ver = api.render.ver;
  for (let t = 0; t < 200 && v.state === VSTATE.IN_DEPOT; t++) sim.step();
  assert.notEqual(v.state, VSTATE.IN_DEPOT);
  const rd = api.render;
  assert.equal(rd.count, 3);
  assert.ok(rd.ver > ver);
  const s = api.partStart(v.id);
  assert.equal(s, 0);
  for (let k = 0; k < 3; k++) {
    assert.equal(rd.veh[s + k], v.id);
    assert.equal(rd.model[s + k], modelByKey(units[k]).idx);
    assert.equal(rd.color[s + k], st.lines[v.line].color);
    assert.ok(rd.flags[s + k] & RFLAG.TELEPORT, 'no interpolation on the tick it leaves the depot');
  }
  // Still inside the shed: the last units show only once they are out on the track.
  assert.ok(!(rd.flags[s + 2] & RFLAG.VISIBLE), 'the last coach is still in the depot');
  sim.step();
  assert.ok(!(api.render.flags[s] & RFLAG.TELEPORT), 'interpolates from the next tick on');
  for (let t = 0; t < 400; t++) sim.step();
  ver = rd.ver;
  sim.step();
  assert.equal(api.render.ver, ver, 'no remapping while nothing changes');
  const cur = api.render.cur, prev = api.render.prev;
  assert.notEqual(cur, prev);
  // Consecutive ticks: prev of this tick equals cur of the last one.
  const before = Float32Array.from(api.render.cur.subarray(0, 3 * RENDER_STRIDE));
  sim.step();
  assert.deepEqual(Array.from(api.render.prev.subarray(0, 3 * RENDER_STRIDE)), Array.from(before));
  // Units are spaced along the track by their lengths, all visible and heading the same way.
  const c = api.render.cur;
  const d01 = Math.hypot(c[0] - c[6], c[2] - c[8]);
  const want = (modelByKey(units[0]).lenM + modelByKey(units[1]).lenM) / 2 + COUPLING_GAP;
  assert.ok(Math.abs(d01 - want) < 1.5, 'spacing ' + d01 + ' vs ' + want);
  for (let k = 0; k < 3; k++) assert.ok(api.render.flags[k] & RFLAG.VISIBLE);
  assert.ok(api.render.flags[0] & RFLAG.SMOKE || v.speed <= 0.2, 'steam engines smoke while running');
  assert.ok(Number.isFinite(v.x) && Number.isFinite(v.heading));
  assert.equal(api.partStart(9999), -1);
});

test('queries: isEdgeBusy, isStationBusy, depotVehicleCount, linePolyline', () => {
  const R = busRoad();
  const { sim, st, a, b, depot } = R;
  const api = sim.api.vehicles;
  const { line, ids } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, [COACH], 1);
  assert.equal(api.isStationBusy(a.id), false, 'nothing out yet');
  assert.equal(api.depotVehicleCount(depot.id), 1);
  const poly = api.linePolyline(line);
  assert.ok(poly instanceof Float32Array && poly.length >= 6 * 3);
  assert.equal(api.linePolyline(line), poly, 'cached');
  for (let t = 0; t < 300; t++) sim.step();
  const v = st.vehicles[ids[0]];
  assert.notEqual(v.state, VSTATE.IN_DEPOT);
  assert.equal(api.isEdgeBusy(v.pos.edge), true);
  assert.ok(api.isStationBusy(v.pos.tsid));
  const farEdge = st.net.nodes[st.net.stations[b.id].terminals[0].node].edges[0];
  assert.equal(api.isEdgeBusy(farEdge), false, 'nobody near the far stop yet');
  assert.equal(api.get(v.id), v);
  assert.equal(api.get(12345), null);
  assert.equal(api.available(1850, { mode: MODE.ROAD, kind: 'bus' })[0].key, COACH);
});

test('news: new and retired models on the year change, unprofitable lines', () => {
  const R = busRoad({ year: 1889 });
  const { sim, st, a, b, depot } = R;
  const avail = [], retired = [], news = [];
  sim.on('model:available', (e) => avail.push(e.key));
  sim.on('model:retired', (e) => retired.push(e.key));
  sim.on('news', (e) => news.push({ ...e }));
  sim.runDays(366);
  assert.equal(st.calendar.year, 1890);
  assert.deepEqual(avail.sort(), VEHICLE_MODELS.filter((m) => m.yearFrom === 1890).map((m) => m.key).sort());
  assert.deepEqual(retired.sort(), VEHICLE_MODELS.filter((m) => m.yearTo === 1889).map((m) => m.key).sort());
  assert.ok(news.some((n) => n.ref && n.ref.kind === 'model'));
  // A line whose vehicles never earn: news after twelve losing months.
  const { line } = openLine(sim, MODE.ROAD, [a.id, b.id], depot.id, [COACH], 1);
  sim.runDays(400);
  assert.ok(news.some((n) => n.ref && n.ref.kind === 'line' && n.ref.id === line), 'unprofitable line news');
  assert.ok(st.lines[line].stats.months.every((m) => m <= 0));
});

// =============================================================================================
// Determinism and performance
// =============================================================================================

function busyWorld() {
  const R = railRig();
  const { sim, net, A, B, depot } = R;
  openLine(sim, MODE.RAIL, [A.id, B.id], depot.id, ['larkspur_express', 'clerestory_coach'], 2);
  const road = net.chain(NET.ROAD, [[4, 50], [80, 50]]);
  const dn = net.node(NET.ROAD, 6, 51); net.edge(dn, net.node(NET.ROAD, 6, 50));
  const rd = net.depot(MODE.ROAD, { node: dn });
  const s1 = net.stop('bus_stop', road[8]), s2 = net.stop('bus_stop', road[60]);
  const l = openLine(sim, MODE.ROAD, [s1.id, s2.id], rd.id, ['kettlewell_steam'], 6);
  R.eco.add(s1.id, l.line, 500, s2.id);
  return R;
}

test('determinism: same commands, same state; a saved game resumes identically', () => {
  const A = busyWorld(), B = busyWorld();
  A.sim.run(3000); B.sim.run(3000);
  assert.equal(stateHash(A.st), stateHash(B.st));
  // Save, load into a fresh sim with the same (stateless) fakes, run on both.
  const text = encodeState(A.st);
  const state = decodeState(text);
  const sim2 = createSim({ state, strict: true });
  install(sim2);
  fakeNetwork(sim2);
  sim2.api.economy = A.sim.api.economy;
  sim2.start();
  // The fake economy keeps its pools outside the state, so compare movement with nobody loading.
  A.sim.api.economy = null; sim2.api.economy = null;
  A.sim.run(2500); sim2.run(2500);
  assert.equal(stateHash(sim2.state), stateHash(A.st), 'resumed game diverged');
});

test('performance: 300 road vehicles tick within budget', () => {
  const R = rig({ size: 128, year: 1960, noEconomy: true });
  const { sim, st, net } = R;
  let total = 0;
  for (let k = 0; k < 15; k++) {
    const y = 5 + k * 8;
    const road = net.chain(NET.ROAD, [[4, y], [120, y]], { lanes: 2 });
    const dn = net.node(NET.ROAD, 5, y + 1); net.edge(dn, road[1]);
    const d = net.depot(MODE.ROAD, { node: dn });
    const a = net.stop('bus_stop', road[10]), b = net.stop('bus_stop', road[100]);
    const { ids } = openLine(sim, MODE.ROAD, [a.id, b.id], d.id, ['civic_forty'], 20);
    total += ids.length;
  }
  assert.equal(total, 300);
  sim.run(3000);
  const out = st.vehicles.filter((v) => v && v.state !== VSTATE.IN_DEPOT).length;
  assert.ok(out > 250, 'out on the road: ' + out);
  const t0 = performance.now();
  sim.run(500);
  const ms = (performance.now() - t0) / 500;
  assert.ok(ms < 4, 'tick took ' + ms.toFixed(3) + ' ms with 300 vehicles');
});

test('state stays plain serialisable data', () => {
  const R = busyWorld();
  R.sim.run(2000);
  const json = encodeState(R.st);
  const back = decodeState(json);
  assert.equal(stateHash(back), stateHash(R.st));
  const walk = (o, path) => {
    if (o === null || typeof o !== 'object') {
      assert.ok(o === null || typeof o === 'string' || typeof o === 'boolean' || Number.isFinite(o), path + ' = ' + o);
      return;
    }
    if (ArrayBuffer.isView(o)) return;
    assert.ok(Array.isArray(o) || Object.getPrototypeOf(o) === Object.prototype, path + ' is a plain object');
    for (const k of Object.keys(o)) walk(o[k], path + '.' + k);
  };
  walk(R.st.vehicles, 'vehicles');
  walk(R.st.lines, 'lines');
  walk(R.st.fleet, 'fleet');
});
