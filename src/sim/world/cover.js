// World generation, part 2: what covers the land. Climate decides the ground palette, how much
// forest grows and how high it climbs; moisture (distance to water plus noise) decides where.

import {
  CLIMATE, GROUND, WATER, TFLAG, INDUSTRY_TYPES,
  rngFork, rngU32, fbm2, valueNoise2, hash2, smoothstep, tileHeight, tileSlope,
} from '../core/index.js';

/**
 * Per-climate vegetation and palette rules.
 * moisture: base level before noise and water are added. forest: noise threshold (lower = more
 * forest) and the moisture a forest needs. treeLine / rockLine / snowLine in metres.
 */
export const CLIMATE_RULES = Object.freeze({
  [CLIMATE.TEMPERATE]: { moisture: 0.5, forestAt: 0.5, forestMoist: 0.3, scatter: 0.07, treeLine: 150, rockLine: 175, snowLine: 215 },
  [CLIMATE.ARID]: { moisture: 0.1, forestAt: 0.56, forestMoist: 0.52, scatter: 0.012, treeLine: 110, rockLine: 130, snowLine: 290 },
  [CLIMATE.TROPICAL]: { moisture: 0.68, forestAt: 0.4, forestMoist: 0.36, scatter: 0.12, treeLine: 235, rockLine: 255, snowLine: 310 },
});

const WATER_REACH = 40;           // tiles; moisture and site scoring look no further than this

/**
 * Tile distance (4-neighbour steps, capped) to the nearest water tile, and separately to the
 * nearest sea or lake tile (beaches). g.distW / g.distOpen.
 */
export function computeWaterDistance(g) {
  const { N, nt, world } = g;
  const water = world.water;
  const distW = g.distW = new Uint8Array(nt).fill(255);
  const distOpen = g.distOpen = new Uint8Array(nt).fill(255);
  const q = new Int32Array(nt);
  for (let pass = 0; pass < 2; pass++) {
    const dist = pass === 0 ? distW : distOpen;
    let head = 0, tail = 0;
    for (let i = 0; i < nt; i++) {
      const k = water[i];
      if (k !== WATER.NONE && (pass === 0 || k !== WATER.RIVER)) { dist[i] = 0; q[tail++] = i; }
    }
    while (head < tail) {
      const i = q[head++], d = dist[i] + 1, x = i % N;
      if (d > WATER_REACH) break;
      if (x > 0 && dist[i - 1] === 255) { dist[i - 1] = d; q[tail++] = i - 1; }
      if (x < N - 1 && dist[i + 1] === 255) { dist[i + 1] = d; q[tail++] = i + 1; }
      if (i >= N && dist[i - N] === 255) { dist[i - N] = d; q[tail++] = i - N; }
      if (i < nt - N && dist[i + N] === 255) { dist[i + N] = d; q[tail++] = i + N; }
    }
  }
}

/** TFLAG.SHORE = dry tile with water in its 8-neighbourhood. Recomputed for a tile rect (inclusive). */
export function markShore(world, x0, y0, x1, y1) {
  const N = world.size, water = world.water, tflags = world.tflags;
  if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0; if (x1 >= N) x1 = N - 1; if (y1 >= N) y1 = N - 1;
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const ti = ty * N + tx;
      let shore = false;
      if (water[ti] === WATER.NONE) {
        for (let dy = -1; dy <= 1 && !shore; dy++) {
          const y = ty + dy;
          if (y < 0 || y >= N) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const x = tx + dx;
            if (x >= 0 && x < N && water[y * N + x] !== WATER.NONE) { shore = true; break; }
          }
        }
      }
      if (shore) tflags[ti] |= TFLAG.SHORE; else tflags[ti] &= ~TFLAG.SHORE;
    }
  }
}

/** Ground cover and forest density for every tile. */
export function* genCover(g) {
  const { N, world } = g;
  const rules = CLIMATE_RULES[world.climate] || CLIMATE_RULES[CLIMATE.TEMPERATE];
  const climate = world.climate;
  const rng = rngFork(g.rng, 41);
  const seed = () => rngU32(rng) | 0;
  const sMoist = seed(), sForest = seed(), sPatch = seed(), sLine = seed(), sTree = seed(), sBig = seed();
  const ground = world.ground, forest = world.forest, water = world.water, waterY = world.waterY;
  const distW = g.distW, distOpen = g.distOpen;
  const moist = g.moist = new Uint8Array(g.nt);    // 0..255, kept for town and industry siting
  const G = GROUND;

  for (let ty = 0; ty < N; ty++) {
    for (let tx = 0; tx < N; tx++) {
      const ti = ty * N + tx;
      if (water[ti] !== WATER.NONE) {
        ground[ti] = water[ti] === WATER.RIVER ? G.DIRT : G.SAND;
        forest[ti] = 0;
        continue;
      }
      const e = tileHeight(world, tx, ty), s = tileSlope(world, tx, ty);
      const dw = distW[ti];
      let m = rules.moisture + 0.3 * fbm2(sMoist, tx / 55, ty / 55, 3) + 0.42 * Math.exp(-dw / 7);
      m -= 0.15 * smoothstep(rules.treeLine * 0.5, rules.treeLine, e);
      m = m < 0 ? 0 : m > 1 ? 1 : m;
      moist[ti] = (m * 255) | 0;
      const wobble = valueNoise2(sLine, tx / 9, ty / 9);            // frays the altitude lines
      const patch = valueNoise2(sPatch, tx / 6, ty / 6);

      let gr;
      const beach = distOpen[ti] <= (patch > 0.2 ? 2 : 1) && e - nearWaterLevel(world, tx, ty) < 1.6 && s <= 2.5;
      if (e > rules.snowLine + wobble * 14) gr = G.SNOW;
      else if (e > rules.rockLine + wobble * 18 || s >= 5.75 + patch) gr = G.ROCK;
      else if (beach) gr = G.SAND;
      else if (climate === CLIMATE.ARID) {
        if (m > 0.62) gr = G.GRASS;
        else if (m > 0.42) gr = G.SCRUB;
        else if (m > 0.2 + 0.08 * patch) gr = patch > 0.35 ? G.SAND : G.DIRT;
        else gr = patch < -0.45 ? G.DIRT : G.SAND;
        if (s >= 4.25 && m <= 0.62) gr = G.ROCK;                    // dry slopes are bare mesas
      } else if (climate === CLIMATE.TROPICAL) {
        if (e > rules.treeLine + wobble * 15) gr = G.SCRUB;
        else if (m > 0.6) gr = G.JUNGLE;
        else if (m > 0.34) gr = G.GRASS;
        else gr = patch > 0.3 ? G.DIRT : G.SCRUB;
      } else {
        if (e > rules.treeLine + wobble * 15) gr = G.SCRUB;
        else if (m < 0.27) gr = patch > 0.25 ? G.DIRT : G.SCRUB;
        else gr = patch > 0.66 ? G.DIRT : G.GRASS;
      }
      ground[ti] = gr;

      let f = 0;
      if (gr !== G.SAND && gr !== G.ROCK && gr !== G.SNOW) {
        const n = 0.62 * fbm2(sForest, tx / 26, ty / 26, 4) + 0.38 * fbm2(sBig, tx / 70, ty / 70, 2);
        let d = smoothstep(rules.forestAt, rules.forestAt + 0.16, n * 0.5 + 0.5 + 0.35 * (m - 0.5));
        d *= smoothstep(rules.forestMoist - 0.08, rules.forestMoist + 0.08, m);
        d *= 1 - smoothstep(rules.treeLine - 30 + wobble * 10, rules.treeLine + wobble * 10, e);
        d *= 1 - smoothstep(4.5, 7, s);
        const r = hash2(sTree, tx, ty);
        if (d > 0.08) f = Math.round(d * (150 + (r & 127) * 0.82));
        else if (m > rules.forestMoist && (r >>> 8) / 16777216 < rules.scatter && s < 5 && e < rules.treeLine - 10 + wobble * 10) {
          f = 24 + ((r & 255) >> 2);
        }
        if (f === 0 && climate === CLIMATE.ARID && s < 5 && e < rules.treeLine + wobble * 10) f = aridScrub(hash2(sTree ^ 0x5bd1e995, tx, ty), gr, m, dw, patch);
        if (f > 255) f = 255;
        if (f < 16) f = 0;
      } else if (climate === CLIMATE.ARID && gr === G.SAND && !beach && s < 3) {
        // Even the dunes carry the odd thornbush.
        const r = hash2(sTree ^ 0x27d4eb2f, tx, ty);
        if ((r >>> 8) / 16777216 < 0.025 + 0.05 * m) f = 16 + (r & 15);
      }
      forest[ti] = f;
      if (climate === CLIMATE.TROPICAL && f > 140 && gr === G.GRASS) ground[ti] = G.JUNGLE;
    }
    if ((ty & 15) === 15) yield (ty + 1) / N;
  }
  yield 1;
}

/**
 * Arid ground outside the closed groves: groves along rivers and lakeshores and around damp hollows
 * (oases), sparse scrub everywhere else, so a desert map is never one bare plane.
 * @param {number} r tile hash @param {number} gr ground @param {number} m moisture 0..1
 * @param {number} dw tiles to water @param {number} patch noise -1..1
 */
function aridScrub(r, gr, m, dw, patch) {
  const p = (r >>> 8) / 16777216;
  if (dw <= 3) return p < 0.75 - 0.12 * dw ? 70 + (r & 63) + (3 - dw) * 20 : 0;   // riverside belt
  if (m > 0.4 && patch > 0.15) return p < 0.5 ? 50 + (r & 63) : 0;               // oasis groves
  const share = gr === GROUND.SCRUB || gr === GROUND.GRASS ? 0.16 + 0.25 * m : 0.07 + 0.2 * m;
  return p < share ? 18 + (r & 31) : 0;
}

/** Lowest water surface next to a tile (sea level when none is adjacent). */
function nearWaterLevel(world, tx, ty) {
  const N = world.size, water = world.water;
  let best = Infinity;
  for (let dy = -2; dy <= 2; dy++) {
    const y = ty + dy;
    if (y < 0 || y >= N) continue;
    for (let dx = -2; dx <= 2; dx++) {
      const x = tx + dx;
      if (x < 0 || x >= N) continue;
      const i = y * N + x;
      if (water[i] !== WATER.NONE && world.waterY[i] < best) best = world.waterY[i];
    }
  }
  return best === Infinity ? 0 : best;
}

const FIELD_INDUSTRIES = new Set(['farm', 'ranch', 'fruit_plantation', 'rubber_plantation']);

/**
 * After the sites are known: towns stand in clearings ringed by fields, and farms, ranches and
 * plantations get fields of their own. Purely cosmetic (ground) apart from the removed trees.
 * @param {object} g @param {(type:number, rot:number) => {w:number, h:number}} footprintOf
 */
export function dressSites(g, footprintOf) {
  const { N, world } = g;
  const rng = rngFork(g.rng, 43);
  const sField = rngU32(rng) | 0;
  const ground = world.ground, forest = world.forest, water = world.water;
  const fertile = (gr) => gr === GROUND.GRASS || gr === GROUND.SCRUB || gr === GROUND.DIRT || gr === GROUND.JUNGLE;

  const fields = (cx, cy, inner, outer, share) => {
    const x0 = Math.max(0, Math.floor(cx - outer)), x1 = Math.min(N - 1, Math.ceil(cx + outer));
    const y0 = Math.max(0, Math.floor(cy - outer)), y1 = Math.min(N - 1, Math.ceil(cy + outer));
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const ti = ty * N + tx;
        if (water[ti] !== WATER.NONE) continue;
        const d = Math.hypot(tx + 0.5 - cx, ty + 0.5 - cy);
        if (d < inner) {
          // The clearing itself: thin the trees towards the middle.
          if (forest[ti] > 0) { const keep = smoothstep(inner * 0.45, inner, d); forest[ti] = keep < 0.15 ? 0 : Math.round(forest[ti] * keep); }
          continue;
        }
        if (d > outer || !fertile(ground[ti]) || tileSlope(world, tx, ty) > 2.5) continue;
        // Fields come in blocks of 3 x 3 tiles; a block is farmed or not as a whole.
        const r = hash2(sField, (tx / 3) | 0, (ty / 3) | 0) / 4294967296;
        if (r < share * (1 - smoothstep(outer * 0.6, outer, d))) { ground[ti] = GROUND.FARMLAND; forest[ti] = 0; }
      }
    }
  };

  const arid = world.climate === CLIMATE.ARID;
  for (const t of world.townSites) {
    const r = 5 + 5 * t.size;
    fields(t.tx + 0.5, t.ty + 0.5, r, r + 7 + 5 * t.size, arid ? 0.3 : 0.55);
  }
  for (const s of world.industrySites) {
    if (!FIELD_INDUSTRIES.has(INDUSTRY_TYPES[s.type].key)) continue;
    const f = footprintOf(s.type, s.rot);
    fields(s.tx + f.w / 2, s.ty + f.h / 2, 0, Math.max(f.w, f.h) / 2 + 5, 0.8);
  }
}
