// sim/world - world generation, terraforming and tile queries. OWNER: worldgen.
// Contract: SPEC.md sections 3.3 (state.world), 6.2 (commands), 8.1 (sim.api.world).
//
//   terrain.js     heightmap, sea, lakes, rivers
//   cover.js       ground palette and forests per climate, shore flags, fields around sites
//   towns.js       town sites;  names.js  invented town names
//   industries.js  industry sites as balanced supply chains
//   terraform.js   earthworks solver behind the terraform commands, setVertexHeights, flattenRect

import {
  ERR, FOREST_CLEAR_COST, LEDGER, SEA_LEVEL, WATER,
  heightAt, tileHeight, tileSlope, isWater, waterDepth, isNavigable, isBuildable, inBounds, inBuildBounds,
  markTileDirty, markAllDirty, recomputeNav, updateHeightRange, DIRTY_LAYERS,
} from '../core/index.js';
import { createGen, genElevation, genWater, genRivers, finishWater } from './terrain.js';
import { computeWaterDistance, markShore, genCover, dressSites, CLIMATE_RULES } from './cover.js';
import { buildFlatTable, genTowns, TOWN_MIN_SPACING, TOWN_BORDER } from './towns.js';
import {
  genIndustries, levelSites, footprintOf, industryBudget, townClearance, rectGap,
  SITE_GAP, SITE_EDGE, TOWN_CLEAR, NEAR_TOWN_MAX, CHAIN_REACH,
} from './industries.js';
import { createEarthworks, MAX_BRUSH_RADIUS } from './terraform.js';

export {
  CLIMATE_RULES, footprintOf, industryBudget, townClearance, rectGap,
  TOWN_MIN_SPACING, TOWN_BORDER, SITE_GAP, SITE_EDGE, TOWN_CLEAR, NEAR_TOWN_MAX, CHAIN_REACH, MAX_BRUSH_RADIUS,
};

/**
 * @typedef {Object} WorldApi
 * @property {() => Generator<{phase:string, progress:number}>} generate
 *   NEW GAME ONLY. Fill state.world from state.options (seed, size, climate, hilliness, water,
 *   townCount, industryDensity, startYear): heightV, ground, water, waterY, nav, forest, tflags (SHORE),
 *   heightMin/Max, townSites [{name, tx, ty, size}] (size 0..1 relative start size, sorted largest
 *   first, names unique), industrySites [{type, tx, ty, rot}] (type = INDUSTRY_TYPES id valid for
 *   climate+year; tx,ty = NW tile of the w x h footprint, already level and buildable) and rivers
 *   [{sx, sy, mx, my, len, nav, into}] (source and mouth tile, length and navigable length in tiles).
 *   Yields progress ({phase, progress 0..1}) after bounded amounts of work. Sets world.generated.
 *   Never advances state.rng (every phase draws from its own fork).
 * @property {(x:number, z:number) => number} heightAt       terrain y at world metres
 * @property {(tx:number, ty:number) => number} tileHeight   mean corner height
 * @property {(tx:number, ty:number) => number} tileSlope    corner spread in metres
 * @property {(tx:number, ty:number) => boolean} isWater
 * @property {(tx:number, ty:number) => number} waterDepth   metres, 0 on land
 * @property {(tx:number, ty:number) => boolean} isNavigable
 * @property {(tx:number, ty:number, maxSlope?:number) => boolean} isBuildable
 * @property {(tx:number, ty:number, w:number, h:number, opts?:{maxSlope?:number, allowWater?:boolean, allowForest?:boolean}) => {ok:boolean, error?:string, tx?:number, ty?:number}} canBuildRect
 *   every tile of the rect passes isBuildable (maxSlope default Infinity = "will be levelled"); on
 *   failure error is an ERR code and tx,ty the first offending tile. allowForest: false also rejects
 *   tiles with trees (ERR.OCCUPIED).
 * @property {(vis:ArrayLike<number>, ys:ArrayLike<number>, opts?:{dryRun?:boolean, force?:boolean}) => {ok:boolean, error?:string, volume:number, cost:number}} setVertexHeights
 *   Low-level earthworks used by network/economy. Sets heightV[vis[k]] = ys[k] (snapped to
 *   HEIGHT_STEP, clamped to MIN/MAX_HEIGHT) and nothing else. Fails with ERR.OCCUPIED when a vertex
 *   that would change touches an occupied tile, unless opts.force. volume = sum |dy| * TILE^2 (m3),
 *   cost = sim.money.price(volume * EARTHWORK_COST). Does NOT charge: the caller adds cost to its own
 *   command cost. When not dryRun: dries / floods tiles where land crossed a water surface (occupied
 *   tiles never flood), keeps nav and SHORE flags current, marks terrain chunks dirty, bumps
 *   state.ver.terrain (ver.nav only when nav changed), emits 'terrain:changed'.
 * @property {(tx:number, ty:number, w:number, h:number, y?:number, opts?:{dryRun?:boolean, force?:boolean}) => {ok:boolean, error?:string, y:number, volume:number, cost:number}} flattenRect
 *   Level all (w+1)*(h+1) vertices of a tile rect to y and relax the surrounding ground so no
 *   adjacent-vertex step exceeds TERRAFORM_MAX_STEP (locked vertices outside the rect stay). Default
 *   y: mean of the current heights, but at least 0.5 m above any water surface touching the rect.
 *   Without force it fails with ERR.OCCUPIED when a rect vertex that must move is locked.
 * @property {(tx:number, ty:number, r:number) => {tx:number, ty:number}|null} nearestWater
 *   nearest navigable tile within r tiles (Chebyshev), or null
 */

/** @param {object} sim */
export function install(sim) {
  const state = sim.state;
  const world = state.world;
  const earth = createEarthworks(sim);
  const clampTile = (t) => { t |= 0; return t < 0 ? 0 : t >= world.size ? world.size - 1 : t; };

  function* sub(phase, from, to, gen) {
    for (const p of gen) yield { phase, progress: from + (to - from) * p };
  }

  function* generate() {
    const N = world.size, opt = state.options;
    world.climate = opt.climate;
    world.seaLevel = SEA_LEVEL;
    world.occ.fill(0); world.occId.fill(0); world.tflags.fill(0); world.forest.fill(0);
    world.townSites = []; world.industrySites = []; world.rivers = [];
    const g = createGen(state);
    yield { phase: 'terrain', progress: 0 };
    yield* sub('terrain', 0, 0.3, genElevation(g));
    yield* sub('water', 0.3, 0.44, genWater(g));
    yield* sub('rivers', 0.44, 0.5, genRivers(g));
    yield* sub('water', 0.5, 0.56, finishWater(g));
    recomputeNav(world, 0, 0, N - 1, N - 1);
    markShore(world, 0, 0, N - 1, N - 1);
    updateHeightRange(world);
    computeWaterDistance(g);
    yield { phase: 'climate', progress: 0.58 };
    yield* sub('climate', 0.58, 0.72, genCover(g));
    buildFlatTable(g);
    yield* sub('towns', 0.72, 0.82, genTowns(g));
    yield* sub('industries', 0.82, 0.95, genIndustries(g));

    levelSites(world);                          // industry sites are handed over level
    dressSites(g, footprintOf);
    yield { phase: 'industries', progress: 0.98 };

    updateHeightRange(world);
    world.generated = true;
    state.ver.terrain++; state.ver.nav++; state.ver.forest++;
    for (const layer of DIRTY_LAYERS) markAllDirty(state, layer);
    yield { phase: 'world', progress: 1 };
  }

  /** @type {WorldApi} */
  const api = {
    generate,
    heightAt: (x, z) => heightAt(world, x, z),
    tileHeight: (tx, ty) => tileHeight(world, clampTile(tx), clampTile(ty)),
    tileSlope: (tx, ty) => tileSlope(world, clampTile(tx), clampTile(ty)),
    isWater: (tx, ty) => inBounds(world, tx, ty) && isWater(world, tx, ty),
    waterDepth: (tx, ty) => (inBounds(world, tx, ty) ? waterDepth(world, tx, ty) : 0),
    isNavigable: (tx, ty) => isNavigable(world, tx, ty),
    isBuildable: (tx, ty, maxSlope) => isBuildable(world, tx, ty, maxSlope),
    canBuildRect(tx, ty, w, h, opts) {
      const maxSlope = opts && opts.maxSlope !== undefined ? opts.maxSlope : Infinity;
      const allowWater = !!(opts && opts.allowWater), noTrees = !!opts && opts.allowForest === false;
      const n = world.size;
      for (let y = ty; y < ty + h; y++) {
        for (let x = tx; x < tx + w; x++) {
          if (!inBuildBounds(world, x, y)) return { ok: false, error: ERR.OUT_OF_BOUNDS, tx: x, ty: y };
          if (world.water[y * n + x] !== WATER.NONE) {
            if (allowWater) continue;
            return { ok: false, error: ERR.WATER, tx: x, ty: y };
          }
          if (!isBuildable(world, x, y, maxSlope)) {
            return { ok: false, error: isBuildable(world, x, y, Infinity) ? ERR.TOO_STEEP : ERR.OCCUPIED, tx: x, ty: y };
          }
          if (noTrees && world.forest[y * n + x] > 0) return { ok: false, error: ERR.OCCUPIED, tx: x, ty: y };
        }
      }
      return { ok: true };
    },
    setVertexHeights: earth.setVertexHeights,
    flattenRect: earth.flattenRect,
    nearestWater(tx, ty, r) {
      tx |= 0; ty |= 0;
      if (isNavigable(world, tx, ty)) return { tx, ty };
      for (let d = 1; d <= r; d++) {
        // Walk the ring at Chebyshev distance d: top and bottom rows, then the two sides.
        for (let x = tx - d; x <= tx + d; x++) {
          if (isNavigable(world, x, ty - d)) return { tx: x, ty: ty - d };
          if (isNavigable(world, x, ty + d)) return { tx: x, ty: ty + d };
        }
        for (let y = ty - d + 1; y < ty + d; y++) {
          if (isNavigable(world, tx - d, y)) return { tx: tx - d, ty: y };
          if (isNavigable(world, tx + d, y)) return { tx: tx + d, ty: y };
        }
      }
      return null;
    },
  };
  sim.api.world = api;

  // SPEC 6.2. Result: { ok, cost, volume, preview: {tiles, bad, segs, boxes} }, booked under CONSTRUCTION.
  sim.commands.register('terraform.raise', (_sim, cmd) => earth.brush('raise', cmd));
  sim.commands.register('terraform.lower', (_sim, cmd) => earth.brush('lower', cmd));
  sim.commands.register('terraform.level', (_sim, cmd) => earth.brush('level', cmd));
  sim.commands.register('terraform.smooth', (_sim, cmd) => earth.brush('smooth', cmd));

  // Trees on otherwise empty tiles ('forest' key of the generic bulldoze command).
  sim.commands.registerBulldozer('forest', (_sim, tx, ty, dryRun) => {
    const ti = ty * world.size + tx;
    const cost = sim.money.price(FOREST_CLEAR_COST * world.forest[ti] / 255);
    if (dryRun) return { ok: true, cost };
    if (!sim.money.canAfford(cost)) return { ok: false, error: ERR.NO_MONEY, cost };
    world.forest[ti] = 0;
    markTileDirty(state, 'forest', tx, ty);
    state.ver.forest++;
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    return { ok: true, cost };
  });

}
