// Procedural geometry builder shared by every entity model (network chunks, sites, buildings, vehicles).
// Geo accumulates flat- or smooth-shaded primitives into growable typed arrays and turns them into one
// BufferGeometry: Float32 positions, Int8 normals, Uint8 vertex colours (stored linear), optional UVs
// (window texture) and optional tint masks: x and y say how much of instance colour A / B multiplies the
// vertex colour, z marks cargo vertices that collapse to nothing while the instance is empty.

import * as THREE from 'three';

const LINF = new Float32Array(256);
const LIN8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  const l = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  LINF[i] = l;
  LIN8[i] = Math.round(l * 255);
}

/** Write a 0xRRGGBB (sRGB) colour as linear floats. */
export function hexToLinear(hex, out, o) {
  out[o] = LINF[(hex >>> 16) & 255];
  out[o + 1] = LINF[(hex >>> 8) & 255];
  out[o + 2] = LINF[hex & 255];
}

/** Multiply the sRGB channels of a colour (shade < 1 darkens, > 1 lightens). */
export function shadeHex(hex, k) {
  let r = ((hex >>> 16) & 255) * k, g = ((hex >>> 8) & 255) * k, b = (hex & 255) * k;
  if (r > 255) r = 255; if (g > 255) g = 255; if (b > 255) b = 255;
  return ((r | 0) << 16) | ((g | 0) << 8) | (b | 0);
}

export function mixHex(a, b, t) {
  const ar = (a >>> 16) & 255, ag = (a >>> 8) & 255, ab = a & 255;
  const br = (b >>> 16) & 255, bg = (b >>> 8) & 255, bb = b & 255;
  return (Math.round(ar + (br - ar) * t) << 16) | (Math.round(ag + (bg - ag) * t) << 8) | Math.round(ab + (bb - ab) * t);
}

// Face masks for box().
export const FX1 = 1, FX0 = 2, FY1 = 4, FY0 = 8, FZ1 = 16, FZ0 = 32;
export const SIDES = FX1 | FX0 | FZ1 | FZ0;
export const NO_BOTTOM = SIDES | FY1;

const TAU = Math.PI * 2;
const COS = new Float64Array(33), SIN = new Float64Array(33);

export class Geo {
  /** @param {{uv?:boolean, tint?:boolean, cap?:number}} [o] */
  constructor(o = {}) {
    this.hasUV = !!o.uv;
    this.hasTint = !!o.tint;
    this.cap = o.cap || 2048;
    this.pos = new Float32Array(this.cap * 3);
    this.nrm = new Int8Array(this.cap * 3);
    this.col = new Uint8Array(this.cap * 3);
    this.uvs = this.hasUV ? new Float32Array(this.cap * 2) : null;
    this.tnt = this.hasTint ? new Uint8Array(this.cap * 3) : null;
    this.icap = this.cap * 3;
    this.idx = new Uint32Array(this.icap);      // base triangles
    this.icap2 = 1024;
    this.idx2 = new Uint32Array(this.icap2);    // detail triangles (drawn only near the camera)
    this.m = new Float64Array(12);
    this.stack = new Float64Array(12 * 12);
    this.reset();
  }

  reset() {
    this.nv = 0; this.ni = 0; this.ni2 = 0;
    this.det = false;
    this.sp = 0;
    this.orient = 0; this.ix = 0; this.iy = 0; this.iz = 0;
    this.cr = 255; this.cg = 255; this.cb = 255;
    this.t0 = 0; this.t1 = 0; this.t2 = 0;
    this.identity();
    return this;
  }

  // ------------------------------------------------------------------ state
  identity() { const m = this.m; m.fill(0); m[0] = m[5] = m[10] = 1; return this; }
  push() { this.stack.set(this.m, this.sp * 12); this.sp++; return this; }
  pop() { this.sp--; this.m.set(this.stack.subarray(this.sp * 12, this.sp * 12 + 12)); return this; }
  translate(x, y, z) {
    const m = this.m;
    m[3] += m[0] * x + m[1] * y + m[2] * z;
    m[7] += m[4] * x + m[5] * y + m[6] * z;
    m[11] += m[8] * x + m[9] * y + m[10] * z;
    return this;
  }
  /** Rotate about +y, three.js convention (rotation.y = a). A model facing +x with heading h uses rotY(-h). */
  rotY(a) {
    const m = this.m, c = Math.cos(a), s = Math.sin(a);
    for (let r = 0; r < 12; r += 4) {
      const x = m[r], z = m[r + 2];
      m[r] = c * x - s * z;
      m[r + 2] = s * x + c * z;
    }
    return this;
  }
  scale(sx, sy = sx, sz = sx) {
    const m = this.m;
    for (let r = 0; r < 12; r += 4) { m[r] *= sx; m[r + 1] *= sy; m[r + 2] *= sz; }
    return this;
  }

  /** Current colour from 0xRRGGBB (sRGB), optionally shaded. */
  c(hex, shade = 1) {
    let r = (hex >>> 16) & 255, g = (hex >>> 8) & 255, b = hex & 255;
    if (shade !== 1) {
      r = Math.min(255, r * shade) | 0; g = Math.min(255, g * shade) | 0; b = Math.min(255, b * shade) | 0;
    }
    this.cr = LIN8[r]; this.cg = LIN8[g]; this.cb = LIN8[b];
    return this;
  }
  /** Tint masks 0..1: a = how much instance colour A multiplies this vertex, b = the same for colour B. */
  tint(a, b) { this.t0 = Math.round(a * 255); this.t1 = Math.round(b * 255); return this; }
  /** Following vertices belong to the visible load (hidden on instances that carry nothing). */
  cargo(on) { this.t2 = on ? 255 : 0; return this; }
  /** Following triangles go to the detail index range (true) or the base range (false). */
  detail(on) { this.det = !!on; return this; }
  /** Orient following flat faces away from a point (local coordinates). */
  inside(x, y, z) { this.orient = 1; this.ix = x; this.iy = y; this.iz = z; return this; }
  /** Orient following flat faces upward. */
  up() { this.orient = 2; return this; }
  /** Trust the winding of following faces. */
  free() { this.orient = 0; return this; }

  // ------------------------------------------------------------------ storage
  _growV(n) {
    if (this.nv + n <= this.cap) return;
    let cap = this.cap * 2;
    while (cap < this.nv + n) cap *= 2;
    const grow = (a, k) => { const b = new a.constructor(cap * k); b.set(a.subarray(0, this.nv * k)); return b; };
    this.pos = grow(this.pos, 3); this.nrm = grow(this.nrm, 3); this.col = grow(this.col, 3);
    if (this.uvs) this.uvs = grow(this.uvs, 2);
    if (this.tnt) this.tnt = grow(this.tnt, 3);
    this.cap = cap;
  }
  _growI(n) {
    if (this.det) {
      if (this.ni2 + n <= this.icap2) return;
      let cap = this.icap2 * 2;
      while (cap < this.ni2 + n) cap *= 2;
      const b = new Uint32Array(cap); b.set(this.idx2.subarray(0, this.ni2)); this.idx2 = b; this.icap2 = cap;
    } else {
      if (this.ni + n <= this.icap) return;
      let cap = this.icap * 2;
      while (cap < this.ni + n) cap *= 2;
      const b = new Uint32Array(cap); b.set(this.idx.subarray(0, this.ni)); this.idx = b; this.icap = cap;
    }
  }

  /** Raw vertex already in output space. */
  _put(x, y, z, nx, ny, nz, u, v) {
    const i = this.nv, i3 = i * 3;
    this.pos[i3] = x; this.pos[i3 + 1] = y; this.pos[i3 + 2] = z;
    this.nrm[i3] = nx * 127; this.nrm[i3 + 1] = ny * 127; this.nrm[i3 + 2] = nz * 127;
    this.col[i3] = this.cr; this.col[i3 + 1] = this.cg; this.col[i3 + 2] = this.cb;
    if (this.uvs) { this.uvs[i * 2] = u; this.uvs[i * 2 + 1] = v; }
    if (this.tnt) { this.tnt[i3] = this.t0; this.tnt[i3 + 1] = this.t1; this.tnt[i3 + 2] = this.t2; }
    this.nv = i + 1;
    return i;
  }

  /** Vertex with an explicit (smooth) normal, both in local space. */
  v(x, y, z, nx, ny, nz, u = 0, v = 0) {
    this._growV(1);
    const m = this.m;
    let ox = m[0] * nx + m[1] * ny + m[2] * nz, oy = m[4] * nx + m[5] * ny + m[6] * nz, oz = m[8] * nx + m[9] * ny + m[10] * nz;
    const l = Math.sqrt(ox * ox + oy * oy + oz * oz) || 1;
    ox /= l; oy /= l; oz /= l;
    return this._put(m[0] * x + m[1] * y + m[2] * z + m[3], m[4] * x + m[5] * y + m[6] * z + m[7], m[8] * x + m[9] * y + m[10] * z + m[11], ox, oy, oz, u, v);
  }

  i3(a, b, c) {
    this._growI(3);
    if (this.det) { const o = this.ni2; this.idx2[o] = a; this.idx2[o + 1] = b; this.idx2[o + 2] = c; this.ni2 = o + 3; }
    else { const o = this.ni; this.idx[o] = a; this.idx[o + 1] = b; this.idx[o + 2] = c; this.ni = o + 3; }
  }

  // ------------------------------------------------------------------ flat faces
  /**
   * Flat quad a-b-c-d. Counter-clockwise seen from the front unless an orientation mode is active.
   * uv = optional [ua,va, ub,vb, uc,vc, ud,vd].
   */
  q(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, uv) {
    let flip = false;
    if (this.orient) {
      let nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
      let ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
      let nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (nx * nx + ny * ny + nz * nz < 1e-10) {
        nx = (cy - ay) * (dz - az) - (cz - az) * (dy - ay);
        ny = (cz - az) * (dx - ax) - (cx - ax) * (dz - az);
        nz = (cx - ax) * (dy - ay) - (cy - ay) * (dx - ax);
      }
      const s = this.orient === 2 ? ny
        : nx * ((ax + bx + cx + dx) * 0.25 - this.ix) + ny * ((ay + by + cy + dy) * 0.25 - this.iy) + nz * ((az + bz + cz + dz) * 0.25 - this.iz);
      flip = s < 0;
    }
    const m = this.m;
    const Ax = m[0] * ax + m[1] * ay + m[2] * az + m[3], Ay = m[4] * ax + m[5] * ay + m[6] * az + m[7], Az = m[8] * ax + m[9] * ay + m[10] * az + m[11];
    let Bx = m[0] * bx + m[1] * by + m[2] * bz + m[3], By = m[4] * bx + m[5] * by + m[6] * bz + m[7], Bz = m[8] * bx + m[9] * by + m[10] * bz + m[11];
    const Cx = m[0] * cx + m[1] * cy + m[2] * cz + m[3], Cy = m[4] * cx + m[5] * cy + m[6] * cz + m[7], Cz = m[8] * cx + m[9] * cy + m[10] * cz + m[11];
    let Dx = m[0] * dx + m[1] * dy + m[2] * dz + m[3], Dy = m[4] * dx + m[5] * dy + m[6] * dz + m[7], Dz = m[8] * dx + m[9] * dy + m[10] * dz + m[11];
    if (flip) { let t = Bx; Bx = Dx; Dx = t; t = By; By = Dy; Dy = t; t = Bz; Bz = Dz; Dz = t; }
    let nx = (By - Ay) * (Cz - Az) - (Bz - Az) * (Cy - Ay);
    let ny = (Bz - Az) * (Cx - Ax) - (Bx - Ax) * (Cz - Az);
    let nz = (Bx - Ax) * (Cy - Ay) - (By - Ay) * (Cx - Ax);
    let l = nx * nx + ny * ny + nz * nz;
    if (l < 1e-10) {
      nx = (Cy - Ay) * (Dz - Az) - (Cz - Az) * (Dy - Ay);
      ny = (Cz - Az) * (Dx - Ax) - (Cx - Ax) * (Dz - Az);
      nz = (Cx - Ax) * (Dy - Ay) - (Cy - Ay) * (Dx - Ax);
      l = nx * nx + ny * ny + nz * nz;
      if (l < 1e-10) return;
    }
    l = 1 / Math.sqrt(l); nx *= l; ny *= l; nz *= l;
    this._growV(4);
    let i;
    if (uv) {
      i = this._put(Ax, Ay, Az, nx, ny, nz, uv[0], uv[1]);
      if (flip) { this._put(Bx, By, Bz, nx, ny, nz, uv[6], uv[7]); this._put(Cx, Cy, Cz, nx, ny, nz, uv[4], uv[5]); this._put(Dx, Dy, Dz, nx, ny, nz, uv[2], uv[3]); }
      else { this._put(Bx, By, Bz, nx, ny, nz, uv[2], uv[3]); this._put(Cx, Cy, Cz, nx, ny, nz, uv[4], uv[5]); this._put(Dx, Dy, Dz, nx, ny, nz, uv[6], uv[7]); }
    } else {
      i = this._put(Ax, Ay, Az, nx, ny, nz, 0, 0);
      this._put(Bx, By, Bz, nx, ny, nz, 0, 0); this._put(Cx, Cy, Cz, nx, ny, nz, 0, 0); this._put(Dx, Dy, Dz, nx, ny, nz, 0, 0);
    }
    this.i3(i, i + 1, i + 2);
    this.i3(i, i + 2, i + 3);
  }

  /** Flat triangle. */
  t(ax, ay, az, bx, by, bz, cx, cy, cz) { this.q(ax, ay, az, bx, by, bz, cx, cy, cz, cx, cy, cz); }

  /** Axis-aligned box in local space. mask selects faces (default: no bottom). */
  box(x0, y0, z0, x1, y1, z1, mask = NO_BOTTOM) {
    let t;
    if (x0 > x1) { t = x0; x0 = x1; x1 = t; }
    if (y0 > y1) { t = y0; y0 = y1; y1 = t; }
    if (z0 > z1) { t = z0; z0 = z1; z1 = t; }
    const o = this.orient; this.orient = 0;
    if (mask & FX1) this.q(x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1);
    if (mask & FX0) this.q(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0);
    if (mask & FY1) this.q(x0, y1, z0, x0, y1, z1, x1, y1, z1, x1, y1, z0);
    if (mask & FY0) this.q(x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1);
    if (mask & FZ1) this.q(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1);
    if (mask & FZ0) this.q(x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0);
    this.orient = o;
    return this;
  }
  /** Box by centre of the base and size. */
  boxc(cx, y0, cz, sx, sy, sz, mask = NO_BOTTOM) {
    return this.box(cx - sx / 2, y0, cz - sz / 2, cx + sx / 2, y0 + sy, cz + sz / 2, mask);
  }

  /**
   * Flat-shaded loft along x through trapezoid sections, symmetric in z.
   * secs = [x, y0, y1, halfWidthBottom, halfWidthTop] per section.
   */
  loft(secs, capA = true, capB = true, bottom = true) {
    const n = (secs.length / 5) | 0;
    const o = this.orient, ox = this.ix, oy = this.iy, oz = this.iz;
    for (let i = 0; i < n - 1; i++) {
      const a = i * 5, b = a + 5;
      const xa = secs[a], ya0 = secs[a + 1], ya1 = secs[a + 2], wab = secs[a + 3], wat = secs[a + 4];
      const xb = secs[b], yb0 = secs[b + 1], yb1 = secs[b + 2], wbb = secs[b + 3], wbt = secs[b + 4];
      this.inside((xa + xb) / 2, (ya0 + ya1 + yb0 + yb1) / 4, 0);
      this.q(xa, ya1, -wat, xa, ya1, wat, xb, yb1, wbt, xb, yb1, -wbt);
      if (bottom) this.q(xa, ya0, -wab, xa, ya0, wab, xb, yb0, wbb, xb, yb0, -wbb);
      this.q(xa, ya0, wab, xb, yb0, wbb, xb, yb1, wbt, xa, ya1, wat);
      this.q(xa, ya0, -wab, xb, yb0, -wbb, xb, yb1, -wbt, xa, ya1, -wat);
      if (i === 0 && capA) this.q(xa, ya0, -wab, xa, ya0, wab, xa, ya1, wat, xa, ya1, -wat);
      if (i === n - 2 && capB) this.q(xb, yb0, -wbb, xb, yb0, wbb, xb, yb1, wbt, xb, yb1, -wbt);
    }
    this.orient = o; this.ix = ox; this.iy = oy; this.iz = oz;
    return this;
  }

  /**
   * Smooth loft along x through elliptical sections. secs = [x, centreY, radiusY, radiusZ] per section.
   */
  loftN(secs, sides = 8, capA = true, capB = true) {
    const n = (secs.length / 4) | 0;
    for (let k = 0; k <= sides; k++) { COS[k] = Math.cos(k / sides * TAU); SIN[k] = Math.sin(k / sides * TAU); }
    const base = this.nv;
    for (let i = 0; i < n; i++) {
      const x = secs[i * 4], cy = secs[i * 4 + 1], ry = secs[i * 4 + 2], rz = secs[i * 4 + 3];
      const p = i > 0 ? i - 1 : i, nx_ = i < n - 1 ? i + 1 : i;
      const dx = (secs[nx_ * 4] - secs[p * 4]) || 1;
      const slope = -((secs[nx_ * 4 + 2] + secs[nx_ * 4 + 3]) - (secs[p * 4 + 2] + secs[p * 4 + 3])) * 0.5 / dx;
      for (let k = 0; k < sides; k++) {
        const ny = COS[k] * (rz || 1), nz = SIN[k] * (ry || 1), l = Math.sqrt(ny * ny + nz * nz) || 1;
        this.v(x, cy + ry * COS[k], rz * SIN[k], slope, ny / l, nz / l);
      }
    }
    for (let i = 0; i < n - 1; i++) {
      for (let k = 0; k < sides; k++) {
        const k1 = (k + 1) % sides;
        const a = base + i * sides + k, b = base + i * sides + k1, c = base + (i + 1) * sides + k1, d = base + (i + 1) * sides + k;
        this.i3(a, b, c); this.i3(a, c, d);
      }
    }
    if (capA && (secs[2] > 1e-3 || secs[3] > 1e-3)) {
      const c = this.v(secs[0], secs[1], 0, -1, 0, 0);
      const r0 = this.nv;
      for (let k = 0; k < sides; k++) this.v(secs[0], secs[1] + secs[2] * COS[k], secs[3] * SIN[k], -1, 0, 0);
      for (let k = 0; k < sides; k++) this.i3(c, r0 + (k + 1) % sides, r0 + k);
    }
    const e = (n - 1) * 4;
    if (capB && (secs[e + 2] > 1e-3 || secs[e + 3] > 1e-3)) {
      const c = this.v(secs[e], secs[e + 1], 0, 1, 0, 0);
      const r0 = this.nv;
      for (let k = 0; k < sides; k++) this.v(secs[e], secs[e + 1] + secs[e + 2] * COS[k], secs[e + 3] * SIN[k], 1, 0, 0);
      for (let k = 0; k < sides; k++) this.i3(c, r0 + k, r0 + (k + 1) % sides);
    }
    return this;
  }

  /** Smooth frustum between two points (any axis). */
  tube(ax, ay, az, bx, by, bz, ra, rb, sides = 8, capA = false, capB = true) {
    let dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    dx /= len; dy /= len; dz /= len;
    // u = normalize(up x d), v = d x u  (so u x v = d)
    let ux, uy, uz;
    if (Math.abs(dy) < 0.99) { ux = dz; uy = 0; uz = -dx; } else { ux = 0; uy = -dz; uz = dy; }
    const ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    const vx = dy * uz - dz * uy, vy = dz * ux - dx * uz, vz = dx * uy - dy * ux;
    for (let k = 0; k <= sides; k++) { COS[k] = Math.cos(k / sides * TAU); SIN[k] = Math.sin(k / sides * TAU); }
    const base = this.nv;
    for (let k = 0; k < sides; k++) {
      const rx = COS[k] * ux + SIN[k] * vx, ry = COS[k] * uy + SIN[k] * vy, rz = COS[k] * uz + SIN[k] * vz;
      this.v(ax + rx * ra, ay + ry * ra, az + rz * ra, rx, ry, rz);
      this.v(bx + rx * rb, by + ry * rb, bz + rz * rb, rx, ry, rz);
    }
    for (let k = 0; k < sides; k++) {
      const a = base + k * 2, b = base + ((k + 1) % sides) * 2;
      this.i3(a, b, b + 1); this.i3(a, b + 1, a + 1);
    }
    if (capA && ra > 1e-3) {
      const c = this.v(ax, ay, az, -dx, -dy, -dz), r0 = this.nv;
      for (let k = 0; k < sides; k++) this.v(ax + (COS[k] * ux + SIN[k] * vx) * ra, ay + (COS[k] * uy + SIN[k] * vy) * ra, az + (COS[k] * uz + SIN[k] * vz) * ra, -dx, -dy, -dz);
      for (let k = 0; k < sides; k++) this.i3(c, r0 + (k + 1) % sides, r0 + k);
    }
    if (capB && rb > 1e-3) {
      const c = this.v(bx, by, bz, dx, dy, dz), r0 = this.nv;
      for (let k = 0; k < sides; k++) this.v(bx + (COS[k] * ux + SIN[k] * vx) * rb, by + (COS[k] * uy + SIN[k] * vy) * rb, bz + (COS[k] * uz + SIN[k] * vz) * rb, dx, dy, dz);
      for (let k = 0; k < sides; k++) this.i3(c, r0 + k, r0 + (k + 1) % sides);
    }
    return this;
  }

  /** Flat-shaded rectangular beam between two points: w across (horizontal), h along the other axis. */
  beam(ax, ay, az, bx, by, bz, w, h = w, caps = false) {
    let dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 1e-6) return this;
    dx /= len; dy /= len; dz /= len;
    let ux, uy, uz;
    if (Math.abs(dy) < 0.99) { ux = dz; uy = 0; uz = -dx; } else { ux = 1; uy = 0; uz = 0; }
    const ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
    ux = ux / ul * w / 2; uy = uy / ul * w / 2; uz = uz / ul * w / 2;
    let vx = dy * uz - dz * uy, vy = dz * ux - dx * uz, vz = dx * uy - dy * ux;
    const vl = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
    vx = vx / vl * h / 2; vy = vy / vl * h / 2; vz = vz / vl * h / 2;
    const o = this.orient, ox = this.ix, oy = this.iy, oz = this.iz;
    this.inside((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
    for (let k = 0; k < 4; k++) {
      const s0 = k === 0 || k === 3 ? 1 : -1, t0 = k < 2 ? 1 : -1;
      const s1 = k === 3 || k === 2 ? 1 : -1, t1 = k === 0 || k === 3 ? 1 : -1;
      this.q(
        ax + ux * s0 + vx * t0, ay + uy * s0 + vy * t0, az + uz * s0 + vz * t0,
        ax + ux * s1 + vx * t1, ay + uy * s1 + vy * t1, az + uz * s1 + vz * t1,
        bx + ux * s1 + vx * t1, by + uy * s1 + vy * t1, bz + uz * s1 + vz * t1,
        bx + ux * s0 + vx * t0, by + uy * s0 + vy * t0, bz + uz * s0 + vz * t0);
    }
    if (caps) {
      this.q(ax + ux + vx, ay + uy + vy, az + uz + vz, ax - ux + vx, ay - uy + vy, az - uz + vz, ax - ux - vx, ay - uy - vy, az - uz - vz, ax + ux - vx, ay + uy - vy, az + uz - vz);
      this.q(bx + ux + vx, by + uy + vy, bz + uz + vz, bx - ux + vx, by - uy + vy, bz - uz + vz, bx - ux - vx, by - uy - vy, bz - uz - vz, bx + ux - vx, by + uy - vy, bz + uz - vz);
    }
    this.orient = o; this.ix = ox; this.iy = oy; this.iz = oz;
    return this;
  }

  /** Smooth surface of revolution about a vertical axis. prof = [r, y, r, y, ...] from bottom to top. */
  lathe(cx, cz, prof, sides = 10, capTop = true) {
    const n = (prof.length / 2) | 0;
    for (let k = 0; k <= sides; k++) { COS[k] = Math.cos(k / sides * TAU); SIN[k] = Math.sin(k / sides * TAU); }
    const base = this.nv;
    for (let i = 0; i < n; i++) {
      const r = prof[i * 2], y = prof[i * 2 + 1];
      const p = i > 0 ? i - 1 : i, q = i < n - 1 ? i + 1 : i;
      let nr = prof[q * 2 + 1] - prof[p * 2 + 1], ny = -(prof[q * 2] - prof[p * 2]);
      const l = Math.sqrt(nr * nr + ny * ny) || 1;
      nr /= l; ny /= l;
      for (let k = 0; k < sides; k++) this.v(cx + r * COS[k], y, cz + r * SIN[k], nr * COS[k], ny, nr * SIN[k]);
    }
    for (let i = 0; i < n - 1; i++) {
      for (let k = 0; k < sides; k++) {
        const k1 = (k + 1) % sides;
        const lo = base + i * sides + k, lo1 = base + i * sides + k1, hi = base + (i + 1) * sides + k, hi1 = base + (i + 1) * sides + k1;
        this.i3(lo, hi, hi1); this.i3(lo, hi1, lo1);
      }
    }
    const rt = prof[(n - 1) * 2], yt = prof[(n - 1) * 2 + 1];
    if (capTop && rt > 1e-3) {
      const c = this.v(cx, yt, cz, 0, 1, 0), r0 = this.nv;
      for (let k = 0; k < sides; k++) this.v(cx + rt * COS[k], yt, cz + rt * SIN[k], 0, 1, 0);
      for (let k = 0; k < sides; k++) this.i3(c, r0 + (k + 1) % sides, r0 + k);
    }
    return this;
  }

  /** Vertical cylinder / frustum. */
  cyl(cx, cz, y0, y1, r0, r1 = r0, sides = 10, capTop = true) {
    P4[0] = r0; P4[1] = y0; P4[2] = r1; P4[3] = y1;
    return this.lathe(cx, cz, P4, sides, capTop);
  }

  // ------------------------------------------------------------------ roofs and walls
  /** Gable roof over a rectangle; ridge along x when alongX. Includes the two gable triangles. */
  gable(x0, z0, x1, z1, y, h, alongX = true, over = 0) {
    const o = this.orient, ox = this.ix, oy = this.iy, oz = this.iz;
    this.inside((x0 + x1) / 2, y - 1, (z0 + z1) / 2);
    if (alongX) {
      const zm = (z0 + z1) / 2, xa = x0 - over, xb = x1 + over;
      this.q(xa, y, z0, xb, y, z0, xb, y + h, zm, xa, y + h, zm);
      this.q(xa, y, z1, xb, y, z1, xb, y + h, zm, xa, y + h, zm);
      this.t(x0, y, z0, x0, y, z1, x0, y + h, zm);
      this.t(x1, y, z0, x1, y, z1, x1, y + h, zm);
    } else {
      const xm = (x0 + x1) / 2, za = z0 - over, zb = z1 + over;
      this.q(x0, y, za, x0, y, zb, xm, y + h, zb, xm, y + h, za);
      this.q(x1, y, za, x1, y, zb, xm, y + h, zb, xm, y + h, za);
      this.t(x0, y, z0, x1, y, z0, xm, y + h, z0);
      this.t(x0, y, z1, x1, y, z1, xm, y + h, z1);
    }
    this.orient = o; this.ix = ox; this.iy = oy; this.iz = oz;
    return this;
  }

  /** Hip roof (a pyramid when square); `top` > 0 leaves a flat top of that fraction (mansard). */
  hip(x0, z0, x1, z1, y, h, top = 0) {
    const o = this.orient, ox = this.ix, oy = this.iy, oz = this.iz;
    const xm = (x0 + x1) / 2, zm = (z0 + z1) / 2;
    this.inside(xm, y - 1, zm);
    const w = x1 - x0, d = z1 - z0;
    let rx, rz;
    if (top > 0) { rx = w / 2 * top; rz = d / 2 * top; }
    else if (w >= d) { rx = (w - d) / 2; rz = 0; } else { rx = 0; rz = (d - w) / 2; }
    const ax = xm - rx, bx = xm + rx, az = zm - rz, bz = zm + rz, yy = y + h;
    this.q(x0, y, z0, x1, y, z0, bx, yy, az, ax, yy, az);
    this.q(x0, y, z1, x1, y, z1, bx, yy, bz, ax, yy, bz);
    this.q(x0, y, z0, x0, y, z1, ax, yy, bz, ax, yy, az);
    this.q(x1, y, z0, x1, y, z1, bx, yy, bz, bx, yy, az);
    if (top > 0) this.q(ax, yy, az, ax, yy, bz, bx, yy, bz, bx, yy, az);
    this.orient = o; this.ix = ox; this.iy = oy; this.iz = oz;
    return this;
  }

  /** Mono-pitch roof rising toward +x (or +z). */
  shed(x0, z0, x1, z1, y, h, alongX = true) {
    const o = this.orient, ox = this.ix, oy = this.iy, oz = this.iz;
    this.inside((x0 + x1) / 2, y - 1, (z0 + z1) / 2);
    if (alongX) {
      this.q(x0, y, z0, x0, y, z1, x1, y + h, z1, x1, y + h, z0);
      this.q(x1, y, z0, x1, y, z1, x1, y + h, z1, x1, y + h, z0);
      this.t(x0, y, z0, x1, y, z0, x1, y + h, z0);
      this.t(x0, y, z1, x1, y, z1, x1, y + h, z1);
    } else {
      this.q(x0, y, z0, x1, y, z0, x1, y + h, z1, x0, y + h, z1);
      this.q(x0, y, z1, x1, y, z1, x1, y + h, z1, x0, y + h, z1);
      this.t(x0, y, z0, x0, y, z1, x0, y + h, z1);
      this.t(x1, y, z0, x1, y, z1, x1, y + h, z1);
    }
    this.orient = o; this.ix = ox; this.iy = oy; this.iz = oz;
    return this;
  }

  /** Factory sawtooth roof: n teeth along x, glazed vertical faces toward -x. */
  sawtooth(x0, z0, x1, z1, y, h, n, roofHex, glassHex) {
    const o = this.orient, ox = this.ix, oy = this.iy, oz = this.iz;
    const w = (x1 - x0) / n;
    for (let i = 0; i < n; i++) {
      const a = x0 + i * w, b = a + w;
      this.inside((a + b) / 2, y - 1, (z0 + z1) / 2);
      this.c(glassHex);
      this.q(a, y, z0, a, y, z1, a, y + h, z1, a, y + h, z0);
      this.c(roofHex);
      this.q(a, y + h, z0, a, y + h, z1, b, y, z1, b, y, z0);
      this.t(a, y, z0, b, y, z0, a, y + h, z0);
      this.t(a, y, z1, b, y, z1, a, y + h, z1);
    }
    this.orient = o; this.ix = ox; this.iy = oy; this.iz = oz;
    return this;
  }

  /**
   * Vertical wall from (ax,az) to (bx,bz). With a UV builder the wall carries the window texture:
   * bay = window spacing in metres (0 = blank wall, < 0 = continuous ribbon windows), floor = storey height.
   */
  wall(ax, az, bx, bz, y0, y1, bay = 0, floor = 3) {
    if (this.uvs && bay !== 0) {
      const len = Math.hypot(bx - ax, bz - az);
      const nf = Math.max(1, Math.round((y1 - y0) / floor));
      const nb = bay < 0 ? 0 : Math.max(1, Math.round(len / bay));
      const u0 = bay < 0 ? 0.5 : 0;
      UV8[0] = u0; UV8[1] = 0; UV8[2] = u0 + nb; UV8[3] = 0; UV8[4] = u0 + nb; UV8[5] = nf; UV8[6] = u0; UV8[7] = nf;
      this.q(ax, y0, az, bx, y0, bz, bx, y1, bz, ax, y1, az, UV8);
    } else {
      this.q(ax, y0, az, bx, y0, bz, bx, y1, bz, ax, y1, az);
    }
    return this;
  }

  /** Four outward walls of a rectangle (no top). */
  walls(x0, z0, x1, z1, y0, y1, bay = 0, floor = 3) {
    const o = this.orient, ox = this.ix, oy = this.iy, oz = this.iz;
    this.inside((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    this.wall(x0, z0, x1, z0, y0, y1, bay, floor);
    this.wall(x1, z0, x1, z1, y0, y1, bay, floor);
    this.wall(x1, z1, x0, z1, y0, y1, bay, floor);
    this.wall(x0, z1, x0, z0, y0, y1, bay, floor);
    this.orient = o; this.ix = ox; this.iy = oy; this.iz = oz;
    return this;
  }

  /** Horizontal rectangle facing up. */
  top(x0, z0, x1, z1, y) {
    const o = this.orient; this.orient = 0;
    this.q(x0, y, z0, x0, y, z1, x1, y, z1, x1, y, z0);
    this.orient = o;
    return this;
  }

  /** Flat disc facing up (fan). */
  disc(cx, y, cz, r, sides = 10) {
    for (let k = 0; k <= sides; k++) { COS[k] = Math.cos(k / sides * TAU); SIN[k] = Math.sin(k / sides * TAU); }
    const c = this.v(cx, y, cz, 0, 1, 0), r0 = this.nv;
    for (let k = 0; k < sides; k++) this.v(cx + r * COS[k], y, cz + r * SIN[k], 0, 1, 0);
    for (let k = 0; k < sides; k++) this.i3(c, r0 + (k + 1) % sides, r0 + k);
    return this;
  }

  /** Flat quad wound so that its normal points along (nx, ny, nz) (local space). */
  qd(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, nx, ny, nz) {
    const o = this.orient; this.orient = 0;
    const ux = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const uy = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const uz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (ux * nx + uy * ny + uz * nz >= 0) this.q(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
    else this.q(ax, ay, az, dx, dy, dz, cx, cy, cz, bx, by, bz);
    this.orient = o;
    return this;
  }

  /** Flat quad drawn on both sides (thin plates, wires, fences). */
  q2(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz) {
    const o = this.orient; this.orient = 0;
    this.q(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
    this.q(ax, ay, az, dx, dy, dz, cx, cy, cz, bx, by, bz);
    this.orient = o;
    return this;
  }

  /** Smooth ellipsoid (or its upper half when `half`). */
  ball(cx, cy, cz, r, ry = r, sides = 8, rings = 4, half = false) {
    const n = rings + 1;
    const a0 = half ? 0 : -Math.PI / 2;
    for (let i = 0; i < n; i++) {
      const a = a0 + (Math.PI / 2 - a0) * (i / rings);
      BALL[i * 2] = Math.max(0, Math.cos(a)) * r;
      BALL[i * 2 + 1] = cy + Math.sin(a) * ry;
    }
    return this.lathe(cx, cz, BALL.subarray(0, n * 2), sides, false);
  }

  /** Vertical cone. */
  cone(cx, cz, y0, y1, r, sides = 8) { return this.cyl(cx, cz, y0, y1, r, 0, sides, false); }

  // ------------------------------------------------------------------ output
  get triangles() { return (this.ni + this.ni2) / 3; }

  /**
   * Copy the accumulated data into a new BufferGeometry. userData.baseCount = index count of the base
   * range (the detail range follows it), userData.triangles = total.
   */
  toGeometry() {
    const g = new THREE.BufferGeometry();
    const nv = this.nv;
    g.setAttribute('position', new THREE.BufferAttribute(this.pos.slice(0, nv * 3), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.nrm.slice(0, nv * 3), 3, true));
    g.setAttribute('color', new THREE.BufferAttribute(this.col.slice(0, nv * 3), 3, true));
    if (this.uvs) g.setAttribute('uv', new THREE.BufferAttribute(this.uvs.slice(0, nv * 2), 2));
    if (this.tnt) g.setAttribute('tintMask', new THREE.BufferAttribute(this.tnt.slice(0, nv * 3), 3, true));
    const ni = this.ni + this.ni2;
    const index = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
    index.set(this.idx.subarray(0, this.ni), 0);
    index.set(this.idx2.subarray(0, this.ni2), this.ni);
    g.setIndex(new THREE.BufferAttribute(index, 1));
    g.userData.baseCount = this.ni;
    g.userData.triangles = ni / 3;
    g.computeBoundingSphere();
    return g;
  }
}

const P4 = new Float64Array(4);
const BALL = new Float64Array(34);
const UV8 = new Float32Array(8);
