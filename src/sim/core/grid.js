// Typed-array tile grid: layout, index math, height sampling, occupancy and chunk dirty tracking.
// Everything here is allocation-free except the create* functions.
//
// Layout (N = world.size):
//   tile  (tx,ty), 0 <= tx,ty < N        index ti = ty * N + tx        covers x in [tx*16,(tx+1)*16)
//   vertex(vx,vy), 0 <= vx,vy <= N       index vi = vy * (N+1) + vx    at world (vx*16, heightV[vi], vy*16)
//   tile corners: NW = vertex(tx,ty), NE = (tx+1,ty), SW = (tx,ty+1), SE = (tx+1,ty+1)
//   every tile is split along the NW-SE diagonal (sim sampling and the terrain mesh must agree).

import { TILE, CHUNK, OCC, WATER, MAP_EDGE_MARGIN, NAV_MIN_DEPTH, BUILD_MAX_SLOPE, TFLAG, SEA_LEVEL } from './constants.js';

/** Layers of per-chunk version counters in state.dirty. */
export const DIRTY_LAYERS = Object.freeze(['terrain', 'net', 'buildings', 'forest']);

/**
 * Allocate the tile arrays of state.world for an N x N map (flat land at height 8 m, nothing on it).
 * @param {number} size N
 */
export function createWorldGrid(size) {
  const n = size * size, nv = (size + 1) * (size + 1);
  const heightV = new Float32Array(nv).fill(8);
  return {
    size,
    climate: 0,
    seaLevel: SEA_LEVEL,
    heightV,                          // Float32 metres per vertex, multiples of HEIGHT_STEP
    ground: new Uint8Array(n),        // GROUND
    water: new Uint8Array(n),         // WATER
    waterY: new Float32Array(n),      // water surface y (m) where water != NONE
    nav: new Uint8Array(n),           // 1 = ships may sail here
    forest: new Uint8Array(n),        // tree density 0..255
    occ: new Uint8Array(n),           // OCC
    occId: new Int32Array(n),         // id of the occupant
    tflags: new Uint8Array(n),        // TFLAG bits
    heightMin: 8,
    heightMax: 8,
    townSites: [],                    // [{name, tx, ty, size}] produced by worldgen, consumed by economy.init
    industrySites: [],                // [{type, tx, ty, rot}]
    generated: false,
  };
}

export function chunksPerSide(size) { return Math.ceil(size / CHUNK); }

/** Per-chunk version counters, all starting at 1 (a renderer starting from 0 rebuilds everything). */
export function createDirty(size) {
  const n = chunksPerSide(size) ** 2;
  const d = {};
  for (const layer of DIRTY_LAYERS) d[layer] = new Uint32Array(n).fill(1);
  return d;
}

// ---------------------------------------------------------------------------- index math
export function tileIdx(world, tx, ty) { return ty * world.size + tx; }
export function vertIdx(world, vx, vy) { return vy * (world.size + 1) + vx; }
export function tileXOf(world, ti) { return ti % world.size; }
export function tileYOf(world, ti) { return (ti / world.size) | 0; }
export function inBounds(world, tx, ty) { return tx >= 0 && ty >= 0 && tx < world.size && ty < world.size; }
/** Inside the map and outside the unbuildable border margin. */
export function inBuildBounds(world, tx, ty) {
  const m = MAP_EDGE_MARGIN, n = world.size - MAP_EDGE_MARGIN;
  return tx >= m && ty >= m && tx < n && ty < n;
}
/** World x (or z) of a tile centre. */
export function tileCenter(t) { return (t + 0.5) * TILE; }
/** Tile coordinate containing world x (or z). */
export function worldToTile(x) { return Math.floor(x / TILE); }
export function chunkOfTile(world, tx, ty) {
  return ((ty / CHUNK) | 0) * chunksPerSide(world.size) + ((tx / CHUNK) | 0);
}

// ---------------------------------------------------------------------------- heights
export function vertexHeight(world, vx, vy) { return world.heightV[vy * (world.size + 1) + vx]; }

/** Mean of the four corner heights (the height used for things standing on the tile). */
export function tileHeight(world, tx, ty) {
  const s = world.size + 1, i = ty * s + tx, h = world.heightV;
  return (h[i] + h[i + 1] + h[i + s] + h[i + s + 1]) * 0.25;
}
export function tileMinHeight(world, tx, ty) {
  const s = world.size + 1, i = ty * s + tx, h = world.heightV;
  return Math.min(h[i], h[i + 1], h[i + s], h[i + s + 1]);
}
export function tileMaxHeight(world, tx, ty) {
  const s = world.size + 1, i = ty * s + tx, h = world.heightV;
  return Math.max(h[i], h[i + 1], h[i + s], h[i + s + 1]);
}
/** Spread between highest and lowest corner (m). 0 = flat tile. */
export function tileSlope(world, tx, ty) {
  const s = world.size + 1, i = ty * s + tx, h = world.heightV;
  const a = h[i], b = h[i + 1], c = h[i + s], d = h[i + s + 1];
  return Math.max(a, b, c, d) - Math.min(a, b, c, d);
}

/**
 * Terrain height at a world position (metres), exact for the NW-SE split triangulation.
 * Positions outside the map are clamped to the border.
 */
export function heightAt(world, x, z) {
  const n = world.size;
  let fx = x / TILE, fz = z / TILE;
  if (fx < 0) fx = 0; else if (fx > n) fx = n;
  if (fz < 0) fz = 0; else if (fz > n) fz = n;
  let tx = fx | 0, ty = fz | 0;
  if (tx >= n) tx = n - 1;
  if (ty >= n) ty = n - 1;
  const u = fx - tx, v = fz - ty;
  const s = n + 1, i = ty * s + tx, h = world.heightV;
  const h00 = h[i], h10 = h[i + 1], h01 = h[i + s], h11 = h[i + s + 1];
  return u >= v
    ? h00 + (h10 - h00) * u + (h11 - h10) * v
    : h00 + (h11 - h01) * u + (h01 - h00) * v;
}

/** Height of the visible surface at a world position: water surface over water tiles, else terrain. */
export function surfaceAt(world, x, z) {
  const n = world.size;
  let tx = Math.floor(x / TILE), ty = Math.floor(z / TILE);
  if (tx < 0) tx = 0; else if (tx >= n) tx = n - 1;
  if (ty < 0) ty = 0; else if (ty >= n) ty = n - 1;
  const ti = ty * n + tx;
  const h = heightAt(world, x, z);
  return world.water[ti] !== WATER.NONE && world.waterY[ti] > h ? world.waterY[ti] : h;
}

/** Recompute world.heightMin / heightMax (call after bulk height edits). */
export function updateHeightRange(world) {
  const h = world.heightV;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < h.length; i++) { const v = h[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  world.heightMin = lo; world.heightMax = hi;
}

// ---------------------------------------------------------------------------- water
export function isWater(world, tx, ty) { return world.water[ty * world.size + tx] !== WATER.NONE; }
/** Depth of water over the tile centre (m); 0 on dry tiles. */
export function waterDepth(world, tx, ty) {
  const ti = ty * world.size + tx;
  if (world.water[ti] === WATER.NONE) return 0;
  const d = world.waterY[ti] - tileHeight(world, tx, ty);
  return d > 0 ? d : 0;
}
export function isNavigable(world, tx, ty) {
  return tx >= 0 && ty >= 0 && tx < world.size && ty < world.size && world.nav[ty * world.size + tx] === 1;
}
/**
 * Recompute world.nav for a tile rectangle (inclusive): navigable = water tile with depth >=
 * NAV_MIN_DEPTH. The caller bumps state.ver.nav.
 */
export function recomputeNav(world, x0, y0, x1, y1) {
  const n = world.size;
  if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0; if (x1 >= n) x1 = n - 1; if (y1 >= n) y1 = n - 1;
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const ti = ty * n + tx;
      world.nav[ti] = world.water[ti] !== WATER.NONE && world.waterY[ti] - tileHeight(world, tx, ty) >= NAV_MIN_DEPTH ? 1 : 0;
    }
  }
}

// ---------------------------------------------------------------------------- occupancy
export function occAt(world, tx, ty) { return world.occ[ty * world.size + tx]; }
export function occIdAt(world, tx, ty) { return world.occId[ty * world.size + tx]; }

/**
 * Claim a tile. Also removes forest on it (bumping state.ver.forest and the forest dirty layer). Does
 * NOT mark any other dirty layer: the caller marks the layer its renderer listens to.
 * @param {object} state @param {number} tx @param {number} ty @param {number} kind OCC @param {number} id
 */
export function setOcc(state, tx, ty, kind, id) {
  const w = state.world, ti = ty * w.size + tx;
  w.occ[ti] = kind;
  w.occId[ti] = id | 0;
  if (kind !== OCC.NONE && w.forest[ti] !== 0) {
    w.forest[ti] = 0;
    state.ver.forest++;
    markTileDirty(state, 'forest', tx, ty);
  }
}
export function clearOcc(state, tx, ty) {
  const w = state.world, ti = ty * w.size + tx;
  w.occ[ti] = OCC.NONE;
  w.occId[ti] = 0;
}

/**
 * Generic "may a new ground structure claim this tile" test: inside build bounds, dry, unoccupied,
 * not flagged NO_BUILD / under a bridge, corner spread <= maxSlope.
 * @param {object} world @param {number} tx @param {number} ty
 * @param {number} [maxSlope=BUILD_MAX_SLOPE] metres; pass Infinity when the caller will level the tile
 */
export function isBuildable(world, tx, ty, maxSlope = BUILD_MAX_SLOPE) {
  if (!inBuildBounds(world, tx, ty)) return false;
  const ti = ty * world.size + tx;
  if (world.occ[ti] !== OCC.NONE || world.water[ti] !== WATER.NONE) return false;
  if (world.tflags[ti] & (TFLAG.NO_BUILD | TFLAG.BRIDGE_ABOVE)) return false;
  return maxSlope === Infinity || tileSlope(world, tx, ty) <= maxSlope;
}

/** True when any of the (up to 4) tiles touching a vertex is occupied. */
export function isVertexLocked(world, vx, vy) {
  const n = world.size, occ = world.occ;
  for (let dy = -1; dy <= 0; dy++) {
    for (let dx = -1; dx <= 0; dx++) {
      const tx = vx + dx, ty = vy + dy;
      if (tx >= 0 && ty >= 0 && tx < n && ty < n && occ[ty * n + tx] !== OCC.NONE) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------- dirty tracking
/** Bump the version of the chunk containing a tile in one layer. */
export function markTileDirty(state, layer, tx, ty) {
  const n = state.world.size;
  if (tx < 0 || ty < 0 || tx >= n || ty >= n) return;
  const arr = state.dirty[layer];
  arr[((ty / CHUNK) | 0) * chunksPerSide(n) + ((tx / CHUNK) | 0)]++;
}

/** Bump every chunk overlapping the tile rectangle (inclusive, clamped). */
export function markRectDirty(state, layer, x0, y0, x1, y1) {
  const n = state.world.size, cps = chunksPerSide(n), arr = state.dirty[layer];
  if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0; if (x1 >= n) x1 = n - 1; if (y1 >= n) y1 = n - 1;
  if (x1 < x0 || y1 < y0) return;
  const cx0 = (x0 / CHUNK) | 0, cy0 = (y0 / CHUNK) | 0, cx1 = (x1 / CHUNK) | 0, cy1 = (y1 / CHUNK) | 0;
  for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) arr[cy * cps + cx]++;
}

/**
 * A terrain vertex changed: bump the terrain layer for every chunk whose mesh (positions or
 * normals) depends on it, i.e. the tiles within 2 of the vertex.
 */
export function markVertexDirty(state, vx, vy) {
  markRectDirty(state, 'terrain', vx - 2, vy - 2, vx + 1, vy + 1);
}

/** Bump all chunks of a layer (after load, or after a bulk change). */
export function markAllDirty(state, layer) {
  const arr = state.dirty[layer];
  for (let i = 0; i < arr.length; i++) arr[i]++;
}
