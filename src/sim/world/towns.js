// World generation, part 3: where the towns go. Candidates are scored by how much level dry land
// surrounds them (a summed-area table makes that O(1) per tile), water nearby and altitude, then
// picked greedily with a spacing that starts generous and shrinks only as far as needed.

import { BUILD_MAX_SLOPE, WATER, rngFork, rngFloat, tileHeight, tileSlope, smoothstep } from '../core/index.js';
import { townName, SETTING } from './names.js';

export const TOWN_MIN_SPACING = 24;     // tiles between town centres (SPEC 3.3)
export const TOWN_BORDER = 12;          // tiles between a town centre and the map edge

/** Summed-area table of "dry and level enough to build on" per tile; g.flatSat, (N+1)^2 entries. */
export function buildFlatTable(g) {
  const { N, world } = g, W = N + 1;
  const sat = g.flatSat = new Int32Array(W * W);
  for (let ty = 0; ty < N; ty++) {
    let row = 0;
    for (let tx = 0; tx < N; tx++) {
      if (world.water[ty * N + tx] === WATER.NONE && tileSlope(world, tx, ty) <= BUILD_MAX_SLOPE) row++;
      sat[(ty + 1) * W + tx + 1] = sat[ty * W + tx + 1] + row;
    }
  }
}

/** Buildable tiles in the inclusive tile rect (clamped to the map). */
export function flatCount(g, x0, y0, x1, y1) {
  const N = g.N, W = N + 1, sat = g.flatSat;
  if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0; if (x1 >= N) x1 = N - 1; if (y1 >= N) y1 = N - 1;
  if (x1 < x0 || y1 < y0) return 0;
  return sat[(y1 + 1) * W + x1 + 1] - sat[y0 * W + x1 + 1] - sat[(y1 + 1) * W + x0] + sat[y0 * W + x0];
}

function flatShare(g, tx, ty, r) {
  const N = g.N;
  const x0 = Math.max(0, tx - r), y0 = Math.max(0, ty - r), x1 = Math.min(N - 1, tx + r), y1 = Math.min(N - 1, ty + r);
  return flatCount(g, x0, y0, x1, y1) / ((x1 - x0 + 1) * (y1 - y0 + 1));
}

/** What surrounds a tile, for naming. */
function settingOf(g, tx, ty) {
  const { N, world } = g;
  let sea = 0, lake = 0, river = 0, trees = 0, n = 0, lo = Infinity, hi = -Infinity;
  for (let y = ty - 8; y <= ty + 8; y++) {
    if (y < 0 || y >= N) continue;
    for (let x = tx - 8; x <= tx + 8; x++) {
      if (x < 0 || x >= N) continue;
      const ti = y * N + x, k = world.water[ti];
      if (k === WATER.SEA) sea++; else if (k === WATER.LAKE) lake++; else if (k === WATER.RIVER) river++;
      else {
        n++;
        if (world.forest[ti] > 110) trees++;
        const e = tileHeight(world, x, y);
        if (e < lo) lo = e;
        if (e > hi) hi = e;
      }
    }
  }
  if (sea > 6) return SETTING.COAST;
  if (river > 4) return SETTING.RIVER;
  if (lake > 6) return SETTING.LAKE;
  if (hi - lo > 26 || lo > 85) return SETTING.HILLS;
  if (n > 0 && trees / n > 0.4) return SETTING.WOODS;
  return SETTING.PLAIN;
}

/** Fill world.townSites: [{name, tx, ty, size}], largest first. */
export function* genTowns(g) {
  const { N, world, opt } = g;
  const rng = rngFork(g.rng, 53);
  const want = opt.townCount;
  const sites = world.townSites = [];
  const lo = TOWN_BORDER, hi = N - 1 - TOWN_BORDER;
  if (hi < lo || want <= 0) { yield 1; return; }

  // Score every other tile (every tile on small maps).
  const stride = N >= 128 ? 2 : 1;
  const cx = [], cy = [], cs = [], cf = [];
  for (let ty = lo; ty <= hi; ty += stride) {
    for (let tx = lo; tx <= hi; tx += stride) {
      if (flatCount(g, tx - 1, ty - 1, tx + 1, ty + 1) < 9) continue;      // the centre stands on level dry land
      const f = flatShare(g, tx, ty, 7);
      if (f < 0.3) continue;
      const ti = ty * N + tx, dw = g.distW[ti];
      const waterside = dw <= 9 ? 1 : dw >= 29 ? 0 : 1 - (dw - 9) / 20;
      const e = tileHeight(world, tx, ty);
      let trees = 0;
      for (let k = 0; k < 9; k++) {
        const x = tx + ((k % 3) - 1) * 4, y = ty + (((k / 3) | 0) - 1) * 4;
        trees += world.forest[y * N + x] > 110 ? 1 : 0;
      }
      const score = f + 0.2 * waterside - 0.3 * smoothstep(50, 170, e) - 0.12 * trees / 9 + 0.18 * rngFloat(rng);
      cx.push(tx); cy.push(ty); cs.push(score); cf.push(f);
    }
    if (((ty - lo) & 31) === 0) yield 0.5 * (ty - lo) / (hi - lo + 1);
  }
  const order = new Int32Array(cx.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort((a, b) => cs[b] - cs[a] || a - b);
  yield 0.6;

  // Greedy pick. Each round allows closer neighbours and rougher ground than the one before.
  const px = [], py = [];
  const span = hi - lo + 1;
  let spacing = Math.max(TOWN_MIN_SPACING, Math.min(N / 2, 0.9 * Math.sqrt(span * span / want)));
  const taken = new Uint8Array(cx.length);
  for (let round = 0; px.length < want && round < 64; round++) {
    const last = spacing === TOWN_MIN_SPACING;
    for (const minFlat of last ? [0.62, 0.45, 0.3] : [0.62, 0.45]) {
      const d2 = spacing * spacing;
      for (let o = 0; o < order.length && px.length < want; o++) {
        const i = order[o];
        if (taken[i] || cf[i] < minFlat) continue;
        let free = true;
        for (let k = 0; k < px.length; k++) {
          const dx = px[k] - cx[i], dy = py[k] - cy[i];
          if (dx * dx + dy * dy < d2) { free = false; break; }
        }
        if (!free) continue;
        taken[i] = 1;
        px.push(cx[i]); py.push(cy[i]);
      }
    }
    if (last) break;
    spacing = Math.max(TOWN_MIN_SPACING, spacing * 0.85);
  }
  if (px.length === 0) {
    // A map must not stay empty: settle the best dry, level tile there is, off-centre if need be.
    for (const inset of [TOWN_BORDER, Math.min(TOWN_BORDER, 6), 3]) {
      let best = -1, bx = 0, by = 0;
      for (let ty = inset; ty < N - inset; ty++) {
        for (let tx = inset; tx < N - inset; tx++) {
          if (flatCount(g, tx, ty, tx, ty) === 0) continue;
          const f = flatCount(g, tx - 1, ty - 1, tx + 1, ty + 1) + flatShare(g, tx, ty, 7);
          if (f > best) { best = f; bx = tx; by = ty; }
        }
      }
      if (best >= 0) { px.push(bx); py.push(by); break; }
    }
  }
  yield 0.9;

  // The roomiest sites become the biggest towns.
  const room = px.map((x, i) => flatShare(g, x, py[i], 11) * (0.75 + 0.5 * rngFloat(rng)));
  const rank = px.map((_, i) => i).sort((a, b) => room[b] - room[a] || a - b);
  const used = new Set();
  for (let r = 0; r < rank.length; r++) {
    const i = rank[r];
    const size = r === 0 ? 1 : Math.max(0.06, Math.round(Math.pow(1 - r / rank.length, 1.7) * 1000) / 1000);
    sites.push({ name: townName(rng, world.climate, settingOf(g, px[i], py[i]), used), tx: px[i], ty: py[i], size });
  }
  yield 1;
}
