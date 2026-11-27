// Town buildings: one InstancedMesh per chunk. Every building is one to three instances of a unit block
// whose roof shape and windows come from per-instance attributes (materials.js, patchBlock), so a whole
// chunk of town is a single draw call. The main block of each building comes first in the instance list:
// beyond the detail distance only those are drawn.

import * as THREE from 'three';
import { TILE, CHUNK, OCC, ZONE, CLIMATE, eraOf, tileHeight, tileMinHeight } from '../../sim/core/index.js';
import { hexToLinear, mixHex, shadeHex } from './geom.js';

// ---- unit block: x, z in -0.5..0.5, y in 0..1; aBk as described in materials.js
function unitBlock() {
  const pos = [], nrm = [], bk = [], idx = [];
  const v = (x, y, z, nx, ny, nz, a, b, c, d) => { pos.push(x, y, z); nrm.push(nx, ny, nz); bk.push(a, b, c, d); return pos.length / 3 - 1; };
  const quad = (a, b, c, d) => idx.push(a, b, c, a, c, d);
  // Walls (counter-clockwise seen from outside).
  quad(v(0.5, 0, 0.5, 1, 0, 0, 0, 0, 0, 0), v(0.5, 0, -0.5, 1, 0, 0, 0, 0, 0, 0), v(0.5, 1, -0.5, 1, 0, 0, 0, 0, 0, 0), v(0.5, 1, 0.5, 1, 0, 0, 0, 0, 0, 0));
  quad(v(-0.5, 0, -0.5, -1, 0, 0, 0, 0, 0, 0), v(-0.5, 0, 0.5, -1, 0, 0, 0, 0, 0, 0), v(-0.5, 1, 0.5, -1, 0, 0, 0, 0, 0, 0), v(-0.5, 1, -0.5, -1, 0, 0, 0, 0, 0, 0));
  quad(v(-0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0), v(0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0), v(0.5, 1, 0.5, 0, 0, 1, 0, 0, 0, 0), v(-0.5, 1, 0.5, 0, 0, 1, 0, 0, 0, 0));
  quad(v(0.5, 0, -0.5, 0, 0, -1, 0, 0, 0, 0), v(-0.5, 0, -0.5, 0, 0, -1, 0, 0, 0, 0), v(-0.5, 1, -0.5, 0, 0, -1, 0, 0, 0, 0), v(0.5, 1, -0.5, 0, 0, -1, 0, 0, 0, 0));
  // Roof slopes: eaves at z = +-0.5, ridge along x at z = 0.
  quad(v(-0.5, 1, 0.5, 0, 1, 0, 0, 0, 1, 0), v(0.5, 1, 0.5, 0, 1, 0, 0, 0, 1, 0), v(0.5, 1, 0, 0, 1, 0, 1, 1, 1, 0), v(-0.5, 1, 0, 0, 1, 0, 1, -1, 1, 0));
  quad(v(0.5, 1, -0.5, 0, 1, 0, 0, 0, -1, 0), v(-0.5, 1, -0.5, 0, 1, 0, 0, 0, -1, 0), v(-0.5, 1, 0, 0, 1, 0, 1, -1, -1, 0), v(0.5, 1, 0, 0, 1, 0, 1, 1, -1, 0));
  // Gable / hip ends.
  let a = v(0.5, 1, 0.5, 1, 0, 0, 0, 0, 0, 1), b = v(0.5, 1, -0.5, 1, 0, 0, 0, 0, 0, 1), c = v(0.5, 1, 0, 1, 0, 0, 1, 1, 0, 1);
  idx.push(a, b, c);
  a = v(-0.5, 1, -0.5, -1, 0, 0, 0, 0, 0, -1); b = v(-0.5, 1, 0.5, -1, 0, 0, 0, 0, 0, -1); c = v(-0.5, 1, 0, -1, 0, 0, 1, -1, 0, -1);
  idx.push(a, b, c);
  return { pos: new Float32Array(pos), nrm: new Int8Array(nrm.map((n) => n * 127)), bk: new Int8Array(bk), idx: new Uint16Array(idx) };
}
const UNIT = unitBlock();
export const BLOCK_TRIANGLES = UNIT.idx.length / 3;

// ---- palettes (sRGB), by look era
const RES_WALL = [
  [0x9a5a44, 0xb7a58a, 0xc9b99a, 0x8a6a4e, 0xa87b5c],
  [0xa0604a, 0xbfae92, 0xd2c6ae, 0x8c7765, 0xb98d6b],
  [0xc9c2b2, 0xb5ab98, 0xd9cfa9, 0xa8b0a6, 0xc7a58c],
  [0xb9b6ad, 0xc2ad94, 0xcfcabc, 0x9aa3a8, 0xd6c8a8],
  [0xdedbd2, 0xc4c9cc, 0xd9cdb8, 0xe8e2d2, 0xb3bcc2],
];
const COM_WALL = [
  [0xa66a4f, 0xc2b59c, 0xb39a7c, 0x8f7a68],
  [0xb07a5c, 0xcbbfa6, 0xbba58a, 0x9a8b7a],
  [0xc8c4b8, 0xb9b1a0, 0xa9b4b8, 0xd4c9ad],
  [0x8f9aa2, 0xa7a9a6, 0x7d8a94, 0xb8b2a4],
  [0x7f93a3, 0x9fb0bb, 0xc9ced0, 0x6d8496],
];
const IND_WALL = [
  [0x7d4a3a, 0x6b5a4c, 0x8a7a66],
  [0x86523f, 0x74655a, 0x93846f],
  [0x9aa0a2, 0xb3ad9f, 0x8d7f70],
  [0x9aa3a8, 0xb5b0a3, 0x7f8b93],
  [0xb4bbbf, 0xa8a294, 0x8996a0],
];
const ROOF_PITCH = [0x8b3f2f, 0x6e4a3a, 0x4d5057, 0x7a3b2c, 0x5d4a40];
const ROOF_FLAT = [0x5e5f61, 0x6f6c66, 0x4f5356, 0x77736b];
const ROOF_SHEET = [0x5a5d60, 0x70675c, 0x8e4a3c, 0x6c7478];
const CLIMATE_TINT = [0, 0xdcc79c, 0xf1ebdc];
const CLIMATE_MIX = [0, 0.4, 0.3];
/** Tallest building a town of that era puts up (storeys). */
const ERA_MAX_STOREYS = [5, 8, 14, 22, 32];

function rnd(s) {
  s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d);
  s = Math.imul(s ^ (s >>> 12), 0x297a2d39);
  return ((s ^ (s >>> 15)) >>> 0) / 4294967296;
}

/**
 * @param {{state:object, mats:object, pickH:Float32Array}} ctx
 */
export function createBuildingBuilder(ctx) {
  const state = ctx.state, world = state.world, N = world.size;
  const cps = Math.ceil(N / CHUNK);
  const MAX_BLOCKS = CHUNK * CHUNK * 3;
  const sM = new Float32Array(MAX_BLOCKS * 16), sC = new Float32Array(MAX_BLOCKS * 3);
  const sA = new Float32Array(MAX_BLOCKS * 4), sB = new Float32Array(MAX_BLOCKS * 4), sR = new Float32Array(MAX_BLOCKS * 3);
  // Detail blocks are collected apart and appended after the main blocks.
  const dM = new Float32Array(MAX_BLOCKS * 16), dC = new Float32Array(MAX_BLOCKS * 3);
  const dA = new Float32Array(MAX_BLOCKS * 4), dB = new Float32Array(MAX_BLOCKS * 4), dR = new Float32Array(MAX_BLOCKS * 3);
  let nMain = 0, nDet = 0;
  let cxw = 0, czw = 0, ch = 1, sh = 0, baseY = 0, topY = 0;

  /**
   * One block in the building's frame (+x toward its street, +z to the right of that).
   * d = size along x, w = size along z, h = wall height, rise = roof rise (0 = flat), hip = hip inset 0..0.5.
   */
  function block(detail, x, z, d, w, y0, h, rise, hip, storeys, winW, winH, shop, wall, roof) {
    const M = detail ? dM : sM, C = detail ? dC : sC, A = detail ? dA : sA, B = detail ? dB : sB, R = detail ? dR : sR;
    const k = detail ? nDet++ : nMain++;
    const o = k * 16;
    M[o] = ch * d; M[o + 1] = 0; M[o + 2] = sh * d; M[o + 3] = 0;
    M[o + 4] = 0; M[o + 5] = h; M[o + 6] = 0; M[o + 7] = 0;
    M[o + 8] = -sh * w; M[o + 9] = 0; M[o + 10] = ch * w; M[o + 11] = 0;
    M[o + 12] = cxw + ch * x - sh * z; M[o + 13] = baseY + y0; M[o + 14] = czw + sh * x + ch * z; M[o + 15] = 1;
    hexToLinear(wall, C, k * 3);
    hexToLinear(roof, R, k * 3);
    const a = k * 4;
    A[a] = rise / h; A[a + 1] = hip;
    A[a + 2] = Math.max(1, Math.round(d / 3.1)); A[a + 3] = Math.max(1, Math.round(w / 3.1));
    B[a] = storeys; B[a + 1] = winW; B[a + 2] = winH; B[a + 3] = shop;
    const t = baseY + y0 + h + rise;
    if (t > topY) topY = t;
  }

  function addBuilding(i) {
    const b = state.buildings;
    const tx = b.tx[i], ty = b.ty[i], zone = b.zone[i], level = b.level[i], style = b.style[i];
    const era = eraOf(b.year[i] || state.calendar.year);
    const seed = (style + 1) * 7919 + tx * 73856093 + ty * 19349663;
    const r1 = rnd(seed), r2 = rnd(seed + 11), r3 = rnd(seed + 23), r4 = rnd(seed + 37);
    let heading = b.rot[i] * Math.PI / 2;
    cxw = (tx + 0.5) * TILE; czw = (ty + 0.5) * TILE;
    // Beside a free-form street the house turns to face it and keeps an even distance from the kerb.
    const api = ctx.sim && ctx.sim.api.network, near = api && api.nearestEdge ? api.nearestEdge(0, cxw, czw, 30) : null;
    const edge = near && state.net.edges[near.edge];
    if (edge && edge.free) {
      const na = state.net.nodes[edge.a], nb = state.net.nodes[edge.b];
      const px = na.x + (nb.x - na.x) * near.t, pz = na.z + (nb.z - na.z) * near.t;
      const dx = px - cxw, dz = pz - czw, d = Math.hypot(dx, dz);
      if (d > 3) {
        heading = Math.atan2(dz, dx);
        let shift = d - 14.5;
        shift = shift > 5 ? 5 : shift < -4 ? -4 : shift;
        cxw += dx / d * shift; czw += dz / d * shift;
      }
    }
    ch = Math.cos(heading); sh = Math.sin(heading);
    const lo = tileMinHeight(world, tx, ty);
    const sink = tileHeight(world, tx, ty) - lo + 0.3;      // walls start below the lowest corner of the lot
    baseY = lo - 0.3;
    topY = baseY;
    const climate = world.climate;
    const tintWall = (hex) => (climate === CLIMATE.TEMPERATE ? hex : mixHex(hex, CLIMATE_TINT[climate], CLIMATE_MIX[climate]));
    const pick = (list, r) => list[Math.min(list.length - 1, (r * list.length) | 0)];
    const cap = ERA_MAX_STOREYS[era];
    const modern = era >= 2;
    // Arid towns build flat roofs from the start.
    const flatLand = climate === CLIMATE.ARID && r4 < 0.7;

    if (zone === ZONE.RES) {
      const wall = tintWall(pick(RES_WALL[era], r1));
      const pitched = pick(ROOF_PITCH, r2), flat = pick(ROOF_FLAT, r2);
      const fl = 3;
      if (level === 1) {
        const st = r3 > 0.62 ? 2 : 1, w = 8 + r1 * 3.5, d = 7 + r2 * 2, h = st * fl + sink;
        const rise = flatLand ? 0 : era >= 3 ? 1.5 : 2.4 + r3;
        block(false, -1.5, (r4 - 0.5) * 3, d, w, 0, h, rise, r2 > 0.6 ? 0.28 : 0, st, modern ? 0.5 : 0.34, modern ? 0.5 : 0.55, 0, wall, flatLand ? flat : pitched);
        if (r4 > 0.45) block(true, -4.2, (r4 - 0.5) * 3 + (r1 > 0.5 ? 1 : -1) * (w / 2 + 1.6), 4.2, 3.2, 0, 2.5 + sink, flatLand ? 0 : 0.9, 0, 1, 0, 0, 0, shadeHex(wall, 0.92), flatLand ? flat : pitched);
        else if (era <= 1 && !flatLand) block(true, -1.5 + d * 0.2, (r4 - 0.5) * 3 + w * 0.28, 0.8, 0.8, h, rise + 1.3, 0, 0, 1, 0, 0, 0, 0x6b4a3d, 0x3a3a3c);
      } else if (level === 2) {
        const st = 2 + (r3 > 0.5 ? 1 : 0), w = era <= 1 && r1 > 0.4 ? 15.8 : 11 + r1 * 3, d = 9 + r2 * 1.5, h = st * fl + sink;
        const rise = flatLand || era >= 3 ? 0 : 2.6;
        block(false, -1.2, 0, d, w, 0, h, rise, w > 15 ? 0 : 0.22 * (r2 > 0.5 ? 1 : 0), st, modern ? 0.52 : 0.36, 0.56, 0, wall, rise ? pitched : flat);
        if (rise === 0) block(true, -2.5, w * 0.2, 2.6, 3, h, 2.2, 0, 0, 1, 0, 0, 0, shadeHex(wall, 0.85), flat);
        else if (era <= 1) block(true, -1.2, w * 0.3, 0.9, 0.9, h, rise + 1.2, 0, 0, 1, 0, 0, 0, 0x6b4a3d, 0x3a3a3c);
      } else if (level === 3) {
        const st = Math.min(cap, modern ? 4 + ((r3 * 2) | 0) : 3 + ((r3 * 2) | 0));
        const w = era <= 1 ? 15.8 : 13.5 + r1 * 2, d = 10.5 + r2, h = st * fl + sink;
        const old = era <= 1 && !flatLand;
        block(false, -1, 0, d, w, 0, h, old ? 2.3 : 0, old ? 0.3 : 0, st, modern ? 0.56 : 0.38, 0.58, 0, wall, old ? pitched : flat);
        if (!old) block(true, -1, 0, d * 0.4, w * 0.3, h, 2.4, 0, 0, 1, 0, 0, 0, shadeHex(wall, 0.82), flat);
      } else if (level === 4) {
        const st = Math.min(cap, modern ? 7 + ((r3 * 4) | 0) : 5 + ((r3 * 2) | 0));
        const w = era <= 1 ? 15.8 : 14, d = 12, h = st * fl + sink;
        const old = era <= 1 && !flatLand;
        block(false, -0.8, 0, d, w, 0, h, old ? 2.6 : 0, old ? 0.32 : 0, st, modern ? 0.6 : 0.4, 0.6, 0, wall, old ? shadeHex(pitched, 0.85) : flat);
        if (!old) block(true, -0.8, w * 0.15, 3.5, 4, h, 2.8, 0, 0, 1, 0, 0, 0, shadeHex(wall, 0.8), flat);
        else block(true, 5.6, 0, 1.4, 5, 0, h * 0.82, 1.2, 0.5, st - 1, 0.4, 0.6, 0, shadeHex(wall, 1.06), shadeHex(pitched, 0.85));
      } else {
        if (era <= 1) {
          const st = Math.min(cap, 6 + ((r3 * 2) | 0)), h = st * fl + sink;
          block(false, -0.8, 0, 12.4, 15.8, 0, h, 3, 0.36, st, 0.4, 0.6, 0, wall, shadeHex(pitched, 0.8));
          block(true, 4.4, (r1 > 0.5 ? 1 : -1) * 5.6, 4.6, 4.6, 0, h + 3.4, 2.6, 0.5, st + 1, 0.42, 0.6, 0, shadeHex(wall, 1.05), shadeHex(pitched, 0.8));
        } else {
          const st = Math.min(cap, 11 + ((r3 * (era === 2 ? 4 : era === 3 ? 9 : 14)) | 0)), h = st * fl + sink;
          const tw = 11.5 + r1 * 1.5;
          block(false, -1, (r2 - 0.5) * 2, tw, tw, 0, h, 0, 0, st, era >= 4 ? 0.78 : 0.6, era >= 4 ? 0.72 : 0.6, 0, wall, flat);
          block(true, -0.6, 0, 13.4, 15.6, 0, 2 * fl + sink, 0, 0, 2, 0.6, 0.6, 0, shadeHex(wall, 0.9), flat);
          block(true, -1, (r2 - 0.5) * 2, tw * 0.45, tw * 0.5, h, 3, 0, 0, 1, 0, 0, 0, shadeHex(wall, 0.78), flat);
        }
      }
    } else if (zone === ZONE.COM) {
      const wall = tintWall(pick(COM_WALL[era], r1));
      const pitched = pick(ROOF_PITCH, r2), flat = pick(ROOF_FLAT, r2);
      const fl = 3.4;
      if (level === 1) {
        const st = 1 + (r3 > 0.45 ? 1 : 0), w = 10 + r1 * 3.5, d = 9 + r2 * 1.5, h = st * fl + 0.6 + sink;
        const rise = flatLand || modern ? 0 : 2.2;
        block(false, -0.6, 0, d, w, 0, h, rise, 0, st, 0.45, 0.55, 1, wall, rise ? pitched : flat);
        block(true, 4.6 - 0.6 + 0.4, 0, 1.4, w * 0.9, 2.9 + sink, 0.25, 0, 0, 1, 0, 0, 0, pick([0x9c3d2f, 0x2f6b4a, 0x35557f, 0xc2a23a], r4), 0x444444);
      } else if (level === 2) {
        const st = 3, h = st * fl + 0.6 + sink, old = era <= 1 && !flatLand;
        block(false, -0.4, 0, 10.5, 15.8, 0, h, old ? 2.2 : 0, old ? 0.2 : 0, st, 0.48, 0.58, 1, wall, old ? pitched : flat);
        if (!old) block(true, -2, 3, 3, 4, h, 1.8, 0, 0, 1, 0, 0, 0, shadeHex(wall, 0.8), flat);
      } else if (level === 3) {
        const st = Math.min(cap, modern ? 5 + ((r3 * 3) | 0) : 4 + ((r3 * 2) | 0)), h = st * fl + 0.6 + sink, old = era <= 1 && !flatLand;
        block(false, -0.4, 0, 11.5, 15.8, 0, h, old ? 2.6 : 0, old ? 0.34 : 0, st, modern ? 0.66 : 0.46, 0.6, 1, wall, old ? shadeHex(pitched, 0.85) : flat);
        if (old) block(true, 4.2, (r1 > 0.5 ? 1 : -1) * 5.4, 4.2, 4.6, 0, h + 2.4, 2.4, 0.5, st, 0.46, 0.6, 1, shadeHex(wall, 1.05), shadeHex(pitched, 0.85));
        else block(true, -1.5, 0, 4, 6, h, 2.2, 0, 0, 1, 0, 0, 0, shadeHex(wall, 0.8), flat);
      } else if (level === 4) {
        const st = Math.min(cap, modern ? 9 + ((r3 * 6) | 0) : 6 + ((r3 * 2) | 0)), h = st * fl + 0.6 + sink, old = era <= 1 && !flatLand;
        if (old) {
          block(false, -0.4, 0, 12, 15.8, 0, h, 3, 0.38, st, 0.48, 0.62, 1, wall, shadeHex(pitched, 0.8));
          block(true, 0, 0, 4, 4, h, 6, 3, 0.5, 2, 0.4, 0.5, 0, shadeHex(wall, 1.06), 0x4f6f66);
        } else {
          block(false, -0.6, 0, 12, 14.5, 0, h, 0, 0, st, era >= 3 ? 0.86 : 0.66, era >= 3 ? 0.74 : 0.6, 1, wall, flat);
          block(true, -0.6, 0, 5, 6, h, 2.6, 0, 0, 1, 0, 0, 0, shadeHex(wall, 0.75), flat);
        }
      } else {
        if (era <= 1) {
          const st = Math.min(cap, 7 + ((r3 * 2) | 0)), h = st * fl + 0.6 + sink;
          block(false, -0.4, 0, 12.6, 15.8, 0, h, 3.2, 0.38, st, 0.5, 0.62, 1, wall, shadeHex(pitched, 0.78));
          block(true, 3.6, (r1 > 0.5 ? 1 : -1) * 5.2, 5, 5, 0, h + 7, 4.5, 0.5, st + 2, 0.44, 0.6, 1, shadeHex(wall, 1.06), 0x4f6f66);
        } else {
          const st = Math.min(cap, 16 + ((r3 * (era === 2 ? 5 : era === 3 ? 8 : 14)) | 0)), h = st * fl + sink;
          const tw = 12 + r1 * 1.6, glass = era >= 3;
          block(false, -1, (r2 - 0.5) * 1.6, tw, tw, 0, h, 0, 0, st, glass ? 0.92 : 0.66, glass ? 0.8 : 0.62, 0, wall, flat);
          block(true, -0.4, 0, 14, 15.6, 0, 2 * fl + 0.8 + sink, 0, 0, 2, 0.8, 0.66, 1, shadeHex(wall, 0.88), flat);
          if (era >= 4 && r4 > 0.4) block(true, -1, (r2 - 0.5) * 1.6, tw * 0.62, tw * 0.62, h, 4 * fl, 0, 0, 4, 0.92, 0.8, 0, wall, flat);
          else block(true, -1, (r2 - 0.5) * 1.6, tw * 0.4, tw * 0.45, h, 3.2, 0, 0, 1, 0, 0, 0, shadeHex(wall, 0.72), flat);
        }
      }
    } else {
      const wall = tintWall(pick(IND_WALL[era], r1));
      const roof = pick(ROOF_SHEET, r2), stack = era <= 1 ? 0x7a4a3c : 0xb9b7b0;
      const side = r4 > 0.5 ? 1 : -1;
      if (level === 1) {
        block(false, -1, 0, 9 + r2 * 2, 11 + r1 * 2, 0, 4.4 + sink, flatLand ? 0 : 1.8, 0, 1, 0.5, 0.36, 0, wall, roof);
      } else if (level === 2) {
        const h = 6 + sink;
        block(false, -1, 0, 11, 13.5, 0, h, modern ? 0.9 : 2, 0, 1, 0.6, 0.3, 0, wall, roof);
        if (era <= 2) block(true, -4.5, side * 5, 1.3, 1.3, 0, h + 7, 0, 0, 1, 0, 0, 0, stack, 0x2e2e30);
        else block(true, 3.5, side * 4.5, 3, 3.4, 0, 3.2 + sink, 0, 0, 1, 0.5, 0.4, 0, shadeHex(wall, 1.08), roof);
      } else if (level === 3) {
        const h = 7.5 + sink;
        block(false, -0.8, 0, 12, 14.8, 0, h, modern ? 0 : 2.2, 0, 2, 0.7, 0.34, 0, wall, roof);
        if (era <= 2) block(true, -4.8, side * 5.6, 1.5, 1.5, 0, h + 10, 0, 0, 1, 0, 0, 0, stack, 0x2e2e30);
        else block(true, -1, side * 3, 5, 3, h, 1.6, 0, 0, 1, 0, 0, 0, 0x8f979c, 0x70777c);
      } else if (level === 4) {
        const h = 9 + sink;
        block(false, -0.6, -1.2 * side, 12.6, 12.6, 0, h, modern ? 0 : 2, 0, 2, 0.74, 0.36, 0, wall, roof);
        block(true, -1, side * 6.3, 5, 2.8, 0, h + 4, 1.2, 0.5, 1, 0, 0, 0, 0xb5b3aa, 0x8c8a84);
        if (era <= 2) block(true, 4, side * 6.2, 1.5, 1.5, 0, h + 11, 0, 0, 1, 0, 0, 0, stack, 0x2e2e30);
      } else {
        const h = 11 + sink;
        block(false, -0.5, 0, 13, 15.6, 0, h, modern ? 0 : 2.4, 0, 3, 0.78, 0.36, 0, wall, roof);
        if (era <= 2) {
          block(true, -4.6, side * 5.8, 1.9, 1.9, 0, h + 14, 0, 0, 1, 0, 0, 0, stack, 0x2e2e30);
          block(true, 4.2, -side * 5, 1.5, 1.5, 0, h + 8, 0, 0, 1, 0, 0, 0, stack, 0x2e2e30);
        } else {
          block(true, -2, side * 3.5, 6, 4, h, 2, 0, 0, 1, 0, 0, 0, 0x8f979c, 0x70777c);
          block(true, 3, -side * 4, 3, 3, h, 3.4, 0, 0, 1, 0, 0, 0, 0xa6adb1, 0x7c8388);
        }
      }
    }
    ctx.pickH[ty * N + tx] = topY - lo;
    return topY;
  }

  function build(ci) {
    const cx = ci % cps, cy = (ci / cps) | 0;
    const x0 = cx * CHUNK, y0 = cy * CHUNK, x1 = Math.min(N, x0 + CHUNK), y1 = Math.min(N, y0 + CHUNK);
    const occ = world.occ, occId = world.occId, level = state.buildings.level;
    nMain = 0; nDet = 0;
    let lo = Infinity, hi = -Infinity;
    for (let ty = y0; ty < y1; ty++) {
      for (let tx = x0, ti = ty * N + x0; tx < x1; tx++, ti++) {
        if (occ[ti] !== OCC.BUILDING) continue;
        const i = occId[ti];
        if (i < 0 || i >= state.buildings.count || level[i] === 0) continue;
        const top = addBuilding(i);
        if (top > hi) hi = top;
        if (baseY < lo) lo = baseY;
      }
    }
    const n = nMain + nDet;
    if (n === 0) return null;

    const geo = new THREE.InstancedBufferGeometry();
    geo.setIndex(new THREE.BufferAttribute(UNIT.idx, 1));
    geo.setAttribute('position', new THREE.BufferAttribute(UNIT.pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(UNIT.nrm, 3, true));
    geo.setAttribute('aBk', new THREE.BufferAttribute(UNIT.bk, 4));
    const join = (a, b, k) => { const out = new Float32Array(n * k); out.set(a.subarray(0, nMain * k), 0); out.set(b.subarray(0, nDet * k), nMain * k); return out; };
    geo.setAttribute('iA', new THREE.InstancedBufferAttribute(join(sA, dA, 4), 4));
    geo.setAttribute('iB', new THREE.InstancedBufferAttribute(join(sB, dB, 4), 4));
    geo.setAttribute('iRoofCol', new THREE.InstancedBufferAttribute(join(sR, dR, 3), 3));
    const mesh = new THREE.InstancedMesh(geo, ctx.mats.block, n);
    mesh.instanceMatrix.array.set(sM.subarray(0, nMain * 16), 0);
    mesh.instanceMatrix.array.set(dM.subarray(0, nDet * 16), nMain * 16);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(join(sC, dC, 3), 3);
    mesh.matrixAutoUpdate = false;
    const half = CHUNK * TILE / 2, hy = (hi - lo) / 2;
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3((x0 + CHUNK / 2) * TILE, (lo + hi) / 2, (y0 + CHUNK / 2) * TILE), Math.sqrt(2 * half * half + hy * hy) + 8);
    mesh.userData.main = nMain;
    mesh.userData.total = n;
    return mesh;
  }

  return {
    build,
    dispose(mesh) { mesh.geometry.dispose(); mesh.dispose(); },
    /** Per frame: hide far chunks, drop the detail blocks beyond the detail distance. */
    lod(mesh, ci, dist, visible, s) {
      const show = visible && dist < s.buildingDistance + CHUNK * TILE * 0.7;
      mesh.visible = show;
      if (!show) return;
      mesh.count = dist < s.detailDistance ? mesh.userData.total : mesh.userData.main;
      const shadow = s.shadows && dist < s.shadowDistance * 2;
      if (mesh.castShadow !== shadow) mesh.castShadow = shadow;
    },
  };
}
