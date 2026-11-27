// Pathfinding: A* over the road graph (road vehicles and trams), over directed rail edges (trains
// cannot turn more than 45 degrees at a node or pass a one-way signal backwards) and over the
// navigable water tiles. Scratch memory is typed arrays stamped with a search generation, so a
// query allocates only its result. Results are immutable, shared and cached until the network
// version they were computed for changes.

import { MODE, NET, SIGNAL, TRAM, TILE, SQRT2, MinHeap, kmh } from '../core/index.js';
import { HS_LIMIT_KMH } from './util.js';

const BUS_LANE_GAIN = 0.85;       // time factor of a bus on a bus lane
const MAX_CACHE = 16384;
const ID_SPAN = 2097152;          // node ids and tile indices stay below 2^21
const HS_LIMIT = kmh(HS_LIMIT_KMH);
const DIAG = TILE * SQRT2;
const H_EPS = 1 + 1 / 1024;       // tie-break: prefer nodes nearer the goal among equal f

export function createPathfinder(ctx) {
  const { state, net, G } = ctx;
  const N = G.N, NN = N * N;
  const world = state.world;
  const heap = new MinHeap(4096);

  // Graph search scratch, indexed by node id (road) or directed edge (rail: edge * 2 + side).
  let cap = 0, gCost = null, seen = null, done = null, prev = null, prevEdge = null, gen = 0;
  function reserve(n) {
    if (n <= cap) return;
    cap = Math.max(1024, n * 2);
    gCost = new Float64Array(cap); seen = new Uint32Array(cap); done = new Uint32Array(cap);
    prev = new Int32Array(cap); prevEdge = new Int32Array(cap);
    gen = 0;
  }
  function nextGen() {
    if (++gen === 0xffffffff) { seen.fill(0); done.fill(0); gen = 1; }
  }

  const caches = [new Map(), new Map()];      // per NET
  const vers = [-1, -1];
  const vmax = [1, 1];                        // fastest edge of each network (m/s): heuristic scale
  const comps = [null, null];                 // weak component label per node id
  const bfs = [];

  /** Drop what was derived from an older version of a network and relabel its components. */
  function sync(netId) {
    const v = netId === NET.ROAD ? state.ver.road : state.ver.rail;
    if (vers[netId] === v) return;
    vers[netId] = v;
    caches[netId].clear();
    const nodes = net.nodes, edges = net.edges;
    let comp = comps[netId];
    if (!comp || comp.length < nodes.length) comp = comps[netId] = new Int32Array(Math.max(1024, nodes.length * 2));
    else comp.fill(0);
    let top = 1, label = 0;
    for (let id = 1; id < nodes.length; id++) {
      const n0 = nodes[id];
      if (!n0 || n0.net !== netId || comp[id]) continue;
      comp[id] = ++label;
      bfs.length = 0; bfs.push(id);
      while (bfs.length) {
        const n = nodes[bfs.pop()];
        for (let i = 0; i < n.edges.length; i++) {
          const e = edges[n.edges[i]], m = e.a === n.id ? e.b : e.a;
          if (e.speed > top) top = e.speed;
          if (!comp[m]) { comp[m] = label; bfs.push(m); }
        }
      }
    }
    vmax[netId] = top;
  }

  function octile(dx, dy) {
    if (dx < 0) dx = -dx;
    if (dy < 0) dy = -dy;
    return dx > dy ? dx + dy * (SQRT2 - 1) : dy + dx * (SQRT2 - 1);
  }

  function emptyPath(from, ver) {
    return Object.freeze({ nodes: Int32Array.of(from), edges: new Int32Array(0), cum: new Float32Array(1), total: 0, time: 0, ver });
  }

  /** Fill a Path from parallel scratch lists that run from the goal back to the start. */
  const backNodes = [], backEdges = [];
  function makePath(hsCap, ver) {
    const n = backEdges.length, edges = net.edges;
    const pn = new Int32Array(n + 1), pe = new Int32Array(n), cum = new Float32Array(n + 1);
    let total = 0, time = 0;
    pn[0] = backNodes[n];
    for (let i = 0; i < n; i++) {
      const e = edges[backEdges[n - 1 - i]];
      pe[i] = e.id; pn[i + 1] = backNodes[n - 1 - i];
      total += e.len;
      time += e.len / (hsCap && e.speed > HS_LIMIT ? HS_LIMIT : e.speed);
      cum[i + 1] = total;
    }
    return Object.freeze({ nodes: pn, edges: pe, cum, total, time, ver });
  }

  // ------------------------------------------------------------------ road and tram
  function searchRoad(from, to, tramNeed, bus) {
    const nodes = net.nodes, edges = net.edges;
    reserve(nodes.length);
    nextGen();
    heap.clear();
    const goal = nodes[to], gx = goal.x, gy = goal.z;
    const hScale = (bus ? BUS_LANE_GAIN : 1) / vmax[NET.ROAD] * H_EPS;
    gCost[from] = 0; seen[from] = gen;
    heap.push(Math.hypot(nodes[from].x - gx, nodes[from].z - gy) * hScale, from);
    let found = false;
    while (heap.size > 0) {
      const cur = heap.pop();
      if (done[cur] === gen) continue;
      done[cur] = gen;
      if (cur === to) { found = true; break; }
      const n = nodes[cur], g = gCost[cur], list = n.edges;
      for (let i = 0; i < list.length; i++) {
        const e = edges[list[i]], fwd = e.a === cur;
        if (e.oneWay && !fwd) continue;
        if (e.tram < tramNeed) continue;
        const m = fwd ? e.b : e.a;
        if (done[m] === gen) continue;
        let c = e.len / e.speed;
        if (bus && e.busLane) c *= BUS_LANE_GAIN;
        const ng = g + c;
        if (seen[m] === gen && ng >= gCost[m]) continue;
        seen[m] = gen; gCost[m] = ng; prev[m] = cur; prevEdge[m] = e.id;
        const mn = nodes[m];
        heap.push(ng + Math.hypot(mn.x - gx, mn.z - gy) * hScale, m);
      }
    }
    if (!found) return null;
    backNodes.length = 0; backEdges.length = 0;
    for (let cur = to; cur !== from; cur = prev[cur]) { backNodes.push(cur); backEdges.push(prevEdge[cur]); }
    backNodes.push(from);
    return makePath(false, state.ver.road);
  }

  // ------------------------------------------------------------------ rail
  let railGoalX = 0, railGoalY = 0, railScale = 0, railElec = false, railHs = false;

  /** Push every edge a train may take from `nodeId` when it arrived heading dIn (-1: any). */
  function expandRail(nodeId, dIn, g, fromState) {
    const nodes = net.nodes, edges = net.edges, list = nodes[nodeId].edges;
    for (let i = 0; i < list.length; i++) {
      const e = edges[list[i]], fwd = e.a === nodeId;
      if (dIn >= 0) {
        let t = (fwd ? e.h : e.h + 128) - dIn & 255;
        if (t > 128) t = 256 - t;
        if (t > 36) continue;
      }
      if ((fwd ? e.sigBA : e.sigAB) === SIGNAL.ONEWAY) continue;
      if (railElec && !e.elec) continue;
      const s = e.id * 2 + (fwd ? 0 : 1);
      if (done[s] === gen) continue;
      const v = !railHs && e.speed > HS_LIMIT ? HS_LIMIT : e.speed;
      const ng = g + e.len / v;
      if (seen[s] === gen && ng >= gCost[s]) continue;
      seen[s] = gen; gCost[s] = ng; prev[s] = fromState;
      const m = nodes[fwd ? e.b : e.a];
      heap.push(ng + Math.hypot(m.x - railGoalX, m.z - railGoalY) * railScale, s);
    }
  }

  function searchRail(from, to, electric, hs, fromDir) {
    const nodes = net.nodes, edges = net.edges;
    reserve(edges.length * 2 + 2);
    nextGen();
    heap.clear();
    railGoalX = nodes[to].x; railGoalY = nodes[to].z;
    railScale = 1 / Math.min(vmax[NET.RAIL], hs ? Infinity : HS_LIMIT) * H_EPS;
    railElec = electric; railHs = hs;
    expandRail(from, fromDir, 0, -1);
    let goal = -1;
    while (heap.size > 0) {
      const s = heap.pop();
      if (done[s] === gen) continue;
      done[s] = gen;
      const e = edges[s >> 1], at = s & 1 ? e.a : e.b;
      if (at === to) { goal = s; break; }
      expandRail(at, s & 1 ? (e.h + 128) & 255 : e.h, gCost[s], s);
    }
    if (goal < 0) return null;
    backNodes.length = 0; backEdges.length = 0;
    for (let s = goal; s >= 0; s = prev[s]) {
      const e = edges[s >> 1];
      backNodes.push(s & 1 ? e.a : e.b); backEdges.push(e.id);
    }
    backNodes.push(from);
    return makePath(!hs, state.ver.rail);
  }

  /** @returns {object|null} Path */
  function findPath(mode, from, to, opts) {
    from |= 0; to |= 0;
    const nodes = net.nodes, a = nodes[from], b = nodes[to];
    if (!a || !b) return null;
    const rail = mode === MODE.RAIL, netId = rail ? NET.RAIL : NET.ROAD;
    if (!rail && mode !== MODE.ROAD && mode !== MODE.TRAM) return null;
    if (a.net !== netId || b.net !== netId) return null;
    sync(netId);
    const electric = !!(opts && opts.electric);
    let flags, fromDir = -1, tramNeed = 0, bus = false, hs = false;
    if (rail) {
      hs = !!(opts && opts.hs);
      // fromH: heading in 1/256 turns; fromDir: the same as a DIR8.
      if (opts && from !== to) {
        if (Number.isInteger(opts.fromH)) fromDir = opts.fromH & 255;
        else if (Number.isInteger(opts.fromDir)) fromDir = (opts.fromDir & 7) * 32;
      }
      flags = (electric ? 1 : 0) | (hs ? 2 : 0) | ((fromDir + 1) << 2);
    } else if (mode === MODE.TRAM) {
      tramNeed = electric ? TRAM.ELECTRIC : TRAM.TRACK;
      flags = 4 | (electric ? 1 : 0);
    } else {
      bus = !!(opts && opts.bus);
      flags = bus ? 2 : 0;
    }
    const cache = caches[netId], key = (flags * ID_SPAN + from) * ID_SPAN + to;
    let p = cache.get(key);
    if (p !== undefined) { hits++; return p; }
    misses++;
    if (from === to) p = emptyPath(from, vers[netId]);
    else if (comps[netId][from] !== comps[netId][to]) p = null;
    else p = rail ? searchRail(from, to, electric, hs, fromDir) : searchRoad(from, to, tramNeed, bus);
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(key, p);
    return p;
  }

  // ------------------------------------------------------------------ water
  let wG = null, wSeen = null, wDone = null, wPrev = null, wGen = 0;
  let navVer = -1, navCopy = null, wComp = null;
  const waterCache = new Map();
  const NX = [1, 1, 0, -1, -1, -1, 0, 1], NY = [0, 1, 1, 1, 0, -1, -1, -1];

  /** Water paths only depend on world.nav: keep them when the version moved but the grid did not. */
  function syncNav() {
    if (navVer === state.ver.nav) return;
    navVer = state.ver.nav;
    const nav = world.nav;
    if (navCopy) {
      let same = true;
      for (let i = 0; i < NN; i++) if (nav[i] !== navCopy[i]) { same = false; break; }
      if (same) return;
    } else navCopy = new Uint8Array(NN);
    navCopy.set(nav);
    waterCache.clear();
    wComp = null;
  }

  /** Label the bodies of navigable water (4-connected, which equals 8-connected without corner cutting). */
  function labelWater() {
    const nav = world.nav;
    wComp = new Int32Array(NN);
    let label = 0;
    for (let start = 0; start < NN; start++) {
      if (nav[start] !== 1 || wComp[start]) continue;
      wComp[start] = ++label;
      bfs.length = 0; bfs.push(start);
      while (bfs.length) {
        const ti = bfs.pop(), tx = ti % N;
        if (tx > 0 && nav[ti - 1] === 1 && !wComp[ti - 1]) { wComp[ti - 1] = label; bfs.push(ti - 1); }
        if (tx < N - 1 && nav[ti + 1] === 1 && !wComp[ti + 1]) { wComp[ti + 1] = label; bfs.push(ti + 1); }
        if (ti >= N && nav[ti - N] === 1 && !wComp[ti - N]) { wComp[ti - N] = label; bfs.push(ti - N); }
        if (ti < NN - N && nav[ti + N] === 1 && !wComp[ti + N]) { wComp[ti + N] = label; bfs.push(ti + N); }
      }
    }
  }

  function searchWater(from, to) {
    if (!wG) { wG = new Float64Array(NN); wSeen = new Uint32Array(NN); wDone = new Uint32Array(NN); wPrev = new Int32Array(NN); }
    if (++wGen === 0xffffffff) { wSeen.fill(0); wDone.fill(0); wGen = 1; }
    const nav = world.nav, g0 = wGen;
    const gx = to % N, gy = (to / N) | 0;
    heap.clear();
    wG[from] = 0; wSeen[from] = g0;
    heap.push(octile(from % N - gx, ((from / N) | 0) - gy) * TILE * H_EPS, from);
    let found = false;
    while (heap.size > 0) {
      const cur = heap.pop();
      if (wDone[cur] === g0) continue;
      wDone[cur] = g0;
      if (cur === to) { found = true; break; }
      const cx = cur % N, cy = (cur / N) | 0, g = wG[cur];
      for (let d = 0; d < 8; d++) {
        const x = cx + NX[d], y = cy + NY[d];
        if (x < 0 || y < 0 || x >= N || y >= N) continue;
        const ni = y * N + x;
        if (nav[ni] !== 1 || wDone[ni] === g0) continue;
        if ((d & 1) && (nav[cy * N + x] !== 1 || nav[y * N + cx] !== 1)) continue;
        const ng = g + (d & 1 ? DIAG : TILE);
        if (wSeen[ni] === g0 && ng >= wG[ni]) continue;
        wSeen[ni] = g0; wG[ni] = ng; wPrev[ni] = cur;
        heap.push(ng + octile(x - gx, y - gy) * TILE * H_EPS, ni);
      }
    }
    if (!found) return null;
    let n = 1;
    for (let t = to; t !== from; t = wPrev[t]) n++;
    const tiles = new Int32Array(n), cum = new Float32Array(n);
    let k = n - 1;
    for (let t = to; ; t = wPrev[t]) { tiles[k--] = t; if (t === from) break; }
    let total = 0;
    for (let i = 1; i < n; i++) {
      const d = tiles[i] - tiles[i - 1];
      total += d === 1 || d === -1 || d === N || d === -N ? TILE : DIAG;
      cum[i] = total;
    }
    return Object.freeze({ tiles, cum, total, ver: navVer });
  }

  /** @returns {object|null} WaterPath */
  function findWaterPath(from, to) {
    from |= 0; to |= 0;
    if (from < 0 || to < 0 || from >= NN || to >= NN) return null;
    const nav = world.nav;
    if (nav[from] !== 1 || nav[to] !== 1) return null;
    syncNav();
    const key = from * ID_SPAN + to;
    let p = waterCache.get(key);
    if (p !== undefined) { hits++; return p; }
    misses++;
    if (!wComp) labelWater();
    if (from === to) p = Object.freeze({ tiles: Int32Array.of(from), cum: new Float32Array(1), total: 0, ver: navVer });
    else if (wComp[from] !== wComp[to]) p = null;
    else p = searchWater(from, to);
    if (waterCache.size >= MAX_CACHE) waterCache.clear();
    waterCache.set(key, p);
    return p;
  }

  let hits = 0, misses = 0;
  function stats() { return { hits, misses, road: caches[NET.ROAD].size, rail: caches[NET.RAIL].size, water: waterCache.size }; }

  return { findPath, findWaterPath, stats };
}
