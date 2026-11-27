// Merged per-chunk geometry of the road and rail networks: surfaces, markings, tram track, ballast,
// rails, sleepers, catenary, bridges, tunnel portals, signals and level crossings.
//
// Everything a chunk draws depends only on the nodes inside it and their incident edges: each node draws
// its junction patch and the half of every incident edge up to the edge's midpoint. An edit to an edge
// dirties both end tiles, so both chunks rebuild and the two halves always agree.
//
// Cross-sections are described by lateral offsets (metres, + = right of travel a -> b). At a node the
// borders of neighbouring edges are intersected, which gives every half-edge a slanted end line; all
// strips of the half (asphalt, sidewalks, lane lines, rails) are quads between that line and the midpoint.

import * as THREE from 'three';
import { TILE, CHUNK, NET, LVL, TRAM, SIGNAL, heightAt, eraOf } from '../../sim/core/index.js';
import { Geo } from './geom.js';

const S = Math.SQRT1_2;
const F8X = [1, S, 0, -S, -1, -S, 0, S];
const F8Z = [0, S, 1, S, 0, -S, -1, -S];
const SIN8 = F8Z, COS8 = F8X;
const HALF8 = [TILE / 2, TILE * S, TILE / 2, TILE * S, TILE / 2, TILE * S, TILE / 2, TILE * S];

/** Road and rail surfaces sit this far above the node height (SPEC 5). */
const LIFT = 0.15;
const MARK = LIFT + 0.05;
const RAIL_TOP = 0.47;
const BALLAST_TOP = 0.34;
/** Fraction of a tunnel edge drawn in the open before the portal. */
const PORTAL_S = 0.3;

const PART_STATION = 1;

// Road cross-sections by ROAD_TYPES id: l / r = carriageway extent left and right of the node line,
// side = shoulder or sidewalk width outside it, sideLift > 0 = raised sidewalk.
const ROAD = [
  { l: 3.0, r: 3.0, side: 0,   sideLift: 0,    urban: false, marks: 0 },   // dirt
  { l: 4.0, r: 4.0, side: 0,   sideLift: 0,    urban: false, marks: 0 },   // gravel
  { l: 3.7, r: 3.7, side: 0.8, sideLift: 0,    urban: false, marks: 1 },   // rural highway
  { l: 3.4, r: 3.4, side: 1.8, sideLift: 0.14, urban: true,  marks: 0 },   // small street
  { l: 6.2, r: 6.2, side: 1.4, sideLift: 0.14, urban: true,  marks: 2 },   // medium street
  { l: 8.7, r: 8.7, side: 0.8, sideLift: 0.14, urban: true,  marks: 2 },   // avenue
  { l: 2.4, r: 7.8, side: 0,   sideLift: 0,    urban: false, marks: 3 },   // motorway carriageway: lanes right of the node line
];
const YARD = { l: 3.4, r: 3.4, side: 0, sideLift: 0, urban: false, marks: 0 };
const RAIL = { l: 2.4, r: 2.4 };

/** Distance from the node line to the outer edge of a road (kerb side included), for roadside furniture. */
export function roadHalfWidth(edge) {
  const p = edge.part === PART_STATION ? YARD : (ROAD[edge.type] || ROAD[1]);
  return Math.max(p.l, p.r) + p.side;
}

// Surface colours by look era (0: before 1900, 1: before 1940, 2: later).
const COL = {
  dirt: 0x86694a, gravel: 0xa39986,
  street: [0x7b7469, 0x5f5c58, 0x46494d], walk: [0x9c9387, 0xa5a199, 0xaaa9a3],
  rural: [0x6a655d, 0x565553, 0x4b4e52], shoulder: 0x9a917f, motorway: 0x3e4145,
  yard: [0x8a8274, 0x77746d, 0x5d5f61],
  line: 0xe9e7df, lineYellow: 0xe0b83a, bus: 0x9a4b3c, tramRail: 0x8f9296,
  ballast: 0x6d665c, ballastHs: 0x8d8a84, sleeper: 0x4b3b2d, sleeperHs: 0xb4b1a8, rail: 0x9da2a8,
  mast: 0x4e5963, wire: 0x2a2d30, lamp: 0x3c4046, lampGlow: 0xffe9a8, guard: 0xa7abae,
  pad: 0x4d4843, cross: 0xeeeeea, crossRed: 0xc23a2e, buffer: 0xb7332b,
  portalOld: 0x8f8a80, portalNew: 0xb5b2aa, dark: 0x0b0b0d,
  sigPost: 0x3a3d41, sigHead: 0x121315, red: 0xe23b2e, green: 0x35c25a, blue: 0x2a62b8, yellow: 0xe3b62f, white: 0xf2f2ee,
};

// Bridge looks by BRIDGE_TYPES id.
const BRIDGE = [
  { deck: 0x6f4f33, t: 0.5, pier: 0x5d432c, every: 1 },   // timber trestle
  { deck: 0x9b968b, t: 1.0, pier: 0x8e897e, every: 1 },   // stone arches
  { deck: 0x5a3b31, t: 0.6, pier: 0x8e897e, every: 2 },   // iron truss
  { deck: 0x55606b, t: 0.5, pier: 0xa9a69e, every: 2 },   // steel girder
  { deck: 0xbab7ae, t: 1.7, pier: 0xb1aea5, every: 2 },   // concrete viaduct
  { deck: 0xc4c2ba, t: 1.1, pier: 0xd6d4cc, every: 7 },   // cable-stayed
];
const PYLON_H = 24;

/**
 * @param {{sim:object, material:object}} ctx
 * @returns {{build:(ci:number) => object|null, dispose:(mesh:object) => void, setEra:(year:number) => boolean}}
 */
export function createNetworkBuilder(ctx) {
  const sim = ctx.sim, state = sim.state, world = state.world, net = state.net;
  const N = world.size;
  const g = new Geo({ cap: 16384 });
  let lookEra = 0, calEra = 0;

  // ---- per node scratch (edges sorted clockwise by outward direction)
  const sE = new Array(8), sP = new Array(8);
  const sDir = new Int8Array(8), sOut = new Uint8Array(8);
  const sWl = new Float32Array(8), sWr = new Float32Array(8), sDL = new Float32Array(8), sDR = new Float32Array(8);

  // ---- frame of the half-edge being drawn
  let px = 0, pz = 0, yN = 0, yM = 0, fx = 1, fz = 0, rx = 0, rz = 1, hh = 8, dL = 0, dR = 0, wl = 1, wr = 1, sgn = 1, sMax = 1;
  let ground = true, flatEnd = false;
  let X = 0, Y = 0, Z = 0;

  /** Point of the current half at lateral offset o (outward frame), s = 0 at the node end .. 1 at the edge middle. */
  function P(o, s, lift) {
    s *= sMax;
    const d0 = flatEnd ? 0 : dL + (dR - dL) * (o + wl) / (wl + wr);
    const d = d0 + (hh - d0) * s;
    X = px + fx * d + rx * o;
    Z = pz + fz * d + rz * o;
    Y = yN + (yM - yN) * s;
    if (ground) { const t = heightAt(world, X, Z); if (t > Y) Y = t; }
    Y += lift;
  }

  /** Quad between two lateral offsets (each with its own lift) over s0..s1. Faces up. */
  function strip(o0, l0, o1, l1, s0, s1) {
    P(o0, s0, l0); const ax = X, ay = Y, az = Z;
    P(o1, s0, l1); const bx = X, by = Y, bz = Z;
    P(o1, s1, l1); const cx = X, cy = Y, cz = Z;
    P(o0, s1, l0);
    g.qd(ax, ay, az, bx, by, bz, cx, cy, cz, X, Y, Z, 0, 1, 0);
  }
  function stripDown(o0, o1, lift) {
    P(o0, 0, lift); const ax = X, ay = Y, az = Z;
    P(o1, 0, lift); const bx = X, by = Y, bz = Z;
    P(o1, 1, lift); const cx = X, cy = Y, cz = Z;
    P(o0, 1, lift);
    g.qd(ax, ay, az, bx, by, bz, cx, cy, cz, X, Y, Z, 0, -1, 0);
  }
  /** Vertical quad at offset o; face = +1 looks toward +right, -1 toward -right, 0 = both sides. */
  function wallQ(o, s0, top0, bot0, s1, top1, bot1, face) {
    P(o, s0, bot0); const ax = X, ay = Y, az = Z;
    P(o, s1, bot1); const bx = X, by = Y, bz = Z;
    P(o, s1, top1); const cx = X, cy = Y, cz = Z;
    P(o, s0, top0);
    if (face === 0) g.q2(ax, ay, az, bx, by, bz, cx, cy, cz, X, Y, Z);
    else g.qd(ax, ay, az, bx, by, bz, cx, cy, cz, X, Y, Z, rx * face, 0, rz * face);
  }
  /** Thin wire along the half at offset o: one tilted two-sided ribbon, visible from above and from the side. */
  function wire(o, lift) {
    P(o - 0.05, 0, lift - 0.05); const ax = X, ay = Y, az = Z;
    P(o + 0.05, 0, lift + 0.05); const bx = X, by = Y, bz = Z;
    P(o + 0.05, 1, lift + 0.05); const cx = X, cy = Y, cz = Z;
    P(o - 0.05, 1, lift - 0.05);
    g.q2(ax, ay, az, bx, by, bz, cx, cy, cz, X, Y, Z);
  }
  function beamP(o0, s0, l0, o1, s1, l1, w) {
    P(o0, s0, l0); const ax = X, ay = Y, az = Z;
    P(o1, s1, l1);
    g.beam(ax, ay, az, X, Y, Z, w, w);
  }

  // ------------------------------------------------------------------ profiles
  function roadProfile(e) { return e.part === PART_STATION ? YARD : (ROAD[e.type] || ROAD[1]); }
  function surfaceColor(e, p) {
    if (p === YARD) return COL.yard[lookEra];
    switch (e.type) {
      case 0: return COL.dirt;
      case 1: return COL.gravel;
      case 2: return COL.rural[lookEra];
      case 6: return COL.motorway;
      default: return COL.street[lookEra];
    }
  }

  // ------------------------------------------------------------------ road half
  function roadHalf(e, p, out) {
    const aL = out ? p.l : p.r, aR = out ? p.r : p.l;
    const lanes = e.lanes || 1, two = !e.oneWay;
    const surf = surfaceColor(e, p);
    g.detail(false);
    if (e.busLane && lanes >= 2) {
      const inner = (lanes - 1) * 3;
      g.c(surf);
      if (two) strip(-inner, LIFT, inner, LIFT, 0, 1);
      else strip(sgn > 0 ? -aL : -inner, LIFT, sgn > 0 ? inner : aR, LIFT, 0, 1);
      g.c(COL.bus);
      if (two) { strip(-aL, LIFT, -inner, LIFT, 0, 1); strip(inner, LIFT, aR, LIFT, 0, 1); }
      else if (sgn > 0) strip(inner, LIFT, aR, LIFT, 0, 1);
      else strip(-aL, LIFT, -inner, LIFT, 0, 1);
    } else {
      g.c(surf);
      strip(-aL, LIFT, aR, LIFT, 0, 1);
    }
    if (p.side > 0) {
      const sl = LIFT + p.sideLift;
      g.c(p.sideLift > 0 ? COL.walk[lookEra] : COL.shoulder);
      strip(-aL - p.side, sl, -aL, sl, 0, 1);
      strip(aR, sl, aR + p.side, sl, 0, 1);
      if (p.sideLift > 0) {
        g.detail(true);
        g.c(COL.walk[lookEra], 0.8);
        wallQ(-aL, 0, sl, LIFT, 1, sl, LIFT, 1);
        wallQ(aR, 0, sl, LIFT, 1, sl, LIFT, -1);
      }
    }

    g.detail(true);
    const marks = lookEra >= 2 || e.type === 6 ? p.marks : 0;
    if (marks) {
      g.c(COL.line);
      if (e.type === 6) {
        dash(sgn * 0.12, 0.18, 0, 1);
        dash(sgn * (lanes * 3 - 0.12), 0.18, 0, 1);
        for (let k = 1; k < lanes; k++) dash(sgn * k * 3, 0.16, 0.25, 0.75);
      } else if (two) {
        if (marks === 1) dash(0, 0.16, 0.25, 0.75); else dash(0, 0.2, 0, 1);
        for (let k = 1; k < lanes; k++) { dash(k * 3, 0.14, 0.25, 0.75); dash(-k * 3, 0.14, 0.25, 0.75); }
      } else {
        for (let k = 1; k < lanes; k++) dash(sgn * k * 3, 0.14, 0.25, 0.75);
      }
    }
    if (e.oneWay && e.type !== 6 && out && lookEra >= 1) {
      // Direction arrow in the travel lane, pointing a -> b.
      g.c(COL.line);
      P(0.6, 0.45, MARK); const ax = X, ay = Y, az = Z;
      P(2.4, 0.45, MARK); const bx = X, by = Y, bz = Z;
      P(1.5, 0.85, MARK);
      g.qd(ax, ay, az, bx, by, bz, X, Y, Z, X, Y, Z, 0, 1, 0);
    }
    if (e.tram >= TRAM.TRACK) {
      g.c(COL.tramRail);
      for (let side = -1; side <= 1; side += 2) {
        if (!two && side * sgn < 0) continue;
        dash(side * 0.78, 0.12, 0, 1);
        dash(side * 2.22, 0.12, 0, 1);
        if (e.tram === TRAM.ELECTRIC) { g.c(COL.wire); wire(side * 1.5, 5.7); g.c(COL.tramRail); }
      }
    }
    if (e.type === 6) {
      g.c(COL.guard);
      wallQ(-aL + 0.1, 0, LIFT + 0.75, LIFT + 0.45, 1, LIFT + 0.75, LIFT + 0.45, 0);
      wallQ(aR - 0.1, 0, LIFT + 0.75, LIFT + 0.45, 1, LIFT + 0.75, LIFT + 0.45, 0);
    }
    g.detail(false);
  }
  function dash(o, w, s0, s1) { strip(o - w / 2, MARK, o + w / 2, MARK, s0, s1); }

  // ------------------------------------------------------------------ rail half
  function railHalf(e, onDeck, isFan) {
    const hs = e.type === 1;
    g.detail(false);
    if (!onDeck) {
      g.c(hs ? COL.ballastHs : COL.ballast);
      strip(-1.7, BALLAST_TOP, 1.7, BALLAST_TOP, 0, 1);
      g.c(hs ? COL.ballastHs : COL.ballast, 0.82);
      strip(-2.4, 0.02, -1.7, BALLAST_TOP, 0, 1);
      strip(1.7, BALLAST_TOP, 2.4, 0.02, 0, 1);
    }
    const keep = flatEnd;
    flatEnd = flatEnd || isFan;          // rails run to the node centre through switches
    g.c(COL.rail);
    strip(-0.81, RAIL_TOP, -0.63, RAIL_TOP, 0, 1);
    strip(0.63, RAIL_TOP, 0.81, RAIL_TOP, 0, 1);
    g.detail(true);
    g.c(hs ? COL.sleeperHs : COL.sleeper);
    const n = hh > 9 ? 8 : 6, ds = 0.12 / hh;
    for (let i = 0; i < n; i++) {
      const s = (i + 0.5) / n;
      strip(-1.25, BALLAST_TOP + 0.04, 1.25, BALLAST_TOP + 0.04, s - ds, s + ds);
    }
    if (e.elec) { g.c(COL.wire); wire(0, 5.9); }
    g.detail(false);
    flatEnd = keep;
  }

  // ------------------------------------------------------------------ bridges
  function bridgeHalf(e, isRail, clearance) {
    const b = BRIDGE[e.bridge] || BRIDGE[3];
    const WL = wl + 0.35, WR = wr + 0.35, t = b.t;
    const top = isRail ? 0.3 : LIFT;
    const keepL = wl, keepR = wr;
    // The deck is a little wider than the way it carries: widen the frame so the end lines still meet.
    const k = (WL + WR) / (wl + wr);
    const mid = (dL + dR) / 2, dl0 = dL, dr0 = dR;
    dL = mid + (dL - mid) * k; dR = mid + (dR - mid) * k; wl = WL; wr = WR;

    g.detail(false);
    g.c(b.deck);
    if (isRail) strip(-WL, top, WR, top, 0, 1);
    else { strip(-WL, top, -keepL, top, 0, 1); strip(keepR, top, WR, top, 0, 1); }
    const solid = e.bridge === 1 || e.bridge >= 4;
    const rim = solid ? top + 1.0 : top;
    g.c(b.deck, 0.86);
    if (e.bridge === 4 || e.bridge === 5) {
      // Box girder: sides lean in to a narrower soffit.
      wallQ(-WL, 0, rim, -0.25, 1, rim, -0.25, -1);
      wallQ(WR, 0, rim, -0.25, 1, rim, -0.25, 1);
      g.c(b.deck, 0.74);
      strip(-WL, -0.25, -WL * 0.55, -t, 0, 1);
      strip(WR * 0.55, -t, WR, -0.25, 0, 1);
      g.c(b.deck, 0.62);
      stripDown(-WL * 0.55, WR * 0.55, -t);
    } else {
      wallQ(-WL, 0, rim, -t, 1, rim, -t, -1);
      wallQ(WR, 0, rim, -t, 1, rim, -t, 1);
      g.c(b.deck, 0.62);
      stripDown(-WL, WR, -t);
    }

    if (e.bridge === 1) {
      // Stone arches: spandrel walls that deepen from the crown (edge middle) to the pier.
      const dp = Math.max(1.6, Math.min(5.5, clearance * 0.6));
      g.c(b.deck, 0.9);
      let s0 = 0, d0 = dp;
      for (let i = 1; i <= 3; i++) {
        const s1 = i / 3, d1 = t + (dp - t) * (1 - Math.sqrt(1 - (1 - s1) * (1 - s1)));
        wallQ(-WL, s0, -t, -d0, s1, -t, -d1, -1);
        wallQ(WR, s0, -t, -d0, s1, -t, -d1, 1);
        s0 = s1; d0 = d1;
      }
    } else if (e.bridge === 2) {
      // Iron truss: top chord and one diagonal per half give a Warren pattern along the span.
      g.c(b.deck, 1.1);
      for (let side = -1; side <= 1; side += 2) {
        const o = side < 0 ? -WL + 0.15 : WR - 0.15;
        beamP(o, 0, 5.2, o, 1, 5.2, 0.32);
        beamP(o, 0, top, o, 1, 5.2, 0.24);
      }
    } else if (e.bridge === 3) {
      g.c(b.deck, 0.9);
      wallQ(-WL + 0.25, 0, -t, -2.4, 1, -t, -2.4, 0);
      wallQ(WR - 0.25, 0, -t, -2.4, 1, -t, -2.4, 0);
    }

    g.detail(true);
    if (solid) {
      g.c(b.deck, 1.05);
      strip(-WL, rim, -WL + 0.3, rim, 0, 1);
      strip(WR - 0.3, rim, WR, rim, 0, 1);
      g.c(b.deck, 0.9);
      wallQ(-WL + 0.3, 0, rim, top, 1, rim, top, 1);
      wallQ(WR - 0.3, 0, rim, top, 1, rim, top, -1);
    } else {
      g.c(b.deck, 1.15);
      wallQ(-WL + 0.1, 0, top + 1.05, top + 0.9, 1, top + 1.05, top + 0.9, 0);
      wallQ(WR - 0.1, 0, top + 1.05, top + 0.9, 1, top + 1.05, top + 0.9, 0);
    }
    g.detail(false);
    wl = keepL; wr = keepR; dL = dl0; dR = dr0;
  }

  /** Supports under a bridge node: piers, trestle bents, truss portals, pylons and their stays. */
  function bridgeNode(n, e, dir, p) {
    const type = e.bridge, b = BRIDGE[type] || BRIDGE[3];
    const ax = F8X[dir], az = F8Z[dir], bx = F8X[(dir + 2) & 7], bz = F8Z[(dir + 2) & 7];
    const x = n.x, z = n.z, y = n.y;
    const isRail = n.net === NET.RAIL;
    const W = (isRail ? 2.4 : Math.max(p.l, p.r) + p.side) + 0.35;
    const mid = isRail ? 0 : (p.r - p.l) / 2;            // deck centre relative to the node line
    const cx = x + bx * mid, cz = z + bz * mid;
    const ti = n.ty * N + n.tx;
    const groundY = heightAt(world, cx, cz);
    const clearance = y - groundY;
    const key = (dir & 3) === 2 ? n.ty : n.tx;            // runs along the bridge whatever its direction
    const blocked = net.tileNode[ti] !== 0 || net.tileRail[ti] !== 0;
    const top = isRail ? 0.3 : LIFT;

    g.push();
    g.identity().translate(cx, y, cz).rotY(-dir * Math.PI / 4);
    // Local frame: +x along the bridge, +z to its right, y = 0 at the node height.
    const foot = -clearance - 1.5;
    if (type === 2) {
      g.c(b.deck, 1.1);
      g.beam(0, top, -W + 0.15, 0, 5.2, -W + 0.15, 0.32, 0.32);
      g.beam(0, top, W - 0.15, 0, 5.2, W - 0.15, 0.32, 0.32);
      g.beam(0, 5.2, -W + 0.15, 0, 5.2, W - 0.15, 0.26, 0.26);
    }
    if (clearance > 1.5 && !blocked) {
      if (type === 0) {
        g.c(b.pier);
        g.beam(0, -b.t, -W * 0.7, 0, foot, -W * 1.05, 0.4, 0.4);
        g.beam(0, -b.t, W * 0.7, 0, foot, W * 1.05, 0.4, 0.4);
        g.beam(0, -b.t - 0.25, -W, 0, -b.t - 0.25, W, 0.45, 0.45);
        if (clearance > 5) g.beam(0, -clearance * 0.5, -W * 0.85, 0, -clearance * 0.5, W * 0.85, 0.3, 0.3);
      } else if (type === 1) {
        g.c(b.pier);
        g.box(-1.2, foot, -W, 1.2, -b.t, W, 0x3f);
      } else if (type === 5) {
        const ph = pylonPhase(n, dir);
        if (ph === 0) {
          g.c(b.pier);
          for (let side = -1; side <= 1; side += 2) {
            const zz = side * (W + 0.9);
            g.box(-1.3, foot, zz - 0.9, 1.3, 2, zz + 0.9, 0x33);
            g.loft([-1.0, 2, PYLON_H, 0, 0], false, false, false);
            // Tapering upper leg.
            g.inside(0, PYLON_H / 2, zz);
            g.q(-1.3, 2, zz - 0.9, 1.3, 2, zz - 0.9, 0.7, PYLON_H, zz - 0.5, -0.7, PYLON_H, zz - 0.5);
            g.q(-1.3, 2, zz + 0.9, 1.3, 2, zz + 0.9, 0.7, PYLON_H, zz + 0.5, -0.7, PYLON_H, zz + 0.5);
            g.q(-1.3, 2, zz - 0.9, -1.3, 2, zz + 0.9, -0.7, PYLON_H, zz + 0.5, -0.7, PYLON_H, zz - 0.5);
            g.q(1.3, 2, zz - 0.9, 1.3, 2, zz + 0.9, 0.7, PYLON_H, zz + 0.5, 0.7, PYLON_H, zz - 0.5);
            g.free();
          }
          g.box(-0.8, PYLON_H - 2.2, -W - 1.2, 0.8, PYLON_H - 0.6, W + 1.2, 0x3f);
          g.box(-1.0, -b.t - 1.6, -W - 1.2, 1.0, -b.t, W + 1.2, 0x3f);
        } else if ((key & 1) === 0 && stayTarget(n, dir, ph) === 0) {
          g.c(b.pier);
          g.box(-1.0, foot, -W * 0.5, 1.0, -b.t, W * 0.5, 0x33);
        }
      } else if (key % b.every === 0) {
        g.c(b.pier);
        if (type === 4) {
          g.box(-1.1, foot, -W * 0.45, 1.1, -b.t - 1.2, W * 0.45, 0x33);
          g.box(-1.4, -b.t - 1.2, -W * 0.8, 1.4, -b.t, W * 0.8, 0x3f);
        } else if (type === 3) {
          g.box(-0.8, foot, -W * 0.75, 0.8, -2.4, W * 0.75, 0x33);
          g.box(-1.1, -2.9, -W * 0.95, 1.1, -2.4, W * 0.95, 0x3f);
        } else {
          g.box(-1.0, foot, -W, 1.0, -b.t, W, 0x33);
        }
      }
    }
    if (type === 5) {
      const ph = pylonPhase(n, dir);
      const steps = ph === 0 ? 0 : stayTarget(n, dir, ph);
      if (steps !== 0) {
        // Stays from both deck edges up to the pylon head `steps` nodes along the bridge (negative = behind).
        const len = steps * (dir & 1 ? TILE * Math.SQRT2 : TILE);
        const target = net.nodes[bridgeNodeAt(n.net, n.tx + stepX(dir) * steps, n.ty + stepZ(dir) * steps)];
        const ty = (target ? target.y : y) - y + PYLON_H - 1.4;
        g.c(0x3c4044);
        for (let side = -1; side <= 1; side += 2) {
          const z0 = side * (W - 0.1), z1 = side * (W + 0.5);
          g.q2(0, 0.5, z0, 0, 0.72, z0, len, ty + 0.22, z1, len, ty, z1);
          g.q2(-0.11, 0.6, z0, 0.11, 0.6, z0, len + 0.11, ty, z1, len - 0.11, ty, z1);
        }
      }
    }
    g.pop();
  }
  function stepX(dir) { return Math.round(F8X[dir]); }
  function stepZ(dir) { return Math.round(F8Z[dir]); }
  function bridgeNodeAt(netId, tx, ty) {
    if (tx < 0 || ty < 0 || tx >= N || ty >= N) return 0;
    const el = net.elevated[ty * N + tx];
    if (el) for (let i = 0; i < el.length; i++) { const m = net.nodes[el[i]]; if (m && m.net === netId && m.lvl === LVL.BRIDGE) return m.id; }
    return 0;
  }
  /** 0 on pylon nodes; pylons stand every seventh node whatever the bridge direction. */
  function pylonPhase(n) { return (((n.tx + 2 * n.ty) % 7) + 7) % 7; }
  /** Signed number of nodes along `dir` to the nearest existing pylon of this bridge (0 = none within three). */
  function stayTarget(n, dir, ph) {
    const st = (((stepX(dir) + 2 * stepZ(dir)) % 7) + 7) % 7;
    for (let k = 1; k <= 3; k++) {
      for (let s = -1; s <= 1; s += 2) {
        if ((((ph + s * k * st) % 7) + 7) % 7 !== 0) continue;
        const id = bridgeNodeAt(n.net, n.tx + stepX(dir) * s * k, n.ty + stepZ(dir) * s * k);
        if (id) return s * k;
      }
    }
    return 0;
  }

  // ------------------------------------------------------------------ tunnels
  function portal(isRail, year) {
    P(0, 1, 0);
    const W = Math.max(wl, wr) + 0.7, H = isRail ? 6.6 : 5.6;
    const col = year < 1930 ? COL.portalOld : COL.portalNew;
    g.push();
    g.identity().translate(X, Y - (isRail ? 0 : LIFT), Z).rotY(-Math.atan2(fz, fx));
    // Local +x leads into the hill.
    g.c(col);
    g.box(-0.6, -2, -W - 1.3, 5, H + 1.3, -W, 0x3f);
    g.box(-0.6, -2, W, 5, H + 1.3, W + 1.3, 0x3f);
    g.box(-0.6, H, -W, 5, H + 1.3, W, 0x3f);
    g.c(col, 0.8);
    g.box(-0.9, H + 1.3, -W - 1.6, 5, H + 1.7, W + 1.6, 0x3f);
    g.c(COL.dark);
    g.qd(0.5, -0.5, -W, 0.5, -0.5, W, 0.5, H, W, 0.5, H, -W, -1, 0, 0);
    g.pop();
  }

  // ------------------------------------------------------------------ signals
  function signal(e, ab, kind) {
    const a = net.nodes[e.a], b = net.nodes[e.b];
    const ang = Math.atan2(b.z - a.z, b.x - a.x) + (ab ? 0 : Math.PI), dir = ang / (Math.PI / 4);
    const mx = (a.x + b.x) / 2, mz = (a.z + b.z) / 2;
    const side = 3.0;
    const x = mx - Math.sin(ang) * side, z = mz + Math.cos(ang) * side;
    let y = (a.y + b.y) / 2;
    if (e.lvl === LVL.GROUND) y = Math.max(y, heightAt(world, x, z));
    g.push();
    g.identity().translate(x, y, z).rotY(-dir * Math.PI / 4);
    // Local +x = direction of travel; the driver looks at the faces whose normal is -x.
    g.detail(false);
    g.c(COL.sigPost);
    if (calEra >= 2) {
      g.beam(0, 0, 0, 0, 4.4, 0, 0.18, 0.18);
      g.c(COL.sigHead);
      g.box(-0.2, 4.4, -0.3, 0.16, 5.7, 0.3, 0x3f);
      g.c(COL.red); g.qd(-0.22, 5.12, -0.14, -0.22, 5.12, 0.14, -0.22, 5.4, 0.14, -0.22, 5.4, -0.14, -1, 0, 0);
      g.c(COL.green); g.qd(-0.22, 4.66, -0.14, -0.22, 4.66, 0.14, -0.22, 4.94, 0.14, -0.22, 4.94, -0.14, -1, 0, 0);
      if (kind === SIGNAL.ONEWAY) {
        g.c(COL.blue);
        g.box(-0.08, 3.4, -0.36, 0.06, 4.12, 0.36, 0x3f);
        g.c(COL.white);
        g.qd(-0.1, 3.5, -0.24, -0.1, 3.5, 0.24, -0.1, 4.02, 0, -0.1, 4.02, 0, -1, 0, 0);
        g.c(COL.red);
        g.qd(0.08, 3.4, -0.36, 0.08, 3.4, 0.36, 0.08, 4.12, 0.36, 0.08, 4.12, -0.36, 1, 0, 0);
        g.c(COL.white);
        g.qd(0.1, 3.68, -0.26, 0.1, 3.68, 0.26, 0.1, 3.84, 0.26, 0.1, 3.84, -0.26, 1, 0, 0);
      }
    } else {
      g.beam(0, 0, 0, 0, 5.6, 0, 0.22, 0.22);
      g.box(-0.16, 5.6, -0.16, 0.16, 5.9, 0.16, 0x3f);
      g.c(kind === SIGNAL.ONEWAY ? COL.yellow : COL.red);
      g.q2(-0.12, 4.9, 0.1, -0.12, 4.9, -1.6, -0.12, 5.25, -1.6, -0.12, 5.25, 0.1);
      g.c(kind === SIGNAL.ONEWAY ? COL.sigHead : COL.white);
      g.q2(-0.14, 4.9, -1.15, -0.14, 4.9, -1.32, -0.14, 5.25, -1.32, -0.14, 5.25, -1.15);
      g.c(COL.sigHead);
      g.box(-0.24, 4.5, -0.14, 0.02, 4.86, 0.14, 0x3f);
    }
    g.pop();
  }

  // ------------------------------------------------------------------ node furniture
  function lamp(x, y, z, dir, reach) {
    g.push();
    g.identity().translate(x, y, z).rotY(-dir * Math.PI / 4);
    // Local -z points at the carriageway.
    g.c(COL.lamp);
    if (calEra === 0) {
      g.beam(0, 0, 0, 0, 3.3, 0, 0.13, 0.13);
      g.c(COL.lampGlow); g.box(-0.16, 3.3, -0.16, 0.16, 3.72, 0.16, 0x3f);
      g.c(COL.lamp); g.box(-0.2, 3.72, -0.2, 0.2, 3.8, 0.2, 0x3f);
    } else {
      g.beam(0, 0, 0, 0, 6.2, 0, 0.14, 0.14);
      g.beam(0, 6.2, 0, 0, 6.35, -reach, 0.1, 0.1);
      g.c(COL.lampGlow); g.box(-0.14, 6.2, -reach - 0.45, 0.14, 6.3, -reach + 0.05, 0x3f);
    }
    g.pop();
  }

  function catenaryMast(x, y, z, dir, onDeck) {
    g.push();
    g.identity().translate(x, y + (onDeck ? 0.3 : 0), z).rotY(-dir * Math.PI / 4);
    g.c(COL.mast);
    g.beam(0, 0, 3.1, 0, 7.2, 3.1, 0.26, 0.26);
    g.beam(0, 6.7, 3.1, 0, 6.45, -0.5, 0.14, 0.14);
    g.beam(0, 5.6, 3.1, 0, 6.0, 0.1, 0.1, 0.1);
    g.pop();
  }

  function tramPole(x, y, z, dir, reach) {
    g.push();
    g.identity().translate(x, y, z).rotY(-dir * Math.PI / 4);
    g.c(COL.mast);
    g.beam(0, 0, 0, 0, 6.6, 0, 0.2, 0.2);
    g.beam(0, 6.1, 0, 0, 6.0, -reach, 0.09, 0.09);
    g.pop();
  }

  function bufferStop(x, y, z, dir) {
    g.push();
    g.identity().translate(x, y, z).rotY(-dir * Math.PI / 4);
    // Local +x points along the track that ends here; the stop stands just behind the node.
    g.c(COL.sigPost);
    g.beam(-1.2, RAIL_TOP, -0.72, -0.4, 1.5, -0.72, 0.2, 0.2);
    g.beam(-1.2, RAIL_TOP, 0.72, -0.4, 1.5, 0.72, 0.2, 0.2);
    g.c(COL.buffer);
    g.box(-0.55, 1.2, -1.25, -0.25, 1.75, 1.25, 0x3f);
    g.pop();
  }

  function crossingGear(n, dir, p) {
    const x = n.x, z = n.z;
    const y = Math.max(n.y, heightAt(world, x, z));
    g.push();
    g.identity().translate(x, y, z).rotY(-dir * Math.PI / 4);
    // Local +x along the road. Planked pad over the rails, then a crossbuck on the right of each approach.
    g.c(COL.pad);
    g.box(-2.7, 0, -p.l, 2.7, BALLAST_TOP + 0.05, p.r, 0x3f);
    for (let side = -1; side <= 1; side += 2) {
      const xx = side * -4.6, zz = side * (Math.max(p.l, p.r) + p.side + 0.6);
      g.c(COL.sigPost);
      g.beam(xx, 0, zz, xx, 3.3, zz, 0.16, 0.16);
      g.c(COL.cross);
      const fx0 = xx - side * 0.1;
      g.q2(fx0, 2.2, zz - 0.75, fx0, 2.42, zz - 0.75, fx0, 3.32, zz + 0.75, fx0, 3.1, zz + 0.75);
      g.q2(fx0, 3.1, zz - 0.75, fx0, 3.32, zz - 0.75, fx0, 2.42, zz + 0.75, fx0, 2.2, zz + 0.75);
      g.c(COL.crossRed);
      g.box(xx - 0.14, 1.7, zz - 0.18, xx + 0.14, 2.05, zz + 0.18, 0x3f);
    }
    g.pop();
  }

  // ------------------------------------------------------------------ nodes
  function corner(i, j, D, clamp) {
    if (D === 4 || (clamp && D > 4)) { sDR[i] = 0; sDL[j] = 0; return true; }
    const a = sWr[i], b = sWl[j], s = SIN8[D & 7], c = COS8[D & 7];
    let di = (b + a * c) / s, dj = (a + b * c) / s;
    const mi = HALF8[sDir[i]] * 0.92, mj = HALF8[sDir[j]] * 0.92;
    if (clamp) {
      di = di < 0 ? 0 : di > mi ? mi : di;
      dj = dj < 0 ? 0 : dj > mj ? mj : dj;
    } else if (Math.abs(di) > mi || Math.abs(dj) > mj) return false;
    sDR[i] = di; sDL[j] = dj;
    return true;
  }

  function fanPoint(i, right) {
    const dir = sDir[i], d = right ? sDR[i] : sDL[i], o = right ? sWr[i] : -sWl[i];
    X = px + F8X[dir] * d + F8X[(dir + 2) & 7] * o;
    Z = pz + F8Z[dir] * d + F8Z[(dir + 2) & 7] * o;
  }
  function fanTri(ax, az, bx, bz, lift, clampGround) {
    let ya = yN, yb = yN, yc = yN;
    if (clampGround) {
      ya = Math.max(ya, heightAt(world, ax, az)); yb = Math.max(yb, heightAt(world, bx, bz)); yc = Math.max(yc, heightAt(world, px, pz));
    }
    g.qd(px, yc + lift, pz, ax, ya + lift, az, bx, yb + lift, bz, bx, yb + lift, bz, 0, 1, 0);
  }

  /** Direction of an edge leaving n in DIR8 units, fractional for free-form edges. */
  function realDir(n, e, dir) {
    if (!e.free) return dir;
    const o = net.nodes[e.a === n.id ? e.b : e.a];
    return Math.atan2(o.z - n.z, o.x - n.x) / (Math.PI / 4);
  }

  function buildNode(n) {
    if (n.lvl === LVL.TUNNEL) return;
    const edges = net.edges, nodes = net.nodes, isRail = n.net === NET.RAIL;
    let k = 0;
    for (let i = 0; i < n.edges.length && k < 8; i++) {
      const e = edges[n.edges[i]];
      if (!e) continue;
      const out = e.a === n.id, dir = out ? e.dir : (e.dir + 4) & 7;
      const p = isRail ? RAIL : roadProfile(e);
      let j = k;
      while (j > 0 && sDir[j - 1] > dir) {
        sE[j] = sE[j - 1]; sP[j] = sP[j - 1]; sDir[j] = sDir[j - 1]; sOut[j] = sOut[j - 1]; sWl[j] = sWl[j - 1]; sWr[j] = sWr[j - 1];
        j--;
      }
      sE[j] = e; sP[j] = p; sDir[j] = dir; sOut[j] = out ? 1 : 0;
      const side = isRail ? 0 : p.side;
      sWl[j] = (out ? p.l : p.r) + side; sWr[j] = (out ? p.r : p.l) + side;
      k++;
    }
    if (k === 0) return;
    px = n.x; pz = n.z; yN = n.y;

    let fan = false, freeNode = false;
    for (let i = 0; i < k; i++) { sDL[i] = 0; sDR[i] = 0; if (sE[i].free) freeNode = true; }
    if (freeNode) {
      // Free-form: ends are mitred where exactly two ways meet; anything else gets a round patch.
      if (k === 2) {
        for (let i = 0; i < 2; i++) {
          const oi = nodes[sOut[i] ? sE[i].b : sE[i].a], oj = nodes[sOut[1 - i] ? sE[1 - i].b : sE[1 - i].a];
          let ax = oi.x - px, az = oi.z - pz, bx = oj.x - px, bz = oj.z - pz;
          const la = Math.hypot(ax, az) || 1, lb = Math.hypot(bx, bz) || 1;
          ax /= la; az /= la; bx /= lb; bz /= lb;
          const ux = -(az - bz), uz = ax - bx;                 // mitre line: across the through direction
          const den = ux * -az + uz * ax;
          let m = Math.abs(den) < 1e-4 ? 0 : (ux * ax + uz * az) / den;
          m = m > 1 ? 1 : m < -1 ? -1 : m;
          sDL[i] = -m * sWl[i]; sDR[i] = m * sWr[i];
        }
      } else if (!isRail) {
        g.detail(false);
        let wide = 0, rad = 0;
        for (let i = 0; i < k; i++) { const w = Math.max(sWl[i], sWr[i]); if (w > rad) { rad = w; wide = i; } }
        g.c(surfaceColor(sE[wide], sP[wide]));
        const gn = n.lvl === LVL.GROUND;
        for (let s = 0; s < 12; s++) {
          const a0 = s * Math.PI / 6, a1 = (s + 1) * Math.PI / 6;
          fanTri(px + Math.cos(a1) * rad, pz + Math.sin(a1) * rad, px + Math.cos(a0) * rad, pz + Math.sin(a0) * rad, LIFT, gn);
        }
      }
    } else if (k === 1) fan = !isRail;
    else if (k === 2) {
      const D = (sDir[1] - sDir[0]) & 7;
      if (D !== 4 && !(corner(0, 1, D, false) && corner(1, 0, 8 - D, false))) {
        corner(0, 1, D, true); corner(1, 0, 8 - D, true);
        fan = true;
      }
    } else {
      for (let i = 0; i < k; i++) { const j = (i + 1) % k; corner(i, j, (sDir[j] - sDir[i]) & 7, true); }
      fan = true;
    }

    const groundNode = n.lvl === LVL.GROUND;
    if (fan) {
      g.detail(false);
      let wide = 0;
      for (let i = 1; i < k; i++) if (sWl[i] + sWr[i] > sWl[wide] + sWr[wide]) wide = i;
      const lift = isRail ? BALLAST_TOP : LIFT;
      g.c(isRail ? (sE[wide].type === 1 ? COL.ballastHs : COL.ballast) : surfaceColor(sE[wide], sP[wide]));
      for (let i = 0; i < k; i++) {
        const j = (i + 1) % k, D = k === 1 ? 8 : (sDir[j] - sDir[i]) & 7;
        fanPoint(i, false); const lx = X, lz = Z;
        fanPoint(i, true); let cx = X, cz = Z;
        fanTri(lx, lz, cx, cz, lift, groundNode);
        for (let m = 1; m < D - 4; m++) {
          const dir = (sDir[i] + 2 + m) & 7, r = sWr[i] + (sWl[j] - sWr[i]) * (m / (D - 4));
          const ax = px + F8X[dir] * r, az = pz + F8Z[dir] * r;
          fanTri(cx, cz, ax, az, lift, groundNode);
          cx = ax; cz = az;
        }
        fanPoint(j, false);
        fanTri(cx, cz, X, Z, lift, groundNode);
      }
    }

    let bridgeEdge = null, bridgeDir = 0, bridgeProf = null, elecDir = -1, wireDir = -1, lampDir = -1;
    const clearance = groundNode ? 0 : yN - heightAt(world, px, pz);
    for (let i = 0; i < k; i++) {
      const e = sE[i], out = sOut[i] === 1, dir = sDir[i];
      const other = nodes[out ? e.b : e.a];
      if (e.free) {
        const ex = other.x - px, ez = other.z - pz, el = Math.hypot(ex, ez) || 1;
        fx = ex / el; fz = ez / el; rx = -fz; rz = fx; hh = el / 2;
      } else {
        fx = F8X[dir]; fz = F8Z[dir]; rx = F8X[(dir + 2) & 7]; rz = F8Z[(dir + 2) & 7];
        hh = HALF8[dir];
      }
      dL = sDL[i]; dR = sDR[i];
      sgn = out ? 1 : -1; sMax = 1; flatEnd = false;
      yM = (yN + other.y) / 2;
      ground = e.lvl === LVL.GROUND;
      if (isRail) { wl = RAIL.l; wr = RAIL.r; }
      else { wl = sWl[i]; wr = sWr[i]; }

      if (e.lvl === LVL.TUNNEL) {
        ground = true; sMax = PORTAL_S;
        if (isRail) railHalf(e, false, fan); else roadHalf(e, sP[i], out);
        portal(isRail, e.year);
      } else if (e.lvl === LVL.BRIDGE) {
        if (isRail) railHalf(e, true, fan); else roadHalf(e, sP[i], out);
        bridgeHalf(e, isRail, Math.max(clearance, yM - heightAt(world, px + fx * hh, pz + fz * hh)));
        if (!bridgeEdge) { bridgeEdge = e; bridgeDir = dir; bridgeProf = sP[i]; }
      } else if (isRail) {
        railHalf(e, false, fan);
      } else {
        roadHalf(e, sP[i], out);
      }

      if (isRail) {
        if (e.elec && elecDir < 0) elecDir = dir;
        if (out) {
          if (e.sigAB) signal(e, true, e.sigAB);
          if (e.sigBA) signal(e, false, e.sigBA);
        }
      } else {
        if (e.tram === TRAM.ELECTRIC && wireDir < 0) wireDir = i;
        if (sP[i].urban && lampDir < 0) lampDir = i;
      }
    }
    ground = groundNode; flatEnd = false; sMax = 1;

    if (bridgeEdge && !groundNode) bridgeNode(n, bridgeEdge, bridgeDir, bridgeProf);
    const yG = groundNode ? Math.max(yN, heightAt(world, px, pz)) : yN;
    if (isRail) {
      if (elecDir >= 0 && (freeNode ? n.id % 4 === 0 : ((elecDir & 3) === 2 ? n.ty : n.tx) % 3 === 0)) catenaryMast(px, yG, pz, elecDir, !groundNode);
      if (k === 1 && !n.depot && sE[0].lvl === LVL.GROUND) bufferStop(px, yG, pz, realDir(n, sE[0], sDir[0]));
    } else {
      const along = (i) => (freeNode ? n.id >> 1 : (sDir[i] & 3) === 2 ? n.ty : n.tx);
      if (wireDir >= 0 && (along(wireDir) & 1) === 0) {
        const dir = sDir[wireDir], o = sWr[wireDir] - 0.4;
        tramPole(px + F8X[(dir + 2) & 7] * o, yG + LIFT, pz + F8Z[(dir + 2) & 7] * o, dir, o + 1.5);
      }
      if (lampDir >= 0 && k <= 2 && (along(lampDir) & 1) === 1) {
        g.detail(true);
        const dir = sDir[lampDir], o = sWr[lampDir] - 0.5;
        lamp(px + F8X[(dir + 2) & 7] * o, yG + LIFT, pz + F8Z[(dir + 2) & 7] * o, dir, 1.6);
        g.detail(false);
      }
      if (n.crossing && groundNode) crossingGear(n, realDir(n, sE[0], sDir[0]), sOut[0] ? sP[0] : { l: sP[0].r, r: sP[0].l, side: sP[0].side });
    }
  }

  /** @returns {object|null} THREE.Mesh of the chunk's network, or null when it has none */
  function build(ci) {
    const cps = Math.ceil(N / CHUNK), cx = ci % cps, cy = (ci / cps) | 0;
    const x0 = cx * CHUNK, y0 = cy * CHUNK, x1 = Math.min(N, x0 + CHUNK), y1 = Math.min(N, y0 + CHUNK);
    const nodes = net.nodes, tileNode = net.tileNode, tileRail = net.tileRail, elevated = net.elevated;
    g.reset();
    for (let ty = y0; ty < y1; ty++) {
      for (let tx = x0, ti = ty * N + x0; tx < x1; tx++, ti++) {
        const a = tileNode[ti], b = tileRail[ti];
        if (a && nodes[a]) buildNode(nodes[a]);
        if (b && nodes[b]) buildNode(nodes[b]);
        const ex = net.extra && net.extra[ti];
        if (ex) for (let i = 0; i < ex.length; i++) { const m = nodes[ex[i]]; if (m) buildNode(m); }
        if (world.tflags[ti] & 3) {
          const el = elevated[ti];
          if (el) for (let i = 0; i < el.length; i++) { const m = nodes[el[i]]; if (m) buildNode(m); }
        }
      }
    }
    if (g.ni + g.ni2 === 0) return null;
    const mesh = new THREE.Mesh(g.toGeometry(), ctx.material);
    mesh.matrixAutoUpdate = false;
    mesh.userData.detail = true;
    return mesh;
  }

  return {
    build,
    dispose(mesh) { mesh.geometry.dispose(); },
    /** Road surfaces and signals follow the calendar; returns true when the look changed (rebuild everything). */
    setEra(year) {
      const le = year < 1900 ? 0 : year < 1940 ? 1 : 2, ce = eraOf(year);
      if (le === lookEra && ce === calEra) return false;
      lookEra = le; calEra = ce;
      return true;
    },
  };
}
