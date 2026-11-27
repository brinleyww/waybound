// Free-form roads and track ('road.lay' / 'rail.lay'): curves at any angle on the shared graph.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestSim } from '../src/sim/core/testkit.js';
import {
  TILE, NET, LVL, MODE, ERR, EARTHWORK_COST, RAIL_TYPES,
  isVertexLocked, markVertexDirty, updateHeightRange, recomputeNav, encodeState, decodeState, createSim, kmh,
} from '../src/sim/core/index.js';
import { install } from '../src/sim/network/index.js';

function fakeWorld(sim) {
  const state = sim.state, w = state.world, S = w.size + 1;
  return {
    setVertexHeights(vis, ys, opts = {}) {
      let volume = 0, x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
      for (let k = 0; k < vis.length; k++) {
        const v = vis[k], y = Math.round(ys[k] / 0.25) * 0.25, dy = Math.abs(y - w.heightV[v]);
        if (dy < 1e-6) continue;
        if (!opts.force && isVertexLocked(w, v % S, (v / S) | 0)) return { ok: false, error: ERR.OCCUPIED, volume: 0, cost: 0 };
        volume += dy * TILE * TILE;
        if (opts.dryRun) continue;
        w.heightV[v] = y;
        const vx = v % S, vy = (v / S) | 0;
        markVertexDirty(state, vx, vy);
        x0 = Math.min(x0, vx - 1); y0 = Math.min(y0, vy - 1); x1 = Math.max(x1, vx); y1 = Math.max(y1, vy);
      }
      if (!opts.dryRun && x1 >= 0) {
        updateHeightRange(w);
        const c = (v) => Math.max(0, Math.min(w.size - 1, v));
        recomputeNav(w, c(x0), c(y0), c(x1), c(y1));
        state.ver.terrain++;
        sim.emit('terrain:changed', { x0: c(x0), y0: c(y0), x1: c(x1), y1: c(y1) });
      }
      return { ok: true, volume, cost: sim.money.price(volume * EARTHWORK_COST) };
    },
  };
}

function rig(o = {}) {
  const sim = createTestSim({ size: 64, options: { startYear: o.year || 1900, sandbox: true, difficulty: 'medium' }, install: [install] });
  if (o.heights) {
    const w = sim.state.world, S = w.size + 1;
    for (let vy = 0; vy < S; vy++) for (let vx = 0; vx < S; vx++) w.heightV[vy * S + vx] = o.heights(vx, vy);
    updateHeightRange(w);
  }
  sim.api.world = fakeWorld(sim);
  sim.start();
  return sim;
}
const live = (list) => list.filter(Boolean).length;

test('road.lay: a straight at an odd angle becomes short chords with real positions', () => {
  const sim = rig(), net = sim.state.net, api = sim.api.network;
  const dry = sim.exec({ type: 'road.lay', from: [200, 200], to: [437, 301], roadType: 'country', dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(live(net.nodes), 0, 'a dry run builds nothing');
  assert.ok(dry.cost > 0 && dry.preview.segs.length >= 8);
  const r = sim.exec({ type: 'road.lay', from: [200, 200], to: [437, 301], roadType: 'country' });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.cost, dry.cost);
  assert.ok(Math.abs(r.length - Math.hypot(237, 101)) < 0.01);
  const a = net.nodes[r.startNode], b = net.nodes[r.endNode];
  assert.deepEqual([a.x, a.z, b.x, b.z], [200, 200, 437, 301]);
  for (const e of net.edges) if (e) { assert.equal(e.free, true); assert.ok(e.hl <= 8.01 && e.len >= e.hl); }
  const p = api.findPath(MODE.ROAD, r.startNode, r.endNode);
  assert.ok(p && Math.abs(p.total - r.length) < 0.5, 'drivable end to end');
  assert.equal(api.nearestNode(NET.ROAD, 201, 201, 5), r.startNode);
});

test('road.lay: continuing from an end bends in a tangent arc; ends join; cost scales with length', () => {
  const sim = rig(), net = sim.state.net, api = sim.api.network;
  const a = sim.exec({ type: 'road.lay', from: [160, 400], to: [320, 400], roadType: 'country' });
  const b = sim.exec({ type: 'road.lay', from: [321, 401], to: [420, 500], roadType: 'country' });
  assert.equal(b.ok, true, b.message);
  assert.equal(b.startNode, a.endNode, 'snapped onto the end of the first road');
  assert.ok(Math.abs(b.endHeading - Math.PI / 2) < 0.05, 'a quarter circle ends heading +z, got ' + b.endHeading);
  assert.ok(Math.abs(b.length - Math.PI * 50) < 3, 'quarter circle of radius 100: ' + b.length);
  assert.ok(api.findPath(MODE.ROAD, a.startNode, b.endNode));
  assert.ok(b.cost > a.cost * 0.85 && b.cost < a.cost * 1.15, 'similar length, similar price');
  const tight = sim.exec({ type: 'road.lay', from: [420, 500], to: [424, 480], roadType: 'highway', dryRun: true });
  assert.equal(tight.ok, false);
});

test('road.lay: crossing a road makes a junction, meeting the grid joins it', () => {
  const sim = rig(), net = sim.state.net, api = sim.api.network;
  const grid = sim.exec({ type: 'road.build', path: [[10, 20], [30, 20]], roadType: 'country' });
  assert.equal(grid.ok, true);
  const r = sim.exec({ type: 'road.lay', from: [300, 200], to: [340, 460], roadType: 'country' });
  assert.equal(r.ok, true, r.message);
  const west = api.nodeAt(NET.ROAD, 10, 20), east = api.nodeAt(NET.ROAD, 30, 20);
  assert.ok(api.findPath(MODE.ROAD, west, r.endNode), 'grid road reaches the new road');
  assert.ok(api.findPath(MODE.ROAD, r.startNode, east));
  assert.ok(api.findPath(MODE.ROAD, west, east).total <= 20 * TILE + 0.01, 'the grid road itself is untouched');
  const j = sim.exec({ type: 'road.lay', from: [100, 100], to: [(10 + 0.5) * TILE + 2, (20 + 0.5) * TILE - 3], roadType: 'country' });
  assert.equal(j.ok, true, j.message);
  assert.equal(j.endNode, west);
  assert.ok(api.findPath(MODE.ROAD, j.startNode, r.endNode));
});

test('rail.lay: trains follow curves, tight curves are slow, kinks are refused', () => {
  const sim = rig(), net = sim.state.net, api = sim.api.network;
  const a = sim.exec({ type: 'rail.lay', from: [150, 300], to: [400, 300], railType: 'rail' });
  const b = sim.exec({ type: 'rail.lay', from: [400, 300], to: [600, 500], railType: 'rail' });
  assert.equal(a.ok && b.ok, true, b.message);
  const p = api.findPath(MODE.RAIL, a.startNode, b.endNode);
  assert.ok(p, 'a train can run through the curve');
  let slow = Infinity, fast = 0;
  for (const id of p.edges) { const e = net.edges[id]; slow = Math.min(slow, e.speed); fast = Math.max(fast, e.speed); }
  assert.ok(Math.abs(fast - kmh(RAIL_TYPES[0].speed)) < 0.01, 'full speed on the straight');
  assert.ok(slow < kmh(90) && slow > kmh(40), 'radius 200 m limits to about 65 km/h, got ' + slow * 3.6);
  // A branch must leave along the track: straight off the side of a through track is a kink.
  const mid = api.nearestNode(NET.RAIL, 270, 300, 6);
  const kink = sim.exec({ type: 'rail.lay', from: [net.nodes[mid].x, 300], to: [net.nodes[mid].x, 420], railType: 'rail', dryRun: true });
  assert.equal(kink.ok, false);
  const sw = sim.exec({ type: 'rail.lay', from: [net.nodes[mid].x, 300], to: [net.nodes[mid].x + 120, 330], railType: 'rail' });
  assert.equal(sw.ok, true, sw.message);
  assert.ok(api.findPath(MODE.RAIL, a.startNode, sw.endNode), 'the switch is usable from the west');
  assert.equal(api.findPath(MODE.RAIL, b.endNode, sw.endNode), null, 'but not by doubling back from the east');
});

test('road over rail makes a level crossing; a bulldozer clears free-form ways', () => {
  const sim = rig(), net = sim.state.net;
  const rail = sim.exec({ type: 'rail.lay', from: [150, 300], to: [500, 340], railType: 'rail' });
  const road = sim.exec({ type: 'road.lay', from: [300, 150], to: [330, 480], roadType: 'country' });
  assert.equal(rail.ok && road.ok, true, road.message);
  const x = net.nodes.filter((n) => n && n.crossing);
  assert.equal(x.length, 2);
  assert.equal(net.nodes[x[0].crossing], x[1]);
  assert.notEqual(x[0].net, x[1].net);
  const before = sim.state.company.money;
  for (let guard = 0; guard < 400 && live(net.edges); guard++) {
    const n = net.nodes.find(Boolean);
    const r = sim.exec({ type: 'bulldoze', tx: n.tx, ty: n.ty });
    assert.equal(r.ok, true, r.error + ' ' + (r.message || ''));
  }
  assert.equal(live(net.edges), 0);
  assert.equal(live(net.nodes), 0);
  assert.equal(Object.keys(net.extra).length, 0);
  assert.ok(sim.state.company.money > before, 'removal refunds');
  assert.deepEqual(Array.from(net.maint), Array.from(net.maint).map(() => 0), 'no upkeep left behind');
});

test('hills: the grade is slope-limited, valleys are bridged, water needs a bridge', () => {
  const sim = rig({ heights: (vx) => (vx > 20 && vx < 28 ? 2 : 12) }), net = sim.state.net;
  const r = sim.exec({ type: 'rail.lay', from: [100, 500], to: [700, 520], railType: 'rail' });
  assert.equal(r.ok, true, r.message + ' ' + r.error);
  assert.equal(r.bridges, 1);
  assert.ok(net.nodes.some((n) => n && n.lvl === LVL.BRIDGE));
  for (const e of net.edges) if (e) assert.ok(Math.abs(net.nodes[e.a].y - net.nodes[e.b].y) <= e.hl * RAIL_TYPES[0].maxRise / TILE + 0.03);
  const steep = rig({ heights: (vx) => vx * 3 });
  assert.equal(steep.exec({ type: 'road.lay', from: [100, 100], to: [400, 100], roadType: 'country', dryRun: true }).error, ERR.TOO_STEEP);
});

test('a saved game with free-form ways loads and routes the same', () => {
  const sim = rig(), api = sim.api.network;
  const a = sim.exec({ type: 'rail.lay', from: [150, 300], to: [400, 300], railType: 'rail' });
  const b = sim.exec({ type: 'rail.lay', from: [400, 300], to: [600, 500], railType: 'rail' });
  const want = api.findPath(MODE.RAIL, a.startNode, b.endNode);
  const state = decodeState(encodeState(sim.state));
  const again = createSim({ state });
  install(again);
  again.api.world = fakeWorld(again);
  again.start();
  const got = again.api.network.findPath(MODE.RAIL, a.startNode, b.endNode);
  assert.ok(got);
  assert.deepEqual(Array.from(got.edges), Array.from(want.edges));
  assert.ok(Math.abs(got.time - want.time) < 1e-9);
});

// ------------------------------------------------------------------------------------------
// Whole game: buses on a free-form road between two towns.

import { newGame } from '../src/sim/index.js';
import { CARGO_ID, LEDGER } from '../src/sim/core/index.js';
import { live as liveOf, connectByRoad, buildBusStop, buildRoadDepot, openLine, ledgerSum } from '../tools/playbook.mjs';

test('whole game: a curved free-form road joins two towns and buses earn on it', () => {
  const sim = newGame({ seed: 4107, strict: true, options: { size: 192, climate: 'temperate', hilliness: 0.25, water: 0.45, townCount: 8, industryDensity: 0.8, difficulty: 'easy', sandbox: true, startYear: 1850 } });
  const st = sim.state, net = st.net, api = sim.api.network;
  const towns = liveOf(st.towns);
  let pair = null, freeEdges = 0;
  for (let i = 0; i < towns.length && !pair; i++) for (let j = i + 1; j < towns.length && !pair; j++) {
    if (Math.hypot(towns[i].tx - towns[j].tx, towns[i].ty - towns[j].ty) > 80) continue;
    if (connectByRoad(sim, towns[i], towns[j])) pair = [towns[i], towns[j]];
  }
  assert.ok(pair, 'some pair of towns could be joined by one free-form curve');
  for (const e of net.edges) if (e && e.free) freeEdges++;
  assert.ok(freeEdges > 10);
  const [a, b] = pair;
  const stopA = buildBusStop(sim, a), stopB = buildBusStop(sim, b);
  assert.ok(stopA && stopB);
  const depot = buildRoadDepot(sim, a.tx, a.ty, net.stations[stopA].terminals[0].node);
  assert.ok(depot);
  const model = sim.api.vehicles.available(st.calendar.year, { mode: MODE.ROAD, kind: 'bus' })[0];
  openLine(sim, MODE.ROAD, 'Curve coach', stopA, stopB, depot, [model.key], 4);
  sim.runDays(500);
  assert.ok(st.econ.delivered[CARGO_ID.PAX] > 0, 'passengers arrived over the curved road');
  assert.ok(ledgerSum(st, LEDGER.INCOME_ROAD) > 0);
});

test('any-angle train station and depot: platforms at 30 degrees, track joins both, a path runs through', () => {
  const sim = rig(), net = sim.state.net, api = sim.api.network;
  const ang = Math.PI / 6;
  const dry = sim.exec({ type: 'station.build', kind: 'train_station', x: 500, z: 500, angle: ang, platforms: 2, length: 10, dryRun: true });
  assert.equal(dry.ok, true, dry.message || dry.error);
  assert.equal(live(net.stations), 0);
  const r = sim.exec({ type: 'station.build', kind: 'train_station', x: 500, z: 500, angle: ang, platforms: 2, length: 10 });
  assert.equal(r.ok, true, r.message || r.error);
  const st = net.stations[r.station];
  assert.equal(st.terminals.length, 2);
  const t = st.terminals[0], a = net.nodes[t.nodes[0]], b = net.nodes[t.nodes[9]];
  assert.ok(Math.abs(Math.atan2(b.z - a.z, b.x - a.x) - ang) < 1e-6, 'the platform runs along the asked angle');
  assert.ok(Math.abs(Math.hypot(b.x - a.x, b.z - a.z) - 9 * TILE) < 1e-6);
  assert.ok(st.tiles.length > 20 && st.tiles.every((ti) => sim.state.world.occ[ti] !== 0));
  // Track continues out of the platform end in a smooth curve.
  const out = sim.exec({ type: 'rail.lay', from: [b.x + 2, b.z + 1], to: [b.x + 200, b.z + 40], railType: 'rail' });
  assert.equal(out.ok, true, out.message || out.error);
  assert.equal(out.startNode, b.id);
  assert.ok(api.findPath(MODE.RAIL, a.id, out.endNode), 'a train can leave the platform onto the new track');
  // A depot whose door faces the end of that track joins it.
  const end = net.nodes[out.endNode], h = out.endHeading;
  const dep = sim.exec({ type: 'depot.build', mode: MODE.RAIL, x: end.x + Math.cos(h) * 28, z: end.z + Math.sin(h) * 28, angle: h + Math.PI });
  assert.equal(dep.ok, true, dep.message || dep.error);
  const d = net.depots[dep.depot];
  assert.ok(api.findPath(MODE.RAIL, d.node, a.id), 'depot to platform');
  // Modular growth: a third platform, and five more tiles at the near end (the far end has track beyond it).
  assert.equal(sim.exec({ type: 'station.extend', station: st.id, length: 15 }).ok, false, 'track lies beyond the far end');
  const grow = sim.exec({ type: 'station.extend', station: st.id, platforms: 3, length: 15, end: 'a' });
  assert.equal(grow.ok, true, grow.message || grow.error);
  assert.equal(st.terminals.length, 3);
  assert.deepEqual(st.terminals.map((q) => q.nodes.length), [15, 15, 15]);
  assert.equal(st.terminals[0].nodes[14], b.id, 'the old far end is still the far end');
  assert.equal(st.terminals[0].nodes[5], a.id, 'the old platform kept its nodes');
  assert.ok(api.findPath(MODE.RAIL, st.terminals[0].nodes[0], out.endNode), 'the lengthened platform still leads out');
  const before = live(net.nodes);
  assert.equal(sim.exec({ type: 'station.remove', station: st.id }).ok, true);
  assert.equal(live(net.nodes), before - 45);
  assert.ok(st.tiles.every((ti) => sim.state.world.occ[ti] !== 3 || sim.state.world.occId[ti] !== st.id));
  assert.equal(sim.exec({ type: 'depot.remove', depot: d.id }).ok, true);
});

test('any-angle truck station joins the road in front; any-angle airport has its runway along the angle', () => {
  const sim = rig({ year: 1950 }), net = sim.state.net, api = sim.api.network;
  const road = sim.exec({ type: 'road.lay', from: [200, 300], to: [520, 420], roadType: 'country' });
  assert.equal(road.ok, true);
  const m = net.nodes[road.nodes[20]], h = Math.atan2(120, 320);
  // Yard 3 bays long beside the road, its open end 0.45 tile from the road node.
  const ang = h + Math.PI / 2;
  const cx = m.x - Math.cos(ang) * (1.5 + 0.45) * TILE + Math.sin(ang) * 8, cz = m.z - Math.sin(ang) * (1.5 + 0.45) * TILE - Math.cos(ang) * 8;
  const r = sim.exec({ type: 'station.build', kind: 'truck_station', bays: 3, x: cx, z: cz, angle: ang });
  assert.equal(r.ok, true, r.message || r.error);
  const st = net.stations[r.station];
  assert.equal(st.terminals.length, 3);
  for (const t of st.terminals) assert.ok(api.findPath(MODE.ROAD, road.startNode, t.node) && api.findPath(MODE.ROAD, t.node, road.endNode), 'every bay is reachable both ways');
  const before = live(net.nodes);
  assert.equal(sim.exec({ type: 'station.remove', station: st.id }).ok, true);
  assert.equal(live(net.nodes), before - 6);

  const a = sim.exec({ type: 'station.build', kind: 'airport', size: 0, x: 620, z: 720, angle: 0.6 });
  assert.equal(a.ok, true, a.message || a.error);
  const ap = net.stations[a.station], rw = ap.runway;
  assert.ok(Math.abs(Math.atan2(rw.bz - rw.az, rw.bx - rw.ax) - 0.6) < 1e-6);
  assert.ok(Math.abs(Math.hypot(rw.bx - rw.ax, rw.bz - rw.az) - rw.len) < 1e-6);
  assert.ok(ap.terminals.length >= 1 && ap.tiles.length > 30);
  assert.equal(sim.exec({ type: 'station.remove', station: ap.id }).ok, true);
});

test('parallel track with auto signals makes a signalled double track; steep grades double the slope limit', () => {
  const sim = rig(), net = sim.state.net, api = sim.api.network;
  const a = sim.exec({ type: 'rail.lay', from: [100, 300], to: [500, 300], railType: 'rail' });
  const b = sim.exec({ type: 'rail.lay', from: [500, 300], to: [800, 520], railType: 'rail' });
  assert.equal(a.ok && b.ok, true);
  const dry = sim.exec({ type: 'rail.parallel', from: [110, 300], to: [790, 530], railType: 'rail', signals: 'oneway', signalSpacing: 200, dryRun: true });
  assert.equal(dry.ok, true, dry.message || dry.error);
  assert.ok(dry.signals >= 3);
  const before = live(net.nodes);
  const p = sim.exec({ type: 'rail.parallel', from: [110, 300], to: [790, 530], railType: 'rail', signals: 'oneway', signalSpacing: 200 });
  assert.equal(p.ok, true, p.message || p.error);
  assert.ok(live(net.nodes) > before + 50);
  // Every new node sits 5 m from the old line, on one side.
  const old = new Set([...a.nodes, ...b.nodes]);
  for (const id of p.nodes) {
    let dmin = Infinity;
    for (const o of old) { const m = net.nodes[o], n = net.nodes[id]; dmin = Math.min(dmin, Math.hypot(m.x - n.x, m.z - n.z)); }
    assert.ok(dmin > 4.2 && dmin < 5.6, 'offset ' + dmin);
  }
  assert.ok(net.nodes[p.nodes[3]].z > 300, 'on the side the end point was given on');
  assert.equal(p.signals, dry.signals);
  assert.equal(net.counts.signals, p.signals);
  assert.ok(api.findPath(MODE.RAIL, p.startNode, p.endNode), 'runs in the direction it was drawn');
  assert.equal(api.findPath(MODE.RAIL, p.endNode, p.startNode), null, 'one-way signals close the other direction');
  assert.ok(api.findPath(MODE.RAIL, b.endNode, a.startNode), 'the old line is untouched');

  const hill = rig({ heights: (vx) => 8 + vx * 0.7 });
  const cmd = { type: 'rail.lay', from: [100, 100], to: [500, 100], railType: 'rail', dryRun: true };
  assert.equal(hill.exec(cmd).error, ERR.TOO_STEEP);
  assert.equal(hill.exec({ ...cmd, steep: true }).ok, true);
});
