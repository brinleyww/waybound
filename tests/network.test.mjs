// Network module tests: core + testkit + the network module only. The world module is replaced by
// a small fake (setVertexHeights), vehicles and lines by hand-made stand-ins where a rule needs them.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestSim, makeFlatWorld } from '../src/sim/core/testkit.js';
import {
  TILE, CHUNK, NET, LVL, OCC, TFLAG, OWNER, MODE, ERR, SIGNAL, TRAM, STATION_CARGO, LEDGER, EARTHWORK_COST,
  ROAD_TYPES, ROAD_TYPE, RAIL_TYPES, RAIL_TYPE, BRIDGE_TYPES, TUNNEL, STATION_TYPES, AIRPORT_SIZES, DEPOT_TYPES,
  SIGNAL_COST, CATENARY_COST, CATENARY_MAINT, TRAM_TRACK_COST, TRAM_WIRE_COST, BUS_LANE_COST, REFUND_FACTOR,
  TRANSFER_DIST_TILES, AIRPORT_CARGO_TERMINAL_COST,
  createSim, heightAt, tileHeight, isVertexLocked, markVertexDirty, updateHeightRange, recomputeNav, chunksPerSide,
  stateHash, encodeState, decodeState, kmh, SQRT2, dir8Of, DX8, DY8,
} from '../src/sim/core/index.js';
import { install, PART } from '../src/sim/network/index.js';

// ------------------------------------------------------------------------------------------ rig

/** Stand-in for sim.api.world: the only thing the network module calls is setVertexHeights. */
function fakeWorld(sim) {
  const state = sim.state, w = state.world, S = w.size + 1;
  return {
    calls: 0,
    setVertexHeights(vis, ys, opts = {}) {
      const want = new Map();
      for (let k = 0; k < vis.length; k++) want.set(vis[k], Math.round(ys[k] / 0.25) * 0.25);
      let volume = 0;
      for (const [v, y] of want) {
        const dy = Math.abs(y - w.heightV[v]);
        if (dy < 1e-6) { want.delete(v); continue; }
        if (!opts.force && isVertexLocked(w, v % S, (v / S) | 0)) return { ok: false, error: ERR.OCCUPIED, volume: 0, cost: 0 };
        volume += dy * TILE * TILE;
      }
      if (!opts.dryRun && want.size) {
        this.calls++;
        let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
        for (const [v, y] of want) {
          w.heightV[v] = y;
          const vx = v % S, vy = (v / S) | 0;
          markVertexDirty(state, vx, vy);
          x0 = Math.min(x0, vx - 1); y0 = Math.min(y0, vy - 1); x1 = Math.max(x1, vx); y1 = Math.max(y1, vy);
        }
        updateHeightRange(w);
        recomputeNav(w, Math.max(0, x0), Math.max(0, y0), Math.min(w.size - 1, x1), Math.min(w.size - 1, y1));
        state.ver.terrain++;
        sim.emit('terrain:changed', { x0: Math.max(0, x0), y0: Math.max(0, y0), x1: Math.min(w.size - 1, x1), y1: Math.min(w.size - 1, y1) });
      }
      return { ok: true, volume, cost: sim.money.price(volume * EARTHWORK_COST) };
    },
  };
}

/**
 * A started sim with only the network module.
 * @param {{size?:number, world?:object, year?:number, sandbox?:boolean, heights?:(vx:number,vy:number)=>number}} [o]
 */
function rig(o = {}) {
  const sim = createTestSim({
    size: o.size || 64, world: o.world,
    options: { startYear: o.year || 1850, sandbox: o.sandbox !== false, difficulty: 'medium' },
    install: [install],
  });
  if (o.heights) {
    const w = sim.state.world, S = w.size + 1;
    for (let vy = 0; vy < S; vy++) for (let vx = 0; vx < S; vx++) w.heightV[vy * S + vx] = o.heights(vx, vy);
    updateHeightRange(w);
  }
  sim.api.world = fakeWorld(sim);
  sim.start();
  return sim;
}

const exec = (sim, cmd) => sim.exec(cmd);
function must(sim, cmd) {
  const r = sim.exec(cmd);
  assert.ok(r.ok, cmd.type + ' failed: ' + r.error + ' ' + (r.message || ''));
  return r;
}
function mustFail(sim, cmd, code) {
  const r = sim.exec(cmd);
  assert.equal(r.ok, false, cmd.type + ' should fail with ' + code);
  assert.equal(r.error, code, r.message);
  return r;
}
const road = (sim, path, extra) => must(sim, { type: 'road.build', path, roadType: 'country', ...extra });
const rail = (sim, path, extra) => must(sim, { type: 'rail.build', path, railType: 'rail', ...extra });
const roadNode = (sim, tx, ty) => sim.api.network.nodeAt(NET.ROAD, tx, ty);
const railNode = (sim, tx, ty) => sim.api.network.nodeAt(NET.RAIL, tx, ty);
const roadEdge = (sim, ax, ay, bx, by) => sim.state.net.edges[sim.api.network.edgeBetween(roadNode(sim, ax, ay), roadNode(sim, bx, by))];
const railEdge = (sim, ax, ay, bx, by) => sim.state.net.edges[sim.api.network.edgeBetween(railNode(sim, ax, ay), railNode(sim, bx, by))];
const ti = (sim, tx, ty) => ty * sim.state.world.size + tx;
const live = (table) => table.filter(Boolean);
const tilesOf = (sim, path) => Array.from(path.nodes, (id) => [sim.state.net.nodes[id].tx, sim.state.net.nodes[id].ty]);

/** Structural invariants of state.net against the tile arrays and the derived chunk index. */
function checkNet(sim) {
  const st = sim.state, net = st.net, w = st.world, N = w.size, api = sim.api.network;
  let roadNodes = 0, railNodes = 0, signals = 0;
  for (let id = 1; id < net.nodes.length; id++) {
    const n = net.nodes[id];
    if (!n) { assert.ok(net.freeNodes.includes(id), 'free node ' + id + ' is listed'); continue; }
    assert.equal(n.id, id);
    if (n.net === NET.ROAD) roadNodes++; else railNodes++;
    const t = n.ty * N + n.tx;
    if (n.lvl === LVL.GROUND) {
      assert.equal(n.net === NET.ROAD ? net.tileNode[t] : net.tileRail[t], id, 'tile lookup of node ' + id);
      if (!n.station && !n.depot) {
        assert.ok(Math.abs(n.y - heightAt(w, (n.tx + 0.5) * TILE, (n.ty + 0.5) * TILE)) < 1e-3, 'node ' + id + ' sits on the terrain');
      }
      if (n.crossing) {
        const o = net.nodes[n.crossing];
        assert.ok(o && o.crossing === id && o.net !== n.net && o.tx === n.tx && o.ty === n.ty, 'crossing pair of node ' + id);
        assert.equal(w.occ[t], OCC.CROSSING);
        assert.equal(w.occId[t], n.net === NET.ROAD ? id : o.id);
      }
    } else {
      assert.ok((net.elevated[t] || []).includes(id), 'elevated lookup of node ' + id);
      assert.ok(w.tflags[t] & (n.lvl === LVL.BRIDGE ? TFLAG.BRIDGE_ABOVE : TFLAG.TUNNEL_BELOW));
    }
    assert.ok(n.edges.length <= 8);
    for (const eid of n.edges) {
      const e = net.edges[eid];
      assert.ok(e && (e.a === id || e.b === id), 'edge ' + eid + ' of node ' + id);
    }
    assert.equal(new Set(n.edges).size, n.edges.length);
  }
  const listed = new Map();
  const cps = chunksPerSide(N);
  for (let ci = 0; ci < cps * cps; ci++) for (const eid of api.chunkEdges(ci)) listed.set(eid, (listed.get(eid) || 0) + 1);
  let edgeCount = 0;
  for (let id = 1; id < net.edges.length; id++) {
    const e = net.edges[id];
    if (!e) { assert.ok(net.freeEdges.includes(id)); continue; }
    edgeCount++;
    const a = net.nodes[e.a], b = net.nodes[e.b];
    assert.ok(a && b && a.net === e.net && b.net === e.net, 'ends of edge ' + id);
    assert.ok(a.edges.includes(id) && b.edges.includes(id));
    assert.equal(e.dir, dir8Of(b.tx - a.tx, b.ty - a.ty));
    assert.equal(Math.max(Math.abs(b.tx - a.tx), Math.abs(b.ty - a.ty)), 1, 'edge ' + id + ' is a unit step');
    const flat = e.dir & 1 ? TILE * SQRT2 : TILE;
    assert.ok(Math.abs(e.len - Math.hypot(flat, b.y - a.y)) < 1e-6, 'length of edge ' + id);
    assert.ok(e.speed > 0);
    assert.equal(listed.get(id), 1, 'edge ' + id + ' is in exactly one chunk list');
    const ca = ((a.ty / CHUNK) | 0) * cps + ((a.tx / CHUNK) | 0);
    assert.ok(api.chunkEdges(ca).includes(id));
    assert.equal(e.lvl !== LVL.GROUND, a.lvl !== LVL.GROUND || b.lvl !== LVL.GROUND, 'level of edge ' + id);
    assert.equal(e.bridge >= 0, e.lvl === LVL.BRIDGE);
    signals += (e.sigAB ? 1 : 0) + (e.sigBA ? 1 : 0);
  }
  assert.equal(listed.size, edgeCount);
  assert.equal(net.counts.roadTiles, roadNodes);
  assert.equal(net.counts.railTiles, railNodes);
  assert.equal(net.counts.signals, signals);
  for (let t = 0; t < N * N; t++) {
    const occ = w.occ[t];
    if (occ === OCC.ROAD) assert.equal(net.tileNode[t], w.occId[t], 'road tile ' + t);
    else if (occ === OCC.RAIL) assert.equal(net.tileRail[t], w.occId[t], 'rail tile ' + t);
    else if (occ === OCC.CROSSING) assert.ok(net.tileNode[t] === w.occId[t] && net.tileRail[t] !== 0);
    else if (occ === OCC.STATION) assert.ok(net.stations[w.occId[t]], 'station tile ' + t);
    else if (occ === OCC.DEPOT) assert.ok(net.depots[w.occId[t]], 'depot tile ' + t);
    else if (occ === OCC.NONE) {
      const a = net.nodes[net.tileNode[t]], b = net.nodes[net.tileRail[t]];
      assert.ok(!a && !b, 'free tile ' + t + ' holds no ground node');
    }
    const el = net.elevated[t];
    const bridge = !!el && el.some((id) => net.nodes[id].lvl === LVL.BRIDGE), tunnel = !!el && el.some((id) => net.nodes[id].lvl === LVL.TUNNEL);
    assert.equal(!!(w.tflags[t] & TFLAG.BRIDGE_ABOVE), bridge, 'bridge flag of tile ' + t);
    assert.equal(!!(w.tflags[t] & TFLAG.TUNNEL_BELOW), tunnel, 'tunnel flag of tile ' + t);
  }
  for (const m of net.maint) assert.ok(Number.isFinite(m) && m >= 0);
  encodeState(st, true); // throws on NaN / Infinity
}

function assertEmpty(sim) {
  const net = sim.state.net;
  assert.equal(live(net.nodes).length, 0);
  assert.equal(live(net.edges).length, 0);
  assert.equal(live(net.stations).length, 0);
  assert.equal(live(net.depots).length, 0);
  assert.deepEqual(net.maint, [0, 0, 0, 0, 0]);
  assert.deepEqual(net.counts, { roadTiles: 0, railTiles: 0, signals: 0, bridges: 0, tunnels: 0 });
  assert.deepEqual(net.elevated, {});
  assert.ok(sim.state.world.occ.every((v) => v === OCC.NONE));
  assert.ok(sim.state.world.tflags.every((v) => (v & (TFLAG.BRIDGE_ABOVE | TFLAG.TUNNEL_BELOW)) === 0));
}

const price = (name, table = ROAD_TYPES) => table.find((t) => t.key === name).cost;

// ------------------------------------------------------------------------------------------ contract

test('network: installs the contracted API, commands and bulldozers', () => {
  const sim = rig();
  const api = sim.api.network;
  for (const name of ['init', 'node', 'edge', 'station', 'depot', 'nodeAt', 'nodesAt', 'edgeBetween', 'otherEnd', 'nodePos',
    'chunkEdges', 'findPath', 'findWaterPath', 'stationAt', 'depotAt', 'stationsCovering', 'catchmentTiles', 'catchmentGrid',
    'transferNeighbors', 'maintenanceTotals', 'nearestEdge', 'footprint', 'blockOf']) {
    assert.equal(typeof api[name], 'function', 'sim.api.network.' + name);
  }
  for (const type of ['road.build', 'road.upgrade', 'rail.build', 'rail.upgrade', 'net.remove', 'signal.build', 'signal.remove',
    'station.build', 'station.extend', 'station.rename', 'station.remove', 'depot.build', 'depot.remove']) {
    assert.ok(sim.commands.has(type), type);
  }
  for (const key of [OCC.ROAD, OCC.RAIL, OCC.CROSSING, OCC.STATION, OCC.DEPOT, 'elevated']) assert.ok(sim.commands.bulldozers.has(key), 'bulldozer ' + key);
  assert.equal(api.node(1), null);
  assert.equal(api.nodeAt(NET.ROAD, 5, 5), 0);
  assert.equal(api.nodeAt(NET.ROAD, -1, 999), 0);
  assert.deepEqual(api.nodesAt(5, 5), []);
  assert.equal(api.findPath(MODE.ROAD, 1, 2), null);
  assert.equal(api.stationAt(3, 3), 0);
  assert.equal(api.depotAt(3, 3), 0);
  assert.equal(api.maintenanceTotals(), sim.state.net.maint);
  assert.equal(api.catchmentGrid().length, 64 * 64);
  assert.equal(api.nearestEdge(NET.ROAD, 100, 100, 50), null);
  assert.equal(api.blockOf(1), 0);
  assertEmpty(sim);
});

// ------------------------------------------------------------------------------------------ roads

test('road.build: a straight road creates nodes, unit edges, occupancy, upkeep, versions and events', () => {
  const sim = rig({ sandbox: false });
  const st = sim.state, net = st.net, api = sim.api.network;
  const events = [];
  sim.on('net:changed', (e) => events.push({ ...e }));
  const money = st.company.money, verRoad = st.ver.road, verRail = st.ver.rail;
  const dirty = st.dirty.net[0];

  const r = road(sim, [[5, 5], [15, 5]]);
  assert.equal(r.cost, 10 * price('country'));
  assert.equal(r.tiles, 10);
  assert.equal(r.bridges, 0);
  assert.equal(r.tunnels, 0);
  assert.equal(r.earthwork, 0);
  assert.equal(st.company.money, money - r.cost);
  assert.equal(st.company.ledger.month[LEDGER.CONSTRUCTION], -r.cost);
  assert.equal(st.ver.road, verRoad + 1);
  assert.equal(st.ver.rail, verRail);
  assert.ok(st.dirty.net[0] > dirty, 'the chunk is marked dirty');
  assert.deepEqual(events, [{ net: NET.ROAD, x0: 5, y0: 5, x1: 15, y1: 5 }]);

  assert.equal(live(net.nodes).length, 11);
  assert.equal(live(net.edges).length, 10);
  assert.equal(r.startNode, roadNode(sim, 5, 5));
  assert.equal(r.endNode, roadNode(sim, 15, 5));
  for (let x = 5; x <= 15; x++) {
    const id = roadNode(sim, x, 5), n = api.node(id);
    assert.ok(n, 'node at ' + x);
    assert.deepEqual([n.net, n.tx, n.ty, n.y, n.lvl, n.station, n.term, n.depot, n.crossing, n.owner], [NET.ROAD, x, 5, 8, LVL.GROUND, 0, -1, 0, 0, OWNER.PLAYER]);
    assert.equal(st.world.occ[ti(sim, x, 5)], OCC.ROAD);
    assert.equal(st.world.occId[ti(sim, x, 5)], id);
    assert.deepEqual(api.nodesAt(x, 5), [id]);
    assert.deepEqual(api.nodePos(id), { x: (x + 0.5) * TILE, y: 8, z: 5.5 * TILE });
  }
  const e = roadEdge(sim, 5, 5, 6, 5);
  assert.deepEqual(
    { net: e.net, dir: e.dir, len: e.len, type: e.type, lvl: e.lvl, bridge: e.bridge, lanes: e.lanes, oneWay: e.oneWay, busLane: e.busLane, tram: e.tram, elec: e.elec, sigAB: e.sigAB, sigBA: e.sigBA, owner: e.owner, year: e.year },
    { net: NET.ROAD, dir: 0, len: 16, type: ROAD_TYPE.COUNTRY, lvl: LVL.GROUND, bridge: -1, lanes: 1, oneWay: false, busLane: false, tram: 0, elec: false, sigAB: 0, sigBA: 0, owner: OWNER.PLAYER, year: 1850 },
  );
  assert.ok(Math.abs(e.speed - kmh(50)) < 1e-9);
  assert.equal(api.otherEnd(e.id, e.a), e.b);
  assert.equal(api.edge(e.id), e);
  assert.deepEqual(net.maint, [10 * ROAD_TYPES[ROAD_TYPE.COUNTRY].maint, 0, 0, 0, 0]);
  assert.deepEqual(net.counts, { roadTiles: 11, railTiles: 0, signals: 0, bridges: 0, tunnels: 0 });
  assert.equal(r.preview.tiles.length, 11);
  assert.deepEqual(r.preview.bad, []);
  assert.deepEqual(r.preview.segs, [5.5 * TILE, 8, 5.5 * TILE, 15.5 * TILE, 8, 5.5 * TILE, ROAD_TYPES[ROAD_TYPE.COUNTRY].width, 0]);
  checkNet(sim);
});

test('road.build: a dry run changes nothing and predicts the real result', () => {
  const sim = rig({ heights: (vx, vy) => 8 + Math.round(Math.sin(vx * 0.4) * 6 + Math.cos(vy * 0.3) * 4) * 0.25 });
  road(sim, [[10, 20], [30, 20]]);
  const before = stateHash(sim.state);
  const events = [];
  sim.on('*', (name) => events.push(name));
  const cmd = { type: 'road.build', path: [[20, 10], [20, 30], [30, 40]], roadType: 'street_s' };
  const dry = sim.exec({ ...cmd, dryRun: true });
  assert.ok(dry.ok);
  assert.equal(stateHash(sim.state), before, 'the dry run left the state alone');
  assert.deepEqual(events, []);
  assert.equal(sim.api.world.calls, 1, 'only the first road moved earth');
  const real = must(sim, cmd);
  assert.equal(real.cost, dry.cost);
  assert.equal(real.tiles, dry.tiles);
  assert.equal(real.earthwork, dry.earthwork);
  assert.ok(real.earthwork > 0);
  assert.deepEqual(real.preview, dry.preview);
  assert.equal(dry.startNode, 0, 'a dry run reports only nodes that exist');
  assert.notEqual(stateHash(sim.state), before);
  checkNet(sim);

  // Station, depot and signal dry runs are just as inert.
  rail(sim, [[40, 50], [55, 50]]);
  const h2 = stateHash(sim.state);
  for (const c of [
    { type: 'station.build', kind: 'bus_stop', tx: 15, ty: 20 },
    { type: 'station.build', kind: 'train_station', tx: 40, ty: 55, platforms: 2, length: 5 },
    { type: 'station.build', kind: 'truck_station', tx: 12, ty: 21, rot: 3, bays: 2 },
    { type: 'depot.build', mode: MODE.ROAD, tx: 25, ty: 19, rot: 1 },
    { type: 'depot.build', mode: MODE.RAIL, tx: 38, ty: 50, rot: 0 },
    { type: 'signal.build', edge: railEdge(sim, 45, 50, 46, 50).id, ab: true, kind: SIGNAL.BLOCK },
    { type: 'road.upgrade', path: [[10, 20], [30, 20]], roadType: 'street_s' },
    { type: 'net.remove', net: NET.ROAD, path: [[10, 20], [30, 20]] },
    { type: 'bulldoze', tx: 0, ty: 0, tx2: 63, ty2: 63 },
  ]) {
    const d = sim.exec({ ...c, dryRun: true });
    assert.ok(d.ok, c.type + ' dry run: ' + d.error + ' ' + d.message);
    assert.equal(stateHash(sim.state), h2, c.type + ' dry run mutated the state');
    assert.ok(Number.isFinite(d.cost));
  }
  assert.deepEqual(events.filter((n) => n !== 'net:changed' && n !== 'command:done' && n !== 'terrain:changed'), []);
});

test('road.build: junctions, joining existing ends, and re-dragging existing road for free', () => {
  const sim = rig();
  const net = sim.state.net, api = sim.api.network;
  road(sim, [[5, 10], [20, 10]]);
  const cross = road(sim, [[12, 4], [12, 16]]);
  assert.equal(cross.tiles, 12);
  assert.equal(live(net.nodes).length, 16 + 12, 'the crossing tile is shared');
  const j = api.node(roadNode(sim, 12, 10));
  assert.equal(j.edges.length, 4);

  // T junction starting on the road, and an extension from its end.
  const tee = road(sim, [[8, 10], [8, 14]]);
  assert.equal(tee.startNode, roadNode(sim, 8, 10));
  assert.equal(api.node(tee.startNode).edges.length, 3);
  const ext = road(sim, [[20, 10], [24, 10]]);
  assert.equal(ext.cost, 4 * price('country'));
  assert.equal(api.node(roadNode(sim, 20, 10)).edges.length, 2);

  // Over the whole thing again: nothing to build, nothing to pay, still a success.
  const again = road(sim, [[5, 10], [24, 10]]);
  assert.equal(again.cost, 0);
  assert.equal(again.tiles, 0);
  // Partly new.
  const part = road(sim, [[2, 10], [9, 10]]);
  assert.equal(part.tiles, 3);
  assert.equal(part.cost, 3 * price('country'));
  // A different type over an existing road does not change it (that is what road.upgrade is for).
  const other = must(sim, { type: 'road.build', path: [[5, 10], [10, 10]], roadType: 'street_s' });
  assert.equal(other.cost, 0);
  assert.equal(roadEdge(sim, 5, 10, 6, 10).type, ROAD_TYPE.COUNTRY);
  assert.ok(api.findPath(MODE.ROAD, roadNode(sim, 2, 10), roadNode(sim, 12, 16)));
  checkNet(sim);
});

test('road.build: rejects bad input, the map border, occupied tiles, self-crossing paths and empty pockets', () => {
  const sim = rig({ sandbox: false });
  const st = sim.state;
  const before = stateHash(st);
  mustFail(sim, { type: 'road.build', roadType: 'country' }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'road.build', path: [[5, 5]], roadType: 'country' }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'road.build', path: [[5, 5], [9, 7]], roadType: 'country' }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'road.build', path: [[5, 5], ['x', 7]], roadType: 'country' }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'road.build', path: [[5, 5], [9, 5]], roadType: 'boulevard' }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'road.build', path: [[5, 5], [9, 5]], roadType: 'country', tram: 7 }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'road.build', path: [[5, 5], [-3, 5]], roadType: 'country' }, ERR.OUT_OF_BOUNDS);
  const edge = mustFail(sim, { type: 'road.build', path: [[5, 5], [0, 5]], roadType: 'country' }, ERR.OUT_OF_BOUNDS);
  assert.deepEqual(edge.preview.bad, [ti(sim, 1, 5), ti(sim, 0, 5)], 'the two border tiles are flagged');
  const loop = mustFail(sim, { type: 'road.build', path: [[5, 5], [9, 5], [9, 9], [7, 9], [7, 3]], roadType: 'country' }, ERR.INVALID);
  assert.deepEqual(loop.preview.bad, [ti(sim, 7, 5)]);
  mustFail(sim, { type: 'road.build', path: [[5, 5], [9, 5]], roadType: 'country_paved' }, ERR.NOT_AVAILABLE);
  mustFail(sim, { type: 'road.build', path: [[5, 5], [9, 5]], roadType: 'highway' }, ERR.NOT_AVAILABLE);

  st.world.occ[ti(sim, 7, 5)] = OCC.BUILDING;
  const blocked = mustFail(sim, { type: 'road.build', path: [[5, 5], [9, 5]], roadType: 'country' }, ERR.OCCUPIED);
  assert.deepEqual(blocked.preview.bad, [ti(sim, 7, 5)]);
  st.world.occ[ti(sim, 7, 5)] = OCC.NONE;
  st.world.tflags[ti(sim, 7, 5)] |= TFLAG.NO_BUILD;
  mustFail(sim, { type: 'road.build', path: [[5, 5], [9, 5]], roadType: 'country' }, ERR.OCCUPIED);
  st.world.tflags[ti(sim, 7, 5)] = 0;

  st.company.money = 1000;
  const poor = mustFail(sim, { type: 'road.build', path: [[5, 5], [9, 5]], roadType: 'country' }, ERR.NO_MONEY);
  assert.equal(poor.cost, 4 * price('country'));
  assert.ok(sim.exec({ type: 'road.build', path: [[5, 5], [9, 5]], roadType: 'country', dryRun: true }).ok, 'a dry run ignores the bank balance');
  st.company.money = 2000000;
  assert.equal(stateHash(st), before, 'failed commands changed nothing');
  assertEmpty(sim);
});

test('road.build: town roads are free, carry no upkeep, and cost money to tear up', () => {
  const sim = rig({ sandbox: false });
  const st = sim.state;
  st.company.money = 0;
  const r = road(sim, [[5, 5], [15, 5]], { roadType: 'street_s', owner: OWNER.TOWN });
  assert.equal(r.cost, 0);
  assert.equal(st.company.money, 0);
  assert.equal(roadEdge(sim, 5, 5, 6, 5).owner, OWNER.TOWN);
  assert.equal(sim.api.network.node(r.startNode).owner, OWNER.TOWN);
  assert.deepEqual(st.net.maint, [0, 0, 0, 0, 0]);
  const fee = Math.round(price('street_s') * 0.5);
  const dry = must(sim, { type: 'net.remove', net: NET.ROAD, path: [[5, 5], [8, 5]], dryRun: true });
  assert.equal(dry.cost, 3 * fee);
  mustFail(sim, { type: 'net.remove', net: NET.ROAD, path: [[5, 5], [8, 5]] }, ERR.NO_MONEY);
  st.company.money = 100000;
  const rm = must(sim, { type: 'net.remove', net: NET.ROAD, path: [[5, 5], [8, 5]] });
  assert.equal(rm.cost, 3 * fee);
  assert.equal(rm.removed, 3);
  assert.equal(st.company.money, 100000 - 3 * fee);
  checkNet(sim);
});

test('road.build: one-way roads, motorways, bus lanes and tram tracks', () => {
  const sim = rig({ year: 1990 });
  const api = sim.api.network, net = sim.state.net;
  // One-way: stored a -> b in drag order, twice the lanes of the type.
  road(sim, [[20, 5], [10, 5]], { roadType: 'street_s', oneWay: true });
  const e = roadEdge(sim, 15, 5, 14, 5);
  assert.equal(e.oneWay, true);
  assert.equal(e.lanes, 2);
  assert.deepEqual([api.node(e.a).tx, api.node(e.b).tx], [15, 14]);
  assert.ok(api.findPath(MODE.ROAD, roadNode(sim, 20, 5), roadNode(sim, 10, 5)));
  assert.equal(api.findPath(MODE.ROAD, roadNode(sim, 10, 5), roadNode(sim, 20, 5)), null);
  assert.equal(api.lanesFrom(e.id, e.a), 2);
  assert.equal(api.lanesFrom(e.id, e.b), 0);

  // Motorway: always one-way.
  const hw = must(sim, { type: 'road.build', path: [[10, 8], [20, 8]], roadType: 'highway' });
  assert.equal(hw.cost, 10 * price('highway'));
  const h = roadEdge(sim, 10, 8, 11, 8);
  assert.deepEqual([h.oneWay, h.lanes, h.type], [true, 2, ROAD_TYPE.HIGHWAY]);
  assert.ok(Math.abs(h.speed - kmh(130)) < 1e-9);
  mustFail(sim, { type: 'road.build', path: [[10, 30], [20, 30]], roadType: 'highway', tram: 1 }, ERR.INVALID);

  // Bus lanes need two lanes per direction; tram tracks a road type that takes them.
  mustFail(sim, { type: 'road.build', path: [[10, 12], [20, 12]], roadType: 'street_s', busLane: true }, ERR.INVALID);
  mustFail(sim, { type: 'road.build', path: [[10, 12], [20, 12]], roadType: 'dirt', tram: 1 }, ERR.INVALID);
  const bus = must(sim, { type: 'road.build', path: [[10, 12], [20, 12]], roadType: 'street_m', busLane: true, tram: TRAM.ELECTRIC });
  assert.equal(bus.cost, 10 * (price('street_m') + BUS_LANE_COST + TRAM_TRACK_COST + TRAM_WIRE_COST));
  const b = roadEdge(sim, 10, 12, 11, 12);
  assert.deepEqual([b.busLane, b.tram, b.lanes, b.oneWay], [true, TRAM.ELECTRIC, 2, false]);
  assert.equal(api.lanesFrom(b.id, b.a), 1);
  assert.equal(api.lanesFrom(b.id, b.a, { bus: true }), 2);
  assert.ok(net.maint[MODE.TRAM] > 0, 'tram track upkeep is booked under trams');
  checkNet(sim);

  // Era gating.
  const old = rig({ year: 1855 });
  mustFail(old, { type: 'road.build', path: [[10, 12], [20, 12]], roadType: 'country', tram: 1 }, ERR.NOT_AVAILABLE);
  mustFail(old, { type: 'road.build', path: [[10, 12], [20, 12]], roadType: 'street_m' }, ERR.NOT_AVAILABLE);
  const mid = rig({ year: 1885 });
  must(mid, { type: 'road.build', path: [[10, 12], [20, 12]], roadType: 'street_m', tram: TRAM.TRACK });
  mustFail(mid, { type: 'road.build', path: [[10, 14], [20, 14]], roadType: 'street_m', tram: TRAM.ELECTRIC }, ERR.NOT_AVAILABLE);
  mustFail(mid, { type: 'road.build', path: [[10, 14], [20, 14]], roadType: 'street_m', busLane: true }, ERR.NOT_AVAILABLE);
});

test('road.build: diagonals are longer and dearer, and two diagonals cannot cut through each other', () => {
  const sim = rig();
  const r = road(sim, [[10, 10], [15, 15]]);
  assert.equal(r.cost, sim.money.price(5 * price('country') * SQRT2));
  const e = roadEdge(sim, 10, 10, 11, 11);
  assert.equal(e.dir, 1);
  assert.ok(Math.abs(e.len - TILE * SQRT2) < 1e-9);
  // The other diagonal of the same four tiles.
  const x = mustFail(sim, { type: 'road.build', path: [[13, 12], [12, 13]], roadType: 'country' }, ERR.OCCUPIED);
  assert.ok(x.preview.bad.length > 0);
  // Meeting on a tile is a junction.
  road(sim, [[14, 10], [10, 14]]);
  assert.equal(sim.api.network.node(roadNode(sim, 12, 12)).edges.length, 4);
  // A two-leg route in one command.
  const two = road(sim, [[20, 20], [26, 20], [30, 24]]);
  assert.equal(two.tiles, 10);
  assert.equal(two.preview.segs.length, 16, 'one ghost segment per straight leg');
  checkNet(sim);
});

// ------------------------------------------------------------------------------------------ terrain

test('road.build: the grade is relaxed to the slope limit and the terrain is cut and filled to it', () => {
  // A 6 m step in the ground at x = 30.
  const sim = rig({ sandbox: false, heights: (vx) => (vx >= 30 ? 14 : 8) });
  const st = sim.state, w = st.world, api = sim.api.network;
  const money = st.company.money;
  const r = must(sim, { type: 'rail.build', path: [[20, 32], [40, 32]], railType: 'rail' });
  assert.ok(r.earthwork > 0);
  assert.equal(r.bridges + r.tunnels, 0);
  assert.equal(r.cost, 20 * RAIL_TYPES[0].cost + sim.money.price(r.earthwork * EARTHWORK_COST));
  assert.equal(st.company.money, money - r.cost);
  const rise = RAIL_TYPES[0].maxRise;
  let prev = null, top = -Infinity, bottom = Infinity;
  for (let x = 20; x <= 40; x++) {
    const n = api.node(railNode(sim, x, 32));
    assert.ok(Math.abs(n.y - tileHeight(w, x, 32)) < 1e-6, 'the tile is level with its node at ' + x);
    if (prev) assert.ok(Math.abs(n.y - prev.y) <= rise + 0.3, 'step ' + (n.y - prev.y) + ' at ' + x);
    prev = n; top = Math.max(top, n.y); bottom = Math.min(bottom, n.y);
  }
  assert.ok(bottom >= 8 && top <= 14 && top - bottom >= 5, 'the line climbs the step: ' + bottom + ' .. ' + top);
  // Tiles next to the track were dragged along: no cliff above the terraform limit.
  const S = w.size + 1;
  for (let vy = 28; vy <= 37; vy++) {
    for (let vx = 16; vx < 44; vx++) {
      const a = w.heightV[vy * S + vx], b = w.heightV[vy * S + vx + 1], c = w.heightV[(vy + 1) * S + vx];
      if (isVertexLocked(w, vx, vy) || isVertexLocked(w, vx + 1, vy) || isVertexLocked(w, vx, vy + 1)) continue;
      assert.ok(Math.abs(a - b) <= 6.01 && Math.abs(a - c) <= 6.01);
    }
  }
  checkNet(sim);

  // A second line beside the first conforms the shared corners to both.
  must(sim, { type: 'rail.build', path: [[20, 33], [40, 33]], railType: 'rail' });
  checkNet(sim);
  // Joining two fixed heights that are too far apart for the type fails.
  const steep = rig({ heights: (vx) => (vx >= 30 ? 20 : 8) });
  rail(steep, [[20, 10], [27, 10]]);
  rail(steep, [[33, 10], [40, 10]]);
  const f = mustFail(steep, { type: 'rail.build', path: [[27, 10], [33, 10]], railType: 'rail' }, ERR.TOO_STEEP);
  assert.ok(f.preview.bad.length > 0);
});

test('road.build: water and deep valleys are bridged with the cheapest type that fits the year', () => {
  const world = { height: 2, water: { x0: 20, y0: 0, x1: 30, y1: 63 } };
  const sim = rig({ world });
  const st = sim.state, net = st.net, w = st.world, api = sim.api.network;
  const cmd = { type: 'road.build', path: [[10, 32], [40, 32]], roadType: 'country', bridge: 'auto' };
  const dry = must(sim, { ...cmd, dryRun: true });
  const r = must(sim, cmd);
  assert.equal(r.cost, dry.cost);
  assert.equal(r.bridges, 11);
  const timber = BRIDGE_TYPES[0];
  assert.equal(r.cost, 30 * price('country') + 12 * timber.cost + sim.money.price(r.earthwork * EARTHWORK_COST));
  for (let x = 20; x <= 30; x++) {
    const id = api.nodeAt(NET.ROAD, x, 32, LVL.BRIDGE), n = api.node(id);
    assert.ok(n, 'deck node at ' + x);
    assert.equal(api.nodeAt(NET.ROAD, x, 32), 0);
    assert.ok(n.y >= 2, 'the deck clears the water');
    assert.equal(w.occ[ti(sim, x, 32)], OCC.NONE);
    assert.ok(w.tflags[ti(sim, x, 32)] & TFLAG.BRIDGE_ABOVE);
    assert.deepEqual(api.nodesAt(x, 32), [id]);
  }
  const span = roadEdge(sim, 19, 32, 19, 32) || net.edges[api.edgeBetween(roadNode(sim, 19, 32), api.nodeAt(NET.ROAD, 20, 32, LVL.BRIDGE))];
  assert.deepEqual([span.lvl, span.bridge], [LVL.BRIDGE, timber.id]);
  assert.ok(Math.abs(span.speed - kmh(Math.min(timber.speed, 50))) < 1e-9, 'the bridge limits the speed');
  assert.equal(net.counts.bridges, 1);
  assert.equal(net.maint[MODE.ROAD], 18 * 70 + 12 * (70 + timber.maint));
  assert.equal(r.preview.segs.length, 24);
  assert.deepEqual([r.preview.segs[7], r.preview.segs[15], r.preview.segs[23]], [0, 2, 0]);
  assert.ok(api.findPath(MODE.ROAD, roadNode(sim, 10, 32), roadNode(sim, 40, 32)));
  checkNet(sim);

  // Nothing can start or end on water, and nothing can branch off a deck.
  mustFail(sim, { type: 'road.build', path: [[10, 40], [25, 40]], roadType: 'country' }, ERR.WATER);
  mustFail(sim, { type: 'road.build', path: [[25, 32], [25, 20]], roadType: 'country' }, ERR.OCCUPIED);
  // A second bridge may not cross the first at the same height.
  const cross = mustFail(sim, { type: 'road.build', path: [[16, 28], [34, 46]], roadType: 'country' }, ERR.OCCUPIED);
  assert.ok(cross.preview.bad.includes(ti(sim, 20, 32)));

  // Named types: era, span and height limits.
  mustFail(sim, { type: 'road.build', path: [[10, 40], [40, 40]], roadType: 'country', bridge: 'steel' }, ERR.NOT_AVAILABLE);
  mustFail(sim, { type: 'road.build', path: [[10, 40], [40, 40]], roadType: 'country', bridge: 'paper' }, ERR.BAD_ARGS);
  const stone = must(sim, { type: 'road.build', path: [[10, 40], [40, 40]], roadType: 'country', bridge: 'stone' });
  assert.equal(stone.cost - sim.money.price(stone.earthwork * EARTHWORK_COST), 30 * price('country') + 12 * BRIDGE_TYPES[1].cost);
  assert.equal(net.counts.bridges, 2);

  // Removing any tile of a bridge removes the whole span; the bulldozer does it from below.
  const refund = must(sim, { type: 'bulldoze', tx: 25, ty: 40 });
  assert.equal(refund.cost, -12 * Math.round((price('country') + BRIDGE_TYPES[1].cost) * REFUND_FACTOR));
  assert.equal(net.counts.bridges, 1);
  assert.equal(api.nodeAt(NET.ROAD, 22, 40, LVL.BRIDGE), 0);
  assert.ok(roadNode(sim, 19, 40) && roadNode(sim, 31, 40), 'the approaches stay');
  checkNet(sim);

  // Too wide for 1850; fine once iron trusses exist.
  const wide = { height: 2, water: { x0: 14, y0: 0, x1: 44, y1: 63 } };
  const early = rig({ world: wide });
  const tooLong = mustFail(early, { type: 'road.build', path: [[8, 32], [50, 32]], roadType: 'country' }, ERR.TOO_LONG);
  assert.equal(tooLong.preview.bad.length, 31);
  const later = rig({ world: wide, year: 1875 });
  const iron = must(later, { type: 'road.build', path: [[8, 32], [50, 32]], roadType: 'country' });
  assert.equal(iron.bridges, 31);
  assert.equal(later.state.net.edges[later.api.network.edgeBetween(later.api.network.nodeAt(NET.ROAD, 20, 32, LVL.BRIDGE), later.api.network.nodeAt(NET.ROAD, 21, 32, LVL.BRIDGE))].bridge, 2);

  // A 30 m deep gorge is too high for anything built in 1850.
  const gorge = rig({ heights: (vx) => (vx >= 28 && vx <= 36 ? 2 : 34) });
  mustFail(gorge, { type: 'road.build', path: [[20, 30], [44, 30]], roadType: 'country' }, ERR.TOO_HIGH);
  mustFail(gorge, { type: 'road.build', path: [[20, 30], [44, 30]], roadType: 'country', bridge: 'timber' }, ERR.TOO_HIGH);
});

test('road.build: a road flies over a road in a valley, and track tunnels through a hill and under a road', () => {
  // Valley 12 m deep between x = 28 and x = 36.
  const sim = rig({ heights: (vx) => (vx >= 28 && vx <= 36 ? 8 : 20) });
  const api = sim.api.network, net = sim.state.net, w = sim.state.world;
  road(sim, [[32, 10], [32, 50]]);
  const over = road(sim, [[20, 30], [44, 30]]);
  assert.ok(over.bridges >= 8);
  const low = api.node(roadNode(sim, 32, 30));
  const deck = api.node(api.nodeAt(NET.ROAD, 32, 30, LVL.BRIDGE));
  assert.ok(low && deck && deck.y - low.y >= 4, 'the deck clears the road below');
  assert.equal(low.edges.length, 2, 'no junction');
  assert.equal(w.occ[ti(sim, 32, 30)], OCC.ROAD);
  assert.ok(w.tflags[ti(sim, 32, 30)] & TFLAG.BRIDGE_ABOVE);
  assert.deepEqual(api.nodesAt(32, 30), [low.id, deck.id]);
  assert.equal(api.findPath(MODE.ROAD, roadNode(sim, 20, 30), roadNode(sim, 32, 10)), null, 'the two roads do not meet');
  // Stations and depots do not fit under a bridge.
  mustFail(sim, { type: 'depot.build', mode: MODE.ROAD, tx: 30, ty: 30, rot: 0 }, ERR.OCCUPIED);
  // The bulldozer takes the road first, then the bridge above.
  must(sim, { type: 'bulldoze', tx: 32, ty: 30 });
  assert.equal(roadNode(sim, 32, 30), 0);
  assert.ok(api.nodeAt(NET.ROAD, 32, 30, LVL.BRIDGE));
  must(sim, { type: 'bulldoze', tx: 32, ty: 30 });
  assert.equal(api.nodeAt(NET.ROAD, 32, 30, LVL.BRIDGE), 0);
  assert.equal(net.counts.bridges, 0);
  checkNet(sim);

  // A ridge 22 m high between x = 20 and x = 30.
  const hill = rig({ world: { hill: { x0: 20, y0: 0, x1: 30, y1: 64, height: 30 } } });
  const hapi = hill.api.network, hnet = hill.state.net, hw = hill.state.world;
  const before = Float32Array.from(hw.heightV);
  const t = must(hill, { type: 'rail.build', path: [[10, 32], [40, 32]], railType: 'rail' });
  assert.equal(t.tunnels, 12);
  assert.equal(t.cost, 30 * RAIL_TYPES[0].cost + 13 * TUNNEL.costRail + hill.money.price(t.earthwork * EARTHWORK_COST));
  for (let x = 19; x <= 30; x++) {
    const n = hapi.node(hapi.nodeAt(NET.RAIL, x, 32, LVL.TUNNEL));
    assert.ok(n, 'tunnel node at ' + x);
    assert.equal(n.y, 8);
    assert.equal(hw.occ[ti(hill, x, 32)], OCC.NONE, 'the surface stays free');
    assert.ok(hw.tflags[ti(hill, x, 32)] & TFLAG.TUNNEL_BELOW);
  }
  assert.equal(hnet.counts.tunnels, 1);
  for (let x = 21; x <= 29; x++) assert.equal(tileHeight(hw, x, 32), 30, 'the hill is untouched');
  assert.equal(t.preview.segs[15], 3);
  assert.equal(hnet.maint[MODE.RAIL], 17 * 160 + 13 * (160 + TUNNEL.maint));
  void before;
  // A road over the top crosses the tunnel without meeting it.
  road(hill, [[25, 20], [25, 44]]);
  assert.equal(hw.occ[ti(hill, 25, 32)], OCC.ROAD);
  assert.equal(hapi.node(roadNode(hill, 25, 32)).crossing, 0);
  assert.ok(hapi.findPath(MODE.RAIL, railNode(hill, 10, 32), railNode(hill, 40, 32)));
  checkNet(hill);
  // Removing one tunnel edge removes the tunnel, portal to portal.
  const rm = must(hill, { type: 'net.remove', net: NET.RAIL, path: [[24, 32], [25, 32]] });
  assert.equal(rm.removed, 13);
  assert.equal(hnet.counts.tunnels, 0);
  assert.ok(railNode(hill, 18, 32) && railNode(hill, 31, 32));
  checkNet(hill);

  // Early tunnels are short.
  const wideHill = rig({ world: { hill: { x0: 15, y0: 0, x1: 45, y1: 64, height: 30 } } });
  mustFail(wideHill, { type: 'rail.build', path: [[5, 32], [55, 32]], railType: 'rail' }, ERR.TOO_LONG);
  const modern = rig({ year: 1950, world: { hill: { x0: 15, y0: 0, x1: 45, y1: 64, height: 30 } } });
  assert.equal(must(modern, { type: 'rail.build', path: [[5, 32], [55, 32]], railType: 'rail' }).tunnels, 32);
});

test('terrain changed by someone else puts the roads back on the ground', () => {
  const sim = rig();
  const st = sim.state, w = st.world, S = w.size + 1;
  road(sim, [[10, 10], [14, 10]]);
  const ver = st.ver.road;
  const vis = [], ys = [];
  for (let vy = 10; vy <= 11; vy++) for (let vx = 10; vx <= 15; vx++) { vis.push(vy * S + vx); ys.push(9); }
  sim.api.world.setVertexHeights(vis, ys, { force: true });
  assert.equal(sim.api.network.node(roadNode(sim, 12, 10)).y, 9);
  assert.equal(st.ver.road, ver + 1);
  checkNet(sim);
});

// ------------------------------------------------------------------------------------------ rail

test('rail.build: gentle curves only, switches form by themselves, curves and bridges limit the speed', () => {
  const sim = rig({ year: 1980 });
  const api = sim.api.network, net = sim.state.net;
  const r = rail(sim, [[10, 20], [30, 20]]);
  assert.equal(r.cost, 20 * RAIL_TYPES[0].cost);
  assert.equal(sim.state.world.occ[ti(sim, 12, 20)], OCC.RAIL);
  assert.equal(net.maint[MODE.RAIL], 20 * RAIL_TYPES[0].maint);
  assert.ok(Math.abs(railEdge(sim, 12, 20, 13, 20).speed - kmh(160)) < 1e-9);
  const sharp = mustFail(sim, { type: 'rail.build', path: [[10, 30], [20, 30], [20, 40]], railType: 'rail' }, ERR.INVALID);
  assert.deepEqual(sharp.preview.bad, [ti(sim, 20, 30)]);
  mustFail(sim, { type: 'rail.build', path: [[10, 30], [20, 30], [10, 40]], railType: 'rail' }, ERR.INVALID);

  // A branch leaving at 45 degrees makes a switch.
  rail(sim, [[20, 20], [26, 26], [34, 26]]);
  const sw = api.node(railNode(sim, 20, 20));
  assert.equal(sw.edges.length, 3);
  assert.ok(Math.abs(railEdge(sim, 20, 20, 21, 21).speed - kmh(80)) < 1e-9, 'the diverging leg is curve-limited');
  assert.ok(Math.abs(railEdge(sim, 19, 20, 20, 20).speed - kmh(160)) < 1e-9, 'the trailing leg can go straight on');
  assert.ok(Math.abs(railEdge(sim, 20, 20, 21, 20).speed - kmh(160)) < 1e-9);
  assert.ok(Math.abs(railEdge(sim, 25, 25, 26, 26).speed - kmh(80)) < 1e-9, 'the bend at 26,26');
  assert.ok(Math.abs(railEdge(sim, 22, 22, 23, 23).speed - kmh(160)) < 1e-9);
  assert.ok(api.findPath(MODE.RAIL, railNode(sim, 10, 20), railNode(sim, 34, 26)));
  assert.equal(api.findPath(MODE.RAIL, railNode(sim, 30, 20), railNode(sim, 34, 26)), null, 'no reversing over the switch');

  // High-speed track and catenary.
  const hs = must(sim, { type: 'rail.build', path: [[10, 40], [30, 40]], railType: 'rail_hs', elec: true });
  assert.equal(hs.cost, 20 * (RAIL_TYPES[1].cost + CATENARY_COST));
  const he = railEdge(sim, 15, 40, 16, 40);
  assert.deepEqual([he.type, he.elec], [RAIL_TYPE.HIGH_SPEED, true]);
  assert.ok(Math.abs(he.speed - kmh(330)) < 1e-9);
  // Upkeep is rounded per edge, so the totals stay whole numbers however edges come and go.
  assert.equal(net.maint[MODE.RAIL], 20 * 160 + 6 * Math.round(160 * SQRT2) + 8 * 160 + 20 * (RAIL_TYPES[1].maint + CATENARY_MAINT));
  checkNet(sim);

  const old = rig({ year: 1890 });
  mustFail(old, { type: 'rail.build', path: [[10, 40], [30, 40]], railType: 'rail', elec: true }, ERR.NOT_AVAILABLE);
  mustFail(old, { type: 'rail.build', path: [[10, 40], [30, 40]], railType: 'rail_hs' }, ERR.NOT_AVAILABLE);
});

test('level crossings: straight across only, flagged on both nodes, undone when either side goes', () => {
  const sim = rig();
  const api = sim.api.network, w = sim.state.world;
  rail(sim, [[20, 20], [40, 20]]);
  const r = road(sim, [[30, 15], [30, 25]]);
  assert.equal(r.tiles, 10);
  const rn = api.node(roadNode(sim, 30, 20)), tn = api.node(railNode(sim, 30, 20));
  assert.ok(rn && tn);
  assert.deepEqual([rn.crossing, tn.crossing], [tn.id, rn.id]);
  assert.equal(w.occ[ti(sim, 30, 20)], OCC.CROSSING);
  assert.equal(w.occId[ti(sim, 30, 20)], rn.id);
  assert.deepEqual(api.nodesAt(30, 20), [rn.id, tn.id]);
  checkNet(sim);

  // No road may end, turn or branch on the track; no track may end on a road.
  mustFail(sim, { type: 'road.build', path: [[25, 15], [25, 20]], roadType: 'country' }, ERR.OCCUPIED);
  mustFail(sim, { type: 'road.build', path: [[25, 15], [25, 20], [22, 23]], roadType: 'country' }, ERR.OCCUPIED);
  mustFail(sim, { type: 'road.build', path: [[30, 20], [35, 25]], roadType: 'country' }, ERR.OCCUPIED);
  mustFail(sim, { type: 'road.build', path: [[22, 20], [28, 20]], roadType: 'country' }, ERR.OCCUPIED);
  mustFail(sim, { type: 'rail.build', path: [[30, 10], [30, 15]], railType: 'rail' }, ERR.OCCUPIED);
  // Track across a road works the same way; a diagonal crossing is fine too.
  road(sim, [[10, 40], [50, 40]]);
  rail(sim, [[35, 35], [35, 45]]);
  rail(sim, [[40, 36], [48, 44]]);
  assert.equal(w.occ[ti(sim, 35, 40)], OCC.CROSSING);
  assert.equal(w.occ[ti(sim, 44, 40)], OCC.CROSSING);
  // No junction on a crossing, no second crossing on a switch.
  mustFail(sim, { type: 'road.build', path: [[35, 40], [38, 37]], roadType: 'country' }, ERR.OCCUPIED);
  rail(sim, [[25, 20], [28, 23], [34, 23]]);
  mustFail(sim, { type: 'road.build', path: [[25, 15], [25, 25]], roadType: 'country' }, ERR.OCCUPIED);
  // Signals keep off crossings, stops too.
  mustFail(sim, { type: 'signal.build', edge: railEdge(sim, 30, 20, 31, 20).id, ab: true, kind: SIGNAL.BLOCK }, ERR.INVALID);
  mustFail(sim, { type: 'station.build', kind: 'bus_stop', tx: 30, ty: 20 }, ERR.OCCUPIED);
  must(sim, { type: 'signal.build', edge: railEdge(sim, 22, 20, 23, 20).id, ab: true, kind: SIGNAL.BLOCK });
  mustFail(sim, { type: 'road.build', path: [[22, 15], [22, 25]], roadType: 'country' }, ERR.OCCUPIED);
  checkNet(sim);

  // Taking the road away leaves plain track, and the other way round.
  must(sim, { type: 'net.remove', net: NET.ROAD, path: [[30, 15], [30, 25]] });
  assert.equal(w.occ[ti(sim, 30, 20)], OCC.RAIL);
  assert.equal(api.node(tn.id).crossing, 0);
  assert.equal(w.occId[ti(sim, 30, 20)], tn.id);
  must(sim, { type: 'net.remove', net: NET.RAIL, path: [[35, 35], [35, 45]] });
  assert.equal(w.occ[ti(sim, 35, 40)], OCC.ROAD);
  assert.equal(api.node(roadNode(sim, 35, 40)).crossing, 0);
  // The bulldozer clears both.
  must(sim, { type: 'bulldoze', tx: 44, ty: 40 });
  assert.equal(w.occ[ti(sim, 44, 40)], OCC.NONE);
  checkNet(sim);
});

// ------------------------------------------------------------------------------------------ upgrade / remove

test('road.upgrade and rail.upgrade change type, direction, bus lane, tram and catenary in place', () => {
  const sim = rig({ year: 1990, sandbox: false });
  const st = sim.state, net = st.net, api = sim.api.network;
  st.company.money = 10000000;
  road(sim, [[10, 10], [20, 10]]);
  const ids = [];
  for (let x = 10; x < 20; x++) ids.push(roadEdge(sim, x, 10, x + 1, 10).id);
  mustFail(sim, { type: 'road.upgrade', path: [[10, 10], [20, 10]] }, ERR.NOTHING);
  mustFail(sim, { type: 'road.upgrade', path: [[10, 10], [20, 10]], roadType: 'country' }, ERR.NOTHING);
  mustFail(sim, { type: 'road.upgrade', path: [[10, 30], [20, 30]], roadType: 'street_m' }, ERR.NOTHING);
  mustFail(sim, { type: 'road.upgrade', path: [[10, 10], [20, 10]], roadType: 'nope' }, ERR.BAD_ARGS);

  let money = st.company.money;
  const up = must(sim, { type: 'road.upgrade', path: [[10, 10], [20, 10]], roadType: 'street_m' });
  assert.equal(up.changed, 10);
  assert.equal(up.cost, 10 * (price('street_m') - price('country')));
  assert.equal(st.company.money, money - up.cost);
  assert.deepEqual(ids, Array.from({ length: 10 }, (_, k) => roadEdge(sim, 10 + k, 10, 11 + k, 10).id), 'edge ids are stable');
  const e = net.edges[ids[3]];
  assert.deepEqual([e.type, e.lanes, e.year], [ROAD_TYPE.STREET_M, 2, 1990]);
  assert.ok(Math.abs(e.speed - kmh(50)) < 1e-9);
  assert.equal(net.maint[MODE.ROAD], 10 * ROAD_TYPES[ROAD_TYPE.STREET_M].maint);

  // Downgrading still costs a fifth of the new type.
  const down = must(sim, { type: 'road.upgrade', path: [[10, 10], [12, 10]], roadType: 'dirt', dryRun: true });
  assert.equal(down.cost, 2 * price('dirt') * 0.2);

  const extras = must(sim, { type: 'road.upgrade', path: [[10, 10], [20, 10]], busLane: true, tram: TRAM.ELECTRIC });
  assert.equal(extras.cost, 10 * (BUS_LANE_COST + TRAM_TRACK_COST + TRAM_WIRE_COST));
  assert.deepEqual([e.busLane, e.tram], [true, TRAM.ELECTRIC]);
  mustFail(sim, { type: 'road.upgrade', path: [[10, 10], [20, 10]], roadType: 'street_s' }, ERR.INVALID);
  mustFail(sim, { type: 'road.upgrade', path: [[10, 10], [20, 10]], roadType: 'highway' }, ERR.INVALID);

  // One-way against the stored direction flips the edges.
  const ow = must(sim, { type: 'road.upgrade', path: [[20, 10], [10, 10]], oneWay: true });
  assert.equal(ow.cost, 0);
  assert.deepEqual([e.oneWay, e.lanes, api.node(e.a).tx, api.node(e.b).tx, e.dir], [true, 4, 14, 13, 4]);
  assert.equal(api.findPath(MODE.ROAD, roadNode(sim, 10, 10), roadNode(sim, 20, 10)), null);
  assert.ok(api.findPath(MODE.ROAD, roadNode(sim, 20, 10), roadNode(sim, 10, 10)));
  must(sim, { type: 'road.upgrade', path: [[10, 10], [20, 10]], oneWay: true });
  assert.ok(api.findPath(MODE.ROAD, roadNode(sim, 10, 10), roadNode(sim, 20, 10)));
  must(sim, { type: 'road.upgrade', path: [[10, 10], [20, 10]], oneWay: false });
  assert.deepEqual([e.oneWay, e.lanes], [false, 2]);
  assert.ok(api.findPath(MODE.ROAD, roadNode(sim, 20, 10), roadNode(sim, 10, 10)));
  checkNet(sim);

  // Rail: catenary and high-speed track.
  rail(sim, [[10, 30], [20, 30]]);
  money = st.company.money;
  const el = must(sim, { type: 'rail.upgrade', path: [[10, 30], [15, 30]], elec: true });
  assert.equal(el.cost, 5 * CATENARY_COST);
  assert.equal(el.changed, 5);
  assert.equal(st.company.money, money - el.cost);
  assert.equal(railEdge(sim, 12, 30, 13, 30).elec, true);
  assert.equal(railEdge(sim, 17, 30, 18, 30).elec, false);
  assert.equal(net.maint[MODE.RAIL], 10 * 160 + 5 * CATENARY_MAINT);
  const hs = must(sim, { type: 'rail.upgrade', path: [[10, 30], [20, 30]], railType: 'rail_hs' });
  assert.equal(hs.cost, 10 * (RAIL_TYPES[1].cost - RAIL_TYPES[0].cost));
  assert.equal(railEdge(sim, 12, 30, 13, 30).elec, true, 'the wire stays');
  must(sim, { type: 'rail.upgrade', path: [[10, 30], [20, 30]], elec: false });
  assert.equal(net.maint[MODE.RAIL], 10 * RAIL_TYPES[1].maint);
  checkNet(sim);

  const old = rig({ year: 1870 });
  road(old, [[10, 10], [20, 10]]);
  rail(old, [[10, 30], [20, 30]]);
  mustFail(old, { type: 'road.upgrade', path: [[10, 10], [20, 10]], roadType: 'country_paved' }, ERR.NOT_AVAILABLE);
  mustFail(old, { type: 'road.upgrade', path: [[10, 10], [20, 10]], tram: TRAM.ELECTRIC }, ERR.NOT_AVAILABLE);
  mustFail(old, { type: 'rail.upgrade', path: [[10, 30], [20, 30]], elec: true }, ERR.NOT_AVAILABLE);
});

test('net.remove and the bulldozer refund half of today\'s price and refuse what is in use', () => {
  const sim = rig({ sandbox: false });
  const st = sim.state, net = st.net, api = sim.api.network;
  const busy = new Set();
  sim.api.vehicles = { isEdgeBusy: (id) => busy.has(id), isStationBusy: () => false, depotVehicleCount: () => 0 };
  road(sim, [[10, 10], [20, 10]]);
  road(sim, [[15, 5], [15, 15]]);
  const half = Math.round(price('country') * REFUND_FACTOR);
  mustFail(sim, { type: 'net.remove', net: NET.ROAD, path: [[10, 30], [20, 30]] }, ERR.NOTHING);
  mustFail(sim, { type: 'net.remove', net: 7, path: [[10, 10], [20, 10]] }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'net.remove', net: NET.RAIL, path: [[10, 10], [20, 10]] }, ERR.NOTHING);

  busy.add(roadEdge(sim, 12, 10, 13, 10).id);
  const h = stateHash(st);
  mustFail(sim, { type: 'net.remove', net: NET.ROAD, path: [[10, 10], [14, 10]] }, ERR.IN_USE);
  assert.equal(stateHash(st), h);
  const blocked = sim.exec({ type: 'bulldoze', tx: 12, ty: 10 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, ERR.IN_USE);
  busy.clear();

  let money = st.company.money;
  const rm = must(sim, { type: 'net.remove', net: NET.ROAD, path: [[10, 10], [14, 10]] });
  assert.equal(rm.removed, 4);
  assert.equal(rm.cost, -4 * half);
  assert.equal(st.company.money, money + 4 * half);
  assert.equal(roadNode(sim, 10, 10), 0, 'bare nodes disappear');
  assert.ok(roadNode(sim, 14, 10), 'a node that still has an edge stays');
  assert.equal(st.world.occ[ti(sim, 12, 10)], OCC.NONE);
  assert.equal(net.maint[MODE.ROAD], 16 * 70);

  // A one-tile path removes everything that meets on the tile.
  const one = must(sim, { type: 'net.remove', net: NET.ROAD, path: [[15, 10]] });
  assert.equal(one.removed, 4);
  assert.equal(roadNode(sim, 15, 10), 0);

  // Inflation moves the refund with the price.
  st.company.inflation = 2;
  const dear = must(sim, { type: 'net.remove', net: NET.ROAD, path: [[16, 10], [18, 10]] });
  assert.equal(dear.cost, -2 * Math.round(price('country') * 2 * REFUND_FACTOR));
  st.company.inflation = 1;

  // Rectangle bulldoze: the dry run counts every edge once and matches the real refund.
  const left = live(net.edges).length;
  const dry = must(sim, { type: 'bulldoze', tx: 0, ty: 0, tx2: 63, ty2: 63, dryRun: true });
  assert.equal(dry.cost, -left * half);
  money = st.company.money;
  const real = must(sim, { type: 'bulldoze', tx: 0, ty: 0, tx2: 63, ty2: 63 });
  assert.equal(real.cost, dry.cost);
  assert.equal(st.company.money, money - dry.cost);
  assertEmpty(sim);
  assert.equal(api.findPath(MODE.ROAD, 1, 2), null);
  mustFail(sim, { type: 'bulldoze', tx: 0, ty: 0, tx2: 63, ty2: 63 }, ERR.NOTHING);
});

// ------------------------------------------------------------------------------------------ signals

test('signals: build, replace, remove, pricing, placement rules and blocks', () => {
  const sim = rig({ sandbox: false });
  const st = sim.state, net = st.net, api = sim.api.network;
  rail(sim, [[10, 20], [40, 20]]);
  road(sim, [[10, 25], [20, 25]]);
  const e = railEdge(sim, 20, 20, 21, 20), f = railEdge(sim, 30, 20, 31, 20);
  assert.equal(api.blockOf(e.id), api.blockOf(f.id));
  assert.ok(api.blockOf(e.id) > 0);
  assert.equal(api.blockOf(roadEdge(sim, 10, 25, 11, 25).id), 0);
  assert.equal(api.blockOf(9999), 0);
  mustFail(sim, { type: 'signal.build', edge: 9999, ab: true, kind: SIGNAL.BLOCK }, ERR.NOT_FOUND);
  mustFail(sim, { type: 'signal.build', edge: roadEdge(sim, 10, 25, 11, 25).id, ab: true, kind: SIGNAL.BLOCK }, ERR.NOT_FOUND);
  mustFail(sim, { type: 'signal.build', edge: e.id, ab: true, kind: 9 }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'signal.remove', edge: e.id, ab: true }, ERR.NOTHING);

  const ver = st.ver.rail, money = st.company.money, maint = net.maint[MODE.RAIL];
  const s = must(sim, { type: 'signal.build', edge: e.id, ab: true, kind: SIGNAL.BLOCK });
  assert.equal(s.cost, SIGNAL_COST);
  assert.equal(s.edge, e.id);
  assert.equal(s.preview.boxes.length, 7);
  assert.deepEqual([e.sigAB, e.sigBA], [SIGNAL.BLOCK, SIGNAL.NONE]);
  assert.equal(st.company.money, money - SIGNAL_COST);
  assert.equal(st.ver.rail, ver + 1);
  assert.equal(net.counts.signals, 1);
  assert.ok(net.maint[MODE.RAIL] > maint);
  mustFail(sim, { type: 'signal.build', edge: e.id, ab: true, kind: SIGNAL.BLOCK }, ERR.NOTHING);
  // Replacing the kind is free.
  const rep = must(sim, { type: 'signal.build', edge: e.id, ab: true, kind: SIGNAL.ONEWAY });
  assert.equal(rep.cost, 0);
  assert.equal(e.sigAB, SIGNAL.ONEWAY);
  assert.equal(net.counts.signals, 1);
  // The opposite direction on the same edge: a block signal is fine, a second one-way would close the line.
  mustFail(sim, { type: 'signal.build', edge: e.id, ab: false, kind: SIGNAL.ONEWAY }, ERR.INVALID);
  must(sim, { type: 'signal.build', edge: e.id, ab: false, kind: SIGNAL.BLOCK });
  assert.equal(net.counts.signals, 2);

  // Blocks: the signalled edge splits the line in two.
  must(sim, { type: 'signal.build', edge: f.id, ab: true, kind: SIGNAL.BLOCK });
  const b1 = api.blockOf(railEdge(sim, 12, 20, 13, 20).id), b2 = api.blockOf(railEdge(sim, 25, 20, 26, 20).id), b3 = api.blockOf(railEdge(sim, 35, 20, 36, 20).id);
  assert.equal(new Set([b1, b2, b3]).size, 3);
  assert.equal(api.blockOf(e.id), b2, 'a signalled edge reports the block its a -> b signal guards');
  assert.equal(api.blockOf(f.id), b3);
  assert.equal(api.blockOfNode(railNode(sim, 20, 20)), b1);
  assert.equal(api.blockOfNode(railNode(sim, 21, 20)), b2);
  assert.equal(api.blockOfNode(roadNode(sim, 10, 25)), 0);

  // One-way signals forbid the other direction.
  assert.ok(api.findPath(MODE.RAIL, railNode(sim, 10, 20), railNode(sim, 40, 20)));
  assert.equal(api.findPath(MODE.RAIL, railNode(sim, 40, 20), railNode(sim, 10, 20)), null);
  const rm = must(sim, { type: 'signal.remove', edge: e.id, ab: true });
  assert.equal(rm.cost, -Math.round(SIGNAL_COST * REFUND_FACTOR));
  assert.ok(api.findPath(MODE.RAIL, railNode(sim, 40, 20), railNode(sim, 10, 20)), 'the cached answer was dropped');
  assert.equal(net.counts.signals, 2);

  // Removing signalled track refunds its signals and forgets them.
  const before = st.company.money;
  const cut = must(sim, { type: 'net.remove', net: NET.RAIL, path: [[30, 20], [31, 20]] });
  assert.equal(cut.cost, -Math.round((RAIL_TYPES[0].cost + SIGNAL_COST) * REFUND_FACTOR));
  assert.equal(st.company.money, before - cut.cost);
  assert.equal(net.counts.signals, 1);
  checkNet(sim);
  must(sim, { type: 'bulldoze', tx: 0, ty: 0, tx2: 63, ty2: 63 });
  assertEmpty(sim);
});

// ------------------------------------------------------------------------------------------ stations

test('bus and tram stops sit on a straight piece of road', () => {
  const sim = rig({ year: 1900, sandbox: false });
  const st = sim.state, net = st.net, api = sim.api.network;
  st.towns.push({ id: 1, name: 'Brindlemoor', tx: 12, ty: 10, pop: 500 });
  const added = [];
  sim.on('station:added', (e) => added.push(e.id));
  road(sim, [[5, 10], [20, 10]]);
  road(sim, [[12, 5], [12, 15]]);
  road(sim, [[20, 10], [25, 15]]);
  mustFail(sim, { type: 'station.build', kind: 'bus_stop', tx: 30, ty: 30 }, ERR.NEED_ROAD);
  mustFail(sim, { type: 'station.build', kind: 'bus_stop', tx: 12, ty: 10 }, ERR.INVALID);   // junction
  mustFail(sim, { type: 'station.build', kind: 'bus_stop', tx: 5, ty: 10 }, ERR.INVALID);    // dead end
  mustFail(sim, { type: 'station.build', kind: 'bus_stop', tx: 20, ty: 10 }, ERR.INVALID);   // bend
  mustFail(sim, { type: 'station.build', kind: 'monorail', tx: 8, ty: 10 }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'station.build', kind: 'bus_stop' }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'station.build', kind: 'tram_stop', tx: 8, ty: 10 }, ERR.NEED_RAIL);

  const money = st.company.money, ver = st.ver.stations;
  const r = must(sim, { type: 'station.build', kind: 'bus_stop', tx: 8, ty: 10 });
  const s = api.station(r.station), node = api.node(roadNode(sim, 8, 10));
  assert.equal(r.cost, STATION_TYPES.bus_stop.cost);
  assert.equal(st.company.money, money - r.cost);
  assert.equal(st.ver.stations, ver + 1);
  assert.deepEqual(added, [s.id]);
  assert.deepEqual(
    { name: s.name, kind: s.kind, mode: s.mode, cargo: s.cargo, tx: s.tx, ty: s.ty, w: s.w, h: s.h, tiles: s.tiles, radius: s.radius, capacity: s.capacity, size: s.size, lenTiles: s.lenTiles, terminus: s.terminus, runway: s.runway, town: s.town, year: s.year, owner: s.owner },
    { name: 'Brindlemoor Bus Stop', kind: 'bus_stop', mode: MODE.ROAD, cargo: STATION_CARGO.PAX, tx: 8, ty: 10, w: 1, h: 1, tiles: [ti(sim, 8, 10)], radius: 6, capacity: 80, size: 1, lenTiles: 0, terminus: false, runway: null, town: 1, year: 1900, owner: OWNER.PLAYER },
  );
  assert.deepEqual(s.terminals, [{ idx: 0, node: node.id, nodes: [], tile: -1, x: 8.5 * TILE, y: 8, z: 10.5 * TILE, heading: 0, lenM: TILE }]);
  assert.deepEqual([node.station, node.term], [s.id, 0]);
  assert.equal(st.world.occ[ti(sim, 8, 10)], OCC.ROAD, 'the tile stays a road tile');
  assert.equal(api.stationAt(8, 10), s.id);
  assert.equal(api.stationAt(9, 10), 0);
  assert.equal(net.maint[MODE.ROAD], 25 * 70 + 5 * Math.round(70 * SQRT2) + STATION_TYPES.bus_stop.maint);
  mustFail(sim, { type: 'station.build', kind: 'bus_stop', tx: 8, ty: 10 }, ERR.OCCUPIED);
  // A stop on a diagonal, and a second stop in town gets a number.
  const d = api.station(must(sim, { type: 'station.build', kind: 'bus_stop', tx: 22, ty: 12 }).station);
  assert.equal(d.name, 'Brindlemoor Bus Stop 2');
  assert.ok(Math.abs(d.terminals[0].heading - Math.PI / 4) < 1e-9);
  // No side road off a stop, and the road under it cannot be pulled out.
  mustFail(sim, { type: 'road.build', path: [[8, 10], [8, 14]], roadType: 'country' }, ERR.OCCUPIED);
  must(sim, { type: 'net.remove', net: NET.ROAD, path: [[7, 10], [8, 10]] });
  mustFail(sim, { type: 'net.remove', net: NET.ROAD, path: [[8, 10], [9, 10]] }, ERR.IN_USE);
  road(sim, [[6, 10], [8, 10]]);
  assert.equal(node.edges.length, 2, 'the missing side can be rebuilt');

  // Tram stop on tram track.
  must(sim, { type: 'road.upgrade', path: [[13, 10], [19, 10]], tram: TRAM.TRACK });
  const t = api.station(must(sim, { type: 'station.build', kind: 'tram_stop', tx: 16, ty: 10, name: '  Market Square  ' }).station);
  assert.deepEqual([t.mode, t.name, t.capacity], [MODE.TRAM, 'Market Square', 110]);
  assert.equal(net.maint[MODE.TRAM], 6 * 60 + STATION_TYPES.tram_stop.maint);
  mustFail(sim, { type: 'road.upgrade', path: [[15, 10], [17, 10]], tram: TRAM.NONE }, ERR.IN_USE);
  must(sim, { type: 'road.upgrade', path: [[18, 10], [19, 10]], tram: TRAM.NONE });
  assert.equal(net.maint[MODE.TRAM], 5 * 60 + STATION_TYPES.tram_stop.maint);
  checkNet(sim);

  // Rename and remove.
  mustFail(sim, { type: 'station.rename', station: 99, name: 'X' }, ERR.NOT_FOUND);
  mustFail(sim, { type: 'station.rename', station: s.id, name: '   ' }, ERR.BAD_ARGS);
  const v2 = st.ver.stations;
  const changed = [];
  sim.on('station:changed', (e) => changed.push(e.id));
  must(sim, { type: 'station.rename', station: s.id, name: 'Old Bridge' });
  assert.equal(s.name, 'Old Bridge');
  assert.equal(st.ver.stations, v2 + 1);
  assert.deepEqual(changed, [s.id]);

  // A stop used by a line stays.
  st.lines.push({ id: 1, stops: [{ station: s.id, terminal: -1, load: 0, unload: 0 }] });
  mustFail(sim, { type: 'station.remove', station: s.id }, ERR.IN_USE);
  assert.equal(sim.exec({ type: 'bulldoze', tx: 8, ty: 10 }).error, ERR.IN_USE);
  st.lines.length = 1;
  const removed = [];
  sim.on('station:removed', (e) => removed.push([e.id, e.station.name]));
  const before = st.company.money;
  const rm = must(sim, { type: 'station.remove', station: s.id });
  assert.equal(rm.cost, -STATION_TYPES.bus_stop.cost * REFUND_FACTOR);
  assert.equal(st.company.money, before - rm.cost);
  assert.deepEqual(removed, [[s.id, 'Old Bridge']]);
  assert.equal(api.station(s.id), null);
  assert.deepEqual([node.station, node.term], [0, -1]);
  assert.ok(roadNode(sim, 8, 10), 'the road stays');
  mustFail(sim, { type: 'station.remove', station: s.id }, ERR.NOT_FOUND);
  // Bulldozing a stop tile removes the stop, not the road.
  must(sim, { type: 'bulldoze', tx: 16, ty: 10 });
  assert.equal(api.station(t.id), null);
  assert.ok(roadNode(sim, 16, 10));
  checkNet(sim);
});

test('truck stations hang on the road in front and grow by bays', () => {
  const sim = rig({ sandbox: false });
  const st = sim.state, net = st.net, api = sim.api.network, w = st.world;
  road(sim, [[5, 10], [30, 10]]);
  const def = STATION_TYPES.truck_station;
  assert.deepEqual(api.footprint('truck_station', { bays: 3 }, 0), { w: 3, h: 2 });
  assert.deepEqual(api.footprint('truck_station', { bays: 3 }, 1), { w: 2, h: 3 });
  assert.deepEqual(api.footprint('truck_station', {}, 0), { w: 2, h: 2 });
  assert.deepEqual(api.footprint('truck_station', { bays: 99 }, 2), { w: 6, h: 2 });
  // Facing north (rot 3) below the road: footprint 2 x 3 at (12..13, 11..13).
  const none = mustFail(sim, { type: 'station.build', kind: 'truck_station', tx: 12, ty: 20, rot: 3, bays: 3 }, ERR.NEED_ROAD);
  assert.equal(none.preview.tiles.length, 6);
  mustFail(sim, { type: 'station.build', kind: 'truck_station', tx: 12, ty: 11, rot: 1, bays: 3 }, ERR.NEED_ROAD);
  mustFail(sim, { type: 'station.build', kind: 'truck_station', tx: 12, ty: 9, rot: 3, bays: 3 }, ERR.OCCUPIED);
  const money = st.company.money;
  const r = must(sim, { type: 'station.build', kind: 'truck_station', tx: 12, ty: 11, rot: 3, bays: 3 });
  const s = api.station(r.station);
  assert.equal(r.cost, def.cost + 3 * def.costPerBay);
  assert.equal(st.company.money, money - r.cost);
  assert.deepEqual([s.kind, s.mode, s.cargo, s.w, s.h, s.rot, s.size, s.radius, s.capacity], ['truck_station', MODE.ROAD, STATION_CARGO.CARGO, 2, 3, 3, 3, 7, 180]);
  assert.equal(s.tiles.length, 6);
  assert.equal(s.terminals.length, 3);
  const stop = roadNode(sim, 5, 10);
  for (const t of s.terminals) {
    const n = api.node(t.node);
    assert.deepEqual([n.station, n.term, n.edges.length], [s.id, t.idx, 1], 'bay ' + t.idx + ' is a dead end');
    assert.equal(api.stationAt(n.tx, n.ty), s.id);
    assert.equal(w.occ[ti(sim, n.tx, n.ty)], OCC.STATION);
    assert.ok(api.findPath(MODE.ROAD, stop, t.node), 'trucks reach bay ' + t.idx);
    assert.ok(api.findPath(MODE.ROAD, t.node, stop), 'and get out again');
    assert.deepEqual([t.x, t.z, t.lenM > 0], [(n.tx + 0.5) * TILE, (n.ty + 0.5) * TILE, true]);
  }
  const access = api.node(s.access);
  assert.deepEqual([access.tx, access.ty], [12, 11]);
  const linkEdge = net.edges[api.edgeBetween(s.access, roadNode(sim, 12, 10))];
  assert.equal(linkEdge.part, PART.LINK);
  assert.equal(net.maint[MODE.ROAD], 25 * 70 + s.maint, 'yard roads are covered by the station upkeep');
  // The road in front now has a junction: the yard cannot be bulldozed piecemeal, the road can.
  mustFail(sim, { type: 'net.remove', net: NET.ROAD, path: [[12, 11], [12, 13]] }, ERR.INVALID);
  mustFail(sim, { type: 'road.build', path: [[13, 13], [13, 16]], roadType: 'country' }, ERR.OCCUPIED);
  mustFail(sim, { type: 'station.build', kind: 'bus_stop', tx: 12, ty: 12 }, ERR.OCCUPIED);
  checkNet(sim);

  // Extend to five bays: grows away from the road.
  mustFail(sim, { type: 'station.extend', station: 99, bays: 5 }, ERR.NOT_FOUND);
  mustFail(sim, { type: 'station.extend', station: s.id, bays: 2 }, ERR.NOTHING);
  const dry = must(sim, { type: 'station.extend', station: s.id, bays: 5, dryRun: true });
  const ext = must(sim, { type: 'station.extend', station: s.id, bays: 5 });
  assert.equal(ext.cost, 2 * def.costPerBay);
  assert.equal(dry.cost, ext.cost);
  assert.deepEqual([s.tx, s.ty, s.w, s.h, s.size, s.terminals.length, s.capacity], [12, 11, 2, 5, 5, 5, 300]);
  for (const t of s.terminals) assert.ok(api.findPath(MODE.ROAD, stop, t.node), 'bay ' + t.idx);
  assert.equal(new Set(s.terminals.map((t) => t.node)).size, 5);
  checkNet(sim);

  // The link returns when the road in front is rebuilt.
  must(sim, { type: 'net.remove', net: NET.ROAD, path: [[11, 10], [13, 10]] });
  assert.equal(api.findPath(MODE.ROAD, stop, s.terminals[0].node), null);
  road(sim, [[11, 10], [13, 10]]);
  assert.ok(api.findPath(MODE.ROAD, stop, s.terminals[0].node));

  const before = st.company.money;
  const rm = must(sim, { type: 'bulldoze', tx: 13, ty: 14 });
  assert.equal(rm.cost, -Math.round((def.cost + 5 * def.costPerBay) * REFUND_FACTOR));
  assert.equal(st.company.money, before - rm.cost);
  assert.equal(api.station(s.id), null);
  assert.equal(api.node(roadNode(sim, 12, 10)).edges.length, 2);
  assert.equal(net.maint[MODE.ROAD], 25 * 70);
  checkNet(sim);
});

test('train stations: footprint, platforms, through and terminus ends, joining track, extension', () => {
  const sim = rig({ size: 96, sandbox: false, year: 1950 });
  const st = sim.state, net = st.net, api = sim.api.network, w = st.world;
  st.company.money = 50000000;
  const def = STATION_TYPES.train_station;
  assert.deepEqual(api.footprint('train_station', { platforms: 2, length: 10 }, 0), { w: 10, h: 3 });
  assert.deepEqual(api.footprint('train_station', { platforms: 2, length: 10 }, 1), { w: 3, h: 10 });
  assert.deepEqual(api.footprint('train_station', { platforms: 2, length: 10 }, 2), { w: 10, h: 3 });
  assert.deepEqual(api.footprint('train_station', { platforms: 20, length: 999 }, 0), { w: 30, h: 9 });
  assert.deepEqual(api.footprint('train_station', { length: 7 }, 0), { w: 5, h: 2 });

  const r = must(sim, { type: 'station.build', kind: 'train_station', tx: 20, ty: 20, rot: 0, platforms: 2, length: 10, cargo: STATION_CARGO.BOTH });
  const s = api.station(r.station);
  assert.equal(r.cost, def.cost + def.costPerTile * 20);
  assert.deepEqual([s.w, s.h, s.size, s.lenTiles, s.terminus, s.cargo, s.mode, s.radius, s.capacity], [10, 3, 2, 10, false, STATION_CARGO.BOTH, MODE.RAIL, 9, 160]);
  assert.equal(s.tiles.length, 30);
  assert.equal(s.terminals.length, 2);
  for (const t of s.terminals) {
    const row = 20 + t.idx;
    assert.deepEqual(t.nodes.map((id) => [api.node(id).tx, api.node(id).ty]), Array.from({ length: 10 }, (_, k) => [20 + k, row]), 'end A is the west end');
    assert.equal(t.node, t.nodes[9]);
    assert.deepEqual([t.lenM, t.heading, t.x, t.z, t.y], [160, 0, 25 * TILE, (row + 0.5) * TILE, 8]);
    for (const id of t.nodes) {
      const n = api.node(id);
      assert.deepEqual([n.station, n.term], [s.id, t.idx]);
      assert.equal(w.occ[ti(sim, n.tx, n.ty)], OCC.RAIL);
      assert.equal(api.stationAt(n.tx, n.ty), s.id);
    }
    assert.ok(api.findPath(MODE.RAIL, t.nodes[0], t.node));
    assert.ok(api.findPath(MODE.RAIL, t.node, t.nodes[0]));
  }
  for (let x = 20; x < 30; x++) {
    assert.equal(w.occ[ti(sim, x, 22)], OCC.STATION, 'the building row');
    assert.equal(w.occId[ti(sim, x, 22)], s.id);
  }
  assert.equal(net.maint[MODE.RAIL], s.maint);
  assert.ok(s.maint > def.maint);
  const pe = railEdge(sim, 22, 20, 23, 20);
  assert.equal(pe.part, PART.STATION);
  mustFail(sim, { type: 'signal.build', edge: pe.id, ab: true, kind: SIGNAL.BLOCK }, ERR.INVALID);
  mustFail(sim, { type: 'net.remove', net: NET.RAIL, path: [[22, 20], [24, 20]] }, ERR.INVALID);

  // Track from a platform end joins it; sideways it cannot leave.
  mustFail(sim, { type: 'rail.build', path: [[25, 20], [25, 15]], railType: 'rail' }, ERR.OCCUPIED);
  mustFail(sim, { type: 'rail.build', path: [[29, 20], [29, 15]], railType: 'rail' }, ERR.OCCUPIED);
  rail(sim, [[29, 20], [40, 20]]);
  rail(sim, [[20, 21], [12, 21]]);
  rail(sim, [[29, 21], [31, 21], [32, 20]]);
  assert.ok(api.findPath(MODE.RAIL, s.terminals[0].nodes[0], railNode(sim, 40, 20)));
  assert.ok(api.findPath(MODE.RAIL, railNode(sim, 12, 21), railNode(sim, 40, 20)), 'through platform 2 and over the switch');
  assert.equal(api.findPath(MODE.RAIL, railNode(sim, 12, 21), s.terminals[0].node), null, 'platform 1 is not reachable from the west');
  checkNet(sim);

  // A station set down at the end of existing track joins by itself (rot 2: platform 0 is the south row).
  rail(sim, [[50, 40], [60, 40]]);
  const west = api.station(must(sim, { type: 'station.build', kind: 'train_station', tx: 45, ty: 39, rot: 2, platforms: 1, length: 5 }).station);
  assert.deepEqual(west.terminals[0].nodes.map((id) => api.node(id).tx), [45, 46, 47, 48, 49]);
  assert.equal(api.node(west.terminals[0].nodes[0]).ty, 40);
  assert.equal(w.occ[ti(sim, 47, 39)], OCC.STATION);
  assert.ok(api.findPath(MODE.RAIL, west.terminals[0].nodes[0], railNode(sim, 60, 40)));
  // And track that later ends next to a platform joins too.
  rail(sim, [[40, 40], [44, 40]]);
  assert.ok(api.findPath(MODE.RAIL, railNode(sim, 40, 40), railNode(sim, 60, 40)));

  // Terminus: the buffer end takes no track (rot 1: tracks along z, buffer at the south end).
  const term = api.station(must(sim, { type: 'station.build', kind: 'train_station', tx: 60, ty: 60, rot: 1, platforms: 1, length: 5, terminus: true }).station);
  assert.deepEqual([term.w, term.h, term.terminus], [2, 5, true]);
  const tn = term.terminals[0];
  assert.deepEqual(tn.nodes.map((id) => api.node(id).ty), [60, 61, 62, 63, 64]);
  assert.ok(Math.abs(tn.heading - Math.PI / 2) < 1e-9);
  const px = api.node(tn.node).tx;
  mustFail(sim, { type: 'rail.build', path: [[px, 64], [px, 70]], railType: 'rail' }, ERR.OCCUPIED);
  rail(sim, [[px, 60], [px, 52]]);
  assert.ok(api.findPath(MODE.RAIL, railNode(sim, px, 52), tn.node));
  checkNet(sim);

  // Extension: one more platform and five more tiles. The east end leaves through a curve, so it
  // grows west, taking over the straight track in line with platform 2 (a signal on it blocks that).
  mustFail(sim, { type: 'station.extend', station: s.id, platforms: 1, length: 5 }, ERR.NOTHING);
  const money = st.company.money;
  const dry = must(sim, { type: 'station.extend', station: s.id, platforms: 3, dryRun: true });
  assert.equal(dry.cost, def.costPerTile * 10);
  must(sim, { type: 'signal.build', edge: railEdge(sim, 16, 21, 17, 21).id, ab: true, kind: SIGNAL.BLOCK });
  mustFail(sim, { type: 'station.extend', station: s.id, platforms: 3, length: 15 }, ERR.OCCUPIED);
  const sigRefund = -must(sim, { type: 'signal.remove', edge: railEdge(sim, 16, 21, 17, 21).id, ab: true }).cost;
  const westTrack = railNode(sim, 12, 21);
  const ext = must(sim, { type: 'station.extend', station: s.id, platforms: 3, length: 15, cargo: STATION_CARGO.PAX });
  assert.equal(ext.cost, def.costPerTile * (45 - 20));
  assert.equal(st.company.money, money - sim.money.price(SIGNAL_COST) + sigRefund - ext.cost);
  assert.deepEqual([s.tx, s.ty], [15, 20], 'it grew west');
  assert.equal(api.node(railNode(sim, 17, 21)).station, s.id, 'the track in line became platform track');
  assert.equal(railEdge(sim, 16, 21, 17, 21).part, PART.STATION);
  assert.equal(railNode(sim, 12, 21), westTrack);
  assert.ok(api.findPath(MODE.RAIL, westTrack, railNode(sim, 40, 20)), 'the west track runs on into the longer platform');
  must(sim, { type: 'net.remove', net: NET.RAIL, path: [[12, 21], [14, 21]] });
  assert.deepEqual([s.size, s.lenTiles, s.terminals.length, s.cargo, s.w, s.h, s.capacity], [3, 15, 3, STATION_CARGO.PAX, 15, 4, 360]);
  assert.equal(s.tiles.length, 60);
  for (const t of s.terminals) {
    assert.equal(t.nodes.length, 15);
    assert.equal(t.lenM, 240);
    for (const id of t.nodes) assert.deepEqual([api.node(id).station, api.node(id).term], [s.id, t.idx]);
    assert.ok(api.findPath(MODE.RAIL, t.nodes[0], t.node));
  }
  assert.ok(api.findPath(MODE.RAIL, s.terminals[0].nodes[0], railNode(sim, 40, 20)), 'the old connections survive');
  assert.equal(net.maint[MODE.RAIL] > 0, true);
  checkNet(sim);

  // Removal takes the platforms and whatever hung on them; the open track beyond stays.
  const rm = must(sim, { type: 'station.remove', station: s.id });
  assert.ok(rm.cost < 0);
  assert.equal(api.station(s.id), null);
  assert.equal(railNode(sim, s.tx + 3, s.ty), 0);
  assert.ok(railNode(sim, 40, 20));
  checkNet(sim);
  must(sim, { type: 'bulldoze', tx: 0, ty: 0, tx2: 95, ty2: 95 });
  assertEmpty(sim);
});

test('train stations: electrified track carries its wire into platforms and depot leads', () => {
  const sim = rig({ year: 1950 });
  const api = sim.api.network;
  const s = api.station(must(sim, { type: 'station.build', kind: 'train_station', tx: 20, ty: 20, platforms: 1, length: 5 }).station);
  assert.equal(railEdge(sim, 21, 20, 22, 20).elec, false);
  rail(sim, [[24, 20], [34, 20]], { elec: true });
  assert.equal(railEdge(sim, 21, 20, 22, 20).elec, true);
  must(sim, { type: 'depot.build', mode: MODE.RAIL, tx: 35, ty: 20, rot: 2 });
  const d = sim.state.net.depots[1];
  assert.ok(api.findPath(MODE.RAIL, d.node, s.terminals[0].nodes[0], { electric: true }), 'an electric train gets from the shed to the platform');
  const other = api.station(must(sim, { type: 'station.build', kind: 'train_station', tx: 20, ty: 30, platforms: 1, length: 5 }).station);
  rail(sim, [[24, 30], [34, 30]]);
  assert.equal(api.findPath(MODE.RAIL, railNode(sim, 34, 30), other.terminals[0].nodes[0], { electric: true }), null);
  must(sim, { type: 'rail.upgrade', path: [[24, 30], [34, 30]], elec: true });
  assert.ok(api.findPath(MODE.RAIL, railNode(sim, 34, 30), other.terminals[0].nodes[0], { electric: true }));
  checkNet(sim);
});

test('harbours need navigable water in front and berth one ship per dock', () => {
  const sim = rig({ world: { height: 2, water: { x0: 40, y0: 10, x1: 58, y1: 40 } }, sandbox: false });
  const st = sim.state, net = st.net, api = sim.api.network, w = st.world;
  st.company.money = 10000000;
  const def = STATION_TYPES.harbour;
  const fp = api.footprint('harbour', {}, 0);
  assert.equal(fp.w * fp.h, 6);
  const far = mustFail(sim, { type: 'station.build', kind: 'harbour', tx: 20, ty: 20, rot: 0 }, ERR.NEED_WATER);
  assert.ok(far.preview.bad.length > 0);
  mustFail(sim, { type: 'station.build', kind: 'harbour', tx: 40 - fp.w, ty: 20, rot: 2 }, ERR.NEED_WATER);   // facing inland
  mustFail(sim, { type: 'station.build', kind: 'harbour', tx: 45, ty: 20, rot: 0 }, ERR.WATER);
  const cmd = { type: 'station.build', kind: 'harbour', tx: 40 - fp.w, ty: 20, rot: 0, docks: 2, cargo: STATION_CARGO.BOTH };
  const dry = must(sim, { ...cmd, dryRun: true });
  const r = must(sim, cmd);
  assert.equal(r.cost, dry.cost);
  const s = api.station(r.station);
  assert.equal(r.cost - sim.money.price(0), def.cost + 2 * def.costPerDock + (r.cost - def.cost - 2 * def.costPerDock));
  assert.ok(r.cost >= def.cost + 2 * def.costPerDock);
  assert.deepEqual([s.kind, s.mode, s.cargo, s.size, s.capacity, s.radius, s.terminals.length], ['harbour', MODE.WATER, STATION_CARGO.BOTH, 2, 800, 9, 2]);
  assert.equal(new Set(s.terminals.map((t) => t.tile)).size, 2);
  for (const t of s.terminals) {
    assert.equal(w.nav[t.tile], 1, 'the berth is navigable after the quay was levelled');
    const bx = t.tile % 64, by = (t.tile / 64) | 0;
    assert.ok(bx >= 40 && bx <= 41 && by >= s.ty && by < s.ty + s.h, 'the berth lies in front of the quay');
    assert.deepEqual([t.node, t.nodes, t.x, t.z, t.y, t.lenM], [0, [], (bx + 0.5) * TILE, (by + 0.5) * TILE, 0, 90]);
  }
  for (const t of s.tiles) assert.equal(w.occ[t], OCC.STATION);
  assert.ok(s.y >= 1, 'the quay stands above the water');
  for (const t of s.tiles) assert.ok(Math.abs(tileHeight(w, t % 64, (t / 64) | 0) - s.y) < 1e-6, 'the footprint is level');
  assert.equal(net.maint[MODE.WATER], s.maint);
  assert.equal(api.stationAt(s.tx, s.ty), s.id);

  const ext = must(sim, { type: 'station.extend', station: s.id, docks: 3 });
  assert.equal(ext.cost, def.costPerDock);
  assert.equal(s.terminals.length, 3);
  assert.equal(new Set(s.terminals.map((t) => t.tile)).size, 3);
  mustFail(sim, { type: 'station.extend', station: s.id, docks: 3 }, ERR.NOTHING);

  // Two harbours on the same water are connected by sea.
  const other = api.station(must(sim, { type: 'station.build', kind: 'harbour', tx: 59, ty: 30, rot: 2 }).station);
  const path = api.findWaterPath(s.terminals[0].tile, other.terminals[0].tile);
  assert.ok(path && path.total > 15 * TILE);
  const rm = must(sim, { type: 'bulldoze', tx: s.tx, ty: s.ty });
  assert.equal(rm.cost, -Math.round((def.cost + 3 * def.costPerDock) * REFUND_FACTOR));
  must(sim, { type: 'station.remove', station: other.id });
  assertEmpty(sim);
});

test('airports: sizes by era, runway and gates, cargo terminal, hangars and flight routes', () => {
  const sim = rig({ size: 128, year: 1960, sandbox: false });
  const st = sim.state, net = st.net, api = sim.api.network;
  st.company.money = 100000000;
  assert.deepEqual(api.footprint('airport', { size: 0 }, 0), { w: 24, h: 6 });
  assert.deepEqual(api.footprint('airport', { size: 1 }, 1), { w: 8, h: 36 });
  assert.deepEqual(api.footprint('airport', { size: 2 }, 2), { w: 52, h: 12 });
  mustFail(sim, { type: 'station.build', kind: 'airport', tx: 10, ty: 10, size: 2 }, ERR.NOT_AVAILABLE);
  mustFail(sim, { type: 'station.build', kind: 'airport', tx: 110, ty: 10, size: 0 }, ERR.OUT_OF_BOUNDS);
  const a0 = AIRPORT_SIZES[0], a1 = AIRPORT_SIZES[1];
  const r = must(sim, { type: 'station.build', kind: 'airport', tx: 10, ty: 10, size: 0 });
  const s = api.station(r.station);
  assert.equal(r.cost, a0.cost);
  assert.deepEqual([s.kind, s.mode, s.cargo, s.size, s.w, s.h, s.radius, s.capacity, s.terminals.length], ['airport', MODE.AIR, STATION_CARGO.PAX, 0, 24, 6, a0.radius, a0.capacity, a0.gates]);
  assert.equal(s.name, 'Wayside Airfield');
  const rw = s.runway;
  assert.equal(rw.len, a0.runway * TILE);
  assert.ok(Math.abs(Math.hypot(rw.bx - rw.ax, rw.bz - rw.az) - rw.len) < 1e-6);
  assert.equal(rw.az, rw.bz, 'rot 0: the runway runs along x');
  assert.ok(rw.ax < rw.bx);
  assert.ok(rw.ax >= s.tx * TILE && rw.bx <= (s.tx + s.w) * TILE && rw.az > s.ty * TILE && rw.az < (s.ty + s.h) * TILE);
  assert.equal(rw.y, 8);
  for (const t of s.terminals) {
    assert.ok(t.x > s.tx * TILE && t.x < (s.tx + s.w) * TILE && t.z > s.ty * TILE && t.z < (s.ty + s.h) * TILE, 'gate inside the airport');
    assert.ok(Math.abs(t.z - rw.az) >= TILE, 'gates stand clear of the runway');
    assert.deepEqual([t.node, t.tile, t.y], [0, -1, 8]);
    assert.ok(t.lenM >= 30);
  }
  assert.equal(new Set(s.terminals.map((t) => t.x + ':' + t.z)).size, a0.gates);
  assert.equal(net.maint[MODE.AIR], a0.maint);
  assert.equal(s.tiles.length, 24 * 6);
  assert.equal(api.stationAt(20, 12), s.id);

  // A small airport with a cargo terminal, turned a quarter (runway along z).
  const big = must(sim, { type: 'station.build', kind: 'airport', tx: 80, ty: 60, rot: 1, size: 1, cargo: STATION_CARGO.BOTH });
  const b = api.station(big.station);
  assert.equal(big.cost, Math.round(a1.cost * (1 + AIRPORT_CARGO_TERMINAL_COST)));
  assert.deepEqual([b.w, b.h, b.cargo, b.terminals.length, b.name], [8, 36, STATION_CARGO.BOTH, a1.gates, 'Wayside Airport']);
  assert.equal(b.runway.ax, b.runway.bx);
  assert.ok(b.runway.az < b.runway.bz);
  // Adding the cargo terminal later costs the same quarter.
  const up = must(sim, { type: 'station.extend', station: s.id, cargo: STATION_CARGO.BOTH });
  assert.equal(up.cost, Math.round(a0.cost * AIRPORT_CARGO_TERMINAL_COST));
  assert.equal(s.cargo, STATION_CARGO.BOTH);
  mustFail(sim, { type: 'station.extend', station: s.id, cargo: STATION_CARGO.PAX }, ERR.NOTHING);

  // Hangars.
  mustFail(sim, { type: 'depot.build', mode: MODE.AIR, tx: 50, ty: 100, rot: 0 }, ERR.NEED_AIRPORT);
  const hg = must(sim, { type: 'depot.build', mode: MODE.AIR, tx: 20, ty: 17, rot: 3 });
  const h = net.depots[hg.depot];
  assert.deepEqual([h.mode, h.station, h.node, h.tile, h.w, h.h, h.name], [MODE.AIR, s.id, 0, -1, 2, 2, 'Wayside Hangar']);
  assert.equal(hg.cost, DEPOT_TYPES[MODE.AIR].cost);
  assert.equal(api.depotAt(21, 18), h.id);
  assert.equal(net.maint[MODE.AIR], s.maint + b.maint + DEPOT_TYPES[MODE.AIR].maint);

  // Flight route: take-off along the runway, a climb, a straight cruise, an approach in line with the far runway.
  const route = api.airRoute(s.id, b.id);
  assert.ok(route);
  assert.equal(api.airRoute(s.id, b.id), route, 'cached');
  assert.equal(api.airRoute(s.id, s.id), null);
  assert.equal(api.airRoute(s.id, 99), null);
  const p = route.points;
  assert.deepEqual([p[0], p[1], p[2], p[3], p[5]], [rw.ax, rw.y, rw.az, rw.bx, rw.bz].map(Math.fround));
  assert.deepEqual([p[12], p[14], p[15], p[17]], [b.runway.ax, b.runway.az, b.runway.bx, b.runway.bz].map(Math.fround));
  assert.ok(p[7] > rw.y + 100 && p[7] === p[10], 'cruise is level and well above the ground');
  assert.ok(p[6] > rw.bx && p[8] === p[5], 'the climb continues the runway heading');
  assert.ok(p[11] < b.runway.az && p[9] === p[12], 'the approach is in line with the landing runway');
  assert.ok(route.total > route.dist);
  for (let i = 1; i < 6; i++) assert.ok(route.cum[i] > route.cum[i - 1]);
  const back = api.airRoute(b.id, s.id);
  assert.notEqual(back, route);
  must(sim, { type: 'depot.remove', depot: h.id });
  must(sim, { type: 'station.remove', station: s.id });
  assert.equal(api.airRoute(s.id, b.id), null, 'routes are dropped with their airports');
  must(sim, { type: 'bulldoze', tx: 82, ty: 70 });
  assertEmpty(sim);

  const early = rig({ year: 1910 });
  mustFail(early, { type: 'station.build', kind: 'airport', tx: 10, ty: 10, size: 0 }, ERR.NOT_AVAILABLE);
  mustFail(early, { type: 'depot.build', mode: MODE.AIR, tx: 10, ty: 10 }, ERR.NOT_AVAILABLE);
});

test('stations level their site, pay for the earthworks, and refuse sites pinned at different heights', () => {
  const sim = rig({ sandbox: false, heights: (vx, vy) => 8 + ((vx * 7 + vy * 13) % 5) * 0.5 });
  const st = sim.state, w = st.world, api = sim.api.network;
  st.company.money = 10000000;
  const r = must(sim, { type: 'station.build', kind: 'train_station', tx: 20, ty: 20, platforms: 2, length: 5 });
  const s = api.station(r.station), def = STATION_TYPES.train_station;
  assert.ok(r.cost > def.cost + def.costPerTile * 10, 'earthworks are charged on top');
  for (const t of s.tiles) {
    const tx = t % 64, ty = (t / 64) | 0;
    assert.ok(Math.abs(tileHeight(w, tx, ty) - s.y) < 1e-6);
  }
  for (const t of s.terminals) for (const id of t.nodes) assert.equal(api.node(id).y, s.y);
  assert.equal(s.y % 0.25, 0);
  checkNet(sim);
  // A depot squeezed between two stations standing at different heights.
  const flat = rig({ heights: (vx) => (vx < 30 ? 8 : 12) });
  must(flat, { type: 'station.build', kind: 'train_station', tx: 20, ty: 20, platforms: 1, length: 5 });
  must(flat, { type: 'station.build', kind: 'train_station', tx: 34, ty: 20, platforms: 1, length: 5 });
  must(flat, { type: 'depot.build', mode: MODE.ROAD, tx: 25, ty: 20 });
  must(flat, { type: 'depot.build', mode: MODE.ROAD, tx: 33, ty: 20 });
  const f = flat.exec({ type: 'station.build', kind: 'truck_station', tx: 26, ty: 20, rot: 0, bays: 6 });
  assert.equal(f.ok, false);
});

// ------------------------------------------------------------------------------------------ depots

test('depots: one per mode, joined to the road or track in front, now or later', () => {
  const sim = rig({ year: 1900, sandbox: false, world: { height: 2, water: { x0: 40, y0: 10, x1: 60, y1: 40 } } });
  const st = sim.state, net = st.net, api = sim.api.network, w = st.world;
  st.company.money = 10000000;
  const added = [], removed = [];
  sim.on('depot:added', (e) => added.push(e.id));
  sim.on('depot:removed', (e) => removed.push(e.id));
  for (const d of DEPOT_TYPES) {
    const f = api.footprint(d.key, null, 0);
    assert.equal(f.w * f.h, d.w * d.h, d.key);
  }
  assert.deepEqual(api.footprint('rail_depot', null, 1), { w: 1, h: 2 });
  mustFail(sim, { type: 'depot.build', mode: 9, tx: 10, ty: 10 }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'depot.build', mode: MODE.ROAD }, ERR.BAD_ARGS);
  mustFail(sim, { type: 'depot.build', mode: MODE.ROAD, tx: 0, ty: 10 }, ERR.OUT_OF_BOUNDS);
  mustFail(sim, { type: 'depot.build', mode: MODE.ROAD, tx: 45, ty: 20 }, ERR.WATER);

  // Road depot beside an existing road: joined at once.
  road(sim, [[5, 10], [30, 10]]);
  const ver = st.ver.depots, money = st.company.money;
  const r = must(sim, { type: 'depot.build', mode: MODE.ROAD, tx: 10, ty: 11, rot: 3 });
  const d = api.depot(r.depot);
  assert.equal(r.cost, DEPOT_TYPES[0].cost);
  assert.equal(st.company.money, money - r.cost);
  assert.equal(st.ver.depots, ver + 1);
  assert.deepEqual(added, [d.id]);
  assert.deepEqual([d.mode, d.tx, d.ty, d.w, d.h, d.rot, d.tiles, d.tile, d.station, d.x, d.z, d.y, d.year, d.name],
    [MODE.ROAD, 10, 11, 1, 1, 3, [ti(sim, 10, 11)], -1, 0, 10.5 * TILE, 11.5 * TILE, 2, 1900, 'Wayside Road Depot']);
  assert.ok(Math.abs(d.heading - 1.5 * Math.PI) < 1e-9);
  const dn = api.node(d.node);
  assert.deepEqual([dn.depot, dn.tx, dn.ty, dn.edges.length], [d.id, 10, 11, 1]);
  assert.equal(w.occ[ti(sim, 10, 11)], OCC.DEPOT);
  assert.equal(api.depotAt(10, 11), d.id);
  assert.equal(api.depotAt(10, 10), 0);
  assert.ok(api.findPath(MODE.ROAD, d.node, roadNode(sim, 30, 10)));
  assert.ok(api.findPath(MODE.ROAD, roadNode(sim, 30, 10), d.node));
  assert.equal(net.maint[MODE.ROAD], 25 * 70 + DEPOT_TYPES[0].maint);
  mustFail(sim, { type: 'depot.build', mode: MODE.ROAD, tx: 10, ty: 11, rot: 3 }, ERR.OCCUPIED);
  // Only one way out.
  mustFail(sim, { type: 'road.build', path: [[10, 11], [10, 14]], roadType: 'country' }, ERR.OCCUPIED);

  // Tram depot in the open: joined when a road arrives in front, or is dragged out of it.
  const t1 = api.depot(must(sim, { type: 'depot.build', mode: MODE.TRAM, tx: 20, ty: 14, rot: 3 }).depot);
  assert.equal(api.node(t1.node).edges.length, 0);
  road(sim, [[16, 13], [24, 13]], { tram: TRAM.TRACK });
  assert.equal(api.node(t1.node).edges.length, 1);
  const lead = net.edges[api.node(t1.node).edges[0]];
  assert.deepEqual([lead.part, lead.tram], [PART.LINK, TRAM.TRACK], 'the lead takes the tram track of the street');
  assert.ok(api.findPath(MODE.TRAM, t1.node, roadNode(sim, 24, 13)));
  const t2 = api.depot(must(sim, { type: 'depot.build', mode: MODE.ROAD, tx: 20, ty: 20, rot: 0 }).depot);
  road(sim, [[20, 20], [26, 20]]);
  assert.ok(api.findPath(MODE.ROAD, t2.node, roadNode(sim, 26, 20)));
  assert.equal(t2.name, 'Wayside Road Depot 2');

  // Engine shed: two tiles, node on the front tile, joined to aligned track.
  rail(sim, [[10, 30], [20, 30]]);
  const rd = api.depot(must(sim, { type: 'depot.build', mode: MODE.RAIL, tx: 21, ty: 30, rot: 2 }).depot);
  assert.deepEqual([rd.w, rd.h, api.node(rd.node).tx, api.node(rd.node).net], [2, 1, 21, NET.RAIL]);
  assert.equal(w.occ[ti(sim, 22, 30)], OCC.DEPOT);
  assert.ok(api.findPath(MODE.RAIL, rd.node, railNode(sim, 10, 30)));
  // A shed facing the side of a line does not join it.
  const side = api.depot(must(sim, { type: 'depot.build', mode: MODE.RAIL, tx: 15, ty: 31, rot: 3 }).depot);
  assert.equal(api.node(side.node).edges.length, 0);
  assert.deepEqual([side.w, side.h, api.node(side.node).ty], [1, 2, 31]);
  must(sim, { type: 'depot.remove', depot: side.id });

  // Shipyard on the shore.
  mustFail(sim, { type: 'depot.build', mode: MODE.WATER, tx: 20, ty: 40, rot: 0 }, ERR.NEED_WATER);
  const sy = api.depot(must(sim, { type: 'depot.build', mode: MODE.WATER, tx: 38, ty: 30, rot: 0 }).depot);
  assert.deepEqual([sy.w, sy.h, sy.node, sy.name], [2, 2, 0, 'Wayside Shipyard']);
  assert.equal(w.nav[sy.tile], 1);
  assert.deepEqual([sy.x, sy.z, sy.y], [(sy.tile % 64 + 0.5) * TILE, (((sy.tile / 64) | 0) + 0.5) * TILE, 0]);
  assert.equal(net.maint[MODE.WATER], DEPOT_TYPES[MODE.WATER].maint);
  checkNet(sim);

  // A depot with vehicles at home stays.
  sim.api.vehicles = { isEdgeBusy: () => false, isStationBusy: () => false, depotVehicleCount: (id) => (id === d.id ? 2 : 0) };
  mustFail(sim, { type: 'depot.remove', depot: d.id }, ERR.IN_USE);
  assert.equal(sim.exec({ type: 'bulldoze', tx: 10, ty: 11 }).error, ERR.IN_USE);
  sim.api.vehicles = null;
  st.vehicles.push({ id: 1, depot: d.id });
  mustFail(sim, { type: 'depot.remove', depot: d.id }, ERR.IN_USE);
  st.vehicles.length = 1;
  const before = st.company.money;
  const rm = must(sim, { type: 'depot.remove', depot: d.id });
  assert.equal(rm.cost, -DEPOT_TYPES[0].cost * REFUND_FACTOR);
  assert.equal(st.company.money, before - rm.cost);
  assert.deepEqual(removed, [side.id, d.id]);
  assert.equal(api.depot(d.id), null);
  assert.equal(api.node(roadNode(sim, 10, 10)).edges.length, 2, 'the lead is gone');
  assert.equal(w.occ[ti(sim, 10, 11)], OCC.NONE);
  mustFail(sim, { type: 'depot.remove', depot: d.id }, ERR.NOT_FOUND);
  must(sim, { type: 'bulldoze', tx: 0, ty: 0, tx2: 63, ty2: 63 });
  assertEmpty(sim);
});

// ------------------------------------------------------------------------------------------ catchment

test('catchment: covering stations, tile lists, the coverage grid and transfer neighbours', () => {
  const sim = rig();
  const api = sim.api.network;
  road(sim, [[5, 10], [40, 10]]);
  const a = must(sim, { type: 'station.build', kind: 'bus_stop', tx: 10, ty: 10 }).station;
  assert.deepEqual(Array.from(api.stationsCovering(10, 10)), [a]);
  assert.deepEqual(Array.from(api.stationsCovering(16, 16)), [a]);
  assert.deepEqual(Array.from(api.stationsCovering(4, 4)), [a]);
  assert.deepEqual(Array.from(api.stationsCovering(17, 10)), []);
  assert.deepEqual(Array.from(api.stationsCovering(10, 17)), []);
  assert.deepEqual(Array.from(api.stationsCovering(-1, 10)), []);
  const tiles = api.catchmentTiles(a);
  assert.ok(tiles instanceof Int32Array);
  assert.equal(tiles.length, 13 * 13);
  assert.equal(api.catchmentTiles(a), tiles, 'cached');
  assert.ok(tiles.includes(ti(sim, 4, 4)) && tiles.includes(ti(sim, 16, 16)) && !tiles.includes(ti(sim, 17, 16)));
  assert.equal(api.catchmentTiles(99).length, 0);
  const grid = api.catchmentGrid();
  assert.equal(grid[ti(sim, 10, 10)], 1);
  assert.equal(grid[ti(sim, 17, 10)], 0);
  assert.equal(grid.reduce((s, v) => s + v, 0), 169);
  assert.deepEqual(api.transferNeighbors(a), []);

  // A train station nearby: bigger radius, measured from its whole footprint.
  const b = must(sim, { type: 'station.build', kind: 'train_station', tx: 18, ty: 12, platforms: 1, length: 5 }).station;
  const sb = api.station(b);
  assert.deepEqual(Array.from(api.stationsCovering(14, 12)), [a, b]);
  assert.deepEqual(Array.from(api.stationsCovering(31, 22)), [b]);
  assert.deepEqual(Array.from(api.stationsCovering(32, 22)), []);
  assert.equal(api.catchmentTiles(b).length, (5 + 18) * (2 + 18));
  assert.equal(api.catchmentGrid()[ti(sim, 14, 12)], 2);
  assert.notEqual(api.catchmentTiles(a), tiles, 'rebuilt after the station list changed');
  const na = api.transferNeighbors(a), nb = api.transferNeighbors(b);
  assert.deepEqual(na.map((n) => n.station), [b]);
  assert.deepEqual(nb.map((n) => n.station), [a]);
  const sa = api.station(a);
  assert.ok(Math.abs(na[0].dist - Math.hypot(sb.x - sa.x, sb.z - sa.z)) < 1e-9);
  assert.equal(api.transferNeighbors(a), na, 'cached');
  // Exactly at the transfer limit, and one tile beyond.
  const c = must(sim, { type: 'station.build', kind: 'bus_stop', tx: 10 + TRANSFER_DIST_TILES + 20, ty: 10 }).station;
  assert.deepEqual(api.transferNeighbors(c).map((n) => n.station), []);
  const dd = must(sim, { type: 'station.build', kind: 'bus_stop', tx: 22 + TRANSFER_DIST_TILES, ty: 10 }).station;
  assert.deepEqual(api.transferNeighbors(dd).map((n) => n.station), [b, c]);
  assert.deepEqual(api.transferNeighbors(b).map((n) => n.station), [a, dd]);
  // Map border clipping.
  road(sim, [[2, 40], [2, 50]]);
  const e = must(sim, { type: 'station.build', kind: 'bus_stop', tx: 2, ty: 45 }).station;
  assert.equal(api.catchmentTiles(e).length, 9 * 13);
  must(sim, { type: 'station.remove', station: a });
  assert.deepEqual(Array.from(api.stationsCovering(10, 10)), [b], 'the train station still covers it');
  assert.deepEqual(Array.from(api.stationsCovering(4, 4)), []);
  assert.equal(api.catchmentGrid()[ti(sim, 4, 4)], 0);
  assert.equal(api.catchmentGrid()[ti(sim, 10, 10)], 1);
  assert.equal(api.catchmentTiles(a).length, 0);
});

// ------------------------------------------------------------------------------------------ pathfinding

test('findPath (road): fastest route, shared cached results, invalidation, buses and trams', () => {
  const sim = rig({ year: 1990 });
  const api = sim.api.network, st = sim.state;
  // Two ways from A (10,10) to B (30,10): straight on a dirt track, or a detour on a fast road.
  must(sim, { type: 'road.build', path: [[10, 10], [30, 10]], roadType: 'dirt' });
  must(sim, { type: 'road.build', path: [[10, 10], [10, 14], [30, 14], [30, 10]], roadType: 'country_paved' });
  const a = roadNode(sim, 10, 10), b = roadNode(sim, 30, 10);
  const p = api.findPath(MODE.ROAD, a, b);
  assert.ok(p.nodes instanceof Int32Array && p.edges instanceof Int32Array && p.cum instanceof Float32Array);
  assert.equal(p.nodes.length, p.edges.length + 1);
  assert.deepEqual([p.nodes[0], p.nodes[p.nodes.length - 1]], [a, b]);
  assert.equal(p.total, 28 * TILE, 'the detour on the fast road wins');
  assert.equal(p.cum[0], 0);
  assert.equal(p.cum[p.cum.length - 1], p.total);
  assert.ok(Math.abs(p.time - 28 * TILE / kmh(90)) < 1e-6);
  assert.equal(p.ver, st.ver.road);
  for (let i = 0; i < p.edges.length; i++) {
    const e = api.edge(p.edges[i]);
    assert.ok((e.a === p.nodes[i] && e.b === p.nodes[i + 1]) || (e.b === p.nodes[i] && e.a === p.nodes[i + 1]));
    assert.ok(Math.abs(p.cum[i + 1] - p.cum[i] - e.len) < 1e-3);
  }
  assert.ok(Object.isFrozen(p));
  const s0 = api.pathStats();
  assert.equal(api.findPath(MODE.ROAD, a, b), p, 'the same object comes back from the cache');
  assert.equal(api.pathStats().hits, s0.hits + 1);
  assert.equal(api.pathStats().misses, s0.misses);
  // Zero-length and impossible queries.
  const self = api.findPath(MODE.ROAD, a, a);
  assert.deepEqual([Array.from(self.nodes), self.edges.length, self.total, self.time], [[a], 0, 0, 0]);
  must(sim, { type: 'road.build', path: [[40, 40], [45, 40]], roadType: 'dirt' });
  assert.equal(api.findPath(MODE.ROAD, a, roadNode(sim, 45, 40)), null);
  assert.equal(api.findPath(MODE.ROAD, a, 9999), null);
  assert.equal(api.findPath(MODE.ROAD, 0, b), null);
  assert.equal(api.findPath(MODE.WATER, a, b), null);
  assert.equal(api.findPath(MODE.RAIL, a, b), null, 'road nodes are not rail nodes');

  // A change to the network drops the cache: after the fast road is cut the dirt track is the way.
  must(sim, { type: 'net.remove', net: NET.ROAD, path: [[20, 14], [21, 14]] });
  const q = api.findPath(MODE.ROAD, a, b);
  assert.notEqual(q, p);
  assert.equal(q.total, 20 * TILE);
  assert.equal(q.ver, st.ver.road);
  assert.deepEqual(tilesOf(sim, q).map((t) => t[1]), new Array(21).fill(10));
  // ... and joining the far network makes the unreachable reachable.
  must(sim, { type: 'road.build', path: [[30, 10], [40, 20], [40, 40]], roadType: 'dirt' });
  assert.ok(api.findPath(MODE.ROAD, a, roadNode(sim, 45, 40)));

  // Buses prefer bus lanes when the times are close.
  const bus = rig({ year: 1990 });
  must(bus, { type: 'road.build', path: [[10, 10], [30, 10]], roadType: 'street_m' });
  must(bus, { type: 'road.build', path: [[10, 10], [10, 11], [30, 11], [30, 10]], roadType: 'street_m', busLane: true });
  const ba = roadNode(bus, 10, 10), bb = roadNode(bus, 30, 10);
  assert.equal(bus.api.network.findPath(MODE.ROAD, ba, bb).total, 20 * TILE);
  const bp = bus.api.network.findPath(MODE.ROAD, ba, bb, { bus: true });
  assert.equal(bp.total, 22 * TILE);
  assert.notEqual(bus.api.network.findPath(MODE.ROAD, ba, bb), bp, 'flags are part of the cache key');

  // Trams need tracks, electric trams need wire.
  const tram = rig({ year: 1990 });
  must(tram, { type: 'road.build', path: [[10, 10], [30, 10]], roadType: 'street_s' });
  must(tram, { type: 'road.build', path: [[10, 10], [10, 13], [30, 13], [30, 10]], roadType: 'street_s', tram: TRAM.TRACK });
  must(tram, { type: 'road.build', path: [[10, 10], [10, 7], [30, 7], [30, 10]], roadType: 'street_s', tram: TRAM.ELECTRIC });
  const ta = roadNode(tram, 10, 10), tb = roadNode(tram, 30, 10), tapi = tram.api.network;
  assert.equal(tapi.findPath(MODE.ROAD, ta, tb).total, 20 * TILE);
  assert.equal(tapi.findPath(MODE.TRAM, ta, tb).total, 26 * TILE);
  const te = tapi.findPath(MODE.TRAM, ta, tb, { electric: true });
  assert.ok(tilesOf(tram, te).some((t) => t[1] === 7) && !tilesOf(tram, te).some((t) => t[1] === 13));
  must(tram, { type: 'net.remove', net: NET.ROAD, path: [[20, 7], [21, 7]] });
  assert.equal(tapi.findPath(MODE.TRAM, ta, tb, { electric: true }), null);
  assert.ok(tapi.findPath(MODE.TRAM, ta, tb));
  assert.equal(tapi.findPath(MODE.TRAM, ta, roadNode(tram, 20, 10)), null, 'no tracks on the plain street');
});

test('findPath (rail): turn limit, facing direction, one-way signals, electric and high-speed sets', () => {
  const sim = rig({ year: 1990 });
  const api = sim.api.network;
  // A loop line: main (10..40, 20) with a passing loop over row 22 between x = 16 and x = 30.
  rail(sim, [[10, 20], [40, 20]]);
  rail(sim, [[16, 20], [18, 22], [28, 22], [30, 20]]);
  const w = railNode(sim, 10, 20), e = railNode(sim, 40, 20), mid = railNode(sim, 23, 22);
  const direct = api.findPath(MODE.RAIL, w, e);
  assert.equal(direct.total, 30 * TILE);
  assert.ok(api.findPath(MODE.RAIL, w, mid));
  assert.ok(api.findPath(MODE.RAIL, mid, e));
  // From the middle of the loop a train facing east cannot get back west.
  assert.ok(api.findPath(MODE.RAIL, mid, w, { fromDir: 4 }));
  assert.equal(api.findPath(MODE.RAIL, mid, w, { fromDir: 0 }), null);
  assert.notEqual(api.findPath(MODE.RAIL, mid, w), null, 'without a facing direction either way is fine');
  // Entering the loop from the east and leaving it to the east is a reversal: impossible.
  const viaLoop = api.findPath(MODE.RAIL, railNode(sim, 20, 20), railNode(sim, 20, 22));
  assert.equal(viaLoop, null, 'main to loop needs a reversal here');
  // Every step of a path turns at most 45 degrees.
  const p = api.findPath(MODE.RAIL, w, mid);
  for (let i = 1; i < p.edges.length; i++) {
    const a = api.node(p.nodes[i - 1]), b = api.node(p.nodes[i]), c = api.node(p.nodes[i + 1]);
    const d1 = dir8Of(b.tx - a.tx, b.ty - a.ty), d2 = dir8Of(c.tx - b.tx, c.ty - b.ty);
    assert.ok(Math.min((d1 - d2) & 7, (d2 - d1) & 7) <= 1);
  }
  assert.ok(Math.abs(p.time - p.edges.reduce((s, id) => s + api.edge(id).len / api.edge(id).speed, 0)) < 1e-6);

  // One-way signals turn the pair into directional tracks.
  must(sim, { type: 'signal.build', edge: railEdge(sim, 22, 20, 23, 20).id, ab: true, kind: SIGNAL.ONEWAY });
  must(sim, { type: 'signal.build', edge: railEdge(sim, 22, 22, 23, 22).id, ab: false, kind: SIGNAL.ONEWAY });
  const east = api.findPath(MODE.RAIL, w, e), west = api.findPath(MODE.RAIL, e, w);
  assert.ok(tilesOf(sim, east).every((t) => t[1] === 20));
  assert.ok(tilesOf(sim, west).some((t) => t[1] === 22), 'westbound trains take the loop');
  assert.ok(west.total > east.total);

  // Electric trains need wire all the way.
  assert.equal(api.findPath(MODE.RAIL, w, e, { electric: true }), null);
  must(sim, { type: 'rail.upgrade', path: [[10, 20], [40, 20]], elec: true });
  assert.ok(api.findPath(MODE.RAIL, w, e, { electric: true }));
  assert.equal(api.findPath(MODE.RAIL, e, w, { electric: true }), null, 'the loop has no wire');

  // High-speed sets value high-speed track; ordinary trains gain nothing above 200 km/h.
  const hs = rig({ year: 1990 });
  must(hs, { type: 'rail.build', path: [[10, 20], [50, 20]], railType: 'rail' });
  must(hs, { type: 'rail.build', path: [[10, 20], [12, 22], [48, 22], [50, 20]], railType: 'rail_hs' });
  const ha = railNode(hs, 10, 20), hb = railNode(hs, 50, 20);
  const slow = hs.api.network.findPath(MODE.RAIL, ha, hb), fast = hs.api.network.findPath(MODE.RAIL, ha, hb, { hs: true });
  assert.ok(tilesOf(hs, fast).some((t) => t[1] === 22), 'the high-speed set takes the fast line');
  assert.ok(fast.time < slow.time);
  assert.ok(Math.abs(slow.time - slow.edges.reduce((s, id) => s + hs.api.network.edge(id).len / Math.min(hs.api.network.edge(id).speed, kmh(200)), 0)) < 1e-6);
});

test('findWaterPath: 8-connected without cutting corners, cached, null across land', () => {
  const sim = rig({ world: { height: 2, water: { x0: 10, y0: 10, x1: 50, y1: 50 } } });
  const api = sim.api.network, w = sim.state.world, N = 64;
  // An island in the middle of the lake.
  for (let y = 25; y <= 35; y++) for (let x = 28; x <= 32; x++) w.nav[y * N + x] = 0;
  sim.state.ver.nav++;
  const a = 30 * N + 15, b = 30 * N + 45;
  const p = api.findWaterPath(a, b);
  assert.ok(p.tiles instanceof Int32Array && p.cum instanceof Float32Array);
  assert.deepEqual([p.tiles[0], p.tiles[p.tiles.length - 1]], [a, b]);
  assert.equal(p.cum[0], 0);
  assert.ok(Math.abs(p.cum[p.cum.length - 1] - p.total) < 1e-3);
  assert.ok(p.total > 30 * TILE, 'around the island');
  assert.ok(p.total < 30 * TILE + 12 * TILE);
  for (let i = 0; i < p.tiles.length; i++) {
    const t = p.tiles[i];
    assert.equal(w.nav[t], 1);
    if (i === 0) continue;
    const q = p.tiles[i - 1], dx = (t % N) - (q % N), dy = ((t / N) | 0) - ((q / N) | 0);
    assert.ok(Math.max(Math.abs(dx), Math.abs(dy)) === 1);
    if (dx && dy) assert.ok(w.nav[q + dx] === 1 && w.nav[q + dy * N] === 1, 'no cutting the corner at step ' + i);
  }
  assert.equal(api.findWaterPath(a, b), p, 'cached');
  assert.equal(p.ver, sim.state.ver.nav);
  assert.deepEqual(Array.from(api.findWaterPath(a, a).tiles), [a]);
  assert.equal(api.findWaterPath(a, 5 * N + 5), null, 'land is not navigable');
  assert.equal(api.findWaterPath(-1, b), null);
  assert.equal(api.findWaterPath(a, N * N), null);
  // A second, separate lake.
  for (let y = 54; y <= 58; y++) for (let x = 20; x <= 30; x++) w.nav[y * N + x] = 1;
  sim.state.ver.nav++;
  assert.equal(api.findWaterPath(a, 56 * N + 25), null);
  assert.ok(api.findWaterPath(55 * N + 21, 57 * N + 29));
  // The version moved but the first lake did not change: a new search gives the same route.
  const again = api.findWaterPath(a, b);
  assert.deepEqual(Array.from(again.tiles), Array.from(p.tiles));
  // Closing the lake in two drops the cached answer.
  for (let y = 10; y <= 50; y++) w.nav[y * N + 22] = 0;
  sim.state.ver.nav++;
  assert.equal(api.findWaterPath(a, b), null);
});

// ------------------------------------------------------------------------------------------ queries

test('queries: nearestEdge, nodesAt, chunkEdges, footprint', () => {
  const sim = rig();
  const api = sim.api.network;
  road(sim, [[10, 10], [20, 10]]);
  rail(sim, [[10, 12], [20, 12]]);
  const hit = api.nearestEdge(NET.ROAD, 12.75 * TILE, 10.5 * TILE + 5, 10);
  assert.equal(hit.edge, roadEdge(sim, 12, 10, 13, 10).id);
  assert.ok(Math.abs(hit.t - 0.25) < 1e-9);
  assert.ok(Math.abs(hit.dist - 5) < 1e-9);
  assert.equal(hit.dir, 0);
  assert.equal(api.nearestEdge(NET.ROAD, 12.75 * TILE, 10.5 * TILE + 12, 10), null);
  assert.equal(api.nearestEdge(NET.RAIL, 12.75 * TILE, 10.5 * TILE + 5, 10), null);
  assert.equal(api.nearestEdge(NET.RAIL, 12.75 * TILE, 10.5 * TILE + 5, 40).edge, railEdge(sim, 12, 12, 13, 12).id);
  const end = api.nearestEdge(NET.ROAD, 22 * TILE, 10.5 * TILE, 40);
  assert.deepEqual([end.edge, end.t], [roadEdge(sim, 19, 10, 20, 10).id, 1]);
  assert.equal(api.nearestEdge(NET.ROAD, -500, -500, 30), null);
  // Edges are listed under the chunk of their first node.
  road(sim, [[14, 6], [18, 6]]);
  const c0 = api.chunkEdges(0), c1 = api.chunkEdges(1);
  assert.ok(c0.includes(roadEdge(sim, 15, 6, 16, 6).id), 'the edge that crosses the chunk border belongs to the chunk of its node a');
  assert.ok(!c1.includes(roadEdge(sim, 15, 6, 16, 6).id));
  assert.ok(c1.includes(roadEdge(sim, 16, 6, 17, 6).id));
  assert.deepEqual(api.chunkEdges(15), []);
  assert.deepEqual(api.chunkEdges(999), []);
  assert.deepEqual(api.footprint('bus_stop'), { w: 1, h: 1 });
  assert.deepEqual(api.footprint('road_depot', null, 3), { w: 1, h: 1 });
  assert.deepEqual(api.footprint('shipyard'), { w: 2, h: 2 });
  assert.deepEqual(api.footprint('unknown thing'), { w: 1, h: 1 });
});

// ------------------------------------------------------------------------------------------ persistence

/** A varied network: roads, a bridge, track, a crossing, signals, stations of several kinds, depots. */
function buildSample(sim) {
  road(sim, [[5, 10], [35, 10]]);
  road(sim, [[12, 4], [12, 30]]);
  road(sim, [[35, 10], [44, 19]], { oneWay: true });
  rail(sim, [[6, 20], [30, 20]]);
  rail(sim, [[14, 20], [18, 24], [30, 24]]);
  must(sim, { type: 'signal.build', edge: railEdge(sim, 20, 20, 21, 20).id, ab: true, kind: SIGNAL.BLOCK });
  must(sim, { type: 'signal.build', edge: railEdge(sim, 22, 24, 23, 24).id, ab: false, kind: SIGNAL.ONEWAY });
  must(sim, { type: 'station.build', kind: 'bus_stop', tx: 8, ty: 10 });
  must(sim, { type: 'station.build', kind: 'truck_station', tx: 20, ty: 11, rot: 3, bays: 3 });
  must(sim, { type: 'station.build', kind: 'train_station', tx: 31, ty: 20, platforms: 2, length: 5, cargo: STATION_CARGO.BOTH });
  must(sim, { type: 'depot.build', mode: MODE.ROAD, tx: 25, ty: 9, rot: 1 });
  must(sim, { type: 'depot.build', mode: MODE.RAIL, tx: 4, ty: 20, rot: 0 });
  must(sim, { type: 'road.build', path: [[30, 40], [58, 40]], roadType: 'country' });   // over the lake
  must(sim, { type: 'station.build', kind: 'harbour', tx: 38, ty: 50, rot: 0 });
  must(sim, { type: 'net.remove', net: NET.ROAD, path: [[12, 26], [12, 30]] });
}
const SAMPLE_WORLD = { height: 2, water: { x0: 40, y0: 30, x1: 54, y1: 60 } };

function fingerprint(sim) {
  const api = sim.api.network, st = sim.state;
  const depot = live(st.net.depots)[0], train = live(st.net.stations).find((s) => s.kind === 'train_station');
  const p = api.findPath(MODE.ROAD, depot.node, roadNode(sim, 44, 19));
  const q = api.findPath(MODE.RAIL, railNode(sim, 6, 20), train.terminals[0].node);
  return {
    road: p && [Array.from(p.nodes), p.total, p.time],
    rail: q && [Array.from(q.nodes), q.total, q.time],
    cover: Array.from(api.stationsCovering(22, 14)),
    grid: api.catchmentGrid().reduce((s, v) => s + v, 0),
    block: [api.blockOf(railEdge(sim, 8, 20, 9, 20).id), api.blockOf(railEdge(sim, 25, 20, 26, 20).id)],
    chunks: Array.from({ length: 16 }, (_, ci) => Array.from(api.chunkEdges(ci)).sort((x, y) => x - y)),
    near: api.nearestEdge(NET.RAIL, 20 * TILE, 22 * TILE, 60),
  };
}

test('determinism: the same commands give the same state, and a loaded state continues identically', () => {
  const a = rig({ world: SAMPLE_WORLD, sandbox: false }), b = rig({ world: SAMPLE_WORLD, sandbox: false });
  buildSample(a); buildSample(b);
  assert.equal(stateHash(a.state), stateHash(b.state));
  checkNet(a);
  const fa = fingerprint(a);
  assert.ok(fa.road && fa.rail);

  // Save, load into a fresh sim, and compare everything derived.
  const loaded = createSim({ state: decodeState(encodeState(a.state, true)), strict: true });
  install(loaded);
  loaded.api.world = fakeWorld(loaded);
  loaded.start();
  assert.equal(stateHash(loaded.state), stateHash(a.state));
  assert.deepEqual(fingerprint(loaded), fa);
  checkNet(loaded);

  // Keep playing on both: recycled ids and all.
  for (const sim of [a, loaded]) {
    road(sim, [[12, 26], [12, 34], [20, 34]]);
    rail(sim, [[30, 24], [34, 24]]);
    must(sim, { type: 'station.extend', station: 3, platforms: 3 });
    must(sim, { type: 'road.upgrade', path: [[5, 10], [35, 10]], roadType: 'street_s' });
    must(sim, { type: 'bulldoze', tx: 18, ty: 8, tx2: 26, ty2: 14 });
    must(sim, { type: 'depot.build', mode: MODE.WATER, tx: 38, ty: 44, rot: 0 });
  }
  assert.equal(stateHash(loaded.state), stateHash(a.state));
  assert.deepEqual(fingerprint(loaded), fingerprint(a));
  checkNet(a);
  checkNet(loaded);
  must(a, { type: 'bulldoze', tx: 0, ty: 0, tx2: 63, ty2: 63 });
  assertEmpty(a);
});

test('node and edge ids are recycled, station and depot ids are not', () => {
  const sim = rig();
  const net = sim.state.net;
  road(sim, [[10, 10], [20, 10]]);
  const s1 = must(sim, { type: 'station.build', kind: 'bus_stop', tx: 15, ty: 10 }).station;
  must(sim, { type: 'station.remove', station: s1 });
  must(sim, { type: 'net.remove', net: NET.ROAD, path: [[10, 10], [20, 10]] });
  assert.equal(net.freeNodes.length, 11);
  assert.equal(net.freeEdges.length, 10);
  road(sim, [[30, 30], [40, 30]]);
  assert.equal(net.nodes.length, 12, 'no new node slots');
  assert.equal(net.edges.length, 11);
  assert.equal(net.freeNodes.length + net.freeEdges.length, 0);
  const s2 = must(sim, { type: 'station.build', kind: 'bus_stop', tx: 35, ty: 30 }).station;
  assert.equal(s2, s1 + 1);
  checkNet(sim);
});

// ------------------------------------------------------------------------------------------ performance

test('performance: path queries on a large street grid and a 384 map stay within budget', () => {
  const sim = rig({ size: 384 });
  const api = sim.api.network, st = sim.state;
  // 16 x 16 streets, 20 tiles apart: about 9,600 road tiles.
  const t0 = performance.now();
  for (let k = 0; k < 16; k++) {
    must(sim, { type: 'road.build', path: [[20, 20 + k * 20], [320, 20 + k * 20]], roadType: 'country', owner: OWNER.TOWN });
    must(sim, { type: 'road.build', path: [[20 + k * 20, 20], [20 + k * 20, 320]], roadType: 'country', owner: OWNER.TOWN });
  }
  const buildMs = performance.now() - t0;
  assert.ok(st.net.counts.roadTiles > 9000);
  const nodes = [];
  for (let k = 0; k < 16; k++) for (let j = 0; j < 16; j++) nodes.push(roadNode(sim, 20 + k * 20, 20 + j * 20));
  let worst = 0, total = 0, count = 0;
  for (let i = 0; i < 400; i++) {
    const a = nodes[(i * 37) % nodes.length], b = nodes[(i * 101 + 13) % nodes.length];
    const t = performance.now();
    const p = api.findPath(MODE.ROAD, a, b);
    const ms = performance.now() - t;
    assert.ok(p);
    worst = Math.max(worst, ms); total += ms; count++;
  }
  const mean = total / count;
  // Budget (SPEC 13): miss < 0.3 ms typical, < 3 ms worst on the reference laptop. Test machines
  // vary and the first queries run cold, so the limits here are several times wider.
  assert.ok(mean < 2, 'mean miss ' + mean.toFixed(3) + ' ms');
  assert.ok(worst < 40, 'worst miss ' + worst.toFixed(3) + ' ms');
  const t1 = performance.now();
  for (let r = 0; r < 50; r++) for (let i = 0; i < 400; i++) api.findPath(MODE.ROAD, nodes[(i * 37) % nodes.length], nodes[(i * 101 + 13) % nodes.length]);
  const hit = (performance.now() - t1) / 20000;
  assert.ok(hit < 0.01, 'cached hit ' + (hit * 1000).toFixed(2) + ' us');
  assert.ok(buildMs < 4000, 'building 32 long roads took ' + buildMs.toFixed(0) + ' ms');

  // Dry runs are what the tools fire at 20 Hz while dragging.
  const t2 = performance.now();
  for (let i = 0; i < 50; i++) sim.exec({ type: 'road.build', path: [[30, 30 + (i % 5)], [200, 30 + (i % 5)], [300, 130 + (i % 5)]], roadType: 'country', dryRun: true });
  const dryMs = (performance.now() - t2) / 50;
  assert.ok(dryMs < 8, 'a 270 tile dry run takes ' + dryMs.toFixed(2) + ' ms');

  // The idle tick is free: the module registers no per-tick work.
  const t3 = performance.now();
  sim.run(200);
  assert.ok((performance.now() - t3) / 200 < 0.5);
  // Catchment lookups are O(stations near the tile).
  for (let k = 0; k < 15; k++) for (let j = 0; j < 15; j++) must(sim, { type: 'station.build', kind: 'bus_stop', tx: 30 + k * 20, ty: 20 + j * 20 });
  api.stationsCovering(0, 0);
  const t4 = performance.now();
  let covered = 0;
  for (let i = 0; i < 100000; i++) covered += api.stationsCovering((i * 7) % 384, (i * 13) % 384).length;
  const cov = (performance.now() - t4) / 100000;
  assert.ok(covered > 0);
  assert.ok(cov < 0.005, 'stationsCovering ' + (cov * 1e6).toFixed(0) + ' ns');
});

test('performance: water routes across a large lake', () => {
  const sim = rig({ size: 384, world: { height: 2, water: { x0: 20, y0: 20, x1: 360, y1: 360 } } });
  const api = sim.api.network, N = 384, w = sim.state.world;
  // Breakwaters make the search work for it.
  for (let k = 0; k < 6; k++) {
    const x = 60 + k * 50;
    for (let y = 20; y <= 360; y++) if ((k & 1) ? y > 60 : y < 320) w.nav[y * N + x] = 0;
  }
  sim.state.ver.nav++;
  const a = 30 * N + 30, b = 350 * N + 350;
  const t0 = performance.now();
  const p = api.findWaterPath(a, b);
  const first = performance.now() - t0;
  assert.ok(p && p.total > 600 * TILE);
  const t1 = performance.now();
  for (let i = 0; i < 10000; i++) api.findWaterPath(a, b);
  const hit = (performance.now() - t1) / 10000;
  assert.ok(first < 250, 'a worst-case maze across the whole map took ' + first.toFixed(1) + ' ms');
  assert.ok(hit < 0.01);
  const t2 = performance.now();
  for (let i = 0; i < 20; i++) assert.ok(api.findWaterPath(30 * N + 30 + i, 60 * N + 40 + i));
  assert.ok((performance.now() - t2) / 20 < 5, 'short hops are cheap');
});
