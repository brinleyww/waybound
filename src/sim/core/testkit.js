// Helpers for module unit tests: a small deterministic hand-made world, so a module can be tested
// with only core + itself installed (no dependency on worldgen or any other module being finished).
// Pure sim code; also used by the placeholder world generator.

import { GROUND, WATER, SEA_LEVEL } from './constants.js';
import { createSim } from './sim.js';
import { recomputeNav, updateHeightRange, markAllDirty, DIRTY_LAYERS } from './grid.js';

/**
 * Reset state.world to flat grassland, optionally with a rectangular sea/lake and a forest patch.
 * @param {object} state
 * @param {Object} [o]
 * @param {number} [o.height=8]      land height in metres
 * @param {{x0:number,y0:number,x1:number,y1:number,depth?:number}} [o.water] inclusive tile rect turned
 *        into sea (bed at -depth, default 6 m; surface at SEA_LEVEL). Vertices on the rect border are
 *        lowered to SEA_LEVEL + 0.5, so the outermost ring of water tiles is shallow shore and the
 *        land tiles around the rect slope down to it (use a low o.height, e.g. 2, for harbour tests).
 * @param {{x0:number,y0:number,x1:number,y1:number,density?:number}} [o.forest] inclusive tile rect of trees
 * @param {{x0:number,y0:number,x1:number,y1:number,height:number}} [o.hill] inclusive VERTEX rect raised to height
 */
export function makeFlatWorld(state, o = {}) {
  const w = state.world, n = w.size, s = n + 1;
  const height = o.height === undefined ? 8 : o.height;
  w.heightV.fill(height);
  w.ground.fill(GROUND.GRASS);
  w.water.fill(WATER.NONE);
  w.waterY.fill(0);
  w.nav.fill(0);
  w.forest.fill(0);
  w.occ.fill(0);
  w.occId.fill(0);
  w.tflags.fill(0);
  if (o.hill) {
    const r = o.hill;
    for (let vy = Math.max(0, r.y0); vy <= Math.min(n, r.y1); vy++) {
      for (let vx = Math.max(0, r.x0); vx <= Math.min(n, r.x1); vx++) w.heightV[vy * s + vx] = r.height;
    }
  }
  if (o.water) {
    const r = o.water, depth = r.depth === undefined ? 6 : r.depth;
    const x0 = Math.max(0, r.x0), y0 = Math.max(0, r.y0), x1 = Math.min(n - 1, r.x1), y1 = Math.min(n - 1, r.y1);
    for (let vy = y0 + 1; vy <= y1; vy++) for (let vx = x0 + 1; vx <= x1; vx++) w.heightV[vy * s + vx] = SEA_LEVEL - depth;
    // Border vertices of the rect drop to just above sea level (the shoreline).
    for (let vy = y0; vy <= y1 + 1; vy++) {
      for (let vx = x0; vx <= x1 + 1; vx++) {
        if (vx === x0 || vy === y0 || vx === x1 + 1 || vy === y1 + 1) w.heightV[vy * s + vx] = Math.min(w.heightV[vy * s + vx], SEA_LEVEL + 0.5);
      }
    }
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const ti = ty * n + tx;
        w.water[ti] = WATER.SEA; w.waterY[ti] = SEA_LEVEL; w.ground[ti] = GROUND.SAND;
      }
    }
  }
  if (o.forest) {
    const r = o.forest, d = r.density === undefined ? 200 : r.density;
    for (let ty = Math.max(0, r.y0); ty <= Math.min(n - 1, r.y1); ty++) {
      for (let tx = Math.max(0, r.x0); tx <= Math.min(n - 1, r.x1); tx++) {
        if (w.water[ty * n + tx] === WATER.NONE) w.forest[ty * n + tx] = d;
      }
    }
  }
  recomputeNav(w, 0, 0, n - 1, n - 1);
  updateHeightRange(w);
  w.townSites = [];
  w.industrySites = [];
  w.generated = true;
  state.ver.terrain++; state.ver.nav++; state.ver.forest++;
  for (const layer of DIRTY_LAYERS) markAllDirty(state, layer);
  return state;
}

/**
 * Strict sim on a small flat world with the given modules installed (in order).
 * Does NOT call sim.start(); call it after any extra setup.
 * @param {Object} [o]
 * @param {number} [o.size=64]
 * @param {number} [o.seed=1]
 * @param {object} [o.options]   extra GameOptions (sandbox defaults to true so money never blocks a test)
 * @param {object} [o.world]     options for makeFlatWorld
 * @param {Array<(sim:object)=>void>} [o.install] module install functions
 */
export function createTestSim(o = {}) {
  const options = Object.assign({ size: o.size || 64, seed: o.seed === undefined ? 1 : o.seed, sandbox: true }, o.options);
  const sim = createSim({ options, strict: true });
  makeFlatWorld(sim.state, o.world);
  for (const install of o.install || []) install(sim);
  return sim;
}
