// Building blocks for station, depot and industry models: sheds, tanks, chimneys, cranes, heaps and
// ground patches. Everything draws into one Geo in the local frame the caller set up (metres, y = 0 at the
// site's base height). `down` is how far ground-touching walls reach below y = 0 so that sloping lots
// never show a gap.

import { TILE, heightAt } from '../../sim/core/index.js';

/**
 * @param {import('./geom.js').Geo} g
 * @param {object} world state.world
 */
export function createParts(g, world) {
  let down = 0;
  /** Height the last hall was stood at, so that its doors follow it. */
  let hallY = 0;

  /** On unlevelled lots (down > 0) stand the next part on the terrain at (x, z). Returns true when it pushed. */
  function up(x, z) {
    if (down <= 0) return false;
    const y = groundY(x, z);
    g.push(); g.translate(0, y, 0);
    return true;
  }
  function groundY(x, z) {
    const m = g.m;
    return heightAt(world, m[0] * x + m[2] * z + m[3], m[8] * x + m[10] * z + m[11]) - m[7];
  }

  const P = {
    /** Depth below y = 0 that following ground-touching parts extend to. */
    setDown(d) { down = d; hallY = 0; },

    /**
     * Rectangular building. o: wall, roof colours; roofType 'gable'|'hip'|'flat'|'shed'|'saw'|'mansard';
     * rise; bay (window spacing in m, 0 = blank, < 0 ribbon); floor (storey height); alongX (ridge direction);
     * over (eaves overhang); teeth (sawtooth count).
     */
    hall(x0, z0, x1, z1, h, o) {
      const bay = o.bay === undefined ? 0 : o.bay, floor = o.floor || 3.2;
      hallY = down > 0 ? groundY((x0 + x1) / 2, (z0 + z1) / 2) : 0;
      const lifted = up((x0 + x1) / 2, (z0 + z1) / 2);
      g.c(o.wall);
      if (down > 0) g.walls(x0, z0, x1, z1, -down, 0, 0);
      g.walls(x0, z0, x1, z1, 0, h, bay, floor);
      const rise = o.rise === undefined ? 2 : o.rise;
      const alongX = o.alongX === undefined ? (x1 - x0 >= z1 - z0) : o.alongX;
      const over = o.over || 0;
      switch (o.roofType || 'gable') {
        case 'flat':
          g.c(o.roof); g.top(x0, z0, x1, z1, h + 0.25);
          g.c(o.wall, 0.9); g.walls(x0, z0, x1, z1, h, h + 0.25, 0);
          break;
        case 'hip': g.c(o.roof); g.hip(x0 - over, z0 - over, x1 + over, z1 + over, h, rise); break;
        case 'mansard': g.c(o.roof); g.hip(x0, z0, x1, z1, h, rise, 0.7); break;
        case 'shed': g.c(o.roof); g.shed(x0, z0, x1, z1, h, rise, alongX); break;
        case 'saw': g.sawtooth(x0, z0, x1, z1, h, rise, o.teeth || 3, o.roof, 0x6f8fa3); break;
        default:
          g.c(o.roof); g.gable(x0, z0, x1, z1, h, rise, alongX, over);
          break;
      }
      if (lifted) g.pop();
      return P;
    },

    /** Dark door (or any flat panel) on a wall: at x = const when `onX`, else at z = const. Faces sign. */
    door(onX, at, a0, a1, y0, y1, sign, color = 0x2a2623) {
      g.c(color);
      const e = at + sign * 0.06;
      y0 += hallY; y1 += hallY;
      if (onX) g.qd(e, y0, a0, e, y0, a1, e, y1, a1, e, y1, a0, sign, 0, 0);
      else g.qd(a0, y0, e, a1, y0, e, a1, y1, e, a0, y1, e, 0, 0, sign);
      return P;
    },

    chimney(x, z, h, r, color = 0x8a5a48) {
      const lifted = up(x, z);
      g.c(color); g.cyl(x, z, -down, h, r, r * 0.72, 8, false);
      g.c(0x1c1b1b); g.disc(x, h - 0.05, z, r * 0.6, 8);
      if (lifted) g.pop();
      return P;
    },

    /** Upright storage tank with a shallow conical roof. */
    tank(x, z, r, h, color = 0xc9cbc8, roof) {
      const lifted = up(x, z);
      g.c(color); g.cyl(x, z, -down, h, r, r, 12, false);
      g.c(roof === undefined ? color : roof, 0.9); g.cone(x, z, h, h + r * 0.28, r, 12);
      if (lifted) g.pop();
      return P;
    },

    silo(x, z, r, h, color = 0xb9b6a8, cap = 0x8b8f93) {
      const lifted = up(x, z);
      g.c(color); g.cyl(x, z, -down, h, r, r, 10, false);
      g.c(cap); g.cone(x, z, h, h + r * 0.9, r * 1.04, 10);
      if (lifted) g.pop();
      return P;
    },

    /** Horizontal pressure vessel on two saddles. */
    drum(x, z, len, r, alongX, color = 0xd8d8d2) {
      const y = r + 0.9;
      const lifted = up(x, z);
      g.c(color);
      if (alongX) g.tube(x - len / 2, y, z, x + len / 2, y, z, r, r, 10, true, true);
      else g.tube(x, y, z - len / 2, x, y, z + len / 2, r, r, 10, true, true);
      g.c(0x6c6f72);
      for (let s = -1; s <= 1; s += 2) {
        if (alongX) g.box(x + s * len * 0.3 - 0.3, -down, z - r * 0.7, x + s * len * 0.3 + 0.3, y - r * 0.4, z + r * 0.7);
        else g.box(x - r * 0.7, -down, z + s * len * 0.3 - 0.3, x + r * 0.7, y - r * 0.4, z + s * len * 0.3 + 0.3);
      }
      if (lifted) g.pop();
      return P;
    },

    /** Conical stockpile. */
    heap(x, z, r, h, color) {
      const lifted = up(x, z);
      g.c(color); g.cone(x, z, -down, h, r + down * r / Math.max(0.5, h), 7);
      if (lifted) g.pop();
      return P;
    },

    /** A neat stack of boxes: nx x nz x ny of size s. */
    stack(x, z, nx, nz, ny, s, color, alt) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          for (let k = 0; k < nz; k++) {
            if (j > 0 && ((i + k + j) & 3) === 0) continue;
            g.c((i + k + j) & 1 && alt !== undefined ? alt : color);
            g.box(x + i * s * 1.06, j * s, z + k * s * 1.06, x + i * s * 1.06 + s, j * s + s * 0.96, z + k * s * 1.06 + s, 0x37);
          }
        }
      }
      return P;
    },

    /** Shipping containers, long side along x. */
    containers(x, z, n, levels) {
      const cols = [0xa5412f, 0x2f5f8f, 0x3d7d54, 0xb98a2d, 0x7a7f84];
      for (let j = 0; j < levels; j++) {
        for (let i = 0; i < n - j; i++) {
          g.c(cols[(i * 3 + j * 2) % cols.length]);
          g.box(x, j * 2.6, z + i * 2.7 + j * 1.3, x + 6.1, j * 2.6 + 2.5, z + i * 2.7 + j * 1.3 + 2.4, 0x37);
        }
      }
      return P;
    },

    /** Stack of logs lying along x. */
    logs(x, z, len, rows, color = 0x7d5630) {
      g.c(color);
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < rows - j; i++) {
          const zz = z + (i + j * 0.5) * 0.95, yy = 0.45 + j * 0.8;
          g.tube(x, yy, zz, x + len, yy, zz, 0.45, 0.45, 5, true, true);
        }
      }
      return P;
    },

    /** Thin two-sided fence between two points. */
    fence(ax, az, bx, bz, h = 1.3, color = 0x6b5a48) {
      g.c(color);
      g.q2(ax, -down, az, bx, -down, bz, bx, h, bz, ax, h, az);
      return P;
    },
    fenceRect(x0, z0, x1, z1, h, color) {
      P.fence(x0, z0, x1, z0, h, color); P.fence(x1, z0, x1, z1, h, color);
      P.fence(x1, z1, x0, z1, h, color); P.fence(x0, z1, x0, z0, h, color);
      return P;
    },

    /** Lattice tower drawn as four legs and a cap (mine headframes, derricks, pylons). */
    tower(x, z, base, top, h, color = 0x4a4f55, w = 0.28) {
      const lifted = up(x, z);
      g.c(color);
      for (let sx = -1; sx <= 1; sx += 2) {
        for (let sz = -1; sz <= 1; sz += 2) g.beam(x + sx * base, -down, z + sz * base, x + sx * top, h, z + sz * top, w, w);
      }
      g.beam(x - base * 0.8, h * 0.45, z - base * 0.8, x + base * 0.8, h * 0.45, z + base * 0.8, w * 0.8, w * 0.8);
      g.beam(x - base * 0.8, h * 0.45, z + base * 0.8, x + base * 0.8, h * 0.45, z - base * 0.8, w * 0.8, w * 0.8);
      g.box(x - top - 0.3, h, z - top - 0.3, x + top + 0.3, h + 0.35, z + top + 0.3, 0x3f);
      if (lifted) g.pop();
      return P;
    },

    /** Winding tower of a mine: tower, sheave wheel and the slanted back stay. */
    headframe(x, z, h, color = 0x4a4f55) {
      const lifted = up(x, z);
      P.tower(x, z, 2.2, 1.2, h, color);
      g.c(0x2c2e31);
      g.tube(x, h + 1.5, z - 0.25, x, h + 1.5, z + 0.25, 1.4, 1.4, 10, true, true);
      g.c(color);
      g.beam(x, h, z, x - h * 0.55, -down, z, 0.4, 0.4);
      if (lifted) g.pop();
      return P;
    },

    /** Inclined conveyor on trestles. */
    conveyor(ax, ay, az, bx, by, bz, color = 0x6a6f74) {
      g.c(color);
      g.beam(ax, ay, az, bx, by, bz, 1.3, 0.7);
      g.c(color, 0.8);
      const n = Math.max(1, Math.round(Math.hypot(bx - ax, bz - az) / 8));
      for (let i = 0; i <= n; i++) {
        const t = i / n, x = ax + (bx - ax) * t, y = ay + (by - ay) * t, z = az + (bz - az) * t;
        if (y > 1) g.beam(x, -down, z, x, y - 0.3, z, 0.3, 0.3);
      }
      return P;
    },

    /** Simple slewing crane: mast, cab, boom and hook rope. `reach` along +x of the local frame after `turn`. */
    crane(x, z, h, reach, turn = 0, color = 0xc79a2a) {
      g.push(); g.translate(x, down > 0 ? groundY(x, z) : 0, z).rotY(turn);
      g.c(0x55595d); g.box(-1.2, -down, -1.2, 1.2, 1, 1.2);
      g.c(color);
      g.beam(0, 1, 0, 0, h, 0, 0.9, 0.9);
      g.box(-1.6, h, -1.1, 1.4, h + 1.8, 1.1, 0x3f);
      g.beam(1.2, h + 1.2, 0, reach, h + reach * 0.35, 0, 0.5, 0.5);
      g.beam(-1.4, h + 1.6, 0, -3.6, h + 1.2, 0, 0.9, 0.9);
      g.c(0x1f1f21);
      g.beam(reach, h + reach * 0.35, 0, reach, h * 0.45, 0, 0.1, 0.1);
      g.pop();
      return P;
    },

    /** Portal (gantry) crane spanning z0..z1 at x. */
    gantry(x, z0, z1, h, color = 0x3d6aa0) {
      const lifted = up(x, (z0 + z1) / 2);
      g.c(color);
      for (let s = -1; s <= 1; s += 2) {
        g.beam(x + s * 2.4, -down, z0, x + s * 2.4, h, z0, 0.5, 0.5);
        g.beam(x + s * 2.4, -down, z1, x + s * 2.4, h, z1, 0.5, 0.5);
      }
      g.box(x - 2.8, h, z0 - 1.5, x + 2.8, h + 1.2, z1 + 1.5, 0x3f);
      g.c(0xd9d9d4); g.box(x - 1.3, h - 2, (z0 + z1) / 2 - 1.2, x + 1.3, h, (z0 + z1) / 2 + 1.2, 0x3f);
      if (lifted) g.pop();
      return P;
    },

    /** Round water / cooling tower on legs. */
    waterTower(x, z, h, r, color = 0x7a6a58) {
      const lifted = up(x, z);
      g.c(0x4c4f52);
      for (let k = 0; k < 4; k++) {
        const a = k * Math.PI / 2 + 0.78;
        g.beam(x + Math.cos(a) * r * 0.8, -down, z + Math.sin(a) * r * 0.8, x + Math.cos(a) * r * 0.6, h, z + Math.sin(a) * r * 0.6, 0.3, 0.3);
      }
      g.c(color); g.cyl(x, z, h, h + r * 1.3, r, r, 10, false);
      g.c(color, 0.8); g.cone(x, z, h + r * 1.3, h + r * 1.8, r * 1.05, 10);
      if (lifted) g.pop();
      return P;
    },

    /** Hyperboloid cooling tower. */
    cooling(x, z, r, h, color = 0xc4c2ba) {
      const lifted = up(x, z);
      g.c(color);
      g.lathe(x, z, [r, -down, r * 0.86, h * 0.35, r * 0.66, h * 0.72, r * 0.7, h], 12, false);
      g.c(0x3a3a3a); g.disc(x, h - 0.2, z, r * 0.66, 12);
      if (lifted) g.pop();
      return P;
    },

    /** Barrel-vault shed along x (hangars, modern stores): half-ellipse section in six facets. */
    vault(x0, z0, x1, z1, h, wall, roof, endDoors) {
      const zm = (z0 + z1) / 2, rz = (z1 - z0) / 2, n = 6;
      const lifted = up((x0 + x1) / 2, zm);
      g.c(roof);
      g.inside((x0 + x1) / 2, 0, zm);
      let pz = z0, py = 0;
      for (let i = 1; i <= n; i++) {
        const a = Math.PI * i / n, nz = zm - Math.cos(a) * rz, ny = Math.sin(a) * h;
        g.q(x0, py, pz, x1, py, pz, x1, ny, nz, x0, ny, nz);
        pz = nz; py = ny;
      }
      g.c(wall);
      for (let s = 0; s < 2; s++) {
        const x = s ? x1 : x0;
        pz = z0; py = 0;
        for (let i = 1; i <= n; i++) {
          const a = Math.PI * i / n, nz = zm - Math.cos(a) * rz, ny = Math.sin(a) * h;
          g.q(x, py, pz, x, ny, nz, x, 0, nz, x, 0, pz);
          pz = nz; py = ny;
        }
      }
      g.free();
      if (down > 0) { g.c(wall); g.walls(x0, z0, x1, z1, -down, 0, 0); }
      if (endDoors) P.door(true, x1, zm - rz * 0.62, zm + rz * 0.62, 0, h * 0.72, 1, 0x26282b);
      if (lifted) g.pop();
      return P;
    },

    /** Lamp post (detail). */
    lamp(x, z, h = 6, color = 0x3c4046) {
      g.c(color); g.beam(x, 0, z, x, h, z, 0.14, 0.14);
      g.c(0xffe9a8); g.box(x - 0.25, h, z - 0.25, x + 0.25, h + 0.22, z + 0.25, 0x3f);
      return P;
    },

    /** Flat slab on legs (canopies, shelters). */
    canopy(x0, z0, x1, z1, y, t, roof, post = 0x4a4d50, stepX = 8) {
      g.c(roof); g.box(x0, y, z0, x1, y + t, z1, 0x3f);
      g.c(post);
      const zm = (z0 + z1) / 2, n = Math.max(1, Math.round((x1 - x0) / stepX));
      for (let i = 0; i <= n; i++) {
        const x = x0 + 0.4 + (x1 - x0 - 0.8) * i / n;
        g.beam(x, 0, zm, x, y, zm, 0.22, 0.22);
      }
      return P;
    },

    /**
     * Ground patch that follows the terrain: the local rectangle is split along tile borders and every piece
     * takes the terrain height at its corners. Only for frames rotated by multiples of 90 degrees.
     */
    drape(x0, z0, x1, z1, color, lift = 0.12) {
      const m = g.m;
      const ax = m[0] * x0 + m[2] * z0 + m[3], az = m[8] * x0 + m[10] * z0 + m[11];
      const bx = m[0] * x1 + m[2] * z1 + m[3], bz = m[8] * x1 + m[10] * z1 + m[11];
      const wx0 = Math.min(ax, bx), wx1 = Math.max(ax, bx), wz0 = Math.min(az, bz), wz1 = Math.max(az, bz);
      g.c(color);
      g.push(); g.identity();
      for (let zz = wz0; zz < wz1 - 1e-3;) {
        let zn = (Math.floor(zz / TILE + 1e-6) + 1) * TILE; if (zn > wz1) zn = wz1;
        for (let xx = wx0; xx < wx1 - 1e-3;) {
          let xn = (Math.floor(xx / TILE + 1e-6) + 1) * TILE; if (xn > wx1) xn = wx1;
          const h00 = heightAt(world, xx, zz) + lift, h10 = heightAt(world, xn, zz) + lift;
          const h01 = heightAt(world, xx, zn) + lift, h11 = heightAt(world, xn, zn) + lift;
          // Same NW-SE split as the terrain.
          g.qd(xx, h00, zz, xn, h10, zz, xn, h11, zn, xn, h11, zn, 0, 1, 0);
          g.qd(xx, h00, zz, xn, h11, zn, xx, h01, zn, xx, h01, zn, 0, 1, 0);
          xx = xn;
        }
        zz = zn;
      }
      g.pop();
      return P;
    },

    /** Striped field: alternating draped bands along x. */
    field(x0, z0, x1, z1, colA, colB, band = 4) {
      let k = 0;
      for (let z = z0; z < z1 - 0.01; z += band, k++) P.drape(x0, z, x1, Math.min(z1, z + band), k & 1 ? colB : colA, 0.14);
      return P;
    },

    /** Rows of bushes or small trees (plantations, orchards). */
    rows(x0, z0, x1, z1, stepX, stepZ, r, h, color, trunk) {
      for (let z = z0; z <= z1 + 0.01; z += stepZ) {
        for (let x = x0; x <= x1 + 0.01; x += stepX) {
          const y = P.groundY(x, z);
          if (trunk) { g.c(0x5b4630); g.beam(x, y - 0.3, z, x, y + h * 0.5, z, 0.3, 0.3); }
          g.c(color, 0.85 + (((x * 7 + z * 13) | 0) & 3) * 0.06);
          g.cone(x, z, y + (trunk ? h * 0.35 : 0), y + h, r, 5);
        }
      }
      return P;
    },

    /** Terrain height at a local point, relative to the frame's base height. */
    groundY,

    /** Flat slab at local height y (stations: the footprint is level). */
    slab(x0, z0, x1, z1, y, color) { g.c(color); g.top(x0, z0, x1, z1, y); return P; },

    /** Raised platform with visible edges. */
    platform(x0, z0, x1, z1, h, top, side) {
      g.c(top); g.top(x0, z0, x1, z1, h);
      g.c(side === undefined ? top : side, side === undefined ? 0.8 : 1); g.walls(x0, z0, x1, z1, 0, h, 0);
      return P;
    },
  };
  return P;
}
