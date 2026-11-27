// Industry models: one recognisable composition per INDUSTRY_TYPES key, with more plant as the level rises.
// Local frame as for stations: +x along `rot`, +z to its right, origin at the footprint corner, metres,
// y = 0 at the industry's base height. Lots are not levelled, so walls reach below the base and yards
// are draped over the terrain.

import { TILE, INDUSTRY_TYPES, CARGO, eraOf } from '../../sim/core/index.js';
import { siteFrame } from './stations.js';

const T = TILE;
const K = {
  brick: 0x8f5744, brickDark: 0x74463a, metal: 0x9aa3a8, metalDark: 0x6f787e, concrete: 0xbdb9ae, white: 0xe6e3da,
  timber: 0x8a6642, timberDark: 0x5d432c, barn: 0x9c3b2e, slate: 0x4d5057, sheet: 0x6c7478, tile: 0x8b3f2f, rust: 0x8a4b33,
  dirt: 0x7d6a52, mud: 0x5f5246, gravel: 0x9b958a, sandY: 0xd6c08a, coalY: 0x3b3938, oreY: 0x8a5a45, pave: 0x77746d,
  grass: 0x7d9a52, crop: 0xcfae4e, cropB: 0xb99a3e, leaf: 0x4f7d3a, leafDark: 0x35602f, fruit: 0xd9762f, steel: 0x55606b,
  pipe: 0xb9bcc0, flame: 0xff8a2a, glass: 0x86a3b5,
};

/**
 * @param {import('./geom.js').Geo} g
 * @param {ReturnType<import('./siteparts.js').createParts>} P
 * @param {object} state
 */
export function createIndustryModels(g, P, state) {
  const F = {};
  const cargoCol = (key) => { for (let i = 0; i < CARGO.length; i++) if (CARGO[i].key === key) return CARGO[i].color; return 0x888888; };

  function pumpjack(x, z, turn) {
    g.push(); g.translate(x, P.groundY(x, z), z).rotY(turn);
    g.c(0x3f4347);
    g.beam(-1.2, 0, -0.9, 0, 4.2, 0, 0.3, 0.3); g.beam(-1.2, 0, 0.9, 0, 4.2, 0, 0.3, 0.3); g.beam(1.2, 0, 0, 0, 4.2, 0, 0.3, 0.3);
    g.c(0xb5482f);
    g.beam(-3.8, 3.3, 0, 3.6, 5.1, 0, 0.5, 0.6);
    g.box(3.3, 3.6, -0.35, 4.3, 5.6, 0.35, 0x3f);
    g.c(0x2c2e31);
    g.box(-4.6, 0, -0.8, -3, 1.6, 0.8); g.beam(-3.8, 1.6, 0, -3.8, 3.3, 0, 0.2, 0.2);
    g.beam(4, 0, 0, 4, 3.6, 0, 0.12, 0.12);
    g.pop();
  }

  function windmill(x, z) {
    g.c(K.white); g.lathe(x, z, [4.2, -2.5, 3.6, 4, 2.6, 11], 8, false);
    g.c(K.slate); g.cone(x, z, 11, 14, 3, 8);
    g.c(K.timberDark);
    for (let k = 0; k < 4; k++) {
      const a = k * Math.PI / 2 + 0.5, cx = Math.cos(a), sy = Math.sin(a);
      g.q2(x + 3.2, 11.5, z, x + 3.2, 11.5 + sy * 9 - cx * 1.1, z + cx * 9 + sy * 1.1, x + 3.2, 11.5 + sy * 9 + cx * 1.1, z + cx * 9 - sy * 1.1, x + 3.2, 11.5, z);
    }
  }

  function column(x, z, h, r, color = K.pipe) {
    g.c(color); g.cyl(x, z, -2.5, h, r, r, 8, true);
    g.detail(true);
    g.c(K.metalDark);
    for (let y = h * 0.3; y < h; y += h * 0.3) g.cyl(x, z, y, y + 0.25, r + 0.7, r + 0.7, 8, true);
    g.detail(false);
  }

  function cattle(x0, z0, x1, z1, n) {
    g.detail(true);
    for (let i = 0; i < n; i++) {
      const x = x0 + ((i * 37) % 17) / 17 * (x1 - x0), z = z0 + ((i * 53) % 13) / 13 * (z1 - z0);
      const y = P.groundY(x, z);
      g.c(i % 3 === 0 ? 0xe6e1d6 : i % 3 === 1 ? 0x6a4a36 : 0x2f2a27);
      g.box(x - 1, y + 0.6, z - 0.4, x + 1, y + 1.5, z + 0.4, 0x3f);
      g.box(x + 0.9, y + 1.1, z - 0.3, x + 1.5, y + 1.7, z + 0.3, 0x3f);
    }
    g.detail(false);
  }

  const MODELS = {
    lumber_camp(W, H, L) {
      P.drape(0, 0, W, H, K.dirt);
      P.hall(5, 5, 16, 13, 3.6, { wall: K.timber, roof: K.timberDark, rise: 2.4, bay: 3.5 });
      P.canopy(22, 6, 38, 14, 4.4, 0.25, K.timberDark, K.timberDark, 8);
      g.c(K.metalDark); g.box(27, 0, 9, 33, 1.2, 11);
      for (let i = 0; i < 1 + L; i++) { g.push(); g.translate(0, P.groundY(8 + (i % 2) * 18, 22 + ((i / 2) | 0) * 11), 0); P.logs(8 + (i % 2) * 18, 22 + ((i / 2) | 0) * 11, 11, 4); g.pop(); }
      P.rows(4, 44, W - 4, 45, 7, 3, 2.2, 9, K.leafDark, true);
      P.rows(44, 6, 45, 40, 3, 8, 2.2, 8, K.leafDark, true);
      return 9;
    },
    coal_mine(W, H, L, old) {
      P.drape(0, 0, W, H, K.mud);
      P.headframe(14, 14, 15 + L * 1.5, old ? K.timberDark : K.steel);
      P.hall(3, 22, 15, 32, 5.5, { wall: old ? K.brickDark : K.metalDark, roof: K.slate, rise: 2.4, bay: 4 });
      P.conveyor(16, 6, 14, 34, 9, 16, K.metalDark);
      g.c(K.metalDark); g.box(31, 5.5, 12, 39, 10.5, 20, 0x3f);
      g.c(K.steel); for (let s = 0; s < 4; s++) g.beam(32 + (s & 1) * 6, -2.5, 13 + (s >> 1) * 6, 32 + (s & 1) * 6, 5.5, 13 + (s >> 1) * 6, 0.5, 0.5);
      for (let i = 0; i < L; i++) P.heap(26 + (i % 2) * 11, 31 + ((i / 2) | 0) * 9, 5, 4 + (i & 1), K.coalY);
      if (old || L >= 3) P.chimney(6, 36, 14, 1, K.brick);
      return 20;
    },
    iron_mine(W, H, L, old) {
      P.drape(0, 0, W, H, K.oreY);
      P.headframe(33, 13, 14 + L * 1.5, old ? K.timberDark : K.rust);
      P.hall(4, 5, 18, 16, 6.5, { wall: old ? K.brick : K.metal, roof: K.rust, roofType: 'shed', rise: 3, bay: 0 });
      P.conveyor(30, 5, 15, 18, 8.5, 12, K.rust);
      P.hall(26, 26, 40, 36, 4.6, { wall: old ? K.timber : K.metalDark, roof: K.sheet, rise: 2, bay: 3.5 });
      for (let i = 0; i < L; i++) P.heap(8 + (i % 2) * 10, 27 + ((i / 2) | 0) * 9, 4.6, 3.6 + (i & 1), 0x9c4a32);
      return 19;
    },
    oil_well(W, H, L, old) {
      P.drape(0, 0, W, H, K.dirt);
      P.tower(12, 12, 3.2, 0.7, 19, old ? K.timberDark : K.steel, 0.3);
      for (let i = 0; i < 1 + L; i++) pumpjack(26 + (i % 2) * 13, 9 + ((i / 2) | 0) * 13, i * 1.3);
      P.tank(11, 35, 5.2, 6, old ? K.timber : 0xd4d2c8, old ? K.slate : undefined);
      if (L >= 2) P.tank(24, 37, 4.4, 5.4, 0xc9c7bd);
      P.hall(34, 32, 43, 40, 3.4, { wall: old ? K.timber : K.metal, roof: K.sheet, rise: 1.6, bay: 3 });
      g.detail(true); g.c(K.pipe); g.beam(12, 0.6, 14, 11, 0.6, 30, 0.4, 0.4); g.detail(false);
      return 20;
    },
    farm(W, H, L, old) {
      P.field(0, 0, W, H * 0.55, K.crop, K.cropB, 4);
      P.drape(0, H * 0.55, W, H, K.grass);
      P.drape(6, H * 0.6, 44, H - 5, K.dirt, 0.16);
      P.hall(8, 40, 19, 49, 5.2, { wall: old ? K.white : 0xe0d8c4, roof: K.tile, rise: 2.8, bay: 3.2, floor: 2.7 });
      P.hall(26, 39, 42, 51, 6, { wall: K.barn, roof: K.slate, rise: 3.8, bay: 0 });
      P.door(false, 39, 31.5, 36.5, 0, 4.4, -1, 0x3a2620);
      for (let i = 0; i < L; i++) P.silo(47 + (i % 2) * 6.4, 43 + ((i / 2) | 0) * 6.4, 2.6, old ? 8 : 12, old ? 0xa99a80 : 0xc4c7c9);
      g.detail(true); P.fenceRect(5, H * 0.58, W - 4, H - 3, 1.1, K.timberDark); g.detail(false);
      return 14;
    },
    ranch(W, H, L, old) {
      P.drape(0, 0, W, H, K.grass);
      P.drape(4, 34, 40, H - 4, K.dirt, 0.16);
      P.hall(6, 40, 17, 49, 4.8, { wall: K.timber, roof: K.tile, rise: 2.4, bay: 3.2, floor: 2.7 });
      P.hall(23, 38, 39, 52, 6.4, { wall: old ? K.barn : 0xb8b4a6, roof: K.sheet, rise: 3.4, bay: 0 });
      P.door(false, 38, 28.5, 33.5, 0, 4.4, -1, 0x3a2620);
      P.fenceRect(4, 4, W - 4, 30, 1.3, K.timberDark);
      P.fence(W / 2, 4, W / 2, 30, 1.3, K.timberDark);
      if (L >= 2) P.fenceRect(44, 36, W - 4, H - 6, 1.3, K.timberDark);
      cattle(7, 7, W - 7, 27, 6 + L * 4);
      if (L >= 3) P.silo(20, 55, 2.2, 8, 0xc4c7c9);
      P.waterTower(46, 33, 6, 1.6, K.timber);
      return 11;
    },
    quarry(W, H, L, old) {
      P.drape(0, 0, W, H, K.gravel);
      // Worked rock face in three benches along the back.
      g.c(0x8e8b84); g.box(0, -2.5, 0, 14, 9, H * 0.7);
      g.c(0x9a978f); g.box(14, -2.5, 0, 22, 5.5, H * 0.6);
      g.c(0xa6a39b); g.box(22, -2.5, 0, 29, 2.6, H * 0.45);
      P.hall(32, 6, 42, 15, 7.5, { wall: old ? K.timber : K.metalDark, roof: K.sheet, roofType: 'shed', rise: 2.4, bay: 0 });
      P.conveyor(26, 3, 22, 34, 8, 11, K.metalDark);
      P.conveyor(40, 8, 15, 40, 3.2, 30, K.metalDark);
      for (let i = 0; i < L; i++) P.heap(40 - (i % 2) * 11, 33 + ((i / 2) | 0) * 8, 4.6, 3.8, 0x9a9a94);
      P.crane(18, H - 8, 6, 8, -1.2, old ? K.timberDark : 0xc79a2a);
      return 12;
    },
    fruit_plantation(W, H, L, old) {
      P.drape(0, 0, W, H, 0x6f9448);
      P.rows(5, 5, W - 5, H * 0.62, 6.5, 6.5, 2.3, 4.4, K.leaf, true);
      g.detail(true);
      for (let z = 5; z <= H * 0.62; z += 6.5) for (let x = 5; x <= W - 5; x += 13) { g.c(K.fruit); g.box(x + 0.9, P.groundY(x, z) + 2.6, z - 0.4, x + 1.7, P.groundY(x, z) + 3.4, z + 0.4, 0x3f); }
      g.detail(false);
      P.drape(4, H - 20, W - 4, H - 3, K.dirt, 0.16);
      P.hall(8, H - 17, 28, H - 6, 5, { wall: old ? K.white : K.concrete, roof: K.tile, rise: 2.4, bay: 4, over: 1 });
      P.canopy(30, H - 16, 44, H - 7, 4, 0.2, K.sheet, K.timberDark, 7);
      g.push(); g.translate(0, P.groundY(34, H - 12), 0); P.stack(32, H - 14, 2 + (L > 2), 2, 1 + (L > 1), 1.6, 0xb98a4c, 0xd9a25e); g.pop();
      if (L >= 2) P.hall(48, H - 16, 58, H - 7, 4, { wall: K.timber, roof: K.sheet, rise: 2, bay: 3 });
      return 9;
    },
    rubber_plantation(W, H, L) {
      P.drape(0, 0, W, H, 0x4f7a3c);
      P.rows(4, 4, W - 4, H * 0.64, 5.2, 5.2, 1.7, 10, K.leafDark, true);
      P.drape(4, H - 19, W - 4, H - 3, K.dirt, 0.16);
      P.hall(7, H - 17, 25, H - 7, 4.6, { wall: K.timber, roof: K.sheet, rise: 2.6, bay: 0, over: 1.2 });
      P.canopy(28, H - 16, 42, H - 8, 3.6, 0.2, K.sheet, K.timberDark, 7);
      g.detail(true); g.c(0xe9e6dc);
      for (let i = 0; i < 6; i++) g.box(29.5 + (i % 3) * 4, P.groundY(30, H - 12) + 1.6, H - 14.5 + ((i / 3) | 0) * 3.4, 32.5 + (i % 3) * 4, P.groundY(30, H - 12) + 1.75, H - 12 + ((i / 3) | 0) * 3.4, 0x3f);
      g.detail(false);
      for (let i = 0; i < L; i++) P.tank(48 + (i % 2) * 6.5, H - 14 + ((i / 2) | 0) * 6.5, 2.4, 3.6, 0xc9c7bd);
      return 11;
    },
    sand_pit(W, H, L, old) {
      P.drape(0, 0, W, H, K.sandY);
      P.drape(4, 4, 26, 26, 0xc4ad78, 0.16);
      for (let i = 0; i < 1 + L; i++) P.heap(11 + (i % 2) * 12, 34 + ((i / 2) | 0) * 7 - (i > 1 ? 24 : 0), 5.4, 4.2 + (i & 1), 0xdcc58a);
      g.c(old ? K.timberDark : K.metalDark); g.box(31, 6, 18, 39, 11, 26, 0x3f);
      g.c(K.steel); for (let s = 0; s < 4; s++) g.beam(32 + (s & 1) * 6, -2.5, 19 + (s >> 1) * 6, 32 + (s & 1) * 6, 6, 19 + (s >> 1) * 6, 0.5, 0.5);
      P.conveyor(14, 1.5, 14, 32, 10.5, 21, K.metalDark);
      P.hall(32, 34, 42, 42, 3.4, { wall: old ? K.timber : K.white, roof: K.sheet, rise: 1.6, bay: 3 });
      g.c(0xc79a2a); g.box(8, P.groundY(10, 12), 10, 14, P.groundY(10, 12) + 2.6, 13); g.beam(13, P.groundY(10, 12) + 2, 11.5, 19, P.groundY(10, 12) + 4.4, 11.5, 0.5, 0.5);
      return 11;
    },
    sawmill(W, H, L, old) {
      P.drape(0, 0, W, H, K.dirt);
      P.hall(5, 6, 31, 19, 6.4, { wall: old ? K.timber : K.metal, roof: old ? K.timberDark : K.sheet, rise: 3, bay: 5, floor: 6, over: 0.8 });
      P.door(true, 31, 9.5, 15.5, 0, 4.6, 1);
      P.conveyor(31, 3, 12.5, 42, 1.2, 12.5, K.metalDark);
      if (old || L >= 2) P.chimney(8, 23, 13 + L, 1, K.brick);
      g.push(); g.translate(0, P.groundY(38, 12), 0); P.logs(34, 16, 10, 3 + (L > 2)); g.pop();
      for (let i = 0; i < 1 + L; i++) { g.push(); g.translate(0, P.groundY(10 + i * 9, 34), 0); P.stack(7 + i * 9, 30, 1, 3, 2 + (i & 1), 2.1, 0xc9a06a, 0xd4b07c); g.pop(); }
      if (L >= 3) P.hall(8, 38, 26, 45, 4, { wall: K.timber, roof: K.sheet, roofType: 'shed', rise: 1.6, bay: 0 });
      return 15;
    },
    steel_mill(W, H, L, old) {
      P.drape(0, 0, W, H, K.mud);
      const wall = old ? K.brickDark : 0x5c6369;
      P.hall(4, 5, 40, 21, 11, { wall, roof: K.rust, rise: 3.4, bay: 6, floor: 10 });
      P.hall(4, 24, 28, 38, 8.5, { wall, roof: K.slate, roofType: 'saw', teeth: 4, rise: 2.6, bay: 0 });
      // Blast furnace with its downcomer.
      g.c(0x4a3f3a); g.lathe(50, 13, [4.4, -2.5, 4.8, 6, 3.4, 15, 2.2, 21], 10, true);
      g.c(K.rust); g.beam(50, 21, 13, 41, 12, 13, 1.1, 1.1);
      P.tower(50, 13, 5.2, 3.6, 23, K.steel, 0.35);
      for (let i = 0; i < 1 + L; i++) P.chimney(7 + i * 9, 42, 26 + (i & 1) * 4, 1.5, old ? K.brick : 0x8f9498);
      P.conveyor(58, 1.5, 34, 50, 16, 16, K.metalDark);
      P.heap(56, 40, 5, 4.4, 0x9c4a32); P.heap(46, 46, 4.6, 4, K.coalY);
      if (L >= 3 || !old) P.cooling(54, 56, 5.5, 14);
      if (L >= 2) P.hall(8, 50, 32, 60, 7, { wall, roof: K.rust, rise: 2.4, bay: 0 });
      return 30;
    },
    refinery(W, H, L, old) {
      P.drape(0, 0, W, H, K.gravel);
      const tc = old ? 0xb9b2a0 : 0xdad9d2;
      for (let i = 0; i < 3 + L; i++) P.tank(10 + (i % 3) * 14, 46 + ((i / 3) | 0) * -14, 5.6, 6.4 + (i % 2), tc);
      column(48, 10, 22 + L * 2, 1.6); column(54, 13, 17, 1.2); if (L >= 2) column(44, 16, 15, 1.1);
      P.tower(49, 11, 3.4, 2.4, 14, K.steel, 0.3);
      // Flare stack.
      g.c(K.metalDark); g.beam(58, -2.5, 52, 58, 28, 52, 0.5, 0.5);
      g.c(K.flame); g.cone(58, 52, 28, 31, 0.9, 6);
      P.drum(48, 30, 9, 1.6, true); P.drum(48, 36, 9, 1.6, true);
      P.hall(6, 5, 20, 14, 4.4, { wall: old ? K.brick : K.concrete, roof: K.sheet, roofType: 'flat', bay: 3.2 });
      g.detail(true); g.c(K.pipe);
      g.beam(20, 2.2, 24, 46, 2.2, 24, 0.5, 0.5); g.beam(46, 2.2, 24, 46, 2.2, 12, 0.5, 0.5); g.beam(24, 2.2, 24, 24, 2.2, 40, 0.5, 0.5);
      g.detail(false);
      return 30;
    },
    chemical_plant(W, H, L) {
      P.drape(0, 0, W, H, K.pave);
      P.hall(5, 5, 27, 17, 8, { wall: 0xcfd3d2, roof: K.sheet, roofType: 'flat', bay: -1, floor: 4 });
      column(36, 9, 19, 1.3, 0xd9dcdc); column(41, 12, 14, 1.1, 0xd9dcdc);
      // Sphere tanks on legs.
      for (let i = 0; i < 1 + (L > 1) + (L > 3); i++) {
        const x = 52, z = 10 + i * 11;
        g.c(0xe6e6e0); g.ball(x, 5.6, z, 4.2, 4.2, 10, 5);
        g.c(K.steel); for (let k = 0; k < 4; k++) g.beam(x + Math.cos(k * 1.57 + 0.78) * 3, -2.5, z + Math.sin(k * 1.57 + 0.78) * 3, x + Math.cos(k * 1.57 + 0.78) * 3, 4.6, z + Math.sin(k * 1.57 + 0.78) * 3, 0.35, 0.35);
      }
      for (let i = 0; i < 2 + L; i++) P.drum(10 + (i % 3) * 9, 28 + ((i / 3) | 0) * 7, 7, 1.5, true, i & 1 ? 0xd8d8d2 : 0x8fb3a5);
      P.chimney(31, 20, 21, 1.1, 0xd0d0cc);
      if (L >= 2) P.cooling(40, 38, 4.6, 11);
      g.detail(true); g.c(K.pipe); g.beam(27, 3, 11, 36, 3, 11, 0.5, 0.5); g.beam(36, 3, 11, 36, 3, 28, 0.5, 0.5); g.beam(10, 3, 22, 50, 3, 22, 0.5, 0.5); g.detail(false);
      return 22;
    },
    flour_mill(W, H, L, old) {
      P.drape(0, 0, W, H, K.dirt);
      if (old) {
        windmill(14, 14);
        P.hall(24, 8, 40, 19, 6, { wall: K.white, roof: K.tile, rise: 3, bay: 3.4 });
        if (L >= 2) P.hall(8, 30, 24, 40, 5, { wall: K.timber, roof: K.slate, rise: 2.6, bay: 0 });
      } else {
        P.hall(6, 6, 20, 18, 16, { wall: K.concrete, roof: K.sheet, roofType: 'flat', bay: 3.4, floor: 3.2 });
        for (let i = 0; i < 2 + L; i++) P.silo(25 + (i % 3) * 6.4, 9 + ((i / 3) | 0) * 6.4, 3, 15, 0xd4d1c6, 0x8b8f93);
        g.c(K.metalDark); g.box(22, 15.5, 6.5, 40, 17.5, 11.5, 0x3f);
        if (L >= 2) P.hall(8, 28, 26, 38, 5.5, { wall: K.metal, roof: K.sheet, rise: 2, bay: 0 });
      }
      g.push(); g.translate(0, P.groundY(34, 34), 0); P.stack(30, 30, 2, 2 + (L > 2), 2, 1.9, 0xefe6cf, 0xd9d0b8); g.pop();
      return old ? 21 : 19;
    },
    materials_plant(W, H, L, old) {
      P.drape(0, 0, W, H, K.gravel);
      P.hall(4, 5, 20, 17, 7, { wall: old ? K.brick : K.metalDark, roof: K.sheet, rise: 2.4, bay: 0 });
      // Rotary kiln: a long inclined drum.
      g.c(old ? K.rust : 0xb1a99a); g.tube(20, 5.2, 11, 40, 3, 11, 1.7, 1.7, 10, true, true);
      g.c(K.steel); for (let x = 24; x <= 38; x += 7) g.box(x - 0.5, -2.5, 9.6, x + 0.5, 3.4 + (38 - x) * 0.08, 12.4);
      P.chimney(42, 11, 22 + L, 1.2, old ? K.brick : 0xb9b7b0);
      for (let i = 0; i < 1 + L; i++) P.silo(8 + i * 6.6, 25, 2.8, 11, 0xbdb9ae);
      P.heap(12, 39, 5, 4, 0x9a9a94); if (L >= 2) P.heap(24, 40, 4.4, 3.6, 0xb9a88f);
      P.conveyor(14, 2, 36, 12, 9, 26, K.metalDark);
      g.push(); g.translate(0, P.groundY(38, 34), 0); P.stack(34, 30, 2, 3, 1 + (L > 2), 2, 0xb9a88f, 0xa39479); g.pop();
      return 25;
    },
    glassworks(W, H, L, old) {
      P.drape(0, 0, W, H, K.pave);
      const wall = old ? K.brick : K.concrete;
      P.hall(4, 5, 26, 20, 7, { wall, roof: K.slate, roofType: old ? 'gable' : 'saw', teeth: 3, rise: 2.6, bay: 4.4, floor: 6.5 });
      // Glass cone: the bottle-shaped furnace house.
      g.c(old ? K.brickDark : 0xa8a59c); g.lathe(36, 13, [6, -2.5, 6, 3, 4.2, 10, 2, 17, 1.8, 20], 10, false);
      g.c(0x1c1b1b); g.disc(36, 19.9, 13, 1.6, 10);
      if (L >= 2) { g.c(old ? K.brickDark : 0xa8a59c); g.lathe(38, 30, [4.6, -2.5, 4.6, 2.4, 3.2, 8, 1.6, 14], 10, false); }
      P.heap(10, 33, 4.6, 3.6, 0xdcc58a);
      g.push(); g.translate(0, P.groundY(22, 36), 0); P.stack(18, 32, 2, 2 + (L > 2), 2, 1.8, 0x9fd3e6, 0xb9a88f); g.pop();
      P.hall(6, 40, 18, 45.5, 3.2, { wall, roof: K.sheet, roofType: 'flat', bay: 3 });
      return 21;
    },
    tool_works(W, H, L, old) {
      P.drape(0, 0, W, H, K.pave);
      const wall = old ? K.brick : 0xa9aeb0;
      P.hall(4, 5, 34, 23, 6.5, { wall, roof: K.slate, roofType: 'saw', teeth: 5, rise: 2.4, bay: 5, floor: 6 });
      P.hall(4, 27, 16, 37, 7.2, { wall: old ? K.brickDark : K.concrete, roof: K.sheet, roofType: 'flat', bay: 3, floor: 3.4 });
      P.chimney(39, 9, 17 + L * 1.5, 1.1, old ? K.brick : 0xb9b7b0);
      if (L >= 2) P.hall(20, 28, 40, 38, 5.4, { wall, roof: K.sheet, rise: 2, bay: 0 });
      g.push(); g.translate(0, P.groundY(30, 42), 0); P.stack(24, 40, 3, 2, 1 + (L > 2), 1.7, 0x6d7b8d, 0x8a6a4a); g.pop();
      g.detail(true); P.fenceRect(1, 1, W - 1, H - 1, 1.8, 0x5c6166); g.detail(false);
      return 19;
    },
    furniture_factory(W, H, L, old) {
      P.drape(0, 0, W, H, K.dirt);
      const wall = old ? K.timber : 0xc7b08a;
      P.hall(5, 5, 29, 17, 6, { wall, roof: old ? K.timberDark : K.tile, rise: 3, bay: 4, floor: 3 });
      P.hall(5, 21, 21, 33, 5, { wall: old ? K.brick : K.white, roof: K.tile, rise: 2.6, bay: 3.2, floor: 2.6 });
      P.canopy(30, 6, 42, 16, 4.2, 0.2, K.sheet, K.timberDark, 6);
      g.push(); g.translate(0, P.groundY(34, 10), 0); P.stack(32, 8, 2, 2, 1, 2, 0xa9713f, 0xc9a06a); g.pop();
      P.chimney(25, 27, 11 + L, 0.8, K.brick);
      for (let i = 0; i < L; i++) { g.push(); g.translate(0, P.groundY(30 + i * 5, 34), 0); P.stack(27 + i * 5.4, 30, 1, 3, 2, 1.7, 0xc9a06a, 0xb98f5a); g.pop(); }
      if (L >= 3) P.hall(8, 37, 28, 45, 4.4, { wall, roof: K.sheet, roofType: 'shed', rise: 1.8, bay: 0 });
      return 13;
    },
    machine_factory(W, H, L, old) {
      P.drape(0, 0, W, H, K.pave);
      const wall = old ? K.brick : 0x9aa5ad;
      P.hall(4, 5, 44, 29, 9, { wall, roof: K.slate, roofType: 'saw', teeth: 5, rise: 3, bay: 6, floor: 8.5 });
      P.hall(48, 5, 60, 21, 10.8, { wall: old ? K.brickDark : K.concrete, roof: K.sheet, roofType: 'flat', bay: 3, floor: 3.4 });
      P.gantry(20, 36, 54, 10, 0xc79a2a);
      P.chimney(54, 28, 20 + L * 2, 1.3, old ? K.brick : 0xb9b7b0);
      g.push(); g.translate(0, P.groundY(34, 44), 0); P.stack(30, 40, 2 + (L > 1), 2, 1 + (L > 2), 2.6, 0x566573, 0x8a6a4a); g.pop();
      if (L >= 2) P.hall(4, 36, 14, 58, 7, { wall, roof: K.rust, rise: 2.4, alongX: false, bay: 0 });
      if (L >= 4) P.hall(40, 44, 60, 58, 7.5, { wall, roof: K.slate, roofType: 'saw', teeth: 3, rise: 2.4, bay: 0 });
      return 24;
    },
    food_plant(W, H, L, old) {
      P.drape(0, 0, W, H, K.pave);
      const wall = old ? K.white : 0xe2e4e2;
      P.hall(4, 5, 28, 19, 7, { wall, roof: old ? K.tile : K.sheet, roofType: old ? 'gable' : 'flat', rise: 2.6, bay: 4, floor: 3.4 });
      P.hall(4, 23, 20, 35, 5.5, { wall: old ? K.brick : 0xcfd6d8, roof: K.sheet, roofType: 'flat', bay: 0 });
      g.c(0x8f979c); g.box(7, 5.75, 26, 11, 7, 30, 0x3f); g.box(13, 5.75, 26, 17, 7, 30, 0x3f);
      P.fenceRect(26, 26, 44, 43, 1.4, K.timberDark);
      cattle(28, 28, 42, 41, 3 + L * 2);
      P.chimney(32, 8, 14 + L, 0.9, old ? K.brick : 0xc9c9c4);
      for (let i = 0; i < L - 1; i++) P.silo(37 + (i % 2) * 5.4, 15 + ((i / 2) | 0) * 5.4, 2.2, 8, 0xc4c7c9);
      return 15;
    },
    cannery(W, H, L, old) {
      P.drape(0, 0, W, H, K.pave);
      P.hall(4, 5, 30, 19, 6.4, { wall: old ? 0xd9c9a2 : 0xd4d9d6, roof: old ? K.tile : K.sheet, roofType: old ? 'gable' : 'saw', teeth: 4, rise: 2.4, bay: 4.4, floor: 6 });
      P.waterTower(38, 10, 9, 2.6, old ? K.timber : 0xb9bcc0);
      for (let i = 0; i < L; i++) P.tank(8 + i * 7, 27, 2.8, 5, 0xc9cbc8);
      P.canopy(6, 34, 26, 43, 4, 0.2, K.sheet, K.steel, 7);
      g.push(); g.translate(0, P.groundY(14, 38), 0); P.stack(8, 36, 3 + (L > 2), 2, 2, 1.6, 0xd65a5a, 0xe2703a); g.pop();
      P.chimney(34, 24, 12, 0.8, old ? K.brick : 0xc9c9c4);
      return 14;
    },
    bakery(W, H, L, old) {
      P.drape(0, 0, W, H, K.pave);
      P.hall(4, 4, 20, 16, 5.6, { wall: old ? 0xd9c2a0 : 0xe8dcc4, roof: K.tile, rise: 2.8, bay: 3.2, floor: 2.8 });
      P.door(true, 20, 7, 13, 0, 2.9, 1, 0x7a3a2a);
      P.hall(6, 18, 18, 27, 4.4, { wall: old ? K.brick : K.concrete, roof: K.sheet, roofType: 'shed', rise: 1.6, bay: 0 });
      P.chimney(9, 22, 10, 0.7, K.brick); if (L >= 2) P.chimney(15, 22, 10, 0.7, K.brick);
      if (L >= 3 || !old) P.silo(24.5, 22, 2, 7.5, 0xe1ddd0);
      g.detail(true); g.push(); g.translate(0, P.groundY(24, 9), 0); P.stack(23, 7, 1, 2, 1 + (L > 2), 1.4, 0xd9a25e, 0xefe6cf); g.pop(); g.detail(false);
      return 11;
    },
    goods_factory(W, H, L) {
      P.drape(0, 0, W, H, K.pave);
      P.hall(4, 5, 40, 27, 8.5, { wall: 0xdcdfe0, roof: K.sheet, roofType: 'flat', bay: 0 });
      g.c(0x7a6fd0); g.box(3.9, 6.4, 4.9, 40.1, 7.6, 27.1, 0x33);
      for (let x = 9; x < 38; x += 7) P.door(false, 27, x - 2, x + 2, 0, 4.2, 1, 0x3a3f44);
      P.hall(44, 5, 58, 17, 9, { wall: K.glass, roof: K.sheet, roofType: 'flat', bay: -1, floor: 3 });
      P.containers(46, 26, 2 + L, 1 + (L > 2));
      if (L >= 2) P.hall(4, 31, 24, 43, 6.5, { wall: 0xcfd3d2, roof: K.sheet, roofType: 'flat', bay: 0 });
      g.detail(true); g.c(0x8f979c); for (let x = 9; x < 38; x += 10) g.box(x, 8.75, 12, x + 3, 9.9, 15, 0x3f); g.detail(false);
      return 12;
    },
  };

  return {
    /** Draw an industry; returns its height above the base (for picking). */
    industry(ind) {
      const def = INDUSTRY_TYPES[ind.type];
      const fn = def && MODELS[def.key];
      if (!fn) return 0;
      siteFrame(ind.tx, ind.ty, ind.w, ind.h, ind.rot & 3, F);
      g.identity().translate(F.cx, ind.y, F.cz).rotY(-(ind.rot & 3) * Math.PI / 2);
      P.setDown(2.5);
      g.detail(false);
      const h = fn(F.U * T, F.V * T, Math.max(1, Math.min(4, ind.level | 0)), eraOf(ind.year || state.calendar.year) <= 1);
      P.setDown(0);
      return h;
    },
    cargoCol,
  };
}
