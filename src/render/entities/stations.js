// Station and depot models. Each draws into the shared site Geo in the footprint's local frame:
// +x runs along the facing direction `rot`, +z to its right, the origin is the footprint corner where both
// start, y = 0 is the levelled ground. Sizes are metres (one tile = 16).

import { TILE, MODE, STATION_CARGO, AIRPORT_SIZES, DX4, DY4, eraOf } from '../../sim/core/index.js';
import { roadHalfWidth } from './network.js';

const T = TILE;
const S = Math.SQRT1_2;
const F8X = [1, S, 0, -S, -1, -S, 0, S];
const F8Z = [0, S, 1, S, 0, -S, -1, -S];

const C = {
  paveOld: 0x9a9184, pave: 0x77746d, asphalt: 0x4c4e51, concrete: 0xb3b0a8, platOld: 0xa59c8c, plat: 0xb9b6ae, platEdge: 0xe8e2c8,
  brick: 0x9a5a44, brickDark: 0x7d4a3a, stone: 0xb7a58a, plaster: 0xd6ccb4, concreteWall: 0xc8c4b8, glass: 0x86a3b5, steel: 0x8f9aa2,
  tile: 0x8b3f2f, slate: 0x4d5057, flat: 0x5e5f61, sheet: 0x6c7478, timber: 0x7b5a3c, timberDark: 0x5d432c,
  bus: 0x2f6fb5, tram: 0xc2463a, post: 0x3c4046, white: 0xf0efe9, runway: 0x3f4144, apron: 0x8b8a85, taxi: 0x5d5f61,
  grassStrip: 0x86a05a, line: 0xe9e7df, yellow: 0xe0b83a, water: 0x2e4c5c, rail: 0x9da2a8, ballast: 0x6d665c, door: 0x2a2623,
};

/** Local frame of a rotated footprint (same convention as the network module's layouts). */
export function siteFrame(tx, ty, w, h, rot, out) {
  const fx = DX4[rot], fy = DY4[rot], sd = (rot + 1) & 3, sx = DX4[sd], sy = DY4[sd];
  out.fx = fx; out.fy = fy; out.sx = sx; out.sy = sy;
  out.cx = (fx < 0 || sx < 0 ? tx + w : tx) * T;
  out.cz = (fy < 0 || sy < 0 ? ty + h : ty) * T;
  out.U = rot & 1 ? h : w; out.V = rot & 1 ? w : h;
  return out;
}
/** Frame of a record: any-angle sites carry their own origin and angle. */
export function frameOf(o, out) {
  if (!o.free) return siteFrame(o.tx, o.ty, o.w, o.h, o.rot, out);
  const c = Math.cos(o.angle), s = Math.sin(o.angle);
  out.fx = c; out.fy = s; out.sx = -s; out.sy = c; out.cx = o.ox; out.cz = o.oz;
  out.U = o.fu || o.depth || o.lenTiles; out.V = o.fv || (o.depth ? 1 : o.terminals.length + 1);
  return out;
}
/** World point -> local metres of a frame. */
function localX(F, x, z) { return (x - F.cx) * F.fx + (z - F.cz) * F.fy; }
function localZ(F, x, z) { return (x - F.cx) * F.sx + (z - F.cz) * F.sy; }

/**
 * @param {import('./geom.js').Geo} g
 * @param {ReturnType<import('./siteparts.js').createParts>} P
 * @param {object} state
 */
export function createStationModels(g, P, state) {
  const net = state.net;
  const F = {};

  function enter(tx, ty, w, h, rot, y) {
    siteFrame(tx, ty, w, h, rot, F);
    g.identity().translate(F.cx, y, F.cz).rotY(-rot * Math.PI / 2);
    P.setDown(0);
    g.detail(false);
    return F;
  }

  /** Frame of a station or depot record: the tile rectangle, or the rotated one of an any-angle site. */
  function enterOf(o) {
    if (!o.free) return enter(o.tx, o.ty, o.w, o.h, o.rot, o.y);
    frameOf(o, F);
    g.identity().translate(F.cx, o.y, F.cz).rotY(-o.angle);
    P.setDown(0);
    g.detail(false);
    return F;
  }

  const C_LINK = 0xffc928;
  /** Ground arrow at local (x, z) pointing along +x (dir 1) or -x (dir -1): "connect a road or track here". */
  function linkArrow(x, z, dir) {
    g.detail(false);
    g.c(C_LINK);
    const y = 0.5, a = (d) => x + d * dir;
    const bar = (d0, d1, half) => g.top(Math.min(a(d0), a(d1)), z - half, Math.max(a(d0), a(d1)), z + half, y);
    bar(1.5, 11, 1.5);
    bar(11, 13, 5); bar(13, 15, 3.6); bar(15, 17, 2.2); bar(17, 18.6, 0.8);
  }
  const bare = (id, max) => { const n = net.nodes[id]; return !!n && n.edges.length <= max; };

  // ------------------------------------------------------------------ roadside stops
  function stop(st, tram) {
    const term = st.terminals[0];
    const node = term ? net.nodes[term.node] : null;
    let dir = 0, hw = 4;
    if (node && node.edges.length) {
      const e = net.edges[node.edges[0]];
      if (e) { dir = e.a === node.id ? e.dir : (e.dir + 4) & 7; hw = roadHalfWidth(e); }
    }
    const era = eraOf(st.year);
    const x = (st.tiles.length ? st.tiles[0] % state.world.size + 0.5 : st.tx + 0.5) * T;
    const z = (st.tiles.length ? ((st.tiles[0] / state.world.size) | 0) + 0.5 : st.ty + 0.5) * T;
    const accent = tram ? C.tram : C.bus;
    for (let side = 0; side < 2; side++) {
      const d = side ? (dir + 4) & 7 : dir;
      g.identity().translate(x, st.y + 0.15, z).rotY(-d * Math.PI / 4);
      // Local +x = direction of travel on this side, +z = toward the kerb.
      const o = hw + 0.2;
      g.detail(false);
      if (tram) P.platform(-7, o - 2.4, 7, o - 0.2, 0.3, era >= 2 ? C.plat : C.platOld);
      const base = tram ? 0.3 : 0.14;
      if (era <= 1) {
        g.c(C.post); g.beam(3.2, 0, o - 0.9, 3.2, 3.1, o - 0.9, 0.16, 0.16);
        g.c(accent); g.tube(3.2, 3.3, o - 0.98, 3.2, 3.3, o - 0.82, 0.48, 0.48, 8, true, true);
        g.detail(true);
        g.c(C.timber); g.box(-2.6, base, o - 1.0, 0.4, base + 0.45, o - 0.5, 0x3f);
        g.c(C.timberDark); g.box(-2.6, base + 0.45, o - 0.58, 0.4, base + 1.0, o - 0.5, 0x3f);
        if (era === 1) {
          g.detail(false);
          P.canopy(-3.2, o - 1.7, 1, o - 0.1, 2.7, 0.14, C.slate, C.post, 4);
        }
      } else {
        const wall = era >= 3 ? C.glass : C.steel;
        g.c(wall);
        g.box(-3.4, base, o - 0.25, 1.4, 2.5, o - 0.15, 0x3f);
        g.box(-3.4, base, o - 1.7, -3.3, 2.5, o - 0.15, 0x3f);
        g.c(era >= 3 ? 0x54595d : accent);
        g.box(-3.6, 2.5, o - 2.0, 1.6, 2.64, o, 0x3f);
        g.c(C.post); g.beam(1.3, base, o - 1.7, 1.3, 2.5, o - 1.7, 0.12, 0.12);
        g.beam(3.4, 0, o - 0.9, 3.4, 3.2, o - 0.9, 0.14, 0.14);
        g.c(accent); g.box(3.3, 2.5, o - 1.3, 3.5, 3.3, o - 0.5, 0x3f);
        g.detail(true);
        g.c(0x6f7479); g.box(-2.9, base + 0.4, o - 0.75, 0.6, base + 0.5, o - 0.35, 0x3f);
      }
      g.detail(false);
    }
    return 4;
  }

  // ------------------------------------------------------------------ truck station
  function truck(st) {
    const f = enterOf(st);
    if (st.free && st.access) {
      const n = net.nodes[st.access];
      let linked = false;
      for (let i = 0; n && i < n.edges.length; i++) if (net.edges[n.edges[i]].part !== 1) linked = true;
      if (!linked) linkArrow(f.U * T, (st.driveRow + 0.5) * T, 1);
    }
    const era = eraOf(st.year), bays = f.U, L = bays * T;
    // Which row holds the bays: read it back from a terminal.
    const t0 = st.terminals[0];
    const bayRow = t0 && localZ(f, t0.x, t0.z) > T ? 1 : 0;
    const zOut = bayRow ? 2 * T : 0, sgn = bayRow ? 1 : -1;
    P.slab(0, 0, L, 2 * T, 0.06, era >= 2 ? C.asphalt : era === 1 ? C.pave : C.paveOld);
    const plat = era >= 2 ? C.plat : C.platOld;
    for (let k = 0; k <= bays; k++) {
      const x0 = Math.max(0.5, k * T - 3.4), x1 = Math.min(L - 0.5, k * T + 3.4);
      const za = zOut - sgn * 0.6, zb = zOut - sgn * 10.5;
      P.platform(x0, Math.min(za, zb), x1, Math.max(za, zb), 1.05, plat);
      if (era >= 1) P.canopy(x0, Math.min(zOut - sgn * 1, zOut - sgn * 7), x1, Math.max(zOut - sgn * 1, zOut - sgn * 7), 4.6, 0.2, era >= 3 ? C.sheet : C.slate, C.post, 12);
    }
    // Office at the back corner of the drive row.
    const zo = bayRow ? 1.2 : 2 * T - 6.2;
    P.hall(0.8, zo, 6.8, zo + 5, 3.4, { wall: era <= 1 ? C.brick : C.concreteWall, roof: era <= 1 ? C.tile : C.flat, roofType: era <= 1 ? 'gable' : 'flat', rise: 1.6, bay: 3 });
    g.detail(true);
    for (let k = 0; k < bays; k++) P.lamp((k + 0.5) * T, zOut - sgn * 0.9, 7);
    g.detail(false);
    return era >= 1 ? 7 : 4;
  }

  // ------------------------------------------------------------------ train station
  function train(st) {
    const f = enterOf(st);
    if (st.free) {
      for (let k = 0; k < st.terminals.length; k++) {
        const ids = st.terminals[k].nodes, zt = (k + 0.5) * T;
        if (ids.length > 1 && bare(ids[0], 1)) linkArrow(0, zt, -1);
        if (ids.length > 1 && bare(ids[ids.length - 1], 1)) linkArrow(f.U * T, zt, 1);
      }
    }
    const era = eraOf(st.year), Lt = f.U, P_ = f.V - 1, L = Lt * T;
    const cargoOnly = st.cargo === STATION_CARGO.CARGO, both = st.cargo === STATION_CARGO.BOTH;
    const ph = era === 0 ? 0.55 : 0.95;
    const top = era >= 2 ? C.plat : C.platOld;
    const zB = P_ * T;                       // near edge of the building row
    // Island platforms between tracks, and the main platform on the building side.
    for (let k = 1; k < P_; k++) {
      P.platform(2, (k - 0.5) * T + 2.1, L - 2, (k + 0.5) * T - 2.1, ph, top);
    }
    P.platform(2, zB - 8 + 2.1, L - 2, zB + 3.2, ph, top);
    g.detail(true);
    g.c(C.platEdge);
    for (let k = 1; k <= P_; k++) {
      const za = (k - 0.5) * T + 2.1;
      g.top(2, za, L - 2, za + 0.3, ph + 0.02);
      if (k < P_) g.top(2, (k + 0.5) * T - 2.4, L - 2, (k + 0.5) * T - 2.1, ph + 0.02);
    }
    P.fence(1, 0.6, L - 1, 0.6, 1.4, era >= 2 ? 0x7c8186 : C.timberDark);
    g.detail(false);

    const cx = L / 2, zc = zB + 9.2;
    let height = 6;
    if (!cargoOnly) {
      const len = Math.min(Lt, 6) * T * (0.62 + 0.06 * Math.min(P_, 3)), x0 = cx - len / 2, x1 = cx + len / 2;
      if (era === 0) {
        P.hall(x0, zc - 4.2, x1, zc + 4.2, 6, { wall: C.brick, roof: C.tile, roofType: 'gable', rise: 3, bay: 3.4, floor: 3, over: 0.5 });
        if (P_ >= 2) {
          P.hall(cx - 2.4, zc - 2.4, cx + 2.4, zc + 2.4, 11.5, { wall: C.brickDark, roof: C.slate, roofType: 'hip', rise: 3.6, bay: 2.4, floor: 3.8 });
          g.c(C.white); g.tube(cx, 9.6, zc - 2.5, cx, 9.6, zc - 2.42, 1.0, 1.0, 10, true, false);
          height = 15;
        } else height = 9;
        P.canopy(x0 - 4, zB - 4.5, x1 + 4, zB + 4.6, 4.2, 0.2, C.slate, C.timberDark, 7);
      } else if (era === 1) {
        P.hall(x0, zc - 4.4, x1, zc + 4.4, 7.5, { wall: C.stone, roof: C.slate, roofType: 'mansard', rise: 3, bay: 3.2, floor: 3.7 });
        P.hall(cx - len * 0.17, zc - 5.2, cx + len * 0.17, zc + 5.2, 10.5, { wall: C.plaster, roof: C.slate, roofType: 'hip', rise: 3.4, bay: 3, floor: 3.5 });
        P.canopy(x0 - 6, zB - 5, x1 + 6, zB + 4.6, 4.6, 0.22, 0x596168, C.post, 8);
        height = 14;
      } else if (era === 2) {
        P.hall(x0, zc - 4.6, x1, zc + 4.6, 7, { wall: C.concreteWall, roof: C.flat, roofType: 'flat', bay: -1, floor: 3.5 });
        P.hall(x1 - 5, zc - 3, x1 - 1, zc + 3, 13, { wall: C.plaster, roof: C.flat, roofType: 'flat', bay: 2, floor: 3.2 });
        g.c(C.white); g.box(x0 - 2, 3.9, zB + 1.2, x1 + 2, 4.2, zc - 4.6, 0x3f);
        height = 13.5;
      } else {
        P.hall(x0, zc - 4.8, x1, zc + 4.8, 8.5, { wall: C.glass, roof: C.sheet, roofType: 'flat', bay: -1, floor: 2.8 });
        g.c(era === 3 ? 0x9a9fa3 : C.white); g.box(x0 - 3, 8.7, zB - 1, x1 + 3, 9.2, zc + 6, 0x3f);
        g.c(C.post);
        for (let i = 0; i <= 3; i++) g.beam(x0 - 2 + (len + 4) * i / 3, ph, zB + 0.4, x0 - 2 + (len + 4) * i / 3, 8.7, zB + 0.4, 0.35, 0.35);
        height = 9.5;
      }
      // Canopies on island platforms from the motor age on.
      if (era >= 2) {
        const cl = Math.min(L - 8, Math.max(40, L * 0.55));
        for (let k = 1; k < P_; k++) P.canopy(cx - cl / 2, k * T - 3, cx + cl / 2, k * T + 3, ph + 3.6, 0.2, era >= 3 ? 0xd9dcdc : 0x8f9498, C.post, 10);
      }
      if (P_ >= 3) {
        // Footbridge across the tracks.
        const bx = Math.min(L - 6, cx + 26);
        g.c(era >= 2 ? C.steel : C.timberDark);
        g.box(bx - 1.3, 6, T * 0.5 - 1, bx + 1.3, 6.3, zB + 1.5, 0x3f);
        g.box(bx - 1.3, 6.3, T * 0.5 - 1, bx - 1.2, 7.4, zB + 1.5, 0x3f);
        g.box(bx + 1.2, 6.3, T * 0.5 - 1, bx + 1.3, 7.4, zB + 1.5, 0x3f);
        for (let k = 1; k <= P_; k++) g.beam(bx, ph, k * T - (k === P_ ? 5 : 0), bx, 6, k * T - (k === P_ ? 5 : 0), 0.4, 0.4);
      }
    }
    if (cargoOnly || both) {
      // Goods shed with a loading deck; a crane from the motor age on.
      const len = Math.min(L * 0.5, cargoOnly ? 64 : 34);
      const x0 = cargoOnly ? cx - len / 2 : 3, x1 = x0 + len;
      const old = era <= 1;
      P.hall(x0, zc - 3.8, x1, zc + 4.4, 5.4, { wall: old ? C.timber : C.steel, roof: old ? C.slate : C.sheet, roofType: 'gable', rise: 2.2, bay: 0, over: old ? 1.4 : 0.3 });
      for (let x = x0 + 5; x < x1 - 3; x += 9) P.door(false, zc - 3.8, x - 1.8, x + 1.8, ph, 4.2, -1);
      if (era >= 2 && cargoOnly) P.gantry(x1 + 9, zB - 10, zB + 6, 9, era >= 3 ? 0xd0802a : 0x3d6aa0);
      else if (cargoOnly) P.crane(x1 + 6, zB + 6, 5.5, 6, Math.PI / 2, C.timberDark);
      if (height < 8) height = 8;
    }
    g.detail(true);
    for (let x = 10; x < L - 4; x += 28) P.lamp(x, zB + 2.4, 6.5);
    g.detail(false);
    return height;
  }

  // ------------------------------------------------------------------ harbour
  function harbour(st) {
    const f = enter(st.tx, st.ty, st.w, st.h, st.rot, st.y);
    const era = eraOf(st.year), D = f.U * T, Q = f.V * T;
    const cargo = st.cargo !== STATION_CARGO.PAX;
    P.slab(0, 0, D, Q, 0.08, era >= 2 ? C.concrete : C.paveOld);
    // Quay wall toward the water and round the corners.
    g.c(era >= 2 ? C.concrete : C.stone, 0.8);
    g.inside(D / 2, 0, Q / 2);
    g.wall(D, 0, D, Q, -4, 0.08); g.wall(D * 0.4, 0, D, 0, -4, 0.08); g.wall(D * 0.4, Q, D, Q, -4, 0.08);
    g.free();
    const old = era <= 1;
    if (cargo) {
      P.hall(1.6, 6, 13.6, Q - 6, 6.5, { wall: old ? C.brickDark : C.steel, roof: old ? C.slate : C.sheet, roofType: 'gable', rise: 2.6, alongX: false, bay: 0 });
      for (let z = 12; z < Q - 8; z += 10) P.door(true, 13.6, z - 2, z + 2, 0.1, 4.4, 1);
      if (era >= 3) P.containers(15.5, 3, 4, 2);
    } else {
      P.hall(1.6, 8, 12, Q - 8, old ? 6 : 6.5, { wall: old ? C.plaster : era >= 3 ? C.glass : C.concreteWall, roof: old ? C.tile : C.flat, roofType: old ? 'hip' : 'flat', rise: 2.6, bay: old ? 3.2 : -1, floor: 3.2 });
      if (old) P.hall(4.6, Q / 2 - 2, 9, Q / 2 + 2, 9.5, { wall: C.plaster, roof: C.tile, roofType: 'hip', rise: 2.4, bay: 2 });
    }
    let height = 9;
    for (let i = 0; i < st.terminals.length; i++) {
      const t = st.terminals[i];
      const lx = localX(f, t.x, t.z), lz = localZ(f, t.x, t.z);
      const side = lz < Q / 2 ? -1 : 1;
      const pz = Math.max(1.5, Math.min(Q - 1.5, lz + side * 9));
      const x1 = Math.max(D + 12, lx + 22);
      // Finger pier on piles beside the berth.
      g.c(old ? C.timber : C.concrete);
      g.box(D - 0.5, -0.5, pz - 1.6, x1, 0.08, pz + 1.6, 0x3f);
      g.c(old ? C.timberDark : 0x7d7b75);
      for (let x = D + 5; x < x1; x += 8) {
        g.beam(x, -6, pz - 1.3, x, -0.5, pz - 1.3, 0.4, 0.4);
        g.beam(x, -6, pz + 1.3, x, -0.5, pz + 1.3, 0.4, 0.4);
      }
      g.detail(true);
      g.c(0x2d2f31);
      for (let x = D + 3; x < x1; x += 10) g.box(x - 0.25, 0.08, pz - side * 1.3 - 0.25, x + 0.25, 0.7, pz - side * 1.3 + 0.25, 0x3f);
      g.detail(false);
      if (cargo) {
        if (era >= 3) { P.gantry(D - 5, Math.max(2, pz - 9), Math.min(Q - 2, pz + 3), 14, 0xd0802a); height = 16; }
        else if (era === 2) { P.crane(D - 4, pz, 9, 9, side > 0 ? -0.5 : 0.5, 0x3d6aa0); height = 14; }
        else { P.crane(D - 3.5, pz, 6, 6.5, side > 0 ? -0.5 : 0.5, C.timberDark); height = 10; }
      } else if (era >= 2) {
        P.canopy(D - 9, pz - 2.2, D - 1, pz + 2.2, 3.2, 0.18, C.sheet, C.post, 4);
      }
    }
    g.detail(true);
    P.lamp(D - 1.5, 2, 7); P.lamp(D - 1.5, Q - 2, 7);
    g.detail(false);
    return height;
  }

  // ------------------------------------------------------------------ airport
  function airport(st) {
    const f = enterOf(st);
    const a = AIRPORT_SIZES[st.size] || AIRPORT_SIZES[0];
    const era = eraOf(st.year);
    const W = f.U * T, H = f.V * T;
    const rz = ((a.h >> 2) + 0.5) * T, rx0 = (a.w - a.runway) / 2 * T, rx1 = rx0 + a.runway * T;
    const rw = (a.size === 0 ? 14 : a.size === 1 ? 22 : 30) / 2;
    const grass = a.size === 0 && era <= 1;
    const gates = st.terminals.length || a.gates;
    const gz = (a.h - 2.5) * T, span = (gates - 1) * 5 * T;
    const ax0 = W / 2 - span / 2 - 2.6 * T, ax1 = W / 2 + span / 2 + 2.6 * T;
    const apronZ0 = gz - 2.4 * T, apronZ1 = H - T;
    const lift = 0.1;

    // Runway.
    g.c(grass ? C.grassStrip : C.runway);
    g.top(rx0, rz - rw, rx1, rz + rw, lift);
    // Taxi area: everything between the runway and the apron that a straight taxi line can cross.
    g.c(grass ? C.grassStrip : C.taxi, grass ? 0.94 : 1);
    g.qd(rx0, lift - 0.02, rz + rw, rx1, lift - 0.02, rz + rw, ax1, lift - 0.02, apronZ0, ax0, lift - 0.02, apronZ0, 0, 1, 0);
    P.slab(ax0, apronZ0, ax1, apronZ1, lift, grass ? 0x9a9279 : C.apron);

    g.detail(true);
    g.c(C.line);
    if (grass) {
      for (let s = 0; s < 2; s++) {
        const x = s ? rx1 - 3 : rx0 + 1;
        g.top(x, rz - rw, x + 2, rz - rw + 2, lift + 0.04); g.top(x, rz + rw - 2, x + 2, rz + rw, lift + 0.04);
      }
    } else {
      for (let x = rx0 + 60; x < rx1 - 60; x += 36) g.top(x, rz - 0.3, x + 18, rz + 0.3, lift + 0.04);
      for (let s = 0; s < 2; s++) {
        const x = s ? rx1 - 26 : rx0 + 8;
        for (let k = -3; k <= 3; k++) { if (k !== 0) g.top(x, rz + k * rw / 4.2 - 0.5, x + 18, rz + k * rw / 4.2 + 0.5, lift + 0.04); }
      }
      g.top(rx0, rz - rw, rx1, rz - rw + 0.3, lift + 0.04); g.top(rx0, rz + rw - 0.3, rx1, rz + rw, lift + 0.04);
      g.c(C.yellow);
      for (let i = 0; i < gates; i++) {
        const gx = W / 2 + (i - (gates - 1) / 2) * 5 * T;
        g.top(gx - 0.2, apronZ0, gx + 0.2, gz + 6, lift + 0.04);
      }
    }
    g.detail(false);

    // Terminal row.
    const tz = H - T * 0.5, len = Math.max(T * 2, gates * 5 * T * 0.8), x0 = W / 2 - len / 2, x1 = W / 2 + len / 2;
    let height = 9;
    if (a.size === 0) {
      const old = era <= 1;
      P.hall(x0 + len * 0.2, tz - 5, x1 - len * 0.2, tz + 5, 4.6, { wall: old ? C.timber : C.concreteWall, roof: old ? C.slate : C.flat, roofType: old ? 'gable' : 'flat', rise: 2.2, bay: 3.2 });
      P.vault(x1 - len * 0.2 + 6, tz - 9, x1 - len * 0.2 + 26, tz + 7, 7.5, old ? 0x8a8f8a : C.steel, old ? 0x7c8288 : C.sheet, false);
      // Small watch tower with a windsock.
      P.hall(x0 + len * 0.2 - 7, tz - 2.2, x0 + len * 0.2 - 2.6, tz + 2.2, 8.5, { wall: C.plaster, roof: C.slate, roofType: 'hip', rise: 1.6, bay: 2.2, floor: 4.2 });
      g.c(C.post); g.beam(rx0 + 30, 0, rz + rw + 10, rx0 + 30, 7, rz + rw + 10, 0.16, 0.16);
      g.c(0xd9622b); g.q2(rx0 + 30, 7, rz + rw + 10, rx0 + 33.5, 6.6, rz + rw + 10, rx0 + 33.5, 6.1, rz + rw + 10, rx0 + 30, 6.2, rz + rw + 10);
      height = 10.5;
    } else {
      const glassy = era >= 3;
      const h = a.size === 2 ? 11 : 8;
      P.hall(x0, tz - 6.2, x1, tz + 6.2, h, { wall: glassy ? C.glass : C.concreteWall, roof: glassy ? C.sheet : C.flat, roofType: a.size === 2 ? 'hip' : 'flat', rise: 2.4, bay: -1, floor: glassy ? 2.8 : 3.6 });
      // Gate piers: a covered walkway toward every stand.
      for (let i = 0; i < gates; i++) {
        const gx = W / 2 + (i - (gates - 1) / 2) * 5 * T;
        g.c(glassy ? 0xcdd3d6 : 0xa9aaa5);
        g.box(gx - 1.5, 3.2, gz + 10, gx + 1.5, 5.8, tz - 6.2, 0x3f);
        g.c(C.post); g.beam(gx, 0, gz + 11, gx, 3.2, gz + 11, 0.5, 0.5);
      }
      // Control tower.
      const th = a.size === 2 ? 36 : 22, tx = x0 - 9;
      g.c(C.concreteWall); g.cyl(tx, tz, 0, th, 2.2, 1.8, 8, false);
      g.c(C.glass, 0.7); g.cyl(tx, tz, th, th + 3.2, 3.8, 4.4, 8, false);
      g.c(C.flat); g.cone(tx, tz, th + 3.2, th + 4.4, 4.7, 8);
      height = th + 5;
      if (a.size === 2) P.vault(x1 + 10, tz - 14, x1 + 44, tz + 6, 13, C.steel, C.sheet, false);
    }
    if (st.cargo === STATION_CARGO.BOTH) {
      const cx0 = a.size === 0 ? x0 - 22 : x0 - 48;
      P.hall(cx0, tz - 6, cx0 + 26, tz + 6, 6.5, { wall: C.steel, roof: C.sheet, roofType: 'gable', rise: 2, bay: 0 });
      for (let x = cx0 + 5; x < cx0 + 24; x += 8) P.door(false, tz - 6, x - 2.2, x + 2.2, 0.1, 4.6, -1);
    }
    g.detail(true);
    if (!grass) {
      g.c(0xfff3c4);
      for (let x = rx0; x <= rx1; x += 48) { g.box(x - 0.2, lift, rz - rw - 1.2, x + 0.2, lift + 0.35, rz - rw - 0.8, 0x3f); g.box(x - 0.2, lift, rz + rw + 0.8, x + 0.2, lift + 0.35, rz + rw + 1.2, 0x3f); }
    }
    P.fence(0.5, 0.5, W - 0.5, 0.5, 1.8, 0x7c8186); P.fence(0.5, 0.5, 0.5, H - 0.5, 1.8, 0x7c8186); P.fence(W - 0.5, 0.5, W - 0.5, H - 0.5, 1.8, 0x7c8186);
    g.detail(false);
    return height;
  }

  // ------------------------------------------------------------------ depots
  function depot(d) {
    const f = enterOf(d);
    if (d.free && d.node && bare(d.node, 0)) linkArrow(f.U * T, f.V * T / 2, 1);
    const era = eraOf(d.year), old = era <= 1;
    const W = f.U * T, H = f.V * T;
    if (d.mode === MODE.ROAD || d.mode === MODE.TRAM) {
      const tram = d.mode === MODE.TRAM;
      P.slab(0, 0, W, H, 0.06, old ? C.paveOld : C.pave);
      const wall = tram ? (old ? C.brickDark : 0x8f6f5c) : old ? C.timber : C.concreteWall;
      P.hall(0.8, 1.6, 9.6, H - 1.6, 5.2, { wall, roof: old ? C.slate : C.sheet, roofType: tram ? 'saw' : 'gable', teeth: 2, rise: tram ? 1.6 : 2.4, alongX: true, bay: 0 });
      P.door(true, 9.6, H / 2 - 2.6, H / 2 + 2.6, 0.1, 4.2, 1);
      g.c(tram ? C.tram : C.bus); g.box(9.6, 4.4, H / 2 - 3, 9.75, 5.0, H / 2 + 3, 0x3f);
      g.detail(true);
      g.c(wall, 0.85); g.box(1.4, 0, 0.3, 4.4, 2.8, 1.6, 0x37);
      P.lamp(12.5, 2, 6);
      g.detail(false);
      return 8;
    }
    if (d.mode === MODE.RAIL) {
      P.slab(0, 0.6, W, H - 0.6, 0.05, C.ballast);
      const wall = old ? C.brickDark : C.steel;
      P.hall(1, 2.2, 22, H - 2.2, 7, { wall, roof: old ? C.slate : C.sheet, roofType: 'gable', rise: 2.8, alongX: true, bay: old ? 5 : 0, floor: 7 });
      P.door(true, 22, H / 2 - 2.4, H / 2 + 2.4, 0.1, 5.6, 1);
      if (old) { P.chimney(6, H / 2 - 2, 11.5, 0.6, 0x4a4a4c); P.chimney(14, H / 2 - 2, 11.5, 0.6, 0x4a4a4c); }
      // Track from the door to the depot node at the middle of the front tile.
      g.c(C.rail);
      g.top(22, H / 2 - 0.81, 24.2, H / 2 - 0.63, 0.47); g.top(22, H / 2 + 0.63, 24.2, H / 2 + 0.81, 0.47);
      g.detail(true);
      P.waterTower(27, 2.6, 5.5, 1.7, old ? C.timberDark : 0x8f9498);
      g.detail(false);
      return 11;
    }
    if (d.mode === MODE.WATER) {
      P.slab(0, 0, W * 0.72, H, 0.08, old ? C.paveOld : C.concrete);
      // Slipway sloping into the water at the front.
      g.c(old ? C.timber : C.concrete, 0.85);
      g.qd(W * 0.3, 0.1, H * 0.5, W + 8, -2.4, H * 0.5, W + 8, -2.4, H - 2, W * 0.3, 0.1, H - 2, 0, 1, 0);
      g.c(C.rail);
      g.qd(W * 0.3, 0.16, H * 0.62, W + 8, -2.34, H * 0.62, W + 8, -2.34, H * 0.62 + 0.3, W * 0.3, 0.16, H * 0.62 + 0.3, 0, 1, 0);
      g.qd(W * 0.3, 0.16, H * 0.86, W + 8, -2.34, H * 0.86, W + 8, -2.34, H * 0.86 + 0.3, W * 0.3, 0.16, H * 0.86 + 0.3, 0, 1, 0);
      P.hall(1.5, 1.5, 19, H * 0.44, 7.5, { wall: old ? C.timber : C.steel, roof: old ? C.slate : C.sheet, roofType: 'gable', rise: 3, alongX: true, bay: 0 });
      P.door(true, 19, 3.5, H * 0.44 - 2, 0.1, 6, 1);
      // A hull on the stocks.
      g.c(0x6b4a34);
      g.push(); g.translate(8, 0, H * 0.74);
      g.loft([0, 1.0, 2.6, 0.2, 0.4, 3, 0.9, 3.0, 1.2, 1.9, 11, 0.9, 3.0, 1.3, 2.0, 15, 1.2, 3.1, 0.2, 0.5], true, true, true);
      g.pop();
      P.crane(W * 0.62, H * 0.3, old ? 7 : 11, old ? 7 : 10, -0.9, old ? C.timberDark : 0xc79a2a);
      return old ? 11 : 16;
    }
    // Hangar.
    P.slab(0, 0, W, H, 0.07, old ? 0x9a9279 : C.apron);
    P.vault(2, 2.5, W - 7, H - 2.5, 10, old ? 0x8a8f8a : C.steel, old ? 0x7c8288 : C.sheet, true);
    g.detail(true);
    g.c(C.yellow); g.top(W - 7, H / 2 - 0.2, W, H / 2 + 0.2, 0.11);
    g.detail(false);
    return 11;
  }

  /**
   * Where a station shows its waiting freight: writes up to `max` spots (x, y, z triples, world) into `out`.
   * @returns {number} spots written
   */
  function pileSpots(st, out, max) {
    frameOf(st, F);
    let n = 0;
    const put = (lx, ly, lz) => {
      if (n >= max) return;
      out[n * 3] = F.cx + lx * F.fx + lz * F.sx; out[n * 3 + 1] = st.y + ly; out[n * 3 + 2] = F.cz + lx * F.fy + lz * F.sy;
      n++;
    };
    if (st.kind === 'truck_station') {
      const t0 = st.terminals[0];
      const bayRow = t0 && localZ(F, t0.x, t0.z) > T ? 1 : 0;
      const zOut = bayRow ? 2 * T : 0, sgn = bayRow ? 1 : -1;
      for (let k = 0; k <= F.U; k++) {
        const x = Math.max(2, Math.min(F.U * T - 2, k * T));
        put(x, 1.05, zOut - sgn * 3.2); put(x, 1.05, zOut - sgn * 7.6);
      }
    } else if (st.kind === 'train_station') {
      // On the main platform in front of the goods shed.
      const L = F.U * T, zB = (F.V - 1) * T;
      const cargoOnly = st.cargo === STATION_CARGO.CARGO;
      const len = Math.min(L * 0.5, cargoOnly ? 64 : 34), x0 = cargoOnly ? L / 2 - len / 2 : 3;
      const ph = eraOf(st.year) === 0 ? 0.55 : 0.95;
      for (let x = x0 + 3; x <= x0 + len - 2.5; x += 5) put(x, ph, zB + 0.6);
    } else if (st.kind === 'harbour') {
      const Q = F.V * T;
      for (let k = 0; k < max; k++) put(17.5 + (k & 1) * 5, 0.08, 4 + (k >> 1) * 5.5 > Q - 3 ? Q - 3 : 4 + (k >> 1) * 5.5);
    } else if (st.kind === 'airport') {
      const a = AIRPORT_SIZES[st.size] || AIRPORT_SIZES[0];
      const gates = st.terminals.length || a.gates;
      const len = Math.max(T * 2, gates * 5 * T * 0.8), x0 = F.U * T / 2 - len / 2;
      const cx0 = a.size === 0 ? x0 - 22 : x0 - 48, tz = F.V * T - T * 0.5;
      for (let k = 0; k < max; k++) put(cx0 + 3 + (k >> 1) * 5.5, 0.1, tz - 10 - (k & 1) * 5);
    }
    return n;
  }

  return {
    /** Draw a station; returns its height above the base (for picking). */
    station(st) {
      switch (st.kind) {
        case 'bus_stop': return stop(st, false);
        case 'tram_stop': return stop(st, true);
        case 'truck_station': return truck(st);
        case 'train_station': return train(st);
        case 'harbour': return harbour(st);
        case 'airport': return airport(st);
        default: return 0;
      }
    },
    depot,
    pileSpots,
  };
}

export { F8X, F8Z };
