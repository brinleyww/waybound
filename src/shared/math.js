// Pure math + grid-direction helpers shared by sim, render, ui and tools.
// No DOM, no three.js, no allocation in the scalar helpers.

export const TAU = Math.PI * 2;
export const HALF_PI = Math.PI / 2;
export const SQRT2 = Math.SQRT2;

export function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
export function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
export function lerp(a, b, t) { return a + (b - a) * t; }
export function invLerp(a, b, v) { return a === b ? 0 : (v - a) / (b - a); }
export function smoothstep(a, b, v) { const t = clamp01(invLerp(a, b, v)); return t * t * (3 - 2 * t); }
export function sign(v) { return v > 0 ? 1 : v < 0 ? -1 : 0; }
export function approach(v, target, maxStep) {
  if (v < target) return v + maxStep > target ? target : v + maxStep;
  return v - maxStep < target ? target : v - maxStep;
}

/** Wrap an angle to (-PI, PI]. */
export function wrapAngle(a) {
  a = a % TAU;
  if (a > Math.PI) a -= TAU; else if (a <= -Math.PI) a += TAU;
  return a;
}
/** Shortest signed difference b - a, in (-PI, PI]. */
export function angleDelta(a, b) { return wrapAngle(b - a); }
/** Interpolate headings along the shortest arc. */
export function lerpAngle(a, b, t) { return a + wrapAngle(b - a) * t; }

// ---------------------------------------------------------------------------
// 8-direction grid. DIR8: 0=E(+x) 1=SE 2=S(+z) 3=SW 4=W 5=NW 6=N(-z) 7=NE.
// heading (radians) of a DIR8 = dir * PI/4, forward vector = (cos h, 0, sin h).
// ---------------------------------------------------------------------------
export const DX8 = Object.freeze([1, 1, 0, -1, -1, -1, 0, 1]);
export const DY8 = Object.freeze([0, 1, 1, 1, 0, -1, -1, -1]);
export const DIR8_NAMES = Object.freeze(['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE']);
/** 4-direction rotations used by stations/buildings: rot 0..3 == DIR8 0,2,4,6. */
export const DX4 = Object.freeze([1, 0, -1, 0]);
export const DY4 = Object.freeze([0, 1, 0, -1]);

/** DIR8 of a (dx,dy) step that is axis-aligned or exactly diagonal; -1 otherwise (or for 0,0). */
export function dir8Of(dx, dy) {
  if (dx === 0 && dy === 0) return -1;
  if (dx !== 0 && dy !== 0 && Math.abs(dx) !== Math.abs(dy)) return -1;
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  if (sx === 1) return sy === 0 ? 0 : sy === 1 ? 1 : 7;
  if (sx === -1) return sy === 0 ? 4 : sy === 1 ? 3 : 5;
  return sy === 1 ? 2 : 6;
}
export function dirHeading(dir) { return dir * (Math.PI / 4); }
export function oppositeDir(dir) { return (dir + 4) & 7; }
/** Smallest number of 45-degree steps between two DIR8 (0..4). */
export function dirTurn(a, b) { const d = Math.abs(a - b) & 7; return d > 4 ? 8 - d : d; }
/** Heading (radians) of a world-space delta. 0 = +x (east), PI/2 = +z (south). */
export function headingOf(dx, dz) { return Math.atan2(dz, dx); }
/** Nearest DIR8 to a heading. */
export function headingToDir(h) { return Math.round(wrapAngle(h) / (Math.PI / 4)) & 7; }

/**
 * Waypoints of an 8-direction route between two tiles: one straight leg and one diagonal leg.
 * @param {number} ax @param {number} ay @param {number} bx @param {number} by
 * @param {boolean} [diagFirst=false] run the diagonal leg first
 * @returns {number[][]} 2 or 3 waypoints [[tx,ty],...] (consecutive pairs are 8-aligned)
 */
export function route8(ax, ay, bx, by, diagFirst = false) {
  const dx = bx - ax, dy = by - ay;
  const adx = Math.abs(dx), ady = Math.abs(dy);
  if (dx === 0 && dy === 0) return [[ax, ay]];
  if (dx === 0 || dy === 0 || adx === ady) return [[ax, ay], [bx, by]];
  const d = Math.min(adx, ady), sx = Math.sign(dx), sy = Math.sign(dy);
  let mx, my;
  if (diagFirst) { mx = ax + sx * d; my = ay + sy * d; }
  else if (adx > ady) { mx = ax + sx * (adx - d); my = ay; }
  else { mx = ax; my = ay + sy * (ady - d); }
  return [[ax, ay], [mx, my], [bx, by]];
}

/**
 * Expand 8-aligned waypoints into unit steps.
 * @param {number[][]} waypoints [[tx,ty],...]
 * @returns {number[]|null} flat [tx0,ty0,tx1,ty1,...] of every tile visited once, or null when a leg is not 8-aligned
 */
export function expandPath8(waypoints) {
  if (!waypoints || waypoints.length === 0) return null;
  const out = [waypoints[0][0] | 0, waypoints[0][1] | 0];
  for (let i = 1; i < waypoints.length; i++) {
    let x = out[out.length - 2], y = out[out.length - 1];
    const bx = waypoints[i][0] | 0, by = waypoints[i][1] | 0;
    if (bx === x && by === y) continue;
    const d = dir8Of(bx - x, by - y);
    if (d < 0) return null;
    const n = Math.max(Math.abs(bx - x), Math.abs(by - y));
    for (let k = 0; k < n; k++) { x += DX8[d]; y += DY8[d]; out.push(x, y); }
  }
  return out;
}

/** Bresenham tiles from a to b inclusive. @returns {number[]} flat [x0,y0,x1,y1,...] */
export function lineTiles(ax, ay, bx, by) {
  const out = [];
  let dx = Math.abs(bx - ax), dy = -Math.abs(by - ay);
  const sx = ax < bx ? 1 : -1, sy = ay < by ? 1 : -1;
  let err = dx + dy, x = ax, y = ay;
  for (;;) {
    out.push(x, y);
    if (x === bx && y === by) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
  return out;
}

export function dist(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
export function dist2(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return dx * dx + dy * dy; }
/** Chebyshev (king-move) tile distance. */
export function chebyshev(ax, ay, bx, by) { return Math.max(Math.abs(bx - ax), Math.abs(by - ay)); }
/** Octile distance in tile units (cost of an 8-direction walk). */
export function octile(ax, ay, bx, by) {
  const dx = Math.abs(bx - ax), dy = Math.abs(by - ay);
  return dx > dy ? dx + dy * (SQRT2 - 1) : dy + dx * (SQRT2 - 1);
}

/** Round to a multiple of step. */
export function roundTo(v, step) { return Math.round(v / step) * step; }

/** km/h -> m/s and back. */
export function kmh(v) { return v / 3.6; }
export function toKmh(ms) { return ms * 3.6; }

/** Pack/unpack 0xRRGGBB. */
export function rgb(r, g, b) { return ((r & 255) << 16) | ((g & 255) << 8) | (b & 255); }
export function hexToCss(c) { return '#' + (c >>> 0).toString(16).padStart(6, '0').slice(-6); }

/**
 * Minimal binary min-heap keyed by float priority, storing int payloads. Reusable (clear()) so
 * pathfinders do not allocate per query.
 */
export class MinHeap {
  constructor(capacity = 1024) {
    this.keys = new Float64Array(capacity);
    this.vals = new Int32Array(capacity);
    this.size = 0;
  }
  clear() { this.size = 0; }
  push(key, val) {
    if (this.size === this.keys.length) {
      const k = new Float64Array(this.size * 2); k.set(this.keys); this.keys = k;
      const v = new Int32Array(this.size * 2); v.set(this.vals); this.vals = v;
    }
    const keys = this.keys, vals = this.vals;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p]; vals[i] = vals[p]; i = p;
    }
    keys[i] = key; vals[i] = val;
  }
  /** @returns {number} payload with the smallest key (undefined behaviour when empty; check size) */
  pop() {
    const keys = this.keys, vals = this.vals;
    const top = vals[0];
    this.topKey = keys[0];
    const n = --this.size;
    if (n > 0) {
      const key = keys[n], val = vals[n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= key) break;
        keys[i] = keys[c]; vals[i] = vals[c]; i = c;
      }
      keys[i] = key; vals[i] = val;
    }
    return top;
  }
}
