// Development aid for render-core only (dev/harness.html, dev/check.mjs): fills a fresh state with a rough
// stand-in landscape so the renderer can be exercised without the real world generator. Not used by the game.

import { createState } from '../../../sim/core/state.js';
import { GROUND, WATER, OCC, CLIMATE, ZONE } from '../../../sim/core/constants.js';
import { recomputeNav, updateHeightRange, markAllDirty, DIRTY_LAYERS, tileHeight, tileSlope } from '../../../sim/core/grid.js';
import { fbm2, ridged2, hash01 } from '../../../shared/noise.js';

/**
 * @param {{size?:number, seed?:number, climate?:number}} [o]
 * @returns {{state:object, api:object, on:Function}} a sim-shaped object: state plus the bits of sim.api the renderer reads
 */
export function makeFakeSim(o = {}) {
  const state = createState({ size: o.size || 192, seed: o.seed === undefined ? 7 : o.seed, climate: o.climate || 0 });
  const w = state.world, n = w.size, s = n + 1, seed = state.seed;

  for (let vy = 0; vy <= n; vy++) {
    for (let vx = 0; vx <= n; vx++) {
      const x = vx / 64, y = vy / 64;
      const base = fbm2(seed, x, y, 5) * 0.5 + 0.5;
      const ridge = ridged2(seed + 9, x * 0.8, y * 0.8, 4);
      const coast = (vx / n - 0.28) * 3;
      let h = (base - 0.36) * 80 + Math.max(0, base - 0.5) * ridge * 300;
      h = Math.min(h, coast * 60 + (base - 0.4) * 40);
      w.heightV[vy * s + vx] = Math.round(Math.max(-40, Math.min(320, h)) * 4) / 4;
    }
  }

  // A lake held above sea level in the first sizeable inland hollow, and a river running down to the coast.
  const lake = { tx: Math.round(n * 0.62), ty: Math.round(n * 0.35), r: Math.round(n * 0.06) };
  const lakeY = Math.round(tileHeight(w, lake.tx, lake.ty)) + 1;
  for (let vy = lake.ty - lake.r; vy <= lake.ty + lake.r + 1; vy++) {
    for (let vx = lake.tx - lake.r; vx <= lake.tx + lake.r + 1; vx++) {
      const d = Math.hypot(vx - lake.tx, vy - lake.ty) / lake.r;
      if (d < 1.4) {
        const i = vy * s + vx;
        const bowl = lakeY - 5 * Math.max(0, 1 - d * d), rim = lakeY + 2.5;
        const t = Math.min(1, Math.max(0, (d - 0.8) / 0.6));
        w.heightV[i] = Math.round((d < 1 ? bowl : rim + (w.heightV[i] - rim) * t) * 4) / 4;
      }
    }
  }
  const river = [];
  for (let tx = lake.tx - lake.r; tx > 2; tx--) {
    const ty = Math.round(lake.ty + Math.sin(tx * 0.11) * n * 0.05 + (lake.tx - tx) * 0.25);
    if (ty < 2 || ty >= n - 2) break;
    river.push(tx, ty);
  }
  let bed = lakeY - 1.5;
  for (let k = 0; k < river.length; k += 2) {
    const tx = river[k], ty = river[k + 1];
    let lo = Infinity;
    for (let dy = 0; dy <= 2; dy++) for (let dx = 0; dx <= 1; dx++) lo = Math.min(lo, w.heightV[(ty + dy) * s + tx + dx]);
    bed = Math.min(bed, lo - 0.75);
    if (bed < -2) break;
    for (let dy = 0; dy <= 2; dy++) for (let dx = 0; dx <= 1; dx++) w.heightV[(ty + dy) * s + tx + dx] = Math.round(bed * 4) / 4;
    for (let dy = 0; dy <= 1; dy++) {
      const ti = (ty + dy) * n + tx;
      w.water[ti] = WATER.RIVER; w.waterY[ti] = Math.round((bed + 1) * 4) / 4;
    }
  }

  const arid = w.climate === CLIMATE.ARID, tropical = w.climate === CLIMATE.TROPICAL;
  for (let ty = 0; ty < n; ty++) {
    for (let tx = 0; tx < n; tx++) {
      const ti = ty * n + tx, h = tileHeight(w, tx, ty), slope = tileSlope(w, tx, ty);
      if (h < 0 && w.water[ti] === WATER.NONE) { w.water[ti] = WATER.SEA; w.waterY[ti] = 0; }
      if (Math.hypot(tx + 0.5 - lake.tx, ty + 0.5 - lake.ty) < lake.r && h < lakeY) { w.water[ti] = WATER.LAKE; w.waterY[ti] = lakeY; }
      const patch = fbm2(seed + 77, tx / 24, ty / 24, 3);
      let g = arid ? (patch > 0.1 ? GROUND.SCRUB : GROUND.SAND) : tropical ? (patch > 0 ? GROUND.JUNGLE : GROUND.GRASS) : GROUND.GRASS;
      if (h < 2.5) g = GROUND.SAND;
      else if (slope > 9) g = GROUND.ROCK;
      else if (h > (arid ? 400 : tropical ? 260 : 170)) g = GROUND.SNOW;
      else if (h > 120) g = patch > 0 ? GROUND.ROCK : GROUND.DIRT;
      else if (slope < 2 && patch < -0.22 && h > 4 && h < 60) g = GROUND.FARMLAND;
      else if (arid && patch < -0.3) g = GROUND.DIRT;
      w.ground[ti] = g;
      const fo = fbm2(seed + 301, tx / 18, ty / 18, 4);
      const want = arid ? fo > 0.15 : tropical ? fo > -0.2 : fo > -0.08;
      if (want && w.water[ti] === WATER.NONE && slope < 10 && h > 2.5 && h < (tropical ? 200 : 140) && g !== GROUND.FARMLAND) {
        w.forest[ti] = Math.min(255, 70 + Math.round((fo + 0.25) * (arid ? 220 : 700)));
      }
    }
  }

  // A stand-in town: a street cross with zoned buildings, plus a pollution plume, for the data layers.
  const cx = Math.round(n * 0.55), cy = Math.round(n * 0.62);
  for (let k = -12; k <= 12; k++) {
    for (const [tx, ty] of [[cx + k, cy], [cx, cy + k]]) {
      const ti = ty * n + tx;
      if (w.water[ti] !== WATER.NONE) continue;
      w.occ[ti] = OCC.ROAD; w.forest[ti] = 0; w.ground[ti] = GROUND.PAVED;
    }
  }
  const b = state.buildings;
  for (let dy = -9; dy <= 9; dy++) {
    for (let dx = -9; dx <= 9; dx++) {
      const tx = cx + dx, ty = cy + dy, ti = ty * n + tx;
      if (w.occ[ti] !== OCC.NONE || w.water[ti] !== WATER.NONE || hash01(seed, tx, ty) > 0.55) continue;
      if (Math.abs(dx) > 2 && Math.abs(dy) > 2 && (dx + dy) % 3 !== 0) continue;
      const i = b.count++;
      b.tx[i] = tx; b.ty[i] = ty; b.level[i] = 1; b.zone[i] = Math.abs(dx) + Math.abs(dy) < 6 ? ZONE.COM : dx > 5 ? ZONE.IND : ZONE.RES;
      w.occ[ti] = OCC.BUILDING; w.occId[ti] = i; w.forest[ti] = 0;
    }
  }
  const cells = state.econ.pollutionCells;
  for (let py = 0; py < cells; py++) {
    for (let px = 0; px < cells; px++) {
      const d = Math.hypot(px * 8 + 4 - cx, py * 8 + 4 - cy);
      state.econ.pollution[py * cells + px] = Math.max(0, 1.1 - d / 30);
    }
  }
  const catchment = new Uint8Array(n * n);
  for (const [sx, sy] of [[cx - 4, cy], [cx + 5, cy], [cx, cy + 7]]) {
    for (let ty = sy - 6; ty <= sy + 6; ty++) for (let tx = sx - 6; tx <= sx + 6; tx++) catchment[ty * n + tx]++;
  }

  recomputeNav(w, 0, 0, n - 1, n - 1);
  updateHeightRange(w);
  w.generated = true;
  for (const layer of DIRTY_LAYERS) markAllDirty(state, layer);
  return {
    state,
    api: { network: { catchmentGrid: () => catchment } },
    on: () => () => {},
    town: { tx: cx, ty: cy },
  };
}
