// Per-frame culling data shared with render-entities: which chunks are in the frustum and how far away
// they are. Pure math over typed arrays; nothing here allocates after attach.

import { CHUNK, CHUNK_M } from '../../sim/core/constants.js';

/** Head room above the terrain counted into a chunk's bounds (buildings, trees, bridges, masts). */
const BOUNDS_PAD_UP = 60;

export function createView() {
  return {
    cps: 0,
    chunkVisible: new Uint8Array(0),
    chunkDist: new Float32Array(0),
    camX: 0, camY: 0, camZ: 0,
    frame: 0,
    /** Metres: the distance chunks are culled at this frame (settings.drawDistance, stretched when zoomed far out). */
    drawDistance: 0,
    /** Number of chunks with chunkVisible = 1. */
    visibleCount: 0,
    /** Per chunk: lowest / highest terrain vertex (m), kept current against state.dirty.terrain. */
    chunkMinY: new Float32Array(0),
    chunkMaxY: new Float32Array(0),
    boundsVer: new Uint32Array(0),
  };
}

function chunkBounds(view, world, ci) {
  const n = world.size, s = n + 1, cps = view.cps, hv = world.heightV;
  const cx = ci % cps, cy = (ci / cps) | 0;
  const x0 = cx * CHUNK, y0 = cy * CHUNK;
  const x1 = Math.min(n, x0 + CHUNK), y1 = Math.min(n, y0 + CHUNK);
  let lo = Infinity, hi = -Infinity;
  for (let vy = y0; vy <= y1; vy++) {
    let i = vy * s + x0;
    for (let vx = x0; vx <= x1; vx++, i++) { const h = hv[i]; if (h < lo) lo = h; if (h > hi) hi = h; }
  }
  view.chunkMinY[ci] = lo; view.chunkMaxY[ci] = hi;
}

export function viewAttach(view, state) {
  const cps = Math.ceil(state.world.size / CHUNK), n = cps * cps;
  view.cps = cps;
  view.chunkVisible = new Uint8Array(n);
  view.chunkDist = new Float32Array(n);
  view.chunkMinY = new Float32Array(n);
  view.chunkMaxY = new Float32Array(n);
  view.boundsVer = new Uint32Array(n);
  for (let ci = 0; ci < n; ci++) { chunkBounds(view, state.world, ci); view.boundsVer[ci] = state.dirty.terrain[ci]; }
}

export function viewDetach(view) {
  view.cps = 0;
  view.chunkVisible = new Uint8Array(0);
  view.chunkDist = new Float32Array(0);
  view.chunkMinY = new Float32Array(0);
  view.chunkMaxY = new Float32Array(0);
  view.boundsVer = new Uint32Array(0);
  view.visibleCount = 0;
}

/**
 * Extract the six frustum planes (normalised, pointing inward) from a column-major view-projection matrix.
 * @param {ArrayLike<number>} m 16 elements  @param {Float32Array} out 24 numbers: nx, ny, nz, d per plane
 */
export function frustumPlanes(m, out) {
  for (let p = 0; p < 6; p++) {
    const axis = p >> 1, sign = p & 1 ? -1 : 1;
    let a = m[3] + sign * m[axis], b = m[7] + sign * m[4 + axis], c = m[11] + sign * m[8 + axis], d = m[15] + sign * m[12 + axis];
    const inv = 1 / (Math.sqrt(a * a + b * b + c * c) || 1);
    a *= inv; b *= inv; c *= inv; d *= inv;
    out[p * 4] = a; out[p * 4 + 1] = b; out[p * 4 + 2] = c; out[p * 4 + 3] = d;
  }
}

/**
 * Recompute chunkVisible / chunkDist for this frame.
 * @param {object} view @param {object} state
 * @param {Float32Array} planes from frustumPlanes()
 * @param {number} ex @param {number} ey @param {number} ez   camera eye
 * @param {number} drawDistance cull distance in metres
 */
export function viewUpdate(view, state, planes, ex, ey, ez, drawDistance) {
  const cps = view.cps, world = state.world, dirty = state.dirty.terrain;
  const vis = view.chunkVisible, dist = view.chunkDist, minY = view.chunkMinY, maxY = view.chunkMaxY, bver = view.boundsVer;
  const half = CHUNK_M * 0.5;
  let count = 0;
  view.camX = ex; view.camY = ey; view.camZ = ez;
  view.drawDistance = drawDistance;
  view.frame++;
  for (let cy = 0, ci = 0; cy < cps; cy++) {
    const cz = cy * CHUNK_M + half;
    for (let cx = 0; cx < cps; cx++, ci++) {
      if (bver[ci] !== dirty[ci]) { chunkBounds(view, world, ci); bver[ci] = dirty[ci]; }
      const lo = minY[ci], hi = maxY[ci] + BOUNDS_PAD_UP;
      const px = cx * CHUNK_M + half, py = (lo + hi) * 0.5;
      const hh = (hi - lo) * 0.5;
      const r = Math.sqrt(2 * half * half + hh * hh);
      const ddx = px - ex, ddy = (lo + maxY[ci]) * 0.5 - ey, ddz = cz - ez;
      const d = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
      dist[ci] = d;
      let v = d - r < drawDistance ? 1 : 0;
      if (v) {
        for (let p = 0; p < 20; p += 4) {
          if (planes[p] * px + planes[p + 1] * py + planes[p + 2] * cz + planes[p + 3] < -r) { v = 0; break; }
        }
      }
      vis[ci] = v;
      count += v;
    }
  }
  view.visibleCount = count;
}
