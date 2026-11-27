// Scripted play: the moves a player makes to get traffic running, as plain functions over the sim's
// commands and query API. No DOM, no node: imports, so the same file drives
//   - tests/e2e.test.mjs       the integration proof (SPEC 15)
//   - tools/bench.mjs          sim tick benchmark under load (SPEC 13)
//   - tools/perf-probe.js      frame-time probe in the browser (imported by the page)
// Every helper only uses sim.exec and sim.api, exactly like the UI and the tools do.

import {
  MODE, NET, OCC, TFLAG, CARGO, INDUSTRY_TYPES, STATION_CARGO, ERR,
  DX4, DY4, DX8, DY8, MinHeap, dir8Of, route8, chebyshev, octile, tileHeight, inBuildBounds, ok, fail,
} from '../src/sim/core/index.js';

export const live = (table) => table.filter(Boolean);

export const tileOfNode = (sim, id) => { const nd = sim.state.net.nodes[id]; return [nd.tx, nd.ty]; };

/** Tiles around a centre, nearest ring first. */
export function* spiral(cx, cy, maxR) {
  yield [cx, cy];
  for (let r = 1; r <= maxR; r++) {
    for (let d = -r; d < r; d++) {
      yield [cx + d, cy - r]; yield [cx + r, cy + d]; yield [cx - d, cy + r]; yield [cx - r, cy - d];
    }
  }
}

/** Split a tile list into waypoints: a new one at every bend and at least every `maxLeg` tiles. */
export function toWaypoints(tiles, maxLeg = 6) {
  const out = [tiles[0]];
  let dir = -1, leg = 0;
  for (let i = 1; i < tiles.length; i++) {
    const d = dir8Of(tiles[i][0] - tiles[i - 1][0], tiles[i][1] - tiles[i - 1][1]);
    if (i > 1 && (d !== dir || leg >= maxLeg)) { out.push(tiles[i - 1]); leg = 0; }
    dir = d; leg++;
  }
  out.push(tiles[tiles.length - 1]);
  return out;
}

/**
 * A* over tiles for a new road from (ax,ay) to (bx,by): existing roads are followed for almost
 * nothing, new tiles must be dry, free and gentle. @returns {number[][]|null} every tile on the way
 */
export function planRoad(sim, ax, ay, bx, by) {
  const st = sim.state, w = st.world, n = w.size, tn = st.net.tileNode, api = sim.api.network;
  const kind = (x, y) => {
    if (!inBuildBounds(w, x, y)) return 0;
    const ti = y * n + x;
    if (tn[ti] !== 0 && (w.occ[ti] === OCC.ROAD)) return 2;
    if (w.occ[ti] !== OCC.NONE || w.water[ti] !== 0 || (w.tflags[ti] & (TFLAG.NO_BUILD | TFLAG.BRIDGE_ABOVE))) return 0;
    return 1;
  };
  const g = new Float32Array(n * n).fill(Infinity), from = new Int32Array(n * n).fill(-1), closed = new Uint8Array(n * n);
  const heap = new MinHeap(4096);
  const start = ay * n + ax, goal = by * n + bx;
  if (!kind(ax, ay) || !kind(bx, by)) return null;
  g[start] = 0;
  heap.push(octile(ax, ay, bx, by), start);
  while (heap.size > 0) {
    const cur = heap.pop();
    if (closed[cur]) continue;
    closed[cur] = 1;
    if (cur === goal) break;
    const cx = cur % n, cy = (cur / n) | 0, ck = kind(cx, cy), ch = tileHeight(w, cx, cy);
    for (let d = 0; d < 8; d++) {
      const x = cx + DX8[d], y = cy + DY8[d], k = kind(x, y);
      if (!k) continue;
      const ni = y * n + x;
      if (closed[ni]) continue;
      const diag = d & 1;
      if (diag && (!kind(cx + DX8[d], cy) || !kind(cx, cy + DY8[d]))) continue;
      let cost;
      if (ck === 2 && k === 2) {
        if (!api.edgeBetween(tn[cur], tn[ni])) continue; // neighbouring streets that do not actually join
        cost = 0.15;
      } else {
        const dh = Math.abs(tileHeight(w, x, y) - ch);
        if (dh > (diag ? 1.7 : 1.2)) continue;
        cost = (diag ? 1.42 : 1) + dh * 1.5 + (from[cur] >= 0 && dir8Of(cx - from[cur] % n, cy - ((from[cur] / n) | 0)) !== d ? 0.3 : 0);
      }
      const ng = g[cur] + cost;
      if (ng < g[ni]) { g[ni] = ng; from[ni] = cur; heap.push(ng + octile(x, y, bx, by) * 0.15, ni); }
    }
  }
  if (from[goal] < 0 && goal !== start) return null;
  const tiles = [];
  for (let t = goal; t >= 0; t = from[t]) { tiles.push([t % n, (t / n) | 0]); if (t === start) break; }
  return tiles.reverse();
}

/** Build the stretches of a planned route that are not road yet. */
export function buildPlannedRoad(sim, tiles, roadType) {
  const st = sim.state, n = st.world.size, tn = st.net.tileNode, api = sim.api.network;
  const joined = (a, b) => {
    const na = tn[a[1] * n + a[0]], nb = tn[b[1] * n + b[0]];
    return na !== 0 && nb !== 0 && api.edgeBetween(na, nb) !== 0;
  };
  let i = 0;
  while (i < tiles.length - 1) {
    if (joined(tiles[i], tiles[i + 1])) { i++; continue; }
    let j = i + 1;
    while (j < tiles.length - 1 && !joined(tiles[j], tiles[j + 1])) j++;
    const r = sim.exec({ type: 'road.build', path: toWaypoints(tiles.slice(i, j + 1)), roadType, bridge: 'auto' });
    if (!r.ok) return r;
    i = j;
  }
  return ok();
}

/** Join two town centres by road. Tries the plain two-leg drag first, then a planned route. */
export function connectByRoad(sim, a, b, roadType = 'country') {
  const api = sim.api.network;
  const linked = () => {
    const na = api.nodeAt(NET.ROAD, a.tx, a.ty), nb = api.nodeAt(NET.ROAD, b.tx, b.ty);
    return !!(na && nb && api.findPath(MODE.ROAD, na, nb) && api.findPath(MODE.ROAD, nb, na));
  };
  if (linked()) return true;
  // Free-form first: one curve between street ends of the two towns that face each other.
  if (sim.commands.has('road.lay')) {
    const net = sim.state.net;
    const ends = (t, o) => net.nodes.filter((n) => n && n.net === NET.ROAD && n.lvl === 0 && n.edges.length <= 2 && !n.station && Math.hypot(n.tx - t.tx, n.ty - t.ty) < 40)
      .sort((p, q) => Math.hypot(p.tx - o.tx, p.ty - o.ty) - Math.hypot(q.tx - o.tx, q.ty - o.ty)).filter((_, i) => i % 3 === 0).slice(0, 7);
    for (const na of ends(a, b)) for (const nb of ends(b, a)) for (const straight of [true, false]) {
      const cmd = { type: 'road.lay', from: [na.x, na.z], to: [nb.x, nb.z], roadType, bridge: 'auto', straight };
      if (sim.exec({ ...cmd, dryRun: true }).ok && sim.exec(cmd).ok && linked()) return true;
    }
  }
  for (const diagFirst of [false, true]) {
    const cmd = { type: 'road.build', path: route8(a.tx, a.ty, b.tx, b.ty, diagFirst), roadType, bridge: 'auto' };
    if (sim.exec({ ...cmd, dryRun: true }).ok && sim.exec(cmd).ok && linked()) return true;
  }
  const tiles = planRoad(sim, a.tx, a.ty, b.tx, b.ty);
  if (!tiles) return false;
  return buildPlannedRoad(sim, tiles, roadType).ok && linked();
}

/** A bus stop on a straight street near the town centre that the centre can reach both ways. */
export function buildBusStop(sim, town, avoid = 0) {
  const api = sim.api.network, n = sim.state.world.size;
  const centre = api.nodeAt(NET.ROAD, town.tx, town.ty);
  for (const [tx, ty] of spiral(town.tx, town.ty, 8)) {
    if (tx < 0 || ty < 0 || tx >= n || ty >= n) continue;
    const cmd = { type: 'station.build', kind: 'bus_stop', tx, ty };
    if (!sim.exec({ ...cmd, dryRun: true }).ok) continue;
    const r = sim.exec(cmd);
    if (!r.ok) continue;
    const node = sim.state.net.stations[r.station].terminals[0].node;
    if (r.station !== avoid && (!centre || node === centre || (api.findPath(MODE.ROAD, centre, node) && api.findPath(MODE.ROAD, node, centre)))) return r.station;
    sim.exec({ type: 'station.remove', station: r.station });
  }
  return 0;
}

/** A depot of a road-bound mode beside a street, with a way to `targetNode`. */
export function buildRoadDepot(sim, cx, cy, targetNode, mode = MODE.ROAD) {
  const api = sim.api.network, n = sim.state.world.size;
  // Any-angle depot beside a street, door toward it.
  if (sim.commands.has('road.lay') && (mode === MODE.ROAD || mode === MODE.TRAM)) {
    const net = sim.state.net;
    const near = net.nodes.filter((m) => m && m.net === NET.ROAD && m.lvl === 0 && m.edges.length === 2 && !m.station && !m.crossing && Math.hypot(m.tx - cx, m.ty - cy) < 14)
      .sort((p, q) => Math.hypot(p.tx - cx, p.ty - cy) - Math.hypot(q.tx - cx, q.ty - cy));
    for (const m of near) {
      const o = net.nodes[net.edges[m.edges[0]].a === m.id ? net.edges[m.edges[0]].b : net.edges[m.edges[0]].a];
      const l = Math.hypot(o.x - m.x, o.z - m.z) || 1, px = -(o.z - m.z) / l, pz = (o.x - m.x) / l;
      for (const side of [1, -1]) {
        const x = m.x + px * 21 * side, z = m.z + pz * 21 * side;
        const cmd = { type: 'depot.build', mode, x, z, angle: Math.atan2(m.z - z, m.x - x) };
        const dry = sim.exec({ ...cmd, dryRun: true });
        if (!dry.ok || !dry.joins) continue;
        const r = sim.exec(cmd);
        if (!r.ok) continue;
        const depot = net.depots[r.depot];
        if (depot.node && api.findPath(MODE.ROAD, depot.node, targetNode) && api.findPath(MODE.ROAD, targetNode, depot.node)) return r.depot;
        sim.exec({ type: 'depot.remove', depot: r.depot });
      }
    }
  }
  for (const [tx, ty] of spiral(cx, cy, 12)) {
    if (tx < 2 || ty < 2 || tx >= n - 2 || ty >= n - 2 || !sim.api.world.isBuildable(tx, ty)) continue;
    for (let rot = 0; rot < 4; rot++) {
      if (!api.nodeAt(NET.ROAD, tx + DX4[rot], ty + DY4[rot])) continue;
      const cmd = { type: 'depot.build', mode, tx, ty, rot };
      if (!sim.exec({ ...cmd, dryRun: true }).ok) continue;
      const r = sim.exec(cmd);
      if (!r.ok) continue;
      const depot = sim.state.net.depots[r.depot];
      if (depot.node && api.findPath(MODE.ROAD, depot.node, targetNode) && api.findPath(MODE.ROAD, targetNode, depot.node)) return r.depot;
      sim.exec({ type: 'depot.remove', depot: r.depot });
    }
  }
  return 0;
}

export function ledgerSum(state, category) {
  const l = state.company.ledger;
  let sum = (l.year[category] || 0) + (l.lastYear[category] || 0);
  for (const h of l.yearHistory || []) sum += (h.totals && h.totals[category]) || 0;
  return sum;
}

/** Count arrivals per station while `fn` runs. */
export function watchArrivals(sim) {
  const visits = new Map();
  const off = sim.on('vehicle:arrived', (p) => { visits.set(p.station, (visits.get(p.station) || 0) + 1); });
  return { visits, off };
}

/** Run until `done()` is true, at most `days`. @returns {number} days run */
export function runUntil(sim, days, done, step = 20) {
  let run = 0;
  while (run < days && !done()) { sim.runDays(step); run += step; }
  return run;
}

// ---------------------------------------------------------------- rail freight helpers
export const AXES = [[1, 0], [0, 1], [-1, 0], [0, -1]]; // DIR4 unit vectors: E S W N

/** Raw producer -> processor pairs, nearest first, processors with a single required input preferred. */
export function freightPairs(sim) {
  const inds = live(sim.state.industries), out = [];
  for (const raw of inds) {
    const rd = INDUSTRY_TYPES[raw.type];
    if (rd.inputs.length !== 0 || rd.outputs.length === 0) continue;
    const cargo = rd.outputs[0].cargo;
    for (const proc of inds) {
      const pd = INDUSTRY_TYPES[proc.type];
      if (!pd.inputs.some((i) => i.cargo === cargo)) continue;
      const dist = octile(raw.tx + raw.w / 2, raw.ty + raw.h / 2, proc.tx + proc.w / 2, proc.ty + proc.h / 2);
      if (dist < 16 || dist > 90) continue;
      out.push({ raw, proc, cargo, dist, rank: dist + (pd.inputs.length - 1) * 40 });
    }
  }
  return out.sort((a, b) => a.rank - b.rank);
}

/** A one-platform cargo station beside an industry, tracks along the given axis, covering the industry. */
export function buildFreightStation(sim, ind, rot, lengthTiles) {
  const api = sim.api.network;
  const f = api.footprint('train_station', { platforms: 1, length: lengthTiles }, rot);
  const cx = Math.round(ind.tx + ind.w / 2 - f.w / 2), cy = Math.round(ind.ty + ind.h / 2 - f.h / 2);
  for (const [tx, ty] of spiral(cx, cy, 9)) {
    // Stay within reach of the industry (catchment radius 9, keep a margin).
    const gapX = Math.max(0, tx - (ind.tx + ind.w - 1), ind.tx - (tx + f.w - 1));
    const gapY = Math.max(0, ty - (ind.ty + ind.h - 1), ind.ty - (ty + f.h - 1));
    if (Math.max(gapX, gapY) > 6 || (gapX === 0 && gapY === 0)) continue;
    const cmd = { type: 'station.build', kind: 'train_station', tx, ty, rot, cargo: STATION_CARGO.CARGO, platforms: 1, length: lengthTiles, terminus: false };
    if (!sim.exec({ ...cmd, dryRun: true }).ok) continue;
    const r = sim.exec(cmd);
    if (!r.ok) continue;
    if (api.stationsCovering(ind.tx, ind.ty).includes(r.station)) return r.station;
    sim.exec({ type: 'station.remove', station: r.station });
  }
  return 0;
}

/** Platform end tiles of a one-platform station along unit vector u: {near: far end in +u, far: far end in -u}. */
export function platformEnds(sim, stationId, u) {
  const nodes = sim.state.net.stations[stationId].terminals[0].nodes.map((id) => tileOfNode(sim, id));
  const dot = (t) => t[0] * u[0] + t[1] * u[1];
  nodes.sort((p, q) => dot(p) - dot(q));
  return { minus: nodes[0], plus: nodes[nodes.length - 1] };
}

/** Lay track between two platform ends that face each other along u: straight, one diagonal, straight. */
export function buildTrackBetween(sim, a, b, u) {
  const v = [-u[1], u[0]];
  const along = (b[0] - a[0]) * u[0] + (b[1] - a[1]) * u[1];
  const lat = (b[0] - a[0]) * v[0] + (b[1] - a[1]) * v[1];
  const side = Math.sign(lat), shift = Math.abs(lat);
  if (along < shift + 2) return fail(ERR.INVALID, 'stations too close for a clean bend');
  const slack = along - shift;
  const offsets = shift === 0 ? [0] : Array.from(new Set([1, slack >> 1, slack - 1, slack >> 2, (slack * 3) >> 2].filter((s) => s >= 1 && s <= slack - 1)));
  let last = fail(ERR.INVALID);
  for (const s of offsets) {
    const p1 = [a[0] + u[0] * s, a[1] + u[1] * s];
    const p2 = [p1[0] + (u[0] + v[0] * side) * shift, p1[1] + (u[1] + v[1] * side) * shift];
    const path = shift === 0 ? [a, b] : [a, p1, p2, b];
    const cmd = { type: 'rail.build', path, railType: 'rail', bridge: 'auto' };
    last = sim.exec({ ...cmd, dryRun: true });
    if (last.ok) return sim.exec(cmd);
  }
  return last;
}

/** An engine shed on the platform axis behind `end` (the platform end pointing away along -u). */
export function buildRailDepot(sim, end, u, platformNode) {
  const api = sim.api.network, rot = AXES.findIndex((a) => a[0] === u[0] && a[1] === u[1]);
  const front = [end[0] - u[0], end[1] - u[1]], back = [end[0] - 2 * u[0], end[1] - 2 * u[1]];
  const cmd = { type: 'depot.build', mode: MODE.RAIL, tx: Math.min(front[0], back[0]), ty: Math.min(front[1], back[1]), rot };
  const r = sim.exec(cmd);
  if (!r.ok) return 0;
  const depot = sim.state.net.depots[r.depot];
  const reaches = () => depot.node && api.findPath(MODE.RAIL, depot.node, platformNode);
  if (!reaches()) sim.exec({ type: 'rail.build', path: [tileOfNode(sim, depot.node), end], railType: 'rail' });
  if (reaches()) return r.depot;
  sim.exec({ type: 'depot.remove', depot: r.depot });
  return 0;
}

/** Stations at both industries, track between them and a depot. @returns {object|null} */
export function buildFreightChain(sim, pair) {
  const { raw, proc } = pair;
  const dx = proc.tx + proc.w / 2 - (raw.tx + raw.w / 2), dy = proc.ty + proc.h / 2 - (raw.ty + raw.h / 2);
  const u = Math.abs(dx) >= Math.abs(dy) ? [Math.sign(dx) || 1, 0] : [0, Math.sign(dy) || 1];
  const rot = u[1] !== 0 ? 1 : 0;
  const undo = [];
  const giveUp = () => { for (const c of undo.reverse()) sim.exec(c); return null; };

  const sa = buildFreightStation(sim, raw, rot, 5);
  if (!sa) return giveUp();
  undo.push({ type: 'station.remove', station: sa });
  const sb = buildFreightStation(sim, proc, rot, 5);
  if (!sb) return giveUp();
  undo.push({ type: 'station.remove', station: sb });

  const ea = platformEnds(sim, sa, u), eb = platformEnds(sim, sb, u);
  const track = buildTrackBetween(sim, ea.plus, eb.minus, u);
  if (!track.ok) return giveUp();
  const ta = sim.state.net.stations[sa].terminals[0], tb = sim.state.net.stations[sb].terminals[0];
  const api = sim.api.network;
  if (!api.findPath(MODE.RAIL, ta.node, tb.node) && !api.findPath(MODE.RAIL, ta.nodes[0], tb.nodes[0])) return null;
  const depot = buildRailDepot(sim, ea.minus, u, ta.node);
  if (!depot) return null;
  return { sa, sb, depot, lenM: Math.min(ta.lenM, tb.lenM) };
}

/** One locomotive plus as many wagons for the cargo as fit the platform (at most 4). */
export function freightConsist(sim, cargo, lenM) {
  const v = sim.api.vehicles, year = sim.state.calendar.year, bit = 1 << CARGO[cargo].cls;
  const loco = v.available(year, { mode: MODE.RAIL, kind: 'loco' }).find((m) => !m.electric);
  const wagon = v.available(year, { mode: MODE.RAIL, kind: 'wagon' }).find((m) => (m.classes & bit) !== 0 && m.capacity > 0);
  if (!loco || !wagon) return null;
  let units = [loco.key, wagon.key];
  for (let k = 0; k < 3; k++) {
    const next = units.concat(wagon.key), info = v.consistInfo(next);
    if (!info.ok || info.lenM > lenM) break;
    units = next;
  }
  return v.consistInfo(units).ok ? units : null;
}

// ---------------------------------------------------------------- water and air helpers
/** Valid harbour sites as build commands, spread out, those close to a town first. */
export function harbourSites(sim, limit = 40) {
  const w = sim.state.world, n = w.size, towns = live(sim.state.towns), sites = [];
  const nearNav = (tx, ty) => {
    for (let y = ty - 2; y <= ty + 3; y++) for (let x = tx - 2; x <= tx + 4; x++) if (x >= 0 && y >= 0 && x < n && y < n && w.nav[y * n + x]) return true;
    return false;
  };
  for (let ty = 3; ty < n - 5 && sites.length < limit * 3; ty += 2) {
    for (let tx = 3; tx < n - 5; tx += 2) {
      if (w.water[ty * n + tx] !== 0 || w.occ[ty * n + tx] !== OCC.NONE || !nearNav(tx, ty)) continue;
      if (sites.some((s) => chebyshev(s.tx, s.ty, tx, ty) < 8)) continue;
      for (let rot = 0; rot < 4; rot++) {
        const cmd = { type: 'station.build', kind: 'harbour', tx, ty, rot, cargo: STATION_CARGO.PAX, docks: 1 };
        if (!sim.exec({ ...cmd, dryRun: true }).ok) continue;
        const town = towns.reduce((best, t) => Math.min(best, chebyshev(t.tx, t.ty, tx, ty)), Infinity);
        sites.push({ tx, ty, cmd, town });
        break;
      }
    }
  }
  return sites.sort((a, b) => a.town - b.town).slice(0, limit);
}

export function buildShipyard(sim, harbour) {
  const api = sim.api.network, n = sim.state.world.size;
  const berth = harbour.terminals[0].tile;
  for (const [tx, ty] of spiral(harbour.tx, harbour.ty, 16)) {
    if (tx < 2 || ty < 2 || tx >= n - 3 || ty >= n - 3) continue;
    for (let rot = 0; rot < 4; rot++) {
      const cmd = { type: 'depot.build', mode: MODE.WATER, tx, ty, rot };
      if (!sim.exec({ ...cmd, dryRun: true }).ok) continue;
      const r = sim.exec(cmd);
      if (!r.ok) continue;
      const depot = sim.state.net.depots[r.depot];
      if (depot.tile >= 0 && api.findWaterPath(depot.tile, berth)) return r.depot;
      sim.exec({ type: 'depot.remove', depot: r.depot });
    }
  }
  return 0;
}

/** Two harbours on the same water with a shipyard at the first. @returns {object|null} */
export function buildShipRoute(sim) {
  const api = sim.api.network, sites = harbourSites(sim);
  for (let i = 0; i < Math.min(sites.length, 6); i++) {
    const ra = sim.exec(sites[i].cmd);
    if (!ra.ok) continue;
    const a = sim.state.net.stations[ra.station];
    const others = sites.filter((s, k) => k !== i && chebyshev(s.tx, s.ty, a.tx, a.ty) >= 18)
      .sort((p, q) => Math.abs(chebyshev(p.tx, p.ty, a.tx, a.ty) - 40) - Math.abs(chebyshev(q.tx, q.ty, a.tx, a.ty) - 40));
    for (const s of others.slice(0, 10)) {
      const rb = sim.exec(s.cmd);
      if (!rb.ok) continue;
      const b = sim.state.net.stations[rb.station];
      if (api.findWaterPath(a.terminals[0].tile, b.terminals[0].tile)) {
        const depot = buildShipyard(sim, a);
        if (depot) return { a: ra.station, b: rb.station, depot };
      }
      sim.exec({ type: 'station.remove', station: rb.station });
    }
    sim.exec({ type: 'station.remove', station: ra.station });
  }
  return null;
}

/** Two airfields far apart and a hangar at the first. @returns {object|null} */
export function buildAirRoute(sim) {
  const st = sim.state, n = st.world.size, towns = live(st.towns), size = 0;
  const sites = [];
  for (let rot = 0; rot < 2; rot++) {
    const f = sim.api.network.footprint('airport', { size }, rot);
    for (let ty = 3; ty + f.h < n - 3; ty += 3) {
      for (let tx = 3; tx + f.w < n - 3; tx += 3) {
        const cmd = { type: 'station.build', kind: 'airport', tx, ty, rot, size, cargo: STATION_CARGO.PAX };
        if (!sim.exec({ ...cmd, dryRun: true }).ok) continue;
        const cx = tx + f.w / 2, cy = ty + f.h / 2;
        sites.push({ cmd, cx, cy, town: towns.reduce((best, t) => Math.min(best, chebyshev(t.tx, t.ty, cx, cy)), Infinity) });
      }
    }
  }
  sites.sort((a, b) => a.town - b.town);
  for (const sa of sites.slice(0, 5)) {
    const ra = sim.exec(sa.cmd);
    if (!ra.ok) continue;
    for (const sb of sites) {
      if (chebyshev(sa.cx, sa.cy, sb.cx, sb.cy) < 50) continue;
      const rb = sim.exec(sb.cmd);
      if (!rb.ok) continue;
      const depot = buildHangar(sim, st.net.stations[ra.station]);
      if (depot) return { a: ra.station, b: rb.station, depot };
      sim.exec({ type: 'station.remove', station: rb.station });
      break;
    }
    sim.exec({ type: 'station.remove', station: ra.station });
  }
  return null;
}

export function buildHangar(sim, airport) {
  for (let ring = 1; ring <= 3; ring++) {
    for (let ty = airport.ty - ring - 1; ty <= airport.ty + airport.h + ring - 1; ty++) {
      for (let tx = airport.tx - ring - 1; tx <= airport.tx + airport.w + ring - 1; tx++) {
        const outside = tx + 1 < airport.tx || ty + 1 < airport.ty || tx >= airport.tx + airport.w || ty >= airport.ty + airport.h;
        if (!outside) continue;
        for (let rot = 0; rot < 4; rot++) {
          const cmd = { type: 'depot.build', mode: MODE.AIR, tx, ty, rot };
          if (!sim.exec({ ...cmd, dryRun: true }).ok) continue;
          const r = sim.exec(cmd);
          if (r.ok && sim.state.net.depots[r.depot].station === airport.id) return r.depot;
          if (r.ok) sim.exec({ type: 'depot.remove', depot: r.depot });
        }
      }
    }
  }
  return 0;
}

/**
 * A two-stop line with `count` vehicles on it. Throws a readable Error when a step is refused.
 * @returns {{line:number, vehicles:number[]}}
 */
export function openLine(sim, mode, name, a, b, depot, units, count = 1) {
  const run = (cmd, what) => {
    const r = sim.exec(cmd);
    if (!r || !r.ok) throw new Error(what + ' failed: ' + (r ? r.error + ' (' + r.message + ')' : 'no result'));
    return r;
  };
  const line = run({ type: 'line.create', mode, name }, 'line.create').line;
  run({ type: 'line.addStop', line, station: a }, 'line.addStop (first)');
  run({ type: 'line.addStop', line, station: b }, 'line.addStop (second)');
  const bought = run({ type: 'vehicle.buy', depot, units, line, count }, 'vehicle.buy');
  if (bought.vehicles.length !== count) throw new Error(name + ': bought ' + bought.vehicles.length + ' of ' + count + ' vehicles');
  // Validity is judged for the vehicles on the line; give the line system one pass when the buy did not.
  if (sim.state.lines[line].valid !== true) sim.run(10);
  if (sim.state.lines[line].valid !== true) throw new Error(name + ': the line has a leg without a path');
  return { line, vehicles: bought.vehicles };
}

/**
 * Fill a map with road traffic for benchmarks: coach / bus lines between neighbouring towns until
 * `vehicles` vehicles are running (best effort: stops when no more town pairs can be joined).
 * @param {object} sim a started game (sandbox, or with enough money)
 * @param {{vehicles?:number, perLine?:number, roadType?:string}} [opts]
 * @returns {{vehicles:number, lines:number, failed:number}}
 */
export function populate(sim, opts = {}) {
  const want = opts.vehicles || 100, perLine = Math.max(1, Math.min(20, opts.perLine || 10));
  const st = sim.state, towns = live(st.towns);
  const pairs = [];
  for (let i = 0; i < towns.length; i++) {
    for (let j = i + 1; j < towns.length; j++) pairs.push([towns[i], towns[j], octile(towns[i].tx, towns[i].ty, towns[j].tx, towns[j].ty)]);
  }
  pairs.sort((p, q) => p[2] - q[2]);
  const used = new Map();
  let vehicles = 0, lines = 0, failed = 0;
  // Several passes: once every close pair has a line, the same pairs get a second and a third one.
  for (let pass = 1; pass <= 6 && vehicles < want; pass++) {
    for (const [a, b] of pairs) {
      if (vehicles >= want) break;
      if ((used.get(a.id) || 0) >= pass * 2 || (used.get(b.id) || 0) >= pass * 2) continue;
      const model = sim.api.vehicles.available(st.calendar.year, { mode: MODE.ROAD, kind: 'bus' })[0];
      if (!model) return { vehicles, lines, failed: failed + 1 };
      try {
        if (!connectByRoad(sim, a, b, opts.roadType)) { failed++; used.set(a.id, 99); continue; }
        const sa = buildBusStop(sim, a), sb = buildBusStop(sim, b);
        if (!sa || !sb) { failed++; continue; }
        const depot = buildRoadDepot(sim, a.tx, a.ty, st.net.stations[sa].terminals[0].node);
        if (!depot) { failed++; continue; }
        const n = Math.min(perLine, want - vehicles);
        openLine(sim, MODE.ROAD, a.name + ' - ' + b.name, sa, sb, depot, [model.key], n);
        vehicles += n; lines++;
        used.set(a.id, (used.get(a.id) || 0) + 1);
        used.set(b.id, (used.get(b.id) || 0) + 1);
      } catch (e) {
        failed++;
      }
    }
  }
  return { vehicles, lines, failed };
}
