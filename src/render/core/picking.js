// Analytic ray cast against the terrain heightfield (and the water surfaces on it). Pure math on the
// typed arrays of state.world: no scene graph, no GPU readback, no allocation.

import { TILE } from '../../sim/core/constants.js';
import { heightAt } from '../../sim/core/grid.js';

const EPS = 1e-4;

/**
 * Walk the tiles under a ray (2D DDA) and intersect the two triangles of each tile exactly, using the
 * NW-SE split of grid.js. Water tiles are hit at their surface. A ray that enters the map through the side
 * of the terrain block (below the ground at the border) hits the border there.
 * @param {object} world state.world
 * @param {number} ox @param {number} oy @param {number} oz   ray origin (world m)
 * @param {number} dx @param {number} dy @param {number} dz   ray direction (need not be unit length)
 * @param {{x:number,y:number,z:number,tx:number,ty:number,vx:number,vy:number,water:boolean}} out
 * @returns {boolean} false when the ray misses the map
 */
export function raycastTerrain(world, ox, oy, oz, dx, dy, dz, out) {
  const n = world.size, s = n + 1, size = n * TILE;
  const hv = world.heightV, water = world.water, waterY = world.waterY;
  const yLo = world.heightMin - 1, yHi = Math.max(world.heightMax, world.seaLevel) + 1;

  // Clip the ray to the box of the map.
  let t0 = 0, t1 = Infinity;
  if (Math.abs(dx) < 1e-12) { if (ox < 0 || ox > size) return false; }
  else {
    let a = (0 - ox) / dx, b = (size - ox) / dx;
    if (a > b) { const c = a; a = b; b = c; }
    if (a > t0) t0 = a; if (b < t1) t1 = b;
  }
  if (Math.abs(dz) < 1e-12) { if (oz < 0 || oz > size) return false; }
  else {
    let a = (0 - oz) / dz, b = (size - oz) / dz;
    if (a > b) { const c = a; a = b; b = c; }
    if (a > t0) t0 = a; if (b < t1) t1 = b;
  }
  if (Math.abs(dy) < 1e-12) { if (oy < yLo || oy > yHi) return false; }
  else {
    let a = (yLo - oy) / dy, b = (yHi - oy) / dy;
    if (a > b) { const c = a; a = b; b = c; }
    if (a > t0) t0 = a; if (b < t1) t1 = b;
  }
  if (t0 > t1) return false;

  const px = ox + dx * (t0 + EPS), pz = oz + dz * (t0 + EPS);
  let tx = Math.floor(px / TILE), ty = Math.floor(pz / TILE);
  if (tx < 0) tx = 0; else if (tx >= n) tx = n - 1;
  if (ty < 0) ty = 0; else if (ty >= n) ty = n - 1;
  if (t0 > 0) {
    const ex = px < 0 ? 0 : px > size ? size : px, ez = pz < 0 ? 0 : pz > size ? size : pz;
    const ground = heightAt(world, ex, ez), ti = ty * n + tx;
    const wet = water[ti] !== 0 && waterY[ti] > ground;
    const top = wet ? waterY[ti] : ground;
    if (oy + dy * t0 < top) {
      out.x = ex; out.y = top; out.z = ez;
      out.tx = tx; out.ty = ty;
      let vx = Math.round(ex / TILE), vy = Math.round(ez / TILE);
      if (vx > n) vx = n;
      if (vy > n) vy = n;
      out.vx = vx; out.vy = vy;
      out.water = wet;
      return true;
    }
  }
  const stepX = dx > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
  const tDeltaX = dx !== 0 ? TILE / Math.abs(dx) : Infinity;
  const tDeltaZ = dz !== 0 ? TILE / Math.abs(dz) : Infinity;
  let tMaxX = dx !== 0 ? ((dx > 0 ? (tx + 1) * TILE : tx * TILE) - ox) / dx : Infinity;
  let tMaxZ = dz !== 0 ? ((dz > 0 ? (ty + 1) * TILE : ty * TILE) - oz) / dz : Infinity;
  const du = dx / TILE, dv = dz / TILE;
  let t = t0;

  for (let guard = 0; guard < 4 * n + 8; guard++) {
    let tExit = tMaxX < tMaxZ ? tMaxX : tMaxZ;
    if (tExit > t1) tExit = t1;
    const i = ty * s + tx, ti = ty * n + tx;
    const h00 = hv[i], h10 = hv[i + 1], h01 = hv[i + s], h11 = hv[i + s + 1];
    let hmax = h00 > h10 ? h00 : h10; if (h01 > hmax) hmax = h01; if (h11 > hmax) hmax = h11;
    const wet = water[ti] !== 0;
    const wy = wet ? waterY[ti] : -Infinity;
    if (wy > hmax) hmax = wy;
    const yIn = oy + dy * t, yOut = oy + dy * tExit;
    if ((yIn < yOut ? yIn : yOut) <= hmax + EPS) {
      let best = Infinity, bestWater = false;
      const u0 = ox / TILE - tx, v0 = oz / TILE - ty;
      // Triangle NW-NE-SE (u >= v): h = h00 + (h10-h00) u + (h11-h10) v
      let a = h10 - h00, b = h11 - h10;
      let den = dy - a * du - b * dv;
      if (Math.abs(den) > 1e-12) {
        const th = (h00 + a * u0 + b * v0 - oy) / den;
        if (th >= t - EPS && th <= tExit + EPS) {
          const u = u0 + du * th, v = v0 + dv * th;
          if (u >= v - 1e-6 && u <= 1 + 1e-6 && v >= -1e-6) best = th;
        }
      }
      // Triangle NW-SE-SW (u < v): h = h00 + (h11-h01) u + (h01-h00) v
      a = h11 - h01; b = h01 - h00;
      den = dy - a * du - b * dv;
      if (Math.abs(den) > 1e-12) {
        const th = (h00 + a * u0 + b * v0 - oy) / den;
        if (th >= t - EPS && th <= tExit + EPS && th < best) {
          const u = u0 + du * th, v = v0 + dv * th;
          if (v >= u - 1e-6 && v <= 1 + 1e-6 && u >= -1e-6) best = th;
        }
      }
      if (wet && Math.abs(dy) > 1e-12) {
        const tw = (wy - oy) / dy;
        if (tw >= t - EPS && tw <= tExit + EPS && tw < best) { best = tw; bestWater = true; }
      }
      if (best !== Infinity) {
        const x = ox + dx * best, z = oz + dz * best;
        out.x = x; out.y = oy + dy * best; out.z = z;
        out.tx = tx; out.ty = ty;
        let vx = Math.round(x / TILE), vy = Math.round(z / TILE);
        if (vx < 0) vx = 0; else if (vx > n) vx = n;
        if (vy < 0) vy = 0; else if (vy > n) vy = n;
        out.vx = vx; out.vy = vy;
        out.water = bestWater;
        return true;
      }
    }
    if (tExit >= t1) return false;
    if (tMaxX < tMaxZ) { tx += stepX; t = tMaxX; tMaxX += tDeltaX; if (tx < 0 || tx >= n) return false; }
    else { ty += stepZ; t = tMaxZ; tMaxZ += tDeltaZ; if (ty < 0 || ty >= n) return false; }
  }
  return false;
}
