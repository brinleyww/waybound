// Worldgen module: generation, tile queries, earthworks and the terraform / forest commands.
// Only core, the testkit and src/sim/world are imported.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSim, CLIMATE, GROUND, WATER, OCC, TFLAG, ERR, LEDGER, TILE, HEIGHT_STEP, MIN_HEIGHT, MAX_HEIGHT,
  TERRAFORM_MAX_STEP, EARTHWORK_COST, FOREST_CLEAR_COST, NAV_MIN_DEPTH, MAP_EDGE_MARGIN, INDUSTRY_TYPES, CARGO,
  industryAvailable, townGoods, heightAt, tileHeight, tileSlope, isBuildable, setOcc, stateHash, encodeState,
  decodeState, rngU32,
} from '../src/sim/core/index.js';
import { createTestSim } from '../src/sim/core/testkit.js';
import {
  install, footprintOf, rectGap, industryBudget, townClearance,
  TOWN_MIN_SPACING, TOWN_BORDER, SITE_GAP, SITE_EDGE, TOWN_CLEAR, NEAR_TOWN_MAX, CHAIN_REACH, MAX_BRUSH_RADIUS,
} from '../src/sim/world/index.js';
import { markShore } from '../src/sim/world/cover.js';

// ------------------------------------------------------------------------------------ helpers
const cache = new Map();
/** Generated world sim for the options (cached: generation is deterministic and tests only read). */
function world(options) {
  const key = JSON.stringify(options);
  if (cache.has(key)) return cache.get(key);
  const sim = createSim({ options, strict: true });
  install(sim);
  const progress = [];
  for (const p of sim.api.world.generate()) progress.push(p);
  sim.progress = progress;
  cache.set(key, sim);
  return sim;
}
function freshWorld(options) {
  const sim = createSim({ options, strict: true });
  install(sim);
  for (const _ of sim.api.world.generate()) { /* drain */ }
  return sim;
}

const SIZES = [32, 64, 128, 192, 256];
const CLIMATES = [CLIMATE.TEMPERATE, CLIMATE.ARID, CLIMATE.TROPICAL];
const MATRIX = [];
for (const size of SIZES) for (const climate of CLIMATES) MATRIX.push({ size, climate, seed: 1000 + size + climate });
MATRIX.push(
  { size: 128, seed: 3, water: 0, hilliness: 0 },
  { size: 128, seed: 4, water: 1, hilliness: 1 },
  { size: 192, seed: 5, townCount: 24, industryDensity: 1 },
  { size: 192, seed: 6, townCount: 6, industryDensity: 0, startYear: 2000, climate: CLIMATE.TROPICAL },
  { size: 192, seed: 7, startYear: 1850, climate: CLIMATE.ARID, hilliness: 1 },
  { size: 192, seed: 8, water: 1, hilliness: 1 },
  { size: 192, seed: 2205.5, water: 0.5, hilliness: 1, climate: CLIMATE.ARID },
);
/** Below the smallest menu size, a drowned mountain map may not have room for a chain per town. */
const cramped = (o) => o.size < 192 && o.water !== undefined && o.water >= 0.9;

function countTiles(w, pred) {
  let n = 0;
  for (let i = 0; i < w.size * w.size; i++) if (pred(i)) n++;
  return n;
}
function meanSlope(w) {
  let s = 0;
  for (let ty = 0; ty < w.size; ty++) for (let tx = 0; tx < w.size; tx++) s += tileSlope(w, tx, ty);
  return s / (w.size * w.size);
}
function siteRect(s) {
  const f = footprintOf(s.type, s.rot);
  return { x0: s.tx, y0: s.ty, x1: s.tx + f.w - 1, y1: s.ty + f.h - 1, w: f.w, h: f.h, cx: s.tx + f.w / 2, cy: s.ty + f.h / 2 };
}
function chebToRect(x, y, r) {
  return Math.max(Math.max(r.x0 - x, 0, x - r.x1), Math.max(r.y0 - y, 0, y - r.y1));
}

/** Invariants every generated or terraformed world must keep. Returns a list of problems. */
function worldProblems(w) {
  const N = w.size, S = N + 1, h = w.heightV, out = [];
  for (let i = 0; i < S * S; i++) {
    const y = h[i];
    if (!Number.isFinite(y) || y < MIN_HEIGHT || y > MAX_HEIGHT) { out.push('height range at ' + i); break; }
    if (Math.abs(y / HEIGHT_STEP - Math.round(y / HEIGHT_STEP)) > 1e-6) { out.push('off lattice at ' + i); break; }
  }
  let steep = 0;
  for (let vy = 0; vy <= N; vy++) {
    for (let vx = 0; vx <= N; vx++) {
      const i = vy * S + vx;
      if (vx < N && Math.abs(h[i] - h[i + 1]) > TERRAFORM_MAX_STEP + 1e-6) steep++;
      if (vy < N && Math.abs(h[i] - h[i + S]) > TERRAFORM_MAX_STEP + 1e-6) steep++;
    }
  }
  if (steep) out.push(steep + ' vertex steps above TERRAFORM_MAX_STEP');
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < S * S; i++) { if (h[i] < lo) lo = h[i]; if (h[i] > hi) hi = h[i]; }
  if (lo !== w.heightMin || hi !== w.heightMax) out.push('heightMin/Max stale');
  let navBad = 0, shoreBad = 0, wetTrees = 0, spill = 0, seaY = 0;
  for (let ty = 0; ty < N; ty++) {
    for (let tx = 0; tx < N; tx++) {
      const ti = ty * N + tx, wet = w.water[ti] !== WATER.NONE;
      const nav = wet && w.waterY[ti] - tileHeight(w, tx, ty) >= NAV_MIN_DEPTH ? 1 : 0;
      if (w.nav[ti] !== nav) navBad++;
      if (wet && w.forest[ti] !== 0) wetTrees++;
      if (w.water[ti] === WATER.SEA && w.waterY[ti] !== 0) seaY++;
      let shore = false;
      if (!wet) {
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const x = tx + dx, y = ty + dy;
          if (x >= 0 && y >= 0 && x < N && y < N && w.water[y * N + x] !== WATER.NONE) shore = true;
        }
      }
      if (shore !== ((w.tflags[ti] & TFLAG.SHORE) !== 0)) shoreBad++;
      if (wet) {
        // Containment: no dry tile sharing a corner may have that corner below this surface.
        for (let c = 0; c < 4; c++) {
          const vx = tx + (c & 1), vy = ty + (c >> 1);
          for (let e = 0; e < 4; e++) {
            const ox = vx - (e & 1), oy = vy - (e >> 1);
            if (ox < 0 || oy < 0 || ox >= N || oy >= N) continue;
            if (w.water[oy * N + ox] === WATER.NONE && h[vy * S + vx] < w.waterY[ti] - 1e-4) spill++;
          }
        }
      }
    }
  }
  if (navBad) out.push(navBad + ' nav tiles out of sync');
  if (shoreBad) out.push(shoreBad + ' SHORE flags wrong');
  if (wetTrees) out.push(wetTrees + ' water tiles with trees');
  if (seaY) out.push(seaY + ' sea tiles not at sea level');
  if (spill) out.push(spill + ' water surfaces above a dry neighbour corner');
  return out;
}

/** True when town t has, within CHAIN_REACH, an industry of `type` whose required inputs are covered too. */
function chainWithin(w, t, type, depth = 0) {
  if (depth > 6) return false;
  const near = w.industrySites.filter((s) => s.type === type && Math.hypot(siteRect(s).cx - t.tx - 0.5, siteRect(s).cy - t.ty - 0.5) <= CHAIN_REACH);
  if (near.length === 0) return false;
  for (const inp of INDUSTRY_TYPES[type].inputs) {
    const makers = INDUSTRY_TYPES.filter((d) => d.outputs.some((o) => o.cargo === inp.cargo)).map((d) => d.id);
    if (!makers.some((m) => chainWithin(w, t, m, depth + 1))) return false;
  }
  return true;
}

// ------------------------------------------------------------------------------------ generation
test('generate fills every contracted world field for all sizes and climates', () => {
  for (const o of MATRIX) {
    const sim = world(o), w = sim.state.world, N = w.size;
    assert.equal(w.generated, true, JSON.stringify(o));
    assert.equal(w.size, o.size);
    assert.equal(w.climate, sim.state.options.climate);
    assert.equal(w.seaLevel, 0);
    assert.equal(w.heightV.length, (N + 1) * (N + 1));
    for (const k of ['ground', 'water', 'waterY', 'nav', 'forest', 'occ', 'occId', 'tflags']) assert.equal(w[k].length, N * N, k);
    assert.ok(Array.isArray(w.townSites) && Array.isArray(w.industrySites) && Array.isArray(w.rivers));
    assert.ok(w.townSites.length >= 1, 'at least one town ' + JSON.stringify(o));
    assert.equal(countTiles(w, (i) => w.occ[i] !== OCC.NONE), 0, 'generation claims no tiles');
    for (let i = 0; i < N * N; i++) assert.ok(w.ground[i] <= GROUND.JUNGLE && w.water[i] <= WATER.RIVER);
  }
});

test('generated worlds keep the terrain invariants (lattice, slope limit, water containment, nav, shore)', () => {
  for (const o of MATRIX) {
    const w = world(o).state.world;
    assert.deepEqual(worldProblems(w), [], JSON.stringify(o));
  }
});

test('generate yields monotonic progress in 0..1 and ends at 1', () => {
  const sim = world({ size: 192, seed: 77 });
  const p = sim.progress;
  assert.ok(p.length >= 20, 'yields often: ' + p.length);
  let last = 0;
  for (const s of p) {
    assert.equal(typeof s.phase, 'string');
    assert.ok(s.progress >= last - 1e-9 && s.progress <= 1, s.phase + ' ' + s.progress);
    last = s.progress;
  }
  assert.equal(p[p.length - 1].progress, 1);
});

test('generation yields at least every ~30 ms and a large map stays well inside its budget', () => {
  const sim = createSim({ options: { size: 384, seed: 31337 }, strict: true });
  install(sim);
  const t0 = performance.now();
  let last = t0, gap = 0;
  for (const _ of sim.api.world.generate()) { const t = performance.now(); gap = Math.max(gap, t - last); last = t; }
  const total = performance.now() - t0;
  assert.ok(gap < 30, 'longest stretch without a yield ' + gap.toFixed(1) + ' ms');
  assert.ok(total < 4000, 'large map generation ' + total.toFixed(0) + ' ms');
});

test('generation is deterministic, depends on the seed and never advances state.rng', () => {
  const a = freshWorld({ size: 128, seed: 42, climate: 'arid' });
  const before = { ...a.state.rng };
  const b = freshWorld({ size: 128, seed: 42, climate: 'arid' });
  const c = freshWorld({ size: 128, seed: 43, climate: 'arid' });
  assert.equal(stateHash(a.state), stateHash(b.state));
  assert.notEqual(stateHash(a.state), stateHash(c.state));
  assert.deepEqual(a.state.world.townSites, b.state.world.townSites);
  assert.deepEqual(a.state.world.industrySites, b.state.world.industrySites);
  // A fresh sim's rng equals the one after generation: generation only forks.
  const untouched = createSim({ options: { size: 128, seed: 42, climate: 'arid' } }).state.rng;
  assert.deepEqual(before, untouched);
  rngU32(a.state.rng);
});

test('the generated world survives an encode / decode round trip', () => {
  const sim = world({ size: 64, seed: 9 });
  const back = decodeState(encodeState(sim.state));
  assert.equal(stateHash(back), stateHash(sim.state));
  assert.ok(back.world.heightV instanceof Float32Array);
  assert.deepEqual(back.world.rivers, sim.state.world.rivers);
});

test('the sea reaches a map edge whenever options.water > 0.15', () => {
  for (const o of MATRIX) {
    const sim = world(o), w = sim.state.world, N = w.size;
    if (sim.state.options.water <= 0.15) continue;
    let edge = false;
    for (let k = 0; k < N && !edge; k++) {
      edge = w.water[k] === WATER.SEA || w.water[(N - 1) * N + k] === WATER.SEA || w.water[k * N] === WATER.SEA || w.water[k * N + N - 1] === WATER.SEA;
    }
    assert.ok(edge, 'sea touches an edge ' + JSON.stringify(o));
  }
});

test('options.water controls how much of the map is wet; zero water means a dry map', () => {
  const dry = world({ size: 128, seed: 3, water: 0, hilliness: 0 }).state.world;
  const wet = world({ size: 128, seed: 4, water: 1, hilliness: 1 }).state.world;
  const mid = world({ size: 128, seed: 1128, climate: 0 }).state.world;
  const share = (w) => countTiles(w, (i) => w.water[i] !== WATER.NONE) / (w.size * w.size);
  assert.equal(share(dry), 0);
  assert.equal(dry.rivers.length, 0);
  assert.ok(share(wet) > share(mid), share(wet) + ' > ' + share(mid));
  assert.ok(share(mid) > 0.08 && share(mid) < 0.45, 'medium water share ' + share(mid));
});

test('options.hilliness raises relief', () => {
  const flat = freshWorld({ size: 128, seed: 21, hilliness: 0, water: 0.3 }).state.world;
  const hilly = freshWorld({ size: 128, seed: 21, hilliness: 1, water: 0.3 }).state.world;
  assert.ok(hilly.heightMax > flat.heightMax + 40, hilly.heightMax + ' vs ' + flat.heightMax);
  assert.ok(meanSlope(hilly) > 1.5 * meanSlope(flat), meanSlope(hilly) + ' vs ' + meanSlope(flat));
});

test('rivers run downhill from their source into the sea, a lake or another river, navigable lower down', () => {
  let navigable = 0, total = 0;
  for (const o of MATRIX) {
    const w = world(o).state.world, N = w.size;
    for (const r of w.rivers) {
      total++;
      assert.ok(['sea', 'lake', 'river'].includes(r.into));
      assert.ok(r.len > 0 && r.nav >= 0 && r.nav <= r.len);
      for (const k of ['sx', 'sy', 'mx', 'my']) assert.ok(r[k] >= 0 && r[k] < N);
      // The river's own tiles near its source stand higher than at its mouth.
      const near = (x, y) => {
        let best = Infinity;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const tx = x + dx, ty = y + dy;
          if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
          const i = ty * N + tx;
          if (w.water[i] !== WATER.NONE && w.waterY[i] < best) best = w.waterY[i];
        }
        return best;
      };
      const src = near(r.sx, r.sy), mouth = near(r.mx, r.my);
      assert.ok(Number.isFinite(src) && Number.isFinite(mouth), 'river tiles at both ends');
      assert.ok(src >= mouth, 'source ' + src + ' >= mouth ' + mouth);
      if (r.nav > 0) navigable++;
    }
    assert.ok(countTiles(w, (i) => w.water[i] === WATER.RIVER) >= (w.rivers.length > 0 ? 1 : 0));
  }
  assert.ok(total >= 10, 'rivers were generated: ' + total);
  assert.ok(navigable >= 5, 'some rivers are navigable: ' + navigable);
});

test('navigable river courses connect to the sea or a lake they flow into', () => {
  const sim = world({ size: 256, seed: 1256, climate: 0 }), w = sim.state.world, N = w.size;
  // Flood the navigable river tiles; at least one component must touch navigable open water.
  const seen = new Uint8Array(N * N);
  let joined = 0, comps = 0;
  for (let i = 0; i < N * N; i++) {
    if (seen[i] || !w.nav[i] || w.water[i] !== WATER.RIVER) continue;
    comps++;
    const stack = [i]; seen[i] = 1;
    let open = false;
    while (stack.length) {
      const v = stack.pop(), x = v % N, y = (v / N) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
        const u = ny * N + nx;
        if (!w.nav[u]) continue;
        if (w.water[u] !== WATER.RIVER) { open = true; continue; }
        if (!seen[u]) { seen[u] = 1; stack.push(u); }
      }
    }
    if (open) joined++;
  }
  assert.ok(comps > 0, 'this map has a navigable river');
  assert.ok(joined > 0, 'a navigable river reaches open water');
});

test('climates differ in ground palette, forest amount and tree line', () => {
  const stats = CLIMATES.map((climate) => {
    let forest = 0, sand = 0, jungle = 0, scrub = 0, grass = 0, land = 0;
    for (const size of [128, 192, 256]) {
      const w = world({ size, climate, seed: 1000 + size + climate }).state.world;
      for (let i = 0; i < w.size * w.size; i++) {
        if (w.water[i] !== WATER.NONE) continue;
        land++;
        if (w.forest[i] > 0) forest++;
        const g = w.ground[i];
        if (g === GROUND.SAND) sand++; else if (g === GROUND.JUNGLE) jungle++; else if (g === GROUND.SCRUB) scrub++; else if (g === GROUND.GRASS) grass++;
      }
    }
    return { forest: forest / land, sand: sand / land, jungle: jungle / land, scrub: scrub / land, grass: grass / land };
  });
  const [tem, ari, tro] = stats;
  assert.ok(ari.forest < 0.12 && tem.forest > 0.2 && tro.forest > tem.forest, JSON.stringify(stats));
  assert.ok(ari.sand > 0.25 && ari.sand > 5 * tem.sand, 'arid is sandy');
  assert.ok(tro.jungle > 0.3 && tem.jungle === 0 && ari.jungle === 0, 'jungle only in the tropics');
  assert.ok(tem.grass > 0.5 && tem.grass > ari.grass, 'temperate is green');
});

test('forests stay below the tree line, off rock, snow and water', () => {
  const w = freshWorld({ size: 192, seed: 55, hilliness: 1, water: 0.2 }).state.world;
  let high = 0, onRock = 0, above = 0;
  for (let ty = 0; ty < w.size; ty++) {
    for (let tx = 0; tx < w.size; tx++) {
      const i = ty * w.size + tx;
      if (tileHeight(w, tx, ty) > 175) { high++; if (w.forest[i] > 0) above++; }
      if (w.forest[i] > 0 && (w.ground[i] === GROUND.ROCK || w.ground[i] === GROUND.SNOW || w.ground[i] === GROUND.SAND)) onRock++;
    }
  }
  assert.ok(high > 0, 'map has high ground');
  assert.equal(above, 0, 'no trees above the temperate tree line');
  assert.equal(onRock, 0, 'no trees on rock, snow or sand');
  assert.ok(countTiles(w, (i) => w.ground[i] === GROUND.SNOW || w.ground[i] === GROUND.ROCK) > 0, 'mountains have bare tops');
});

test('town sites: requested count, unique invented names, dry level centres, spacing and border', () => {
  for (const o of MATRIX) {
    const sim = world(o), w = sim.state.world, N = w.size, ts = w.townSites;
    const want = sim.state.options.townCount;
    assert.ok(ts.length <= want);
    if (N >= 192) assert.equal(ts.length, want, 'all towns placed ' + JSON.stringify(o));
    const names = new Set();
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      assert.equal(typeof t.name, 'string');
      assert.ok(/^[A-Z][a-z]+( \d+)?$/.test(t.name), 'name shape ' + t.name);
      assert.ok(!names.has(t.name.toLowerCase()), 'unique ' + t.name);
      names.add(t.name.toLowerCase());
      assert.ok(t.size > 0 && t.size <= 1);
      if (i > 0) assert.ok(t.size <= ts[i - 1].size, 'largest first');
      assert.equal(w.water[t.ty * N + t.tx], WATER.NONE, 'centre dry');
      assert.ok(tileSlope(w, t.tx, t.ty) <= 3, 'centre level');
      if (ts.length > 1 || N >= 64) {
        assert.ok(t.tx >= TOWN_BORDER && t.ty >= TOWN_BORDER && t.tx < N - TOWN_BORDER && t.ty < N - TOWN_BORDER, 'border ' + JSON.stringify(t));
      }
      for (let k = 0; k < i; k++) assert.ok(Math.hypot(t.tx - ts[k].tx, t.ty - ts[k].ty) >= TOWN_MIN_SPACING, 'spacing');
    }
    assert.equal(ts[0].size, 1);
  }
});

test('town names follow the climate and fit their site', () => {
  const tem = world({ size: 256, seed: 1256, climate: 0 }).state.world.townSites.map((t) => t.name);
  const ari = world({ size: 256, seed: 1257, climate: 1 }).state.world.townSites.map((t) => t.name);
  const tro = world({ size: 256, seed: 1258, climate: 2 }).state.world.townSites.map((t) => t.name);
  const overlap = (a, b) => a.filter((n) => b.includes(n)).length;
  assert.equal(overlap(tem, ari) + overlap(tem, tro) + overlap(ari, tro), 0);
  // The tropical set ends in vowel-heavy syllables, the temperate one in English-sounding endings.
  assert.ok(tro.filter((n) => /[aeiou]$/.test(n)).length > tro.length / 2, tro.join());
  assert.ok(tem.filter((n) => /[aeiou]$/.test(n)).length < tem.length / 2, tem.join());
});

test('industry sites are valid: type for climate and year, footprint dry, level and buildable', () => {
  for (const o of MATRIX) {
    const sim = world(o), w = sim.state.world, N = w.size, year = sim.state.options.startYear;
    for (const s of w.industrySites) {
      const d = INDUSTRY_TYPES[s.type];
      assert.ok(d, 'type id');
      assert.ok(industryAvailable(s.type, w.climate, year), d.key + ' available in ' + w.climate + '/' + year);
      assert.ok(Number.isInteger(s.rot) && s.rot >= 0 && s.rot <= 3);
      const r = siteRect(s);
      assert.ok(r.x0 >= SITE_EDGE && r.y0 >= SITE_EDGE && r.x1 < N - SITE_EDGE && r.y1 < N - SITE_EDGE, 'inside the map');
      for (let y = r.y0; y <= r.y1; y++) {
        for (let x = r.x0; x <= r.x1; x++) {
          assert.ok(isBuildable(w, x, y), 'buildable ' + d.key);
          assert.equal(tileSlope(w, x, y), 0, 'levelled ' + d.key);
        }
      }
      const y0 = w.heightV[r.y0 * (N + 1) + r.x0];
      assert.ok(y0 > 0, 'platform above the sea');
    }
  }
});

test('industry sites keep their distance from each other and from town centres', () => {
  for (const o of MATRIX) {
    const w = world(o).state.world, sites = w.industrySites, towns = w.townSites;
    for (let i = 0; i < sites.length; i++) {
      const a = siteRect(sites[i]);
      for (let k = 0; k < i; k++) {
        const b = siteRect(sites[k]);
        assert.ok(rectGap(a.x0, a.y0, a.x1, a.y1, b.x0, b.y0, b.x1, b.y1) >= SITE_GAP, 'gap between sites');
      }
      for (const t of towns) assert.ok(chebToRect(t.tx, t.ty, a) >= TOWN_CLEAR, 'clear of town centre');
      if (INDUSTRY_TYPES[sites[i].type].site === 'near_town') {
        const d = Math.min(...towns.map((t) => Math.hypot(a.cx - t.tx - 0.5, a.cy - t.ty - 0.5)));
        assert.ok(d <= NEAR_TOWN_MAX, INDUSTRY_TYPES[sites[i].type].key + ' near a town: ' + d);
      }
    }
  }
});

test('industry chains are balanced: every input has a producer, every raw output a buyer', () => {
  for (const o of MATRIX) {
    const sim = world(o), w = sim.state.world;
    const goods = townGoods(w.climate, sim.state.options.startYear);
    const types = w.industrySites.map((s) => s.type);
    for (const t of types) {
      const d = INDUSTRY_TYPES[t];
      for (const inp of d.inputs) {
        assert.ok(types.some((u) => INDUSTRY_TYPES[u].outputs.some((x) => x.cargo === inp.cargo)), d.key + ' gets ' + CARGO[inp.cargo].key + ' ' + JSON.stringify(o));
      }
      for (const out of d.outputs) {
        const sold = goods.includes(out.cargo)
          || types.some((u) => INDUSTRY_TYPES[u].inputs.concat(INDUSTRY_TYPES[u].optional).some((x) => x.cargo === out.cargo));
        assert.ok(sold, d.key + ' sells ' + CARGO[out.cargo].key + ' ' + JSON.stringify(o));
      }
    }
  }
});

test('every town has a complete chain ending in a town good within CHAIN_REACH', () => {
  for (const o of MATRIX) {
    if (o.size < 64 || cramped(o)) continue; // 32-tile maps have no room outside the town ground
    const sim = world(o), w = sim.state.world;
    const goods = townGoods(w.climate, sim.state.options.startYear);
    const finals = INDUSTRY_TYPES.filter((d) => d.outputs.some((x) => goods.includes(x.cargo))).map((d) => d.id);
    for (const t of w.townSites) {
      assert.ok(finals.some((f) => chainWithin(w, t, f)), t.name + ' supplied ' + JSON.stringify(o));
    }
  }
});

test('industry count follows the budget and scales with industryDensity', () => {
  assert.equal(industryBudget(10, 0.5), 20);
  assert.ok(industryBudget(10, 1) > industryBudget(10, 0.5) && industryBudget(10, 0.5) > industryBudget(10, 0));
  for (const o of MATRIX) {
    if (o.size < 128 || cramped(o)) continue;
    const sim = world(o), w = sim.state.world;
    const budget = industryBudget(w.townSites.length, sim.state.options.industryDensity);
    assert.ok(w.industrySites.length >= Math.floor(budget * 0.9), w.industrySites.length + ' of ' + budget + ' ' + JSON.stringify(o));
    // Supplying every town comes first, so a low budget can be exceeded by the towns' own chains.
    assert.ok(w.industrySites.length <= Math.max(budget, 4 * w.townSites.length) + 4, 'no runaway placement ' + w.industrySites.length + ' / ' + budget);
  }
  const sparse = freshWorld({ size: 192, seed: 12, industryDensity: 0 }).state.world;
  const dense = freshWorld({ size: 192, seed: 12, industryDensity: 1 }).state.world;
  assert.deepEqual(dense.townSites, sparse.townSites, 'density does not move towns');
  assert.ok(dense.industrySites.length > 1.5 * sparse.industrySites.length, dense.industrySites.length + ' vs ' + sparse.industrySites.length);
});

test('industry mix follows climate and start year', () => {
  const keysOf = (w) => new Set(w.industrySites.map((s) => INDUSTRY_TYPES[s.type].key));
  const all = (climate) => {
    const set = new Set();
    for (const size of [128, 192, 256]) for (const k of keysOf(world({ size, climate, seed: 1000 + size + climate }).state.world)) set.add(k);
    return set;
  };
  const tem = all(0), ari = all(1), tro = all(2);
  assert.ok(!ari.has('lumber_camp') && !ari.has('sawmill'), 'no forestry in the desert');
  assert.ok(!tro.has('coal_mine') && !tro.has('farm'), 'no coal or grain in the tropics');
  assert.ok(!tem.has('sand_pit') && !tem.has('fruit_plantation'));
  assert.ok([...tro].some((k) => k === 'fruit_plantation' || k === 'cannery'), 'tropical food chain');
  assert.ok([...ari].some((k) => k === 'sand_pit' || k === 'glassworks'), 'arid glass chain');
  assert.ok(tem.size >= 6 && ari.size >= 6 && tro.size >= 5, [tem.size, ari.size, tro.size].join());
  // 1850: no oil (from 1870) and nothing from 1930.
  const early = keysOf(world({ size: 192, seed: 7, startYear: 1850, climate: CLIMATE.ARID, hilliness: 1 }).state.world);
  for (const k of ['oil_well', 'refinery', 'chemical_plant', 'goods_factory']) assert.ok(!early.has(k), k + ' not in 1850');
});

test('town and farm surroundings are dressed with fields, town centres cleared of dense forest', () => {
  const w = world({ size: 256, seed: 1256, climate: 0 }).state.world, N = w.size;
  assert.ok(countTiles(w, (i) => w.ground[i] === GROUND.FARMLAND) > 50);
  for (const t of w.townSites) assert.ok(w.forest[t.ty * N + t.tx] === 0, 'town centre without trees');
});

test('newGame-sized inputs: tiny maps with one town and no water still generate', () => {
  for (const o of [{ size: 32, seed: 1, townCount: 1, water: 0 }, { size: 48, seed: 2, townCount: 1 }, { size: 64, seed: 3, water: 1, townCount: 4 }]) {
    const w = freshWorld(o).state.world;
    assert.equal(w.generated, true);
    assert.ok(w.townSites.length >= 1, JSON.stringify(o));
    assert.deepEqual(worldProblems(w), []);
  }
});

test('generation marks every chunk dirty and bumps the world version counters', () => {
  const sim = createSim({ options: { size: 64, seed: 5 } });
  install(sim);
  const v = { ...sim.state.ver }, d = sim.state.dirty.terrain[0];
  for (const _ of sim.api.world.generate()) { /* drain */ }
  assert.ok(sim.state.ver.terrain > v.terrain && sim.state.ver.nav > v.nav && sim.state.ver.forest > v.forest);
  for (const layer of ['terrain', 'net', 'buildings', 'forest']) assert.ok(sim.state.dirty[layer].every((x) => x > 1), layer);
  assert.ok(sim.state.dirty.terrain[0] > d);
});

// ------------------------------------------------------------------------------------ queries
function testSim(o = {}) {
  const sim = createTestSim({ size: o.size || 64, options: o.options, world: o.world, install: [install] });
  const N = sim.state.world.size;
  markShore(sim.state.world, 0, 0, N - 1, N - 1);           // the testkit world has no SHORE flags
  sim.start();
  return sim;
}

test('tile queries: heights, slope, water depth, navigability, buildability', () => {
  const sim = testSim({ world: { height: 2, water: { x0: 40, y0: 10, x1: 60, y1: 30 }, forest: { x0: 4, y0: 4, x1: 6, y1: 6 } } });
  const api = sim.api.world, w = sim.state.world;
  assert.equal(api.tileHeight(10, 10), 2);
  assert.equal(api.tileSlope(10, 10), 0);
  assert.equal(api.heightAt(10.5 * TILE, 10.5 * TILE), heightAt(w, 10.5 * TILE, 10.5 * TILE));
  assert.ok(api.isWater(50, 20) && !api.isWater(10, 10));
  assert.equal(api.isWater(-1, 5), false, 'out of map is not water');
  assert.ok(api.waterDepth(50, 20) >= 5 && api.waterDepth(10, 10) === 0 && api.waterDepth(999, 0) === 0);
  assert.ok(api.isNavigable(50, 20) && !api.isNavigable(40, 10) && !api.isNavigable(-3, 20));
  assert.ok(api.isBuildable(10, 10) && !api.isBuildable(50, 20) && !api.isBuildable(0, 10));
  assert.ok(Number.isFinite(api.tileHeight(-5, 1000)) && Number.isFinite(api.tileSlope(64, 64)), 'clamped');
  // A steep tile fails the default slope limit but passes with Infinity.
  w.heightV[20 * 65 + 20] = 8;
  assert.equal(api.tileSlope(19, 19), 6);
  assert.equal(api.isBuildable(19, 19), false);
  assert.equal(api.isBuildable(19, 19, Infinity), true);
});

test('canBuildRect reports the first offending tile with a meaningful error', () => {
  const sim = testSim({ world: { height: 2, water: { x0: 40, y0: 10, x1: 60, y1: 30 }, forest: { x0: 4, y0: 4, x1: 6, y1: 6 } } });
  const api = sim.api.world;
  assert.deepEqual(api.canBuildRect(10, 10, 3, 3), { ok: true });
  assert.equal(api.canBuildRect(0, 10, 3, 3).error, ERR.OUT_OF_BOUNDS);
  assert.equal(api.canBuildRect(62, 10, 3, 3).error, ERR.OUT_OF_BOUNDS);
  const wet = api.canBuildRect(38, 12, 4, 2);
  assert.equal(wet.error, ERR.WATER);
  assert.deepEqual([wet.tx, wet.ty], [40, 12]);
  assert.ok(api.canBuildRect(38, 12, 4, 2, { allowWater: true }).ok);
  assert.ok(api.canBuildRect(4, 4, 2, 2).ok, 'trees are allowed by default');
  assert.equal(api.canBuildRect(4, 4, 2, 2, { allowForest: false }).error, ERR.OCCUPIED);
  setOcc(sim.state, 12, 11, OCC.OBJECT, 1);
  const occ = api.canBuildRect(10, 10, 3, 3);
  assert.equal(occ.error, ERR.OCCUPIED);
  assert.deepEqual([occ.tx, occ.ty], [12, 11]);
  sim.state.world.heightV[21 * 65 + 21] = 9;
  assert.equal(api.canBuildRect(20, 20, 2, 2, { maxSlope: 3 }).error, ERR.TOO_STEEP);
  assert.ok(api.canBuildRect(20, 20, 2, 2).ok, 'levelled anyway by default');
  sim.state.world.tflags[30 * 64 + 30] |= TFLAG.NO_BUILD;
  assert.equal(api.canBuildRect(30, 30, 1, 1).error, ERR.OCCUPIED);
});

test('nearestWater finds the closest navigable tile within the radius', () => {
  const sim = testSim({ world: { height: 2, water: { x0: 40, y0: 10, x1: 60, y1: 30 } } });
  const api = sim.api.world;
  assert.deepEqual(api.nearestWater(50, 20, 3), { tx: 50, ty: 20 });
  const n = api.nearestWater(36, 20, 8);
  assert.ok(n && sim.state.world.nav[n.ty * 64 + n.tx] === 1);
  assert.equal(Math.max(Math.abs(n.tx - 36), Math.abs(n.ty - 20)), 4, 'ring order: nearest first (the outer water ring is deep enough)');
  assert.equal(api.nearestWater(10, 50, 6), null);
});

// ------------------------------------------------------------------------------------ terraform
const V = (vx, vy, n = 64) => vy * (n + 1) + vx;

test('terraform.raise lifts the brush, drags neighbours to the slope limit and charges by volume', () => {
  const sim = testSim({ options: { sandbox: false } });
  sim.state.company.money = 1e7;
  const w = sim.state.world, money = sim.state.company.money;
  const r = sim.exec({ type: 'terraform.raise', vx: 30, vy: 30, radius: 0, amount: 10 });
  assert.ok(r.ok, r.message);
  assert.equal(w.heightV[V(30, 30)], 18);
  assert.equal(w.heightV[V(31, 30)], 14);
  assert.equal(w.heightV[V(32, 30)], 10);
  assert.equal(w.heightV[V(33, 30)], 8);
  assert.equal(w.heightV[V(31, 31)], 10);
  // 10 + 4 x 6 + 8 x 2 metres of vertex movement.
  assert.equal(r.volume, 50 * TILE * TILE);
  assert.equal(r.cost, sim.money.price(r.volume * EARTHWORK_COST));
  assert.equal(sim.state.company.money, money - r.cost);
  assert.equal(sim.state.company.ledger.month[LEDGER.CONSTRUCTION], -r.cost);
  assert.ok(r.preview.tiles.length > 0 && Array.isArray(r.preview.bad) && Array.isArray(r.preview.segs) && Array.isArray(r.preview.boxes));
  assert.deepEqual(worldProblems(w), []);
});

test('terraform default amount is 1 m, the brush is circular and radius is bounded', () => {
  const sim = testSim();
  const w = sim.state.world;
  const r = sim.exec({ type: 'terraform.raise', vx: 20, vy: 20, radius: 2 });
  assert.ok(r.ok);
  let moved = 0;
  for (let vy = 15; vy <= 25; vy++) for (let vx = 15; vx <= 25; vx++) if (w.heightV[V(vx, vy)] !== 8) moved++;
  assert.equal(moved, 21, 'radius 2 disc: 5x5 minus corners');
  assert.equal(w.heightV[V(20, 20)], 9);
  assert.equal(w.heightV[V(22, 22)], 8, 'corner outside the disc');
  assert.equal(sim.exec({ type: 'terraform.raise', vx: 20, vy: 20, radius: MAX_BRUSH_RADIUS + 1 }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'terraform.raise', vx: 20, vy: 20, radius: 1.5 }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'terraform.raise', vx: 20, vy: 20, amount: -1 }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'terraform.raise', vx: 'a', vy: 20 }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'terraform.raise', vx: 99, vy: 20 }).error, ERR.OUT_OF_BOUNDS);
  assert.ok(sim.exec({ type: 'terraform.raise', vx: 64, vy: 64, radius: 3 }).ok, 'map corner vertex is valid');
});

test('terraform.lower digs down and respects the height floor', () => {
  const sim = testSim();
  const w = sim.state.world;
  const r = sim.exec({ type: 'terraform.lower', vx: 10, vy: 50, radius: 1, amount: 3 });
  assert.ok(r.ok);
  assert.equal(w.heightV[V(10, 50)], 5);
  assert.equal(w.heightV[V(11, 51)], 5, 'radius 1 is the 3 x 3 disc');
  assert.equal(w.heightV[V(12, 50)], 8);
  assert.equal(r.volume, 27 * TILE * TILE);
  for (let i = 0; i < 20; i++) sim.exec({ type: 'terraform.lower', vx: 10, vy: 50, radius: 0, amount: 4 });
  assert.ok(w.heightV[V(10, 50)] >= MIN_HEIGHT);
  assert.deepEqual(worldProblems(w), []);
});

test('terraform.level flattens to the centre height or a given height; NOTHING when already level', () => {
  const sim = testSim({ world: { hill: { x0: 20, y0: 20, x1: 22, y1: 22, height: 11 } } });
  const w = sim.state.world;
  assert.equal(sim.exec({ type: 'terraform.level', vx: 40, vy: 40, radius: 3 }).error, ERR.NOTHING);
  const r = sim.exec({ type: 'terraform.level', vx: 18, vy: 21, radius: 4 });
  assert.ok(r.ok, r.message);
  for (let vy = 18; vy <= 24; vy++) for (let vx = 15; vx <= 21; vx++) {
    if ((vx - 18) ** 2 + (vy - 21) ** 2 <= 20) assert.equal(w.heightV[V(vx, vy)], 8, vx + ',' + vy);
  }
  const r2 = sim.exec({ type: 'terraform.level', vx: 40, vy: 40, radius: 2, height: 9.1 });
  assert.ok(r2.ok);
  assert.equal(w.heightV[V(40, 40)], 9, 'snapped to the height lattice');
  assert.equal(sim.exec({ type: 'terraform.level', vx: 40, vy: 40, radius: 2, height: NaN }).error, ERR.BAD_ARGS);
});

test('terraform.smooth moves vertices halfway to their neighbour mean', () => {
  const sim = testSim({ world: { hill: { x0: 30, y0: 30, x1: 30, y1: 30, height: 12 } } });
  const w = sim.state.world;
  const r = sim.exec({ type: 'terraform.smooth', vx: 30, vy: 30, radius: 0 });
  assert.ok(r.ok);
  assert.equal(w.heightV[V(30, 30)], 10);
  assert.equal(sim.exec({ type: 'terraform.smooth', vx: 10, vy: 10, radius: 3 }).error, ERR.NOTHING);
  const r2 = sim.exec({ type: 'terraform.smooth', vx: 30, vy: 30, radius: 2 });
  assert.ok(r2.ok);
  assert.ok(w.heightV[V(30, 30)] < 10);
});

test('terraform dry run changes nothing and quotes what the real run costs', () => {
  const sim = testSim({ options: { sandbox: false } });
  const s = sim.state, hash = stateHash(s), ver = s.ver.terrain, dirty = s.dirty.terrain.slice();
  let events = 0;
  sim.on('terrain:changed', () => events++);
  const dry = sim.exec({ type: 'terraform.raise', vx: 30, vy: 30, radius: 3, amount: 2, dryRun: true });
  assert.ok(dry.ok && dry.cost > 0 && dry.preview.tiles.length > 0);
  assert.equal(stateHash(s), hash);
  assert.equal(s.ver.terrain, ver);
  assert.deepEqual(s.dirty.terrain, dirty);
  assert.equal(events, 0);
  s.company.money = 1e7;
  const real = sim.exec({ type: 'terraform.raise', vx: 30, vy: 30, radius: 3, amount: 2 });
  assert.equal(real.cost, dry.cost);
  assert.equal(real.volume, dry.volume);
  assert.deepEqual(real.preview.tiles.slice().sort((a, b) => a - b), dry.preview.tiles.slice().sort((a, b) => a - b));
  assert.equal(events, 1);
  assert.ok(s.ver.terrain > ver);
});

test('terraform fails with NO_MONEY (with the cost) when the company cannot pay', () => {
  const sim = testSim({ options: { sandbox: false } });
  sim.state.company.money = 10;
  const hash = stateHash(sim.state);
  const r = sim.exec({ type: 'terraform.raise', vx: 30, vy: 30, radius: 2, amount: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.error, ERR.NO_MONEY);
  assert.ok(r.cost > 10);
  assert.equal(stateHash(sim.state), hash);
});

test('terraform skips vertices of occupied tiles and fails OCCUPIED when the whole brush is locked', () => {
  const sim = testSim();
  const w = sim.state.world;
  for (let ty = 28; ty <= 31; ty++) for (let tx = 28; tx <= 31; tx++) setOcc(sim.state, tx, ty, OCC.OBJECT, 1);
  assert.equal(sim.exec({ type: 'terraform.raise', vx: 30, vy: 30, radius: 1 }).error, ERR.OCCUPIED);
  const r = sim.exec({ type: 'terraform.raise', vx: 27, vy: 30, radius: 2, amount: 3 });
  assert.ok(r.ok, r.message);
  for (let vy = 28; vy <= 32; vy++) for (let vx = 28; vx <= 32; vx++) assert.equal(w.heightV[V(vx, vy)], 8, 'locked ' + vx + ',' + vy);
  assert.ok(w.heightV[V(26, 30)] > 8);
  assert.deepEqual(worldProblems(w), [], 'the slope to the locked vertices stays legal');
});

test('terraform next to a locked structure is clamped so the slope rule holds', () => {
  const sim = testSim();
  const w = sim.state.world;
  setOcc(sim.state, 30, 30, OCC.OBJECT, 1);                     // locks vertices 30..31 x 30..31
  const r = sim.exec({ type: 'terraform.raise', vx: 33, vy: 30, radius: 0, amount: 20 });
  assert.ok(r.ok);
  assert.equal(w.heightV[V(31, 30)], 8, 'the structure stays put');
  assert.ok(w.heightV[V(33, 30)] <= 8 + 2 * TERRAFORM_MAX_STEP, 'capped by the locked vertex two steps away');
  assert.deepEqual(worldProblems(w), []);
});

test('terraform keeps off ground under bridges and over tunnels', () => {
  const sim = testSim();
  const w = sim.state.world;
  w.tflags[20 * 64 + 20] |= TFLAG.BRIDGE_ABOVE;
  w.tflags[40 * 64 + 40] |= TFLAG.TUNNEL_BELOW;
  assert.equal(sim.exec({ type: 'terraform.raise', vx: 21, vy: 21, radius: 0 }).error, ERR.OCCUPIED);
  assert.equal(sim.exec({ type: 'terraform.lower', vx: 40, vy: 40, radius: 0 }).error, ERR.OCCUPIED);
  assert.ok(sim.api.world.setVertexHeights([V(21, 21)], [9]).ok, 'network earthworks are not affected');
});

test('lowering land beside the sea floods it at sea level; raising the bed dries it', () => {
  const sim = testSim({ world: { height: 2, water: { x0: 40, y0: 10, x1: 60, y1: 30, depth: 3 } } });
  const w = sim.state.world, N = 64;
  let changed = null;
  sim.on('terraform:never', () => {});
  sim.on('terrain:changed', (e) => { changed = { ...e }; });
  const navVer = sim.state.ver.nav;
  // Dig a basin just west of the shore below sea level.
  const r = sim.exec({ type: 'terraform.lower', vx: 38, vy: 20, radius: 2, amount: 5 });
  assert.ok(r.ok, r.message);
  assert.equal(w.water[20 * N + 38], WATER.SEA, 'flooded');
  assert.equal(w.waterY[20 * N + 38], 0);
  assert.ok(changed && changed.x0 <= 38 && changed.x1 >= 38);
  assert.ok(sim.state.ver.nav > navVer, 'nav changed: the deep basin is navigable');
  assert.equal(w.nav[20 * N + 38], 1);
  assert.deepEqual(worldProblems(w), []);
  // Fill a patch of sea back up.
  const r2 = sim.exec({ type: 'terraform.level', vx: 50, vy: 20, radius: 2, height: 3 });
  assert.ok(r2.ok, r2.message);
  assert.equal(w.water[20 * N + 50], WATER.NONE, 'dried');
  assert.equal(w.water[19 * N + 49], WATER.NONE);
  assert.deepEqual(worldProblems(w), []);
});

test('lowering land into a lake never lets the water escape downhill', () => {
  const sim = testSim({ size: 64, world: { height: 10 } });
  const w = sim.state.world, N = 64, S = 65;
  // A lake surface at 9 m in a hollow (bed 6 m) on 10 m land.
  for (let vy = 21; vy <= 29; vy++) for (let vx = 21; vx <= 29; vx++) w.heightV[vy * S + vx] = 6;
  for (let ty = 20; ty <= 29; ty++) for (let tx = 20; tx <= 29; tx++) { w.water[ty * N + tx] = WATER.LAKE; w.waterY[ty * N + tx] = 9; }
  for (let vy = 20; vy <= 30; vy++) for (let vx = 20; vx <= 30; vx++) {
    if (vx === 20 || vy === 20 || vx === 30 || vy === 30) w.heightV[vy * S + vx] = 9;
  }
  assert.deepEqual(worldProblems(w).filter((p) => !p.includes('nav') && !p.includes('SHORE') && !p.includes('heightMin')), []);
  // Recompute derived data the hand-made lake needs.
  sim.exec({ type: 'terraform.raise', vx: 2, vy: 2, radius: 0, dryRun: true });
  const r = sim.exec({ type: 'terraform.lower', vx: 33, vy: 25, radius: 1, amount: 6 });
  assert.ok(r.ok, r.message);
  // Wherever the lake spread, its new shore still holds it.
  let spill = 0;
  for (let ty = 0; ty < N; ty++) for (let tx = 0; tx < N; tx++) {
    const ti = ty * N + tx;
    if (w.water[ti] !== WATER.LAKE) continue;
    for (let c = 0; c < 4; c++) {
      const vx = tx + (c & 1), vy = ty + (c >> 1);
      for (let e = 0; e < 4; e++) {
        const ox = vx - (e & 1), oy = vy - (e >> 1);
        if (ox >= 0 && oy >= 0 && ox < N && oy < N && w.water[oy * N + ox] === WATER.NONE && w.heightV[vy * S + vx] < w.waterY[ti] - 1e-4) spill++;
      }
    }
  }
  assert.equal(spill, 0);
});

test('digging through the bank of a hillside lake keeps the bank at the water level', () => {
  const sim = testSim({ size: 64, world: { height: 10 } });
  const w = sim.state.world, N = 64, S = 65;
  // Lake at 9 m (bed 6 m) in x 20..29; east of it the ground falls away 2 m per vertex.
  for (let vy = 0; vy <= N; vy++) for (let vx = 31; vx <= N; vx++) w.heightV[vy * S + vx] = Math.max(0.5, 10 - (vx - 30) * 2);
  for (let vy = 21; vy <= 29; vy++) for (let vx = 21; vx <= 29; vx++) w.heightV[vy * S + vx] = 6;
  for (let vy = 20; vy <= 30; vy++) for (let vx = 20; vx <= 30; vx++) {
    if (vx === 20 || vy === 20 || vx === 30 || vy === 30) w.heightV[vy * S + vx] = 9;
  }
  for (let ty = 20; ty <= 29; ty++) for (let tx = 20; tx <= 29; tx++) { w.water[ty * N + tx] = WATER.LAKE; w.waterY[ty * N + tx] = 9; }
  for (let ty = 0; ty < N; ty++) for (let tx = 0; tx < N; tx++) {
    const ti = ty * N + tx;
    w.nav[ti] = w.water[ti] && w.waterY[ti] - tileHeight(w, tx, ty) >= NAV_MIN_DEPTH ? 1 : 0;
  }
  markShore(w, 0, 0, N - 1, N - 1);
  w.heightMin = Math.min(...w.heightV); w.heightMax = Math.max(...w.heightV);
  assert.deepEqual(worldProblems(w), []);
  const lakeTiles = countTiles(w, (i) => w.water[i] === WATER.LAKE);
  const r0 = sim.exec({ type: 'terraform.lower', vx: 30, vy: 25, radius: 0, amount: 3 });
  assert.equal(r0.error, ERR.INVALID, 'a bank that only holds water cannot be dug away');
  const r = sim.exec({ type: 'terraform.lower', vx: 31, vy: 25, radius: 2, amount: 4 });
  assert.ok(r.ok, r.message);
  for (let vy = 22; vy <= 28; vy++) assert.ok(w.heightV[vy * S + 30] >= 9, 'bank vertex 30,' + vy + ' holds');
  assert.ok(w.heightV[25 * S + 32] < 6, 'the ground beyond was dug');
  assert.equal(countTiles(w, (i) => w.water[i] === WATER.LAKE), lakeTiles, 'the lake neither drained nor spread');
  assert.deepEqual(worldProblems(w), []);
});

test('terraform marks terrain chunks dirty and emits terrain:changed with the tile rect', () => {
  const sim = testSim();
  const before = sim.state.dirty.terrain.slice();
  let e = null;
  sim.on('terrain:changed', (p) => { e = { ...p }; });
  assert.ok(sim.exec({ type: 'terraform.raise', vx: 40, vy: 8, radius: 1 }).ok);
  assert.ok(e && e.x0 <= 39 && e.x1 >= 40 && e.y0 <= 7 && e.y1 >= 8, JSON.stringify(e));
  const cps = 4;
  assert.ok(sim.state.dirty.terrain[0 * cps + 2] > before[0 * cps + 2]);
  assert.equal(sim.state.dirty.terrain[3 * cps + 0], before[3 * cps + 0], 'far chunk untouched');
});

test('a huge terraform is refused instead of stalling the frame', () => {
  const sim = testSim({ size: 256 });
  const r = sim.exec({ type: 'terraform.raise', vx: 128, vy: 128, radius: 8, amount: 300 });
  assert.ok(r.ok || r.error === ERR.LIMIT);
  const t0 = performance.now();
  sim.exec({ type: 'terraform.raise', vx: 60, vy: 60, radius: 8, amount: 40, dryRun: true });
  assert.ok(performance.now() - t0 < 200, 'solver is fast');
});

test('random terraform sequences on a generated world keep every invariant', () => {
  const sim = freshWorld({ size: 64, seed: 99, water: 0.7, hilliness: 0.8 });
  sim.state.options.sandbox = true;
  sim.start();
  const w = sim.state.world, kinds = ['raise', 'lower', 'level', 'smooth'];
  let x = 12345, okCount = 0;
  const rnd = (n) => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return (x >>> 8) % n; };
  for (let i = 0; i < 150; i++) {
    const r = sim.exec({ type: 'terraform.' + kinds[rnd(4)], vx: rnd(65), vy: rnd(65), radius: rnd(5), amount: 1 + rnd(6) });
    if (r.ok) okCount++;
    else assert.ok([ERR.NOTHING, ERR.OCCUPIED, ERR.LIMIT].includes(r.error), r.error);
  }
  assert.ok(okCount > 50);
  assert.deepEqual(worldProblems(w), []);
});

// ------------------------------------------------------------------------------------ earthworks api
test('setVertexHeights sets exactly the given vertices, snapped, and reports volume and cost', () => {
  const sim = testSim();
  const api = sim.api.world, w = sim.state.world;
  const dry = api.setVertexHeights([V(10, 10), V(11, 10)], [9.1, 7], { dryRun: true });
  assert.ok(dry.ok);
  assert.equal(w.heightV[V(10, 10)], 8, 'dry run');
  assert.equal(dry.volume, 2 * TILE * TILE);
  assert.equal(dry.cost, sim.money.price(dry.volume * EARTHWORK_COST));
  const money = sim.state.company.money;
  const r = api.setVertexHeights([V(10, 10), V(11, 10)], [9.1, 7]);
  assert.equal(w.heightV[V(10, 10)], 9);
  assert.equal(w.heightV[V(11, 10)], 7);
  assert.equal(w.heightV[V(12, 10)], 8, 'nothing else moves');
  assert.equal(r.cost, dry.cost);
  assert.equal(sim.state.company.money, money, 'does not charge');
  assert.equal(api.setVertexHeights([V(10, 10)], [9]).volume, 0);
  assert.equal(api.setVertexHeights([V(10, 10)], [1000]).volume, (MAX_HEIGHT - 9) * TILE * TILE, 'clamped to MAX_HEIGHT');
});

test('setVertexHeights refuses locked vertices unless forced', () => {
  const sim = testSim();
  const api = sim.api.world, w = sim.state.world;
  setOcc(sim.state, 10, 10, OCC.OBJECT, 1);
  const r = api.setVertexHeights([V(10, 10)], [12]);
  assert.equal(r.ok, false);
  assert.equal(r.error, ERR.OCCUPIED);
  assert.equal(w.heightV[V(10, 10)], 8);
  assert.ok(api.setVertexHeights([V(10, 10)], [8]).ok, 'a locked vertex that does not move is fine');
  assert.ok(api.setVertexHeights([V(10, 10)], [12], { force: true }).ok);
  assert.equal(w.heightV[V(10, 10)], 12);
});

test('setVertexHeights floods and dries water like terraforming does', () => {
  const sim = testSim({ world: { height: 2, water: { x0: 40, y0: 10, x1: 60, y1: 30, depth: 3 } } });
  const api = sim.api.world, w = sim.state.world, N = 64;
  const vis = [V(39, 20), V(40, 20), V(39, 21), V(40, 21)];
  api.setVertexHeights(vis, [-3, -3, -3, -3]);
  assert.equal(w.water[20 * N + 39], WATER.SEA);
  const bed = [];
  for (let vy = 15; vy <= 16; vy++) for (let vx = 50; vx <= 51; vx++) bed.push(V(vx, vy));
  api.setVertexHeights(bed, bed.map(() => 1));
  assert.equal(w.water[15 * N + 50], WATER.NONE, 'the tile whose corners all rose dried');
  // Low-level earthworks set exactly what they are given, so only the slope rule may be broken.
  assert.deepEqual(worldProblems(w).filter((p) => !p.includes('vertex steps')), []);
});

test('flattenRect levels a footprint, relaxes the surroundings and defaults clear of water', () => {
  const sim = testSim({ world: { hill: { x0: 10, y0: 10, x1: 30, y1: 30, height: 12 } } });
  const api = sim.api.world, w = sim.state.world;
  const dry = api.flattenRect(8, 8, 4, 3, undefined, { dryRun: true });
  assert.ok(dry.ok && dry.volume > 0);
  assert.equal(w.heightV[V(10, 10)], 12, 'dry run');
  const r = api.flattenRect(8, 8, 4, 3);
  assert.equal(r.y, dry.y);
  for (let vy = 8; vy <= 11; vy++) for (let vx = 8; vx <= 12; vx++) assert.equal(w.heightV[V(vx, vy)], r.y);
  assert.deepEqual(worldProblems(w), []);
  const r2 = api.flattenRect(40, 40, 2, 2, 30);
  assert.equal(r2.y, 30);
  assert.ok(w.heightV[V(39, 40)] >= 30 - TERRAFORM_MAX_STEP);
  assert.equal(api.flattenRect(62, 62, 4, 4).error, ERR.OUT_OF_BOUNDS);
  setOcc(sim.state, 50, 50, OCC.OBJECT, 1);
  assert.equal(api.flattenRect(49, 49, 3, 3, 15).error, ERR.OCCUPIED);
  assert.ok(api.flattenRect(49, 49, 3, 3, 15, { force: true }).ok);

  const wet = testSim({ world: { height: 2, water: { x0: 40, y0: 10, x1: 60, y1: 30 } } });
  const f = wet.api.world.flattenRect(37, 15, 3, 3);
  assert.ok(f.y >= 0.5, 'default platform clears the sea: ' + f.y);
  for (let ty = 15; ty < 18; ty++) for (let tx = 37; tx < 40; tx++) assert.equal(wet.state.world.water[ty * 64 + tx], WATER.NONE);
});

// ------------------------------------------------------------------------------------ forest bulldozer
test('bulldozing trees clears them at a density-scaled price', () => {
  const sim = testSim({ options: { sandbox: false }, world: { forest: { x0: 4, y0: 4, x1: 6, y1: 6, density: 255 } } });
  sim.state.company.money = 1e6;
  const w = sim.state.world, money = sim.state.company.money, fv = sim.state.ver.forest;
  w.forest[4 * 64 + 6] = 51;
  const dry = sim.exec({ type: 'bulldoze', tx: 4, ty: 4, tx2: 6, ty2: 4, dryRun: true });
  assert.ok(dry.ok);
  const expect = 2 * sim.money.price(FOREST_CLEAR_COST) + sim.money.price(FOREST_CLEAR_COST * 51 / 255);
  assert.equal(dry.cost, expect);
  assert.equal(w.forest[4 * 64 + 4], 255, 'dry run keeps the trees');
  const r = sim.exec({ type: 'bulldoze', tx: 4, ty: 4, tx2: 6, ty2: 4 });
  assert.ok(r.ok);
  assert.equal(r.removed, 3);
  assert.equal(r.cost, expect);
  for (let tx = 4; tx <= 6; tx++) assert.equal(w.forest[4 * 64 + tx], 0);
  assert.equal(w.forest[5 * 64 + 4], 255, 'outside the rect untouched');
  assert.equal(sim.state.company.money, money - expect);
  assert.ok(sim.state.ver.forest > fv);
  sim.state.company.money = 0;
  assert.equal(sim.exec({ type: 'bulldoze', tx: 5, ty: 5 }).error, ERR.NO_MONEY);
  assert.equal(sim.exec({ type: 'bulldoze', tx: 30, ty: 30 }).error, ERR.NOTHING);
});

test('the world module registers its commands and api', () => {
  const sim = testSim();
  for (const t of ['terraform.raise', 'terraform.lower', 'terraform.level', 'terraform.smooth']) assert.ok(sim.commands.has(t), t);
  assert.ok(sim.commands.bulldozers.has('forest'));
  for (const k of ['generate', 'heightAt', 'tileHeight', 'tileSlope', 'isWater', 'waterDepth', 'isNavigable', 'isBuildable', 'canBuildRect', 'setVertexHeights', 'flattenRect', 'nearestWater']) {
    assert.equal(typeof sim.api.world[k], 'function', k);
  }
  assert.equal(townClearance(0, 256), TOWN_CLEAR);
  assert.ok(MAP_EDGE_MARGIN <= SITE_EDGE);
});
