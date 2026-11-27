// World generation, part 1: the heightmap and everything wet (sea, lakes, rivers).
//
// All work happens on the vertex grid. A vertex is "marked" when it lies under a water surface:
//   g.wk[v] = WATER kind (0 = dry land), g.wl[v] = surface level there.
// A tile is water when any of its four corners is marked; its waterY is the lowest surface among
// them. Every other corner of a water tile is then lifted to at least that level, so water never
// stands higher than a neighbouring dry tile's shared edge (the "containment" rule terraforming
// keeps as well).
//
// Every phase is a generator yielding its own progress 0..1 after a bounded amount of work (never
// a clock: the sim has none), so the browser can keep painting while a large map is generated.

import {
  HEIGHT_STEP, MAX_HEIGHT, MIN_HEIGHT, TERRAFORM_MAX_STEP, WATER,
  rngFork, rngU32, rngFloat, rngRange, rngInt, rngIntRange,
  fbm2, ridged2, valueNoise2, smoothstep, MinHeap,
} from '../core/index.js';

const INV_STEP = 1 / HEIGHT_STEP;
/** Round a height to the terrain lattice. */
export function snap(y) { return Math.round(y * INV_STEP) * HEIGHT_STEP; }

/** Sea side bits: 0 = east (x = N), 1 = south (y = N), 2 = west, 3 = north. */
const SIDE_E = 1, SIDE_S = 2, SIDE_W = 4, SIDE_N = 8;

const RIVER_INCISION = 0.5;      // river surface sits this far below the valley floor
const RIVER_GRADE = 1;           // surface rise per vertex going upstream (stream course)...
const RIVER_CUT = 3;             // ...until the bed would lie this deep: then it climbs in rapids
const RIVER_GRADE_NAV = 0.25;    // the same in the navigable lower course
const RIVER_RAPIDS = 2;          // surface rise per vertex in rapids
const RIVER_MAX_GORGE = 6;       // a river starts where it would have to cut deeper than this
const RIVER_NAV_GORGE = 4;       // the navigable course ends where it would cut deeper than this
const LAKE_MAX_DAM = 1.5;        // a hollow whose rim would need raising by more than this stays dry
/**
 * A river that comes this close to an older one falls into it: vertex offsets within two rows and
 * columns and at most three steps away, nearest first. (Two courses side by side at different
 * levels would leave a wall of water between them.)
 */
const NEAR_RIVER = [];
for (let d = 1; d <= 3; d++) {
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if (Math.abs(dx) + Math.abs(dy) === d) NEAR_RIVER.push(dx, dy);
}
/** Bed depth below the surface by Chebyshev distance from the centre line, per river radius. */
const RIVER_DEPTHS = [[0.75], [3.5, 2.25], [4.5, 3.5, 2.25]];

/**
 * Scratch shared by all generation phases.
 * @param {object} state
 */
export function createGen(state) {
  const world = state.world, N = world.size, S = N + 1;
  return {
    state, world, opt: state.options, N, S, nv: S * S, nt: N * N,
    h: world.heightV,
    rng: state.rng,                    // only ever forked, never advanced
    wk: new Uint8Array(S * S),         // WATER kind per marked vertex
    wl: new Float32Array(S * S),       // surface level per marked vertex
    q: new Int32Array(S * S),          // queue / stack scratch
    F: null,                           // depression-filled surface (priority flood)
    parent: null,                      // flood tree: next vertex on the way to the outlet
    seaSide: 0,
    hasSea: false,
    lakeCount: 0,
  };
}

/** Steepest generated relief: a little under the terraform limit, so later lifts die out downhill. */
const RELIEF_STEP = TERRAFORM_MAX_STEP - 0.5;

/**
 * Lower every vertex that stands more than `step` above a 4-neighbour or more than 1.41 x step above
 * a diagonal one (rounded to the height lattice). Two raster sweeps give the exact result (a
 * min-plus transform with an octagonal cone), so one call is enough.
 */
export function limitSlopes(h, S, step) {
  const diag = Math.ceil(step * Math.SQRT2 * INV_STEP) * HEIGHT_STEP;
  for (let y = 0; y < S; y++) {
    for (let x = 0, i = y * S; x < S; x++, i++) {
      let v = h[i];
      if (x > 0 && h[i - 1] + step < v) v = h[i - 1] + step;
      if (y > 0) {
        if (h[i - S] + step < v) v = h[i - S] + step;
        if (x > 0 && h[i - S - 1] + diag < v) v = h[i - S - 1] + diag;
        if (x < S - 1 && h[i - S + 1] + diag < v) v = h[i - S + 1] + diag;
      }
      h[i] = v;
    }
  }
  for (let y = S - 1; y >= 0; y--) {
    for (let x = S - 1, i = y * S + x; x >= 0; x--, i--) {
      let v = h[i];
      if (x < S - 1 && h[i + 1] + step < v) v = h[i + 1] + step;
      if (y < S - 1) {
        if (h[i + S] + step < v) v = h[i + S] + step;
        if (x < S - 1 && h[i + S + 1] + diag < v) v = h[i + S + 1] + diag;
        if (x > 0 && h[i + S - 1] + diag < v) v = h[i + S - 1] + diag;
      }
      h[i] = v;
    }
  }
}

// ------------------------------------------------------------------------------------ elevation
/**
 * Raw relief: a warped continental field tilted towards the sea side(s), a sea level chosen by
 * quantile so `options.water` controls the sea area, then plains, hill country and ridged
 * mountains scaled by `options.hilliness`.
 */
export function* genElevation(g) {
  const { N, S, nv, h, opt } = g;
  const rng = rngFork(g.rng, 11);
  const seed = () => rngU32(rng) | 0;
  const sWx = seed(), sWy = seed(), sCont = seed(), sDet = seed(), sHill = seed(), sHillReg = seed();
  const sMtn = seed(), sMtnReg = seed(), sRough = seed(), sBowl = seed();
  const hill = opt.hilliness, water = opt.water;

  const roll = rngFloat(rng), first = rngInt(rng, 4);
  let sides;
  if (water > 0.7 && roll < 0.3) sides = 15;                                        // island
  else if (roll < 0.42) sides = 1 << first;                                         // one coast
  else if (roll < 0.8) sides = (1 << first) | (1 << ((first + 1) & 3));             // corner sea
  else if (roll < 0.92) sides = 15 & ~(1 << first);                                 // peninsula
  else sides = (1 << first) | (1 << ((first + 2) & 3));                             // two coasts
  g.seaSide = sides & (1 << first) ? first : (first + 1) & 3;
  const reach = rngRange(rng, 0.42, 0.72);

  const e = new Float32Array(nv), wxs = new Float32Array(nv), wys = new Float32Array(nv);
  let lo = Infinity, hi = -Infinity;
  for (let vy = 0; vy <= N; vy++) {
    const fy = vy / N;
    for (let vx = 0; vx <= N; vx++) {
      const i = vy * S + vx, fx = vx / N;
      const wx = fbm2(sWx, vx / 130, vy / 130, 2), wy = fbm2(sWy, vx / 130, vy / 130, 2);
      wxs[i] = wx; wys[i] = wy;
      const px = vx + wx * 22, py = vy + wy * 22;
      let coast = 0, c;
      if (sides & SIDE_E) { c = 1 - smoothstep(0, reach, 1 - fx + wx * 0.07); if (c > coast) coast = c; }
      if (sides & SIDE_S) { c = 1 - smoothstep(0, reach, 1 - fy + wy * 0.07); if (c > coast) coast = c; }
      if (sides & SIDE_W) { c = 1 - smoothstep(0, reach, fx + wx * 0.07); if (c > coast) coast = c; }
      if (sides & SIDE_N) { c = 1 - smoothstep(0, reach, fy + wy * 0.07); if (c > coast) coast = c; }
      const v = 0.6 * fbm2(sCont, px / 118, py / 118, 4) + 0.16 * fbm2(sDet, px / 34, py / 34, 3) - 1.2 * coast;
      e[i] = v;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if ((vy & 7) === 7) yield 0.4 * vy / N;
  }

  // Sea level = the elevation quantile that puts the wanted share of the map under water.
  const seaFrac = water < 0.02 ? 0 : 0.36 * Math.pow(water, 1.2);
  let t = lo - 0.05;
  if (seaFrac > 0) {
    const BINS = 2048, hist = new Uint32Array(BINS), scale = (BINS - 1) / (hi - lo || 1);
    for (let i = 0; i < nv; i++) hist[((e[i] - lo) * scale) | 0]++;
    const target = seaFrac * nv;
    let acc = 0, b = 0;
    for (; b < BINS && acc + hist[b] <= target; b++) acc += hist[b];
    t = lo + b / scale;
  }

  const hillAmp = 4 + 70 * hill, mtnAmp = 20 + 330 * Math.pow(hill, 1.3);
  const plain = 0.5 + 0.7 * hill, roughAmp = 0.3 + 0.5 * hill;
  for (let vy = 0; vy <= N; vy++) {
    for (let vx = 0; vx <= N; vx++) {
      const i = vy * S + vx;
      const l = e[i] - t;
      let y;
      if (l < 0) {
        y = -Math.min(34, 0.75 + 30 * Math.pow(-l, 1.15));
      } else {
        const px = vx + wxs[i] * 22, py = vy + wys[i] * 22;
        y = (1 + 12 * Math.pow(l, 1.15)) * plain;
        const hillReg = smoothstep(-0.3, 0.15, 0.8 * fbm2(sHillReg, px / 90, py / 90, 2) + (hill - 0.5) * 0.9);
        const hmask = smoothstep(0.02, 0.28, l) * hillReg;
        if (hmask > 0.002) y += Math.pow(fbm2(sHill, px / 34, py / 34, 4) * 0.5 + 0.5, 1.5) * hillAmp * hmask;
        const mmask = smoothstep(0.02, 0.4, 0.8 * fbm2(sMtnReg, px / 115, py / 115, 2) + (hill - 0.5) * 0.8) * smoothstep(0.1, 0.5, l);
        if (mmask > 0.002) { const r = ridged2(sMtn, px / 92, py / 92, 4); y += r * r * mtnAmp * mmask; }
        y += fbm2(sRough, vx / 7.5, vy / 7.5, 2) * roughAmp * smoothstep(0, 0.2, l);
        if (y > 240) y = 240 + 75 * (1 - Math.exp(-(y - 240) / 75));
        if (y < 0.25) y = 0.25;
      }
      h[i] = y;
    }
    if ((vy & 7) === 7) yield 0.4 + 0.5 * vy / N;
  }

  // Hollows that the flood later turns into lakes.
  let bowls = water < 0.08 ? 0 : Math.round(Math.pow(N / 64, 1.5) * (0.15 + 0.5 * water) * rngRange(rng, 0.6, 1.4));
  for (let tries = bowls * 30; bowls > 0 && tries > 0; tries--) {
    const R = rngRange(rng, 5, 11) * (0.8 + N / 640), D = rngRange(rng, 4, 9);
    const m = Math.ceil(R * 1.4) + 3;
    if (N < 2 * m + 4) break;
    const cx = rngIntRange(rng, m, N - m), cy = rngIntRange(rng, m, N - m);
    const hc = h[cy * S + cx];
    if (hc < 3 || hc > 80 || e[cy * S + cx] - t < 0.15) continue;
    const r = Math.round(R);
    const a = h[cy * S + cx - r], b = h[cy * S + cx + r], c = h[(cy - r) * S + cx], d = h[(cy + r) * S + cx];
    if (Math.max(a, b, c, d, hc) - Math.min(a, b, c, d, hc) > D * 0.8 || Math.min(a, b, c, d) < 1) continue;
    for (let y = cy - m + 2; y <= cy + m - 2; y++) {
      for (let x = cx - m + 2; x <= cx + m - 2; x++) {
        const rr = R * (1 + 0.3 * valueNoise2(sBowl, x / 6, y / 6));
        const dd = Math.hypot(x - cx, y - cy) / rr;
        if (dd < 1) { const k = 1 - dd * dd; h[y * S + x] -= D * k * k; }
      }
    }
    bowls--;
  }

  for (let i = 0; i < nv; i++) {
    const y = snap(h[i]);
    h[i] = y > MAX_HEIGHT ? MAX_HEIGHT : y < MIN_HEIGHT ? MIN_HEIGHT : y;
  }
  limitSlopes(h, S, RELIEF_STEP);
  yield 0.95;
  ensureSeaAtEdge(g);
  yield 1;
}

/** SPEC 3.3: with water > 0.15 the sea must reach a map edge. Carve a bay if the relief left none. */
function ensureSeaAtEdge(g) {
  const { N, S, h, opt } = g;
  if (opt.water <= 0.15) return;
  for (let k = 0; k <= N; k++) {
    if (h[k] < 0 || h[N * S + k] < 0 || h[k * S] < 0 || h[k * S + N] < 0) return;
  }
  const side = g.seaSide, depth = Math.max(6, N * 0.14);
  for (let vy = 0; vy <= N; vy++) {
    for (let vx = 0; vx <= N; vx++) {
      const dist = side === 0 ? N - vx : side === 1 ? N - vy : side === 2 ? vx : vy;
      if (dist >= depth) continue;
      const along = (side & 1 ? vx : vy) / N;
      const p = smoothstep(0.15, 0.35, along) * (1 - smoothstep(0.65, 0.85, along));
      const i = vy * S + vx;
      const nh = h[i] + (-9 * Math.pow(1 - dist / depth, 1.5) - h[i]) * p;
      if (nh < h[i]) h[i] = snap(nh);
    }
  }
  limitSlopes(h, S, RELIEF_STEP);
}

// ------------------------------------------------------------------------------------ sea, lakes
/**
 * Priority flood from the sea (or from the whole border when there is none) over max(h, 0). It
 * yields the filled surface F and a tree of parent pointers along which every vertex drains.
 * Then: mark the sea, shape its shelf, and turn each enclosed hollow into a lake or fill it.
 */
export function* genWater(g) {
  const { N, S, nv, h, wk, wl, opt, q } = g;
  const rng = rngFork(g.rng, 23);
  const F = g.F = new Float32Array(nv);
  const parent = g.parent = new Int32Array(nv).fill(-2);
  const heap = new MinHeap(8192);

  let seeds = 0;
  for (let pass = 0; pass < 2 && seeds === 0; pass++) {
    for (let k = 0; k <= N; k++) {
      for (let s = 0; s < 4; s++) {
        const i = s === 0 ? k : s === 1 ? N * S + k : s === 2 ? k * S : k * S + N;
        if (parent[i] !== -2 || (pass === 0 && !(h[i] < 0))) continue;
        F[i] = h[i] > 0 ? h[i] : 0;
        parent[i] = -1;
        heap.push(F[i], i);
        seeds++;
      }
    }
  }
  // Keys grow by a hair per step across level ground, so flats and filled hollows drain along the
  // shortest way to their outlet instead of wandering (the offset never reaches one height step).
  const TIE = 1e-5;
  let pops = 0;
  while (heap.size > 0) {
    const v = heap.pop(), fv = F[v], kv = heap.topKey + TIE, vx = v % S;
    if (vx > 0 && parent[v - 1] === -2) {
      const w = v - 1, hw = h[w] > 0 ? h[w] : 0;
      F[w] = hw > fv ? hw : fv; parent[w] = v; heap.push(hw > kv ? hw : kv, w);
    }
    if (vx < N && parent[v + 1] === -2) {
      const w = v + 1, hw = h[w] > 0 ? h[w] : 0;
      F[w] = hw > fv ? hw : fv; parent[w] = v; heap.push(hw > kv ? hw : kv, w);
    }
    if (v >= S && parent[v - S] === -2) {
      const w = v - S, hw = h[w] > 0 ? h[w] : 0;
      F[w] = hw > fv ? hw : fv; parent[w] = v; heap.push(hw > kv ? hw : kv, w);
    }
    if (v < nv - S && parent[v + S] === -2) {
      const w = v + S, hw = h[w] > 0 ? h[w] : 0;
      F[w] = hw > fv ? hw : fv; parent[w] = v; heap.push(hw > kv ? hw : kv, w);
    }
    if ((++pops & 16383) === 0) yield 0.7 * pops / nv;
  }

  let sea = 0;
  for (let i = 0; i < nv; i++) if (h[i] < 0 && F[i] === 0) { wk[i] = WATER.SEA; wl[i] = 0; sea++; }
  g.hasSea = sea > 0;
  yield 0.75;

  // Enclosed hollows: connected vertices lying below their spill level (F is constant on each).
  const comp = new Int32Array(nv);
  const areas = [0], depths = [0], dams = [0];
  for (let i = 0; i < nv; i++) {
    if (comp[i] !== 0 || wk[i] !== 0 || !(F[i] > h[i])) continue;
    const id = areas.length;
    let area = 0, maxD = 0, dam = 0, sp = 0;
    q[sp++] = i; comp[i] = id;
    while (sp > 0) {
      const v = q[--sp], vx = v % S, vy = (v / S) | 0;
      area++;
      if (F[v] - h[v] > maxD) maxD = F[v] - h[v];
      // The surface may not stand above the ground around it: how far would the rim have to rise?
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const x = vx + dx, y = vy + dy;
          if (x >= 0 && y >= 0 && x <= N && y <= N && F[v] - F[y * S + x] > dam) dam = F[v] - F[y * S + x];
        }
      }
      if (vx > 0) { const w = v - 1; if (comp[w] === 0 && wk[w] === 0 && F[w] > h[w]) { comp[w] = id; q[sp++] = w; } }
      if (vx < N) { const w = v + 1; if (comp[w] === 0 && wk[w] === 0 && F[w] > h[w]) { comp[w] = id; q[sp++] = w; } }
      if (v >= S) { const w = v - S; if (comp[w] === 0 && wk[w] === 0 && F[w] > h[w]) { comp[w] = id; q[sp++] = w; } }
      if (v < nv - S) { const w = v + S; if (comp[w] === 0 && wk[w] === 0 && F[w] > h[w]) { comp[w] = id; q[sp++] = w; } }
    }
    areas.push(area); depths.push(maxD); dams.push(dam);
  }
  const order = [];
  for (let id = 1; id < areas.length; id++) order.push(id);
  order.sort((a, b) => areas[b] - areas[a] || a - b);
  const keep = new Uint8Array(areas.length);
  let budget = nv * 0.07 * opt.water;
  if (opt.water >= 0.04) {
    for (const id of order) {
      if (areas[id] < 12 || depths[id] < 1.5 || dams[id] > LAKE_MAX_DAM || areas[id] > budget) continue;
      if (areas[id] < 40 && rngFloat(rng) > 0.25 + 0.6 * opt.water) continue;
      keep[id] = 1;
      budget -= areas[id];
      g.lakeCount++;
    }
  }
  for (let i = 0; i < nv; i++) {
    const id = comp[i];
    if (id === 0) continue;
    if (keep[id]) { wk[i] = WATER.LAKE; wl[i] = F[i]; } else h[i] = F[i];
  }
  yield 0.9;

  // Sea shelf: depth grows steadily away from the shore, so ships get deep water two tiles out
  // and the coast never drops off a cliff.
  if (sea > 0) {
    const dist = new Uint8Array(nv);
    let head = 0, tail = 0;
    for (let i = 0; i < nv; i++) {
      if (wk[i] !== WATER.SEA) continue;
      const vx = i % S;
      if ((vx > 0 && wk[i - 1] !== WATER.SEA) || (vx < N && wk[i + 1] !== WATER.SEA)
        || (i >= S && wk[i - S] !== WATER.SEA) || (i < nv - S && wk[i + S] !== WATER.SEA)) { dist[i] = 1; q[tail++] = i; }
    }
    while (head < tail) {
      const v = q[head++], vx = v % S, d = dist[v] < 250 ? dist[v] + 1 : 250;
      if (vx > 0 && wk[v - 1] === WATER.SEA && dist[v - 1] === 0) { dist[v - 1] = d; q[tail++] = v - 1; }
      if (vx < N && wk[v + 1] === WATER.SEA && dist[v + 1] === 0) { dist[v + 1] = d; q[tail++] = v + 1; }
      if (v >= S && wk[v - S] === WATER.SEA && dist[v - S] === 0) { dist[v - S] = d; q[tail++] = v - S; }
      if (v < nv - S && wk[v + S] === WATER.SEA && dist[v + S] === 0) { dist[v + S] = d; q[tail++] = v + S; }
    }
    for (let i = 0; i < nv; i++) {
      const d = dist[i];
      if (d === 0) continue;                       // open sea far from any shore keeps its depth
      const min = Math.min(0.5 + 1.25 * d, 6.75), max = 2.5 * d;
      const depth = -h[i];
      h[i] = -(depth < min ? min : depth > max ? max : depth);
    }
  }
  yield 1;
}

// ------------------------------------------------------------------------------------ rivers
/**
 * Rivers start in the upper half of the land and follow the drainage tree to the sea, a lake or
 * an older river. The surface is solved from the mouth upwards with a capped gradient, so steep
 * valleys become gorges instead of staircases; the lower course is wide and deep enough to sail.
 */
export function* genRivers(g) {
  const { N, S, nv, h, wk, wl, F, parent, opt, world } = g;
  const rng = rngFork(g.rng, 31);
  world.rivers = [];
  let want = opt.water < 0.08 ? 0 : Math.round(Math.pow(N / 64, 1.2) * (0.3 + 1.4 * opt.water));
  if (N < 96) want = Math.min(want, opt.water > 0.4 ? 1 : 0);
  if (want === 0 || (!g.hasSea && g.lakeCount === 0)) { yield 1; return; }

  // Drain direction: steepest descent on the filled surface, the flood tree on flats and in lakes.
  const next = (v) => {
    if (wk[v] === WATER.LAKE) return parent[v];
    const vx = v % S;
    let best = -1, bf = F[v];
    if (vx > 0 && F[v - 1] < bf) { bf = F[v - 1]; best = v - 1; }
    if (vx < N && F[v + 1] < bf) { bf = F[v + 1]; best = v + 1; }
    if (v >= S && F[v - S] < bf) { bf = F[v - S]; best = v - S; }
    if (v < nv - S && F[v + S] < bf) { bf = F[v + S]; best = v + S; }
    return best >= 0 ? best : parent[v];
  };

  // Median height of the dry land: sources lie above it.
  let top = 0;
  for (let i = 0; i < nv; i++) if (wk[i] === 0 && F[i] > top) top = F[i];
  const hist = new Uint32Array(512);
  let land = 0;
  for (let i = 0; i < nv; i++) if (wk[i] === 0) { hist[Math.min(511, (F[i] / (top || 1) * 511) | 0)]++; land++; }
  let acc = 0, bin = 0;
  for (; bin < 512 && acc + hist[bin] < land * 0.5; bin++) acc += hist[bin];
  const minSource = bin / 511 * top;

  // Centre-line vertices of all rivers, in the order they were traced.
  const cV = [], cS = [], cNav = [], cRun = [], cFlow = [], cNext = [];
  const rIdx = new Int32Array(nv).fill(-1);
  const mouths = [];                               // extra stamps inside the sea / lakes: v, level, river entry
  const sources = [];
  const cap = Math.min(nv, 8 * N), pv = new Int32Array(cap), ps = new Float32Array(cap), pn = new Uint8Array(cap);
  const margin = Math.min(10, N >> 2), minLen = Math.max(14, Math.round(N / 10)), spacing = N / 7;
  const END_SEA = 1, END_RIVER = 2, END_LAKE = 3;

  let made = 0;
  for (let attempt = want * 60; attempt > 0 && made < want; attempt--) {
    const sx = rngIntRange(rng, margin, N - margin), sy = rngIntRange(rng, margin, N - margin);
    let v = sy * S + sx;
    if (wk[v] !== 0 || rIdx[v] >= 0 || F[v] < minSource) continue;
    let close = false;
    for (let k = 0; k < sources.length; k += 2) {
      if (Math.abs(sources[k] - sx) < spacing && Math.abs(sources[k + 1] - sy) < spacing) { close = true; break; }
    }
    if (close) continue;

    let m = 0, end = 0, term = -1;
    for (;;) {
      if (wk[v] === WATER.SEA) { end = END_SEA; term = v; break; }
      if (rIdx[v] >= 0) { end = END_RIVER; term = v; break; }
      if (m === cap) break;
      pv[m++] = v;
      if (wk[v] === 0) {
        const vx = v % S, vy = (v / S) | 0;
        let join = -1;
        for (let k = 0; k < NEAR_RIVER.length && join < 0; k += 2) {
          const x = vx + NEAR_RIVER[k], y = vy + NEAR_RIVER[k + 1];
          if (x >= 0 && y >= 0 && x <= N && y <= N && rIdx[y * S + x] >= 0) join = y * S + x;
        }
        if (join >= 0) {
          // Walk the last steps across to it.
          let x = vx, y = vy;
          const jx = join % S, jy = (join / S) | 0;
          for (;;) {
            if (Math.abs(jx - x) >= Math.abs(jy - y)) x += Math.sign(jx - x); else y += Math.sign(jy - y);
            const u = y * S + x;
            if (rIdx[u] >= 0 || m === cap) { end = END_RIVER; term = u; break; }
            if (wk[u] === WATER.SEA) { end = END_SEA; term = u; break; }
            pv[m++] = u;
          }
          if (rIdx[term] < 0 && end === END_RIVER) end = 0;      // ran out of room: no river
          break;
        }
      }
      const nx = next(v);
      if (nx < 0) break;                           // drained off the map edge
      v = nx;
    }
    if (end === 0) {
      // No sea to reach: the river may only end in the last lake on its way.
      let a = -1;
      for (let i = m - 1; i >= 0; i--) {
        if (wk[pv[i]] === WATER.LAKE) { a = i; while (a > 0 && wk[pv[a - 1]] === WATER.LAKE) a--; break; }
      }
      if (a < 1) continue;
      end = END_LAKE; term = pv[a]; m = a;
    }
    if (m < minLen) continue;

    const confluence = end === END_RIVER ? rIdx[term] : -1;
    let navLen = end === END_SEA ? Math.max(8, Math.round(m * 0.5))
      : end === END_LAKE ? Math.round(m * 0.4)
        : cNav[confluence] ? Math.round(m * 0.3) : 0;
    let cur = end === END_RIVER ? cS[confluence] : end === END_LAKE ? wl[term] : 0;
    // A wide river's bed reaches two vertices out: a stream comes in level across it.
    const slack = end === END_RIVER && cNav[confluence] ? 2 : 0;
    let start = 0;
    for (let i = m - 1; i >= 0; i--) {
      const u = pv[i];
      if (wk[u] === WATER.LAKE) { cur = wl[u]; ps[i] = cur; pn[i] = m - 1 - i < navLen ? 1 : 0; continue; }
      let nav = m - 1 - i < navLen;
      if (nav && h[u] - RIVER_INCISION - (cur + RIVER_GRADE_NAV) > RIVER_NAV_GORGE) { nav = false; navLen = 0; }
      const calm = nav || m - 1 - i < slack;
      let s = Math.min(h[u] - RIVER_INCISION, cur + (calm ? RIVER_GRADE_NAV : RIVER_GRADE));
      if (!calm && h[u] - s > RIVER_CUT) s = Math.min(h[u] - RIVER_CUT, cur + RIVER_RAPIDS);
      const weir = i > 0 && wk[pv[i - 1]] === WATER.LAKE;                              // lake outlet
      if (weir) s = Math.min(h[u], wl[pv[i - 1]]);
      if (s < cur) s = cur;                         // never below the water it runs into
      if (!weir && h[u] - s > RIVER_MAX_GORGE) { start = i + 1; break; }
      cur = s; ps[i] = s; pn[i] = nav ? 1 : 0;
    }
    // Below a weir the solved surface can lie far under the lake: come down in rapids, not in one fall.
    for (let i = Math.max(start, 1), rapids = false; i < m - 1; i++) {
      const d = pv[i + 1];
      if (wk[pv[i]] === WATER.LAKE || wk[d] === WATER.LAKE) { rapids = false; continue; }
      if (wk[pv[i - 1]] === WATER.LAKE) rapids = true;
      if (!rapids) continue;
      const s = Math.min(ps[i] - RIVER_RAPIDS, h[d] - RIVER_INCISION);
      if (s > ps[i + 1]) { ps[i + 1] = s; pn[i + 1] = 0; } else rapids = false;
    }
    while (start < m && wk[pv[start]] === WATER.LAKE) start++;
    let len = 0, navCount = 0;
    for (let i = start; i < m; i++) if (wk[pv[i]] !== WATER.LAKE) { len++; navCount += pn[i]; }
    if (len < minLen) continue;

    const entry = cV.length;
    let prev = -1, run = 0;
    for (let i = start; i < m; i++) {
      const u = pv[i];
      if (wk[u] === WATER.LAKE) { if (pn[i]) mouths.push(u, wl[u], entry); continue; }
      const idx = cV.length;
      run = pn[i] ? run + 1 : 0;
      cV.push(u); cS.push(ps[i]); cNav.push(pn[i]); cRun.push(run); cFlow.push(1); cNext.push(-1);
      rIdx[u] = idx;
      if (prev >= 0) cNext[prev] = idx;
      prev = idx;
    }
    if (end === END_RIVER) {
      cNext[prev] = confluence;
      for (let k = confluence; k >= 0; k = cNext[k]) cFlow[k]++;
    } else if (navCount > 0) {
      // Dredge a channel out into the deep water: follow the bed downhill for a few vertices.
      let u = term;
      for (let k = 0; k < 10 && u >= 0; k++) {
        mouths.push(u, wl[u], prev);
        if (h[u] <= wl[u] - 4.5) break;
        const ux = u % S;
        let best = -1, bh = h[u];
        if (ux > 0 && wk[u - 1] === wk[term] && h[u - 1] < bh) { bh = h[u - 1]; best = u - 1; }
        if (ux < N && wk[u + 1] === wk[term] && h[u + 1] < bh) { bh = h[u + 1]; best = u + 1; }
        if (u >= S && wk[u - S] === wk[term] && h[u - S] < bh) { bh = h[u - S]; best = u - S; }
        if (u < nv - S && wk[u + S] === wk[term] && h[u + S] < bh) { bh = h[u + S]; best = u + S; }
        u = best;
      }
    }
    sources.push(sx, sy);
    const head = pv[start];
    world.rivers.push({
      sx: Math.min(N - 1, head % S), sy: Math.min(N - 1, (head / S) | 0),
      mx: Math.min(N - 1, term % S), my: Math.min(N - 1, (term / S) | 0),
      len, nav: navCount, into: end === END_SEA ? 'sea' : end === END_LAKE ? 'lake' : 'river',
    });
    made++;
    yield 0.8 * made / want;
  }

  // The navigable course widens over its first vertices, so its deep bed does not undercut the stream above.
  const radiusOf = (k) => (cNav[k] ? Math.min(cFlow[k] >= 2 ? 2 : 1, cRun[k] - 1) : 0);
  for (let k = 0; k < cV.length; k++) stampRiver(g, cV[k], cS[k], radiusOf(k));
  for (let k = 0; k < mouths.length; k += 3) stampRiver(g, mouths[k], mouths[k + 1], Math.max(1, radiusOf(mouths[k + 2])));
  yield 1;
}

/** Lower the bed around one centre-line vertex and mark the vertices as river water. */
function stampRiver(g, v, level, r) {
  const { S, h, wk, wl } = g;
  const cx = v % S, cy = (v / S) | 0, depths = RIVER_DEPTHS[r];
  for (let dy = -r; dy <= r; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= S) continue;
    for (let dx = -r; dx <= r; dx++) {
      const x = cx + dx;
      if (x < 0 || x >= S) continue;
      const w = y * S + x, depth = depths[Math.max(Math.abs(dx), Math.abs(dy))];
      if (wk[w] === WATER.SEA || wk[w] === WATER.LAKE) {
        // Standing water keeps its level; only the bed is dredged where the river meets it.
        if (level <= wl[w] + 0.5 && h[w] > wl[w] - depth) h[w] = wl[w] - depth;
        continue;
      }
      if (wk[w] === WATER.RIVER) { if (level < wl[w]) wl[w] = level; } else { wk[w] = WATER.RIVER; wl[w] = level; }
      if (h[w] > wl[w] - depth) h[w] = wl[w] - depth;
    }
  }
}

// ------------------------------------------------------------------------------------ tiles
/** Final relief pass and the per-tile water arrays. After this the wet part of the map is frozen. */
export function* finishWater(g) {
  const { N, S, nv, h, wk, wl, world, q } = g;
  const water = world.water, waterY = world.waterY;
  limitSlopes(h, S, TERRAFORM_MAX_STEP);
  yield 0.3;
  for (let i = 0; i < nv; i++) if (wk[i] === 0 && h[i] < 0) h[i] = 0;

  let tail = 0;
  for (let ty = 0; ty < N; ty++) {
    for (let tx = 0; tx < N; tx++) {
      const i = ty * S + tx, ti = ty * N + tx;
      let kind = 0, level = Infinity;
      for (let c = 0; c < 4; c++) {
        const v = c === 0 ? i : c === 1 ? i + 1 : c === 2 ? i + S : i + S + 1;
        const k = wk[v];
        if (k === 0) continue;
        if (kind === 0 || k < kind) kind = k;
        if (wl[v] < level) level = wl[v];
      }
      water[ti] = kind;
      if (kind === 0) { waterY[ti] = 0; continue; }
      if (kind === WATER.SEA) level = 0;
      waterY[ti] = level;
      for (let c = 0; c < 4; c++) {
        const v = c === 0 ? i : c === 1 ? i + 1 : c === 2 ? i + S : i + S + 1;
        if (wk[v] === 0 && h[v] < level) { h[v] = level; q[tail++ % nv] = v; }
      }
    }
  }
  yield 0.7;
  // Banks that had to be lifted drag the land behind them up so no cliff is left. A bed may rise
  // too, as long as it stays under its own surface.
  const lift = (w, min) => {
    if (h[w] >= min) return;
    if (wk[w] !== 0) {
      const top = wl[w] - 0.5;
      if (h[w] >= top) return;
      h[w] = min < top ? min : top;
    } else h[w] = min;
    q[tail++ % nv] = w;
  };
  for (let head = 0; head < tail && head < 8 * nv; head++) {
    const v = q[head % nv], vx = v % S, min = h[v] - TERRAFORM_MAX_STEP;
    if (vx > 0) lift(v - 1, min);
    if (vx < N) lift(v + 1, min);
    if (v >= S) lift(v - S, min);
    if (v < nv - S) lift(v + S, min);
  }
  yield 0.85;
  settleBanks(g);
  yield 1;
}

/**
 * A bed held under its surface can still lie more than a step below a lifted bank (where two
 * stretches of water at different levels meet). Bring such banks down as far as the water they
 * hold allows, and let the land behind them follow.
 */
function settleBanks(g) {
  const { N, S, nv, h, wk, world, q } = g;
  const water = world.water, waterY = world.waterY;
  const floorOf = (v) => {
    const vx = v % S, vy = (v / S) | 0;
    // Only a vertex between water and dry land has to hold the water up.
    let f = MIN_HEIGHT, dry = false;
    for (let c = 0; c < 4; c++) {
      const tx = vx - (c & 1), ty = vy - (c >> 1);
      if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
      const ti = ty * N + tx;
      if (water[ti] === WATER.NONE) dry = true;
      else if (waterY[ti] > f) f = waterY[ti];
    }
    return dry ? f : MIN_HEIGHT;
  };
  let tail = 0;
  const steepAt = (v) => {
    const vx = v % S, lo = Math.min(
      vx > 0 ? h[v - 1] : Infinity, vx < N ? h[v + 1] : Infinity,
      v >= S ? h[v - S] : Infinity, v < nv - S ? h[v + S] : Infinity);
    return h[v] - lo > TERRAFORM_MAX_STEP + 1e-6 ? lo : NaN;
  };
  const highest = (v) => {
    const vx = v % S;
    return Math.max(vx > 0 ? h[v - 1] : -Infinity, vx < N ? h[v + 1] : -Infinity,
      v >= S ? h[v - S] : -Infinity, v < nv - S ? h[v + S] : -Infinity);
  };
  const push = (v) => {
    const vx = v % S;
    q[tail++ % nv] = v;
    if (vx > 0) q[tail++ % nv] = v - 1;
    if (vx < N) q[tail++ % nv] = v + 1;
    if (v >= S) q[tail++ % nv] = v - S;
    if (v < nv - S) q[tail++ % nv] = v + S;
  };
  // Raising a vertex never lets water out, so where a bank may not come down, the low side rises.
  const raise = (u, min) => { if (h[u] < min) { h[u] = min; push(u); } };
  for (let v = 0; v < nv; v++) if (!Number.isNaN(steepAt(v))) q[tail++] = v;
  for (let head = 0; head < tail && head < 4 * nv; head++) {
    const v = q[head % nv], lo = steepAt(v);
    if (Number.isNaN(lo)) continue;
    // Coming down never makes the vertex too low for its highest neighbour.
    const y = wk[v] === 0 ? Math.max(lo + TERRAFORM_MAX_STEP, floorOf(v), highest(v) - TERRAFORM_MAX_STEP) : h[v];
    if (y < h[v]) h[v] = y;
    if (Number.isNaN(steepAt(v))) { push(v); continue; }
    const min = h[v] - TERRAFORM_MAX_STEP, vx = v % S;
    if (vx > 0) raise(v - 1, min);
    if (vx < N) raise(v + 1, min);
    if (v >= S) raise(v - S, min);
    if (v < nv - S) raise(v + S, min);
  }
}
