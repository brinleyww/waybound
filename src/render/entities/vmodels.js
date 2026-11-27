// Procedural vehicle models, one per BODY style and visual era. Every model faces +x, is centred on its
// length, and stands with y = 0 on the road surface, the rail top, the waterline or (aircraft) the ground
// under the gear. Paint channels (geom.js tint masks): LIV = the model's livery colour, LINE = the line
// colour stripe, plain colours stay as they are; vertices marked as cargo vanish while the unit is empty.

import { FZ0, FZ1, FX0, FX1, FY1, SIDES } from './geom.js';

const GLASS = 0x26333d, DARK = 0x1f2022, WHEEL = 0x19191b, METAL = 0x8d9297, WOOD = 0x7a5a3a, WHITE = 0xeeede8;
const HORSE = 0x6b4a33, BOGIE = 0x2a2a2c, CARGO_DIRT = 0x6f6150, CRATE = 0x9a7a50;

/**
 * @typedef {Object} VModelInfo
 * @property {number} L        modelled length (m); instances scale along x by model.lenM / L
 * @property {number} W        full width (m)
 * @property {number} H        height (m)
 * @property {boolean} uniform scale all axes with the length (ships and aircraft)
 * @property {number} smokeX   emitter position (model space); smokeY <= 0 means no visible exhaust
 * @property {number} smokeY
 * @property {number} smokeZ
 */

/**
 * Draw one body style into g (a reset Geo with tint masks).
 * @param {import('./geom.js').Geo} g @param {string} body @param {number} era 0..4
 * @returns {VModelInfo}
 */
export function buildVehicleModel(g, body, era) {
  const info = { L: 10, W: 2.5, H: 3, uniform: false, smokeX: 0, smokeY: 0, smokeZ: 0 };

  const LIV = (k = 1) => g.c(k === 1 ? 0xffffff : shade(k)).tint(0, 1).cargo(false);
  const LINE = () => g.c(0xffffff).tint(1, 0).cargo(false);
  const N = (hex, k = 1) => g.c(hex, k).tint(0, 0).cargo(false);
  const CG = (hex) => g.c(hex).tint(0, 0).cargo(true);

  function wheel(x, z, r, w) { N(WHEEL); g.tube(x, r, z - w / 2, x, r, z + w / 2, r, r, 8, true, true); }
  function axle(x, hw, r, w = 0.3) { wheel(x, hw - w / 2, r, w); wheel(x, -hw + w / 2, r, w); }
  /** Glass band on both long sides (and the front / back when asked). */
  function band(x0, x1, y0, y1, hw, front = false, back = false) {
    N(GLASS);
    g.box(x0, y0, -hw - 0.03, x1, y1, hw + 0.03, FZ0 | FZ1 | (front ? FX1 : 0) | (back ? FX0 : 0));
  }
  function stripe(x0, x1, y0, y1, hw) { LINE(); g.box(x0, y0, -hw - 0.04, x1, y1, hw + 0.04, FZ0 | FZ1); }
  function horse(xf, z) {
    N(HORSE);
    g.box(xf - 2.0, 0.95, z - 0.28, xf - 0.65, 1.55, z + 0.28);
    for (let i = 0; i < 4; i++) g.beam(xf - 1.85 + (i >> 1) * 1.05, 0, z + (i & 1 ? 0.18 : -0.18), xf - 1.85 + (i >> 1) * 1.05, 1.0, z + (i & 1 ? 0.18 : -0.18), 0.14, 0.14);
    g.beam(xf - 0.75, 1.4, z, xf - 0.25, 2.0, z, 0.3, 0.3);
    g.box(xf - 0.4, 1.75, z - 0.14, xf + 0.05, 2.05, z + 0.14);
  }
  function bogie(x, hw = 0.75) {
    N(BOGIE); g.box(x - 1.3, 0.2, -hw - 0.15, x + 1.3, 0.8, hw + 0.15);
    axle(x - 0.9, hw + 0.1, 0.45, 0.16); axle(x + 0.9, hw + 0.1, 0.45, 0.16);
  }
  function buffers(x, y, s) {
    N(DARK);
    g.box(Math.min(x, x + s * 0.5), y - 0.35, -1.3, Math.max(x, x + s * 0.5), y + 0.35, 1.3);
  }
  function pantograph(x, y) {
    N(0x30343a);
    g.box(x - 0.8, y, -0.6, x + 0.8, y + 0.25, 0.6);
    g.beam(x - 0.6, y + 0.25, 0, x + 0.2, y + 1.2, 0, 0.08, 0.08);
    g.beam(x + 0.2, y + 1.2, 0, x - 0.3, y + 1.85, 0, 0.08, 0.08);
    g.box(x - 0.5, y + 1.85, -0.85, x - 0.1, y + 1.95, 0.85);
  }
  /** Carriage-style rail body with windows and the line stripe. */
  function railCar(L, y0, y1, hw, winY0, winY1, endWin, cabFront) {
    LIV(); g.box(-L / 2, y0, -hw, L / 2, y1, hw);
    band(-L / 2 + 1, L / 2 - (cabFront ? 0.4 : 1), winY0, winY1, hw, cabFront, false);
    if (endWin && !cabFront) { N(GLASS); g.box(L / 2 - 0.02, winY0, -hw * 0.5, L / 2 + 0.03, winY1, hw * 0.5, FX1); }
    stripe(-L / 2, L / 2, winY0 - 0.32, winY0 - 0.14, hw);
    N(0x3b3d40); g.box(-L / 2 + 0.2, y1, -hw * 0.92, L / 2 - 0.2, y1 + 0.28, hw * 0.92);
  }

  // Vertices are written in model space; every builder sets info.L/W/H.
  switch (body) {
    // ---------------------------------------------------------------- road
    case 'horse_coach': {
      info.L = 7; info.W = 1.9; info.H = 2.8;
      horse(3.5, -0.38); horse(3.5, 0.38);
      N(DARK); g.beam(0.9, 0.9, 0, 1.6, 0.95, 0, 0.12, 0.12);
      LIV(); g.box(-3.3, 0.9, -0.85, 0.9, 2.55, 0.85);
      band(-2.9, 0.5, 1.7, 2.3, 0.85, true, true);
      stripe(-3.3, 0.9, 1.5, 1.62, 0.85);
      N(0x2a2826); g.box(-3.45, 2.55, -0.95, 1.05, 2.72, 0.95);
      N(0x4a3a2a); g.box(-2.6, 2.72, -0.6, -0.6, 3.0, 0.6);
      axle(-2.5, 0.95, 0.65, 0.12); axle(0.3, 0.95, 0.5, 0.12);
      break;
    }
    case 'horse_cart': {
      info.L = 7; info.W = 1.9; info.H = 2.4;
      horse(3.5, 0);
      N(DARK); g.beam(1.0, 0.95, -0.3, 1.6, 0.95, -0.3, 0.1, 0.1); g.beam(1.0, 0.95, 0.3, 1.6, 0.95, 0.3, 0.1, 0.1);
      N(WOOD); g.box(-3.3, 0.85, -0.9, 0.9, 1.0, 0.9);
      LIV(0.85); g.box(-3.3, 1.0, -0.92, 0.9, 1.45, -0.8); g.box(-3.3, 1.0, 0.8, 0.9, 1.45, 0.92);
      g.box(-3.3, 1.0, -0.8, -3.18, 1.45, 0.8); g.box(0.78, 1.0, -0.8, 0.9, 1.45, 0.8);
      CG(CARGO_DIRT); g.box(-3.1, 1.0, -0.75, 0.7, 1.55, 0.75); g.gable(-3.0, -0.7, 0.6, 0.7, 1.55, 0.35, true);
      axle(-1.3, 1.0, 0.7, 0.12);
      break;
    }
    case 'bus':
    case 'coachbus': {
      const coach = body === 'coachbus';
      const L = coach ? 12 : 10, hw = 1.25;
      info.L = L; info.W = 2.5;
      if (era === 0) {
        // Steam omnibus: tall, open platform at the back, chimney behind.
        info.H = 3.7;
        LIV(); g.box(-L / 2 + 1, 0.6, -hw, L / 2 - 0.4, 1.6, hw);
        band(-L / 2 + 1.2, L / 2 - 0.6, 1.6, 2.5, hw - 0.05, true);
        N(0x3a3a3a); for (let x = -L / 2 + 1.6; x < L / 2 - 0.6; x += 1.4) g.box(x - 0.08, 1.6, -hw, x + 0.08, 2.5, hw, FZ0 | FZ1);
        N(0x2a2826); g.box(-L / 2 + 0.9, 2.5, -hw - 0.1, L / 2 - 0.3, 2.66, hw + 0.1);
        stripe(-L / 2 + 1, L / 2 - 0.4, 1.35, 1.5, hw);
        N(0x2b2b2d); g.tube(-L / 2 + 0.6, 0.7, 0, -L / 2 + 0.6, 2.3, 0, 0.55, 0.55, 8, false, true);
        g.cyl(-L / 2 + 0.6, 0, 2.3, 3.7, 0.18, 0.24, 6, true);
        axle(-L / 2 + 2.0, hw, 0.6, 0.12); axle(L / 2 - 1.6, hw, 0.5, 0.12);
        info.smokeX = -L / 2 + 0.6; info.smokeY = 3.75;
        break;
      }
      const tall = coach ? 3.5 : era >= 3 ? 3.1 : 2.9, floor = era >= 3 && !coach ? 0.35 : 0.55;
      info.H = tall + 0.2;
      const bonnet = era === 1 ? 1.8 : 0;
      if (bonnet) { LIV(); g.box(L / 2 - bonnet, 0.5, -hw * 0.75, L / 2, 1.55, hw * 0.75); N(0x9aa0a6); g.box(L / 2 - 0.05, 0.6, -hw * 0.6, L / 2 + 0.05, 1.4, hw * 0.6, FX1); }
      const x1 = L / 2 - bonnet;
      LIV(); g.box(-L / 2, floor, -hw, x1, tall, hw);
      if (era === 2) { LIV(0.95); g.loft([x1 - 1.4, tall, tall + 0.25, hw, hw * 0.85, x1, tall - 0.4, tall - 0.4, hw, hw * 0.9], true, true, false); }
      const wy0 = coach ? 1.75 : era >= 3 ? 1.15 : 1.5;
      band(-L / 2 + 0.5, x1 - 0.25, wy0, tall - 0.35, hw, true, true);
      if (coach) { N(GLASS); g.box(x1 - 0.02, 0.9, -hw * 0.9, x1 + 0.03, tall - 0.3, hw * 0.9, FX1); }
      stripe(-L / 2, x1, wy0 - 0.4, wy0 - 0.15, hw);
      N(DARK); g.box(-L / 2 + 0.4, tall, -hw * 0.7, -L / 2 + 2.4, tall + (era >= 3 ? 0.35 : 0.15), hw * 0.7);
      const r = coach ? 0.55 : 0.5;
      axle(L / 2 - bonnet - 1.8 + (bonnet ? 1.1 : 0), hw, r); axle(-L / 2 + 2.4, hw, r);
      if (coach) axle(-L / 2 + 3.5, hw, r);
      info.smokeX = -L / 2 - 0.1; info.smokeY = era >= 4 ? 0 : 0.5; info.smokeZ = hw * 0.6;
      break;
    }
    case 'truck_box': case 'truck_bulk': case 'truck_tank': case 'truck_flat': case 'truck_reefer': {
      const L = era >= 3 ? 11 : 8.5, hw = 1.25;
      info.L = L; info.W = 2.5; info.H = 3.4;
      N(DARK); g.box(-L / 2, 0.5, -0.8, L / 2 - 0.3, 0.85, 0.8);
      let cab0;
      if (era >= 3) {
        cab0 = L / 2 - 2.2;
        LIV(); g.box(cab0, 0.7, -hw, L / 2, 3.0, hw);
        N(GLASS); g.box(L / 2 - 0.02, 1.9, -hw * 0.92, L / 2 + 0.03, 2.75, hw * 0.92, FX1); g.box(L / 2 - 1.2, 1.9, -hw - 0.03, L / 2 - 0.1, 2.7, hw + 0.03, FZ0 | FZ1);
        LINE(); g.box(cab0, 1.3, -hw - 0.04, L / 2, 1.5, hw + 0.04, FZ0 | FZ1 | FX1);
      } else {
        cab0 = L / 2 - 3.1;
        LIV(); g.box(cab0, 0.7, -hw * 0.95, cab0 + 1.6, era === 0 ? 2.4 : 2.6, hw * 0.95);
        LIV(0.9); g.box(cab0 + 1.6, 0.7, -hw * 0.7, L / 2, 1.7, hw * 0.7);
        if (era === 2) { LIV(0.9); g.loft([cab0 + 1.6, 1.7, 1.7, hw * 0.7, hw * 0.7, L / 2, 1.4, 1.4, hw * 0.6, hw * 0.55], false, false, false); }
        N(GLASS); g.box(cab0 + 1.58, 1.8, -hw * 0.8, cab0 + 1.63, 2.35, hw * 0.8, FX1); g.box(cab0 + 0.4, 1.8, -hw - 0.0, cab0 + 1.4, 2.3, hw + 0.0, FZ0 | FZ1);
        N(0x9aa0a6); g.box(L / 2 - 0.03, 0.8, -hw * 0.5, L / 2 + 0.05, 1.5, hw * 0.5, FX1);
        LINE(); g.box(cab0, 1.25, -hw * 0.95 - 0.04, cab0 + 1.6, 1.4, hw * 0.95 + 0.04, FZ0 | FZ1);
        axle(L / 2 - 1.0, hw, 0.5);
      }
      const b0 = -L / 2 + 0.1, b1 = cab0 - 0.2;
      if (body === 'truck_box' || body === 'truck_reefer') {
        const reefer = body === 'truck_reefer';
        N(reefer ? 0xf2f1ec : 0xd9d6cd); g.box(b0, 0.9, -hw, b1, 3.25, hw);
        stripe(b0, b1, 2.4, 2.75, hw);
        if (reefer) { N(METAL); g.box(b1 - 0.5, 2.0, -hw * 0.7, b1 + 0.02, 3.0, hw * 0.7); }
      } else if (body === 'truck_bulk') {
        LIV(0.85); g.box(b0, 0.9, -hw, b1, 2.2, -hw + 0.12); g.box(b0, 0.9, hw - 0.12, b1, 2.2, hw); g.box(b0, 0.9, -hw, b0 + 0.12, 2.2, hw); g.box(b1 - 0.12, 0.9, -hw, b1, 2.4, hw);
        N(0x4a4a4c); g.box(b0, 0.85, -hw, b1, 0.95, hw);
        stripe(b0, b1, 1.75, 1.95, hw);
        CG(CARGO_DIRT); g.box(b0 + 0.15, 0.95, -hw + 0.15, b1 - 0.15, 2.1, hw - 0.15); g.gable(b0 + 0.3, -hw + 0.3, b1 - 0.3, hw - 0.3, 2.1, 0.45, true);
      } else if (body === 'truck_tank') {
        N(0xcfd2d4); g.tube(b0, 1.95, 0, b1, 1.95, 0, 1.1, 1.1, 10, true, true);
        LINE(); g.tube(b0 + (b1 - b0) * 0.45, 1.95, 0, b0 + (b1 - b0) * 0.55, 1.95, 0, 1.13, 1.13, 10, false, false);
        N(DARK); g.box(b0 + 0.4, 0.85, -0.9, b1 - 0.4, 1.0, 0.9);
      } else {
        N(WOOD); g.box(b0, 0.85, -hw, b1, 1.1, hw);
        LINE(); g.box(b0, 0.85, -hw - 0.03, b1, 1.1, hw + 0.03, FZ0 | FZ1);
        CG(CRATE);
        const n = Math.max(2, Math.round((b1 - b0) / 1.6));
        for (let i = 0; i < n; i++) { const x = b0 + 0.2 + i * (b1 - b0 - 0.4) / n; g.box(x, 1.1, -hw + 0.2, x + (b1 - b0 - 0.4) / n - 0.15, 1.1 + 0.8 + (i & 1) * 0.35, hw - 0.2); }
      }
      axle(-L / 2 + 1.4, hw, 0.5); if (era >= 2) axle(-L / 2 + 2.55, hw, 0.5);
      if (era >= 3) axle(L / 2 - 1.1, hw, 0.5);
      info.smokeX = cab0 - 0.1; info.smokeY = era >= 3 ? 3.3 : 2.6; info.smokeZ = hw - 0.2;
      break;
    }
    case 'tram': {
      const hw = 1.15;
      if (era === 0) {
        info.L = 9; info.W = 2.2; info.H = 3.1;
        horse(4.5, 0);
        N(DARK); g.beam(2.1, 0.95, 0, 2.6, 0.95, 0, 0.1, 0.1);
        LIV(); g.box(-4.5, 0.45, -hw, 2.1, 1.6, hw);
        band(-3.8, 1.4, 1.6, 2.4, hw);
        N(0x3a3a3a); for (let x = -3.6; x < 1.6; x += 1.1) g.box(x - 0.06, 1.6, -hw, x + 0.06, 2.4, hw, FZ0 | FZ1);
        LIV(0.8); g.box(-4.5, 2.4, -hw, 2.1, 2.6, hw);
        N(0x2a2826); g.box(-4.7, 2.6, -hw - 0.1, 2.3, 2.75, hw + 0.1); g.box(-3.6, 2.75, -hw * 0.5, 1.2, 3.0, hw * 0.5);
        stripe(-4.5, 2.1, 1.35, 1.5, hw);
        axle(-2.6, hw - 0.1, 0.4, 0.14); axle(0.2, hw - 0.1, 0.4, 0.14);
        break;
      }
      const L = era === 1 ? 11 : 15;
      info.L = L; info.W = 2.4; info.H = 4.0;
      LIV(); g.box(-L / 2, 0.4, -hw, L / 2, 3.0, hw);
      if (era >= 2) { LIV(0.95); g.loft([L / 2 - 1.6, 0.4, 3.0, hw, hw, L / 2, 0.5, 2.8, hw * 0.75, hw * 0.65], false, true, false); }
      band(-L / 2 + 0.6, L / 2 - 0.4, era >= 3 ? 1.0 : 1.45, 2.6, hw, true, true);
      stripe(-L / 2, L / 2, era >= 3 ? 0.65 : 1.1, era >= 3 ? 0.85 : 1.3, hw);
      N(0x3b3d40); g.box(-L / 2 + 0.4, 3.0, -hw * 0.85, L / 2 - 0.4, 3.25, hw * 0.85);
      N(DARK); g.box(-L / 2 + 0.3, 0.1, -hw * 0.9, L / 2 - 0.3, 0.45, hw * 0.9, SIDES);
      if (era === 1) { N(0x30343a); g.beam(-1.5, 3.25, 0, -4.8, 5.6, 0, 0.08, 0.08); g.box(-1.9, 3.25, -0.3, -1.1, 3.45, 0.3); }
      else pantograph(0, 3.25);
      break;
    }
    case 'tram_articulated': {
      const hw = 1.2, sec = 9, gap = 0.5, L = sec * 3 + gap * 2;
      info.L = L; info.W = 2.4; info.H = 4.1;
      for (let s = 0; s < 3; s++) {
        const x0 = -L / 2 + s * (sec + gap), x1 = x0 + sec;
        LIV(); g.box(x0, 0.35, -hw, x1, 3.05, hw);
        band(x0 + 0.4, x1 - 0.4, 0.95, 2.7, hw, s === 2, s === 0);
        stripe(x0, x1, 0.55, 0.75, hw);
        N(0x3b3d40); g.box(x0 + 0.4, 3.05, -hw * 0.85, x1 - 0.4, 3.3, hw * 0.85);
        if (s < 2) { N(DARK); g.box(x1, 0.5, -hw * 0.9, x1 + gap, 2.9, hw * 0.9, SIDES); }
      }
      LIV(0.95); g.loft([L / 2 - 1.4, 0.35, 3.05, hw, hw, L / 2, 0.45, 2.8, hw * 0.7, hw * 0.6], false, true, false);
      g.loft([-L / 2, 0.45, 2.8, hw * 0.7, hw * 0.6, -L / 2 + 1.4, 0.35, 3.05, hw, hw], true, false, false);
      pantograph(0, 3.3);
      break;
    }

    // ---------------------------------------------------------------- rail
    case 'loco_steam':
    case 'loco_steam_tender': {
      const tender = body === 'loco_steam_tender';
      const eL = era === 0 ? 9 : 11, tL = tender ? (era === 0 ? 6.5 : 8.5) : 0, L = eL + tL;
      const r = era === 0 ? 0.95 : 1.12, by = r + 1.25;
      info.L = L; info.W = 2.9; info.H = 4.4;
      const e0 = L / 2 - eL;                         // rear of the engine (front of the tender)
      N(DARK); g.box(e0, 0.85, -1.15, L / 2, 1.3, 1.15);
      N(0x8a2a22); g.box(L / 2 - 0.25, 0.75, -1.4, L / 2, 1.35, 1.4);
      // Boiler, smokebox, chimney, dome.
      LIV(0.62); g.tube(e0 + 2.6, by, 0, L / 2 - 1.3, by, 0, r, r, 10, true, false);
      N(0x262628); g.tube(L / 2 - 1.3, by, 0, L / 2 - 0.3, by, 0, r * 1.02, r * 1.02, 10, false, true);
      const cx = L / 2 - 0.9;
      g.cyl(cx, 0, by + r * 0.6, by + r + (era === 0 ? 1.25 : 0.75), era === 0 ? 0.24 : 0.3, era === 0 ? 0.4 : 0.32, 8, true);
      LIV(0.62); g.cyl(e0 + eL * 0.55, 0, by + r * 0.6, by + r + 0.45, 0.35, 0.3, 8, true);
      LINE(); g.tube(e0 + 3.5, by, 0, e0 + 3.7, by, 0, r * 1.03, r * 1.03, 10, false, false);
      g.tube(L / 2 - 1.55, by, 0, L / 2 - 1.35, by, 0, r * 1.03, r * 1.03, 10, false, false);
      // Cab.
      LIV(); g.box(e0 + 0.2, 1.3, -1.35, e0 + 2.6, 3.7, 1.35);
      N(GLASS); g.box(e0 + 1.4, 2.6, -1.38, e0 + 2.2, 3.3, 1.38, FZ0 | FZ1); g.box(e0 + 2.58, 2.6, -1.0, e0 + 2.63, 3.2, 1.0, FX1);
      N(0x262628); g.box(e0 + 0.05, 3.7, -1.5, e0 + 2.75, 3.88, 1.5);
      if (!tender) {
        LIV(); g.box(e0 + 2.6, 1.3, -1.3, e0 + eL * 0.75, by + r * 0.4, -r * 0.7); g.box(e0 + 2.6, 1.3, r * 0.7, e0 + eL * 0.75, by + r * 0.4, 1.3);
        stripe(e0 + 2.7, e0 + eL * 0.75 - 0.1, by + r * 0.1, by + r * 0.25, 1.3);
        N(0x2b2622); g.box(e0 - 0.6, 1.3, -1.1, e0 + 0.2, 2.5, 1.1);
      }
      // Driving wheels.
      const nd = era === 0 ? 3 : 4, wr = era === 0 ? 0.8 : 0.85, span = eL - 3.4;
      for (let i = 0; i < nd; i++) { const x = e0 + 1.4 + span * (i + 0.5) / nd; N(0x6e2620); g.tube(x, wr, -1.0, x, wr, -0.82, wr, wr, 10, true, true); g.tube(x, wr, 0.82, x, wr, 1.0, wr, wr, 10, true, true); }
      axle(L / 2 - 1.0, 0.92, 0.45, 0.16);
      N(DARK); g.beam(e0 + 1.4, wr, 1.04, e0 + 1.4 + span, wr, 1.04, 0.12, 0.08); g.beam(e0 + 1.4, wr, -1.04, e0 + 1.4 + span, wr, -1.04, 0.12, 0.08);
      g.tube(L / 2 - 2.2, 0.9, -1.25, L / 2 - 0.9, 0.9, -1.25, 0.32, 0.32, 8, true, true); g.tube(L / 2 - 2.2, 0.9, 1.25, L / 2 - 0.9, 0.9, 1.25, 0.32, 0.32, 8, true, true);
      if (tender) {
        const t0 = -L / 2, t1 = e0 - 0.4;
        LIV(); g.box(t0, 1.1, -1.35, t1, 3.2, 1.35);
        stripe(t0, t1, 2.6, 2.78, 1.35);
        N(0x1b1b1d); g.box(t0 + 0.4, 3.2, -1.1, t1 - 0.3, 3.55, 1.1); g.gable(t0 + 0.6, -1.0, t1 - 0.5, 1.0, 3.55, 0.35, true);
        N(DARK); g.box(t0, 0.5, -1.15, t1, 1.1, 1.15);
        const na = tL > 7 ? 3 : 2;
        for (let i = 0; i < na; i++) axle(t0 + 1.2 + (tL - 2.8) * i / Math.max(1, na - 1), 0.92, 0.5, 0.16);
        buffers(t0, 1.0, -1);
      } else {
        axle(e0 + 0.4, 0.92, 0.5, 0.16);
        buffers(e0 - 0.6, 1.0, -1);
      }
      buffers(L / 2, 1.0, 1);
      info.smokeX = cx; info.smokeY = by + r + (era === 0 ? 1.3 : 0.8);
      break;
    }
    case 'loco_diesel': {
      const L = era <= 2 ? 15 : 18, hw = 1.45;
      info.L = L; info.W = 2.9; info.H = 4.3;
      N(DARK); g.box(-L / 2, 1.0, -hw, L / 2, 1.35, hw);
      if (era <= 2) {
        // Hood unit: cab near the front, long hood behind, short nose.
        const c0 = L / 2 - 4.5, c1 = L / 2 - 2.0;
        LIV(); g.box(-L / 2 + 0.6, 1.35, -hw * 0.68, c0, 3.4, hw * 0.68);
        g.box(c0, 1.35, -hw, c1, 4.0, hw);
        g.box(c1, 1.35, -hw * 0.68, L / 2 - 0.4, 2.7, hw * 0.68);
        band(c0 + 0.2, c1 - 0.2, 3.0, 3.7, hw, true, true);
        stripe(-L / 2 + 0.6, L / 2 - 0.4, 2.0, 2.25, hw * 0.68);
        LINE(); g.box(c0, 2.0, -hw - 0.04, c1, 2.25, hw + 0.04, FZ0 | FZ1);
        N(0x3b3d40); g.box(c0 - 0.1, 4.0, -hw - 0.05, c1 + 0.1, 4.15, hw + 0.05);
        N(0x2f3133); for (let x = -L / 2 + 1.5; x < c0 - 1; x += 1.6) g.box(x, 3.4, -hw * 0.5, x + 0.9, 3.5, hw * 0.5);
        info.smokeX = -L / 2 + 3.0; info.smokeY = 3.6;
      } else {
        LIV(); g.box(-L / 2 + 0.3, 1.35, -hw, L / 2 - 0.3, 3.95, hw);
        LIV(0.95); g.loft([L / 2 - 1.3, 1.35, 3.95, hw, hw, L / 2, 1.35, 3.3, hw, hw * 0.85], false, true, false);
        g.loft([-L / 2, 1.35, 3.3, hw, hw * 0.85, -L / 2 + 1.3, 1.35, 3.95, hw, hw], true, false, false);
        N(GLASS); g.box(L / 2 - 0.25, 2.75, -hw * 0.8, L / 2 + 0.03, 3.25, hw * 0.8, FX1); g.box(-L / 2 - 0.03, 2.75, -hw * 0.8, -L / 2 + 0.25, 3.25, hw * 0.8, FX0);
        N(GLASS); g.box(L / 2 - 2.2, 2.75, -hw - 0.03, L / 2 - 1.3, 3.35, hw + 0.03, FZ0 | FZ1);
        stripe(-L / 2 + 0.3, L / 2 - 0.3, 1.9, 2.3, hw);
        N(0x2f3133); g.box(-L / 2 + 3, 3.95, -hw * 0.6, L / 2 - 3, 4.15, hw * 0.6);
        info.smokeX = 0; info.smokeY = 4.2;
      }
      bogie(-L / 2 + 3); bogie(L / 2 - 3);
      buffers(L / 2, 1.1, 1); buffers(-L / 2, 1.1, -1);
      break;
    }
    case 'loco_electric': {
      const L = era <= 1 ? 14 : 17, hw = 1.45;
      info.L = L; info.W = 2.9; info.H = 5.6;
      N(DARK); g.box(-L / 2, 1.0, -hw, L / 2, 1.35, hw);
      if (era <= 1) {
        // Box cab with sloped bonnets at both ends.
        LIV(); g.box(-L / 2 + 2.5, 1.35, -hw, L / 2 - 2.5, 3.9, hw);
        LIV(0.9); g.box(L / 2 - 2.5, 1.35, -hw * 0.7, L / 2 - 0.3, 2.6, hw * 0.7); g.box(-L / 2 + 0.3, 1.35, -hw * 0.7, -L / 2 + 2.5, 2.6, hw * 0.7);
        band(-L / 2 + 2.7, L / 2 - 2.7, 2.8, 3.4, hw, true, true);
      } else {
        LIV(); g.box(-L / 2 + 0.3, 1.35, -hw, L / 2 - 0.3, 3.9, hw);
        LIV(0.95); g.loft([L / 2 - 1.2, 1.35, 3.9, hw, hw, L / 2, 1.35, 3.2, hw, hw * 0.85], false, true, false);
        g.loft([-L / 2, 1.35, 3.2, hw, hw * 0.85, -L / 2 + 1.2, 1.35, 3.9, hw, hw], true, false, false);
        N(GLASS); g.box(L / 2 - 0.2, 2.7, -hw * 0.8, L / 2 + 0.03, 3.2, hw * 0.8, FX1); g.box(-L / 2 - 0.03, 2.7, -hw * 0.8, -L / 2 + 0.2, 3.2, hw * 0.8, FX0);
        N(0x3b4147); for (let x = -L / 2 + 3; x < L / 2 - 3; x += 1.3) g.box(x, 2.6, -hw - 0.03, x + 0.8, 3.3, hw + 0.03, FZ0 | FZ1);
      }
      stripe(-L / 2 + 0.3, L / 2 - 0.3, 1.8, 2.15, hw);
      N(0x3b3d40); g.box(-L / 2 + 2, 3.9, -hw * 0.8, L / 2 - 2, 4.05, hw * 0.8);
      pantograph(-L / 4, 4.05); pantograph(L / 4, 4.05);
      bogie(-L / 2 + 3); bogie(L / 2 - 3);
      buffers(L / 2, 1.1, 1); buffers(-L / 2, 1.1, -1);
      break;
    }
    case 'mu_diesel':
    case 'mu_electric':
    case 'coach': {
      const coach = body === 'coach';
      const L = coach ? (era === 0 ? 10 : era === 1 ? 18 : 24) : 23, hw = 1.4;
      const y1 = coach && era === 0 ? 3.4 : 3.9;
      info.L = L; info.W = 2.8; info.H = body === 'mu_electric' ? 5.6 : 4.2;
      N(DARK); g.box(-L / 2, 0.9, -hw * 0.9, L / 2, 1.1, hw * 0.9);
      railCar(L, 1.1, y1, hw, 2.2, y1 - 0.65, false, !coach);
      if (!coach) {
        LIV(0.95); g.loft([L / 2 - 1.5, 1.1, y1, hw, hw, L / 2 + 0.6, 1.1, y1 - 0.6, hw * 0.95, hw * 0.75], false, true, false);
        N(GLASS); g.box(L / 2 + 0.2, 2.4, -hw * 0.75, L / 2 + 0.5, y1 - 0.75, hw * 0.75, FX1);
        if (body === 'mu_electric') pantograph(-L / 4, y1 + 0.28);
        else { N(0x2f3133); g.box(-L / 4 - 1, y1 + 0.28, -0.5, -L / 4 + 1, y1 + 0.55, 0.5); info.smokeX = -L / 4; info.smokeY = y1 + 0.6; }
      } else if (era === 0) {
        N(0x3b3d40); g.gable(-L / 2 + 0.2, -hw * 0.92, L / 2 - 0.2, hw * 0.92, y1 + 0.28, 0.3, true);
      }
      if (coach && era === 0) { axle(-L / 2 + 2.2, 0.9, 0.5, 0.16); axle(L / 2 - 2.2, 0.9, 0.5, 0.16); }
      else { bogie(-L / 2 + 3); bogie(L / 2 - 3); }
      buffers(-L / 2, 1.0, -1); if (coach) buffers(L / 2, 1.0, 1);
      break;
    }
    case 'hst_head':
    case 'hst_car': {
      const head = body === 'hst_head';
      const L = head ? 22 : 25, hw = 1.45, y1 = 3.75;
      info.L = L; info.W = 2.9; info.H = head ? 5.4 : 4;
      N(DARK); g.box(-L / 2, 0.6, -hw * 0.85, L / 2, 0.9, hw * 0.85);
      const x1 = head ? L / 2 - 8 : L / 2;
      LIV(); g.box(-L / 2, 0.8, -hw, x1, y1, hw);
      N(0xdedcd5); g.box(-L / 2 + 0.2, y1, -hw * 0.9, x1, y1 + 0.18, hw * 0.9);
      band(-L / 2 + 1, x1 - 0.5, 2.15, 3.0, hw);
      stripe(-L / 2, x1, 1.65, 1.95, hw);
      if (head) {
        // Long tapering nose: elliptic sections shrinking toward a low tip.
        LIV();
        g.loftN([x1, 2.28, 1.47, hw, x1 + 2.5, 2.2, 1.38, hw * 0.98, x1 + 5, 1.95, 1.05, hw * 0.86, x1 + 7, 1.55, 0.6, hw * 0.55, L / 2, 1.25, 0.08, 0.15], 10, false, true);
        N(GLASS); g.loftN([x1 + 1.4, 3.05, 0.45, hw * 0.75, x1 + 3.2, 2.75, 0.4, hw * 0.62], 8, true, true);
        LINE(); g.loftN([x1 + 4.2, 1.6, 0.66, hw * 0.92, x1 + 6.2, 1.35, 0.45, hw * 0.66], 10, false, false);
        pantograph(-L / 2 + 4, y1 + 0.18);
      }
      bogie(-L / 2 + 3, 0.72); bogie((head ? x1 : L / 2) - 3, 0.72);
      break;
    }
    case 'wagon_box':
    case 'wagon_reefer':
    case 'wagon_open':
    case 'wagon_hopper':
    case 'wagon_tank':
    case 'wagon_flat':
    case 'wagon_stake': {
      const L = era <= 1 ? 9 : body === 'wagon_tank' || body === 'wagon_hopper' ? 14 : 16, hw = 1.4;
      info.L = L; info.W = 2.8; info.H = 4;
      N(DARK); g.box(-L / 2, 0.85, -hw * 0.85, L / 2, 1.15, hw * 0.85);
      const a = -L / 2 + 0.2, b = L / 2 - 0.2;
      switch (body) {
        case 'wagon_box':
        case 'wagon_reefer': {
          const reefer = body === 'wagon_reefer';
          if (reefer) N(0xf0efe9); else LIV(0.9);
          g.box(a, 1.15, -hw, b, 3.6, hw);
          N(0x6c6f72); g.gable(a, -hw, b, hw, 3.6, 0.3, true);
          stripe(a, b, 3.0, 3.25, hw);
          N(reefer ? 0xbdbab2 : 0x4b4d50); g.box(-0.9, 1.3, -hw - 0.05, 0.9, 3.3, hw + 0.05, FZ0 | FZ1);
          break;
        }
        case 'wagon_open': {
          LIV(0.85); g.box(a, 1.15, -hw, b, 2.5, -hw + 0.12); g.box(a, 1.15, hw - 0.12, b, 2.5, hw); g.box(a, 1.15, -hw, a + 0.12, 2.5, hw); g.box(b - 0.12, 1.15, -hw, b, 2.5, hw);
          N(0x3a3a3c); g.box(a, 1.15, -hw, b, 1.25, hw);
          stripe(a, b, 2.2, 2.4, hw);
          CG(CARGO_DIRT); g.box(a + 0.15, 1.25, -hw + 0.15, b - 0.15, 2.35, hw - 0.15); g.gable(a + 0.4, -hw + 0.3, b - 0.4, hw - 0.3, 2.35, 0.5, true);
          break;
        }
        case 'wagon_hopper': {
          LIV(0.85); g.loft([a + 0.6, 1.0, 2.2, 0.5, hw, b - 0.6, 1.0, 2.2, 0.5, hw], true, true, true);
          g.box(a, 2.2, -hw, b, 3.5, hw, SIDES);
          stripe(a, b, 3.1, 3.3, hw);
          CG(CARGO_DIRT); g.box(a + 0.1, 3.3, -hw + 0.1, b - 0.1, 3.45, hw - 0.1); g.gable(a + 0.3, -hw + 0.2, b - 0.3, hw - 0.2, 3.45, 0.45, true);
          break;
        }
        case 'wagon_tank': {
          LIV(0.6); g.tube(a + 0.1, 2.35, 0, b - 0.1, 2.35, 0, 1.25, 1.25, 12, true, true);
          LINE(); g.tube(-0.6, 2.35, 0, 0.6, 2.35, 0, 1.28, 1.28, 12, false, false);
          N(0x3b3d40); g.cyl(0, 0, 3.4, 3.9, 0.5, 0.5, 8, true);
          N(DARK); g.box(a + 1, 1.15, -0.9, b - 1, 1.3, 0.9);
          break;
        }
        default: {
          N(era <= 1 ? WOOD : 0x5b5e62); g.box(a, 1.15, -hw, b, 1.35, hw);
          LINE(); g.box(a, 1.15, -hw - 0.03, b, 1.35, hw + 0.03, FZ0 | FZ1);
          if (body === 'wagon_stake') {
            N(DARK); for (let x = a + 0.3; x <= b - 0.2; x += (b - a - 0.5) / 4) { g.beam(x, 1.35, -hw + 0.08, x, 3.0, -hw + 0.08, 0.12, 0.12); g.beam(x, 1.35, hw - 0.08, x, 3.0, hw - 0.08, 0.12, 0.12); }
            CG(0x8a5a2b);
            for (let j = 0; j < 3; j++) for (let i = 0; i < 4 - j; i++) { const z = -1.0 + (i + j * 0.5) * 0.66, y = 1.68 + j * 0.56; g.tube(a + 0.3, y, z, b - 0.3, y, z, 0.32, 0.32, 6, true, true); }
          } else {
            CG(0x7f8c99);
            const n = Math.max(2, Math.round((b - a) / 3.2));
            for (let i = 0; i < n; i++) { const x = a + 0.3 + i * (b - a - 0.6) / n; g.box(x, 1.35, -hw + 0.25, x + (b - a - 0.6) / n - 0.3, 2.2 + (i & 1) * 0.4, hw - 0.25); }
          }
        }
      }
      if (era <= 1) { axle(-L / 2 + 2, 0.9, 0.46, 0.16); axle(L / 2 - 2, 0.9, 0.46, 0.16); }
      else { bogie(-L / 2 + 2.6); bogie(L / 2 - 2.6); }
      buffers(-L / 2, 1.0, -1); buffers(L / 2, 1.0, 1);
      break;
    }

    // ---------------------------------------------------------------- water
    case 'boat_river': case 'steamer': case 'cargo_ship': case 'tanker_ship': case 'ferry': case 'hydrofoil': {
      info.uniform = true;
      shipModel(body);
      break;
    }

    // ---------------------------------------------------------------- air
    default: {
      info.uniform = true;
      planeModel(body);
    }
  }
  g.tint(0, 0).cargo(false);
  return info;

  // ------------------------------------------------------------------ ships
  function hull(L, B, D, keel, sternK, deck) {
    const hb = B / 2;
    LIV(0.55);
    g.loft([
      -L / 2, -keel * 0.6, D, hb * sternK * 0.6, hb * sternK,
      -L / 2 + L * 0.12, -keel, D, hb * 0.7, hb,
      L / 2 - L * 0.28, -keel, D, hb * 0.7, hb,
      L / 2 - L * 0.08, -keel * 0.6, D + 0.2, hb * 0.25, hb * 0.6,
      L / 2, 0, D + 0.5, 0.05, 0.12,
    ], true, false, true);
    LINE(); g.loft([-L / 2 - 0.02, D - 0.5, D - 0.15, hb * sternK + 0.03, hb * sternK + 0.03, -L / 2 + L * 0.12, D - 0.5, D - 0.15, hb + 0.03, hb + 0.03, L / 2 - L * 0.28, D - 0.5, D - 0.15, hb + 0.03, hb + 0.03], false, false, false);
    N(deck); g.box(-L / 2 + 0.4, D, -hb * sternK * 0.9, L / 2 - L * 0.28, D + 0.05, hb * 0.92, FY1);
  }
  function funnel(x, y0, y1, r) {
    LINE(); g.cyl(x, 0, y0, y1 - 0.6, r, r * 0.95, 10, false);
    N(0x1b1b1d); g.cyl(x, 0, y1 - 0.6, y1, r * 0.95, r * 0.95, 10, true);
  }
  function house(x0, x1, y0, y1, hw, winRows) {
    N(WHITE); g.box(x0, y0, -hw, x1, y1, hw);
    if (winRows > 0) {
      const fh = (y1 - y0) / winRows;
      for (let k = 0; k < winRows; k++) band(x0 + 0.4, x1 - 0.4, y0 + fh * k + fh * 0.4, y0 + fh * k + fh * 0.75, hw, true, true);
    }
  }
  function shipModel(kind) {
    switch (kind) {
      case 'boat_river': {
        const L = 24, B = 5, D = 1.3;
        info.L = L; info.W = B; info.H = 7;
        hull(L, B, D, 1.0, 0.8, 0x8a7a62);
        house(-7, 4, D, D + 2.3, 1.8, 1);
        N(0x5a5d60); g.box(-7.3, D + 2.3, -2.0, 4.3, D + 2.45, 2.0);
        if (era <= 1) { funnel(0, D + 2.45, D + 6.2, 0.45); info.smokeX = 0; info.smokeY = D + 6.3; }
        else { N(METAL); g.beam(1.5, D + 2.45, 0, 1.5, D + 5, 0, 0.12, 0.12); info.smokeX = -5; info.smokeY = D + 2.6; }
        N(CRATE).cargo(true); g.box(5, D, -1.6, 9, D + 1.1, 1.6); g.cargo(false);
        break;
      }
      case 'steamer': {
        const L = 40, B = 8, D = 2.2;
        info.L = L; info.W = B + (era <= 1 ? 3 : 0); info.H = 12;
        hull(L, B, D, 1.6, 0.85, 0x8a7a62);
        house(-14, 9, D, D + 2.6, 3.4, 1);
        house(-10, 6, D + 2.6, D + 4.8, 2.9, 1);
        N(0x5a5d60); g.box(-14.3, D + 4.8, -3.7, 9.3, D + 4.95, 3.7);
        if (era <= 1) {
          N(0x3a3c3e); g.tube(-2, 1.0, -B / 2 - 1.4, -2, 1.0, -B / 2 + 0.1, 3.0, 3.0, 10, true, false); g.tube(-2, 1.0, B / 2 - 0.1, -2, 1.0, B / 2 + 1.4, 3.0, 3.0, 10, false, true);
          funnel(-4, D + 4.95, D + 10, 0.8); funnel(1.5, D + 4.95, D + 10, 0.8);
          info.smokeX = -1.2; info.smokeY = D + 10.2;
        } else {
          funnel(-3, D + 4.95, D + 8, 1.2); info.smokeX = -3; info.smokeY = D + 8.2;
        }
        N(METAL); g.beam(14, D, 0, 14, D + 9, 0, 0.15, 0.15);
        break;
      }
      case 'cargo_ship': {
        const L = 80, B = 13, D = 5;
        info.L = L; info.W = B; info.H = 20;
        hull(L, B, D, 3.5, 0.9, 0x6d4b3a);
        const hx0 = -L / 2 + 3, hx1 = -L / 2 + 14;
        house(hx0, hx1, D, D + 8, 5.6, 3);
        N(WHITE); g.box(hx1 - 4, D + 8, -6.4, hx1, D + 9.6, 6.4);
        band(hx1 - 3.8, hx1 + 0.03, D + 8.4, D + 9.2, 6.4, true, false);
        funnel(hx0 + 2.5, D + 8, D + 13, 1.4); info.smokeX = hx0 + 2.5; info.smokeY = D + 13.2;
        const c0 = hx1 + 2, c1 = L / 2 - L * 0.12;
        if (era >= 3) {
          const cols = [0xa5412f, 0x2f5f8f, 0x3d7d54, 0xb98a2d, 0x7a7f84, 0xd0802a];
          let k = 0;
          for (let x = c0; x + 6 < c1; x += 6.6) {
            for (let j = 0; j < 3; j++) {
              for (let z = -B / 2 + 0.8; z + 2.4 < B / 2 - 0.6; z += 2.55, k++) {
                if (j === 2 && ((k * 7) & 3) === 0) continue;
                g.c(cols[(k * 5 + j) % cols.length]).tint(0, 0).cargo(true);
                g.box(x, D + j * 2.6, z, x + 6.1, D + j * 2.6 + 2.5, z + 2.4);
              }
            }
          }
          g.cargo(false);
        } else {
          for (let x = c0 + 2; x + 8 < c1; x += 13) {
            N(0x4e5258); g.box(x, D, -B / 2 + 2, x + 8, D + 1.1, B / 2 - 2);
            CG(CRATE); g.box(x + 1, D + 1.1, -B / 2 + 2.6, x + 7, D + 2.8, B / 2 - 2.6);
            N(0xc79a2a); g.beam(x - 1.5, D, 0, x - 1.5, D + 10, 0, 0.35, 0.35); g.beam(x - 1.5, D + 2, 0, x + 6, D + 8, 0, 0.2, 0.2);
          }
        }
        break;
      }
      case 'tanker_ship': {
        const L = 90, B = 15, D = 4.5;
        info.L = L; info.W = B; info.H = 18;
        hull(L, B, D, 3.8, 0.95, 0x8a4b3a);
        const hx0 = -L / 2 + 3, hx1 = -L / 2 + 14;
        house(hx0, hx1, D, D + 9, 6.4, 3);
        funnel(hx0 + 2, D + 9, D + 13.5, 1.5); info.smokeX = hx0 + 2; info.smokeY = D + 13.7;
        N(0x6e7277); g.beam(hx1, D + 1.2, 0, L / 2 - 12, D + 1.2, 0, 1.2, 0.6);
        g.beam(hx1, D + 0.6, -2.5, L / 2 - 12, D + 0.6, -2.5, 0.4, 0.4); g.beam(hx1, D + 0.6, 2.5, L / 2 - 12, D + 0.6, 2.5, 0.4, 0.4);
        N(METAL); g.box(-2, D, -5, 2, D + 2.2, 5);
        N(0x5a5d60); for (let x = hx1 + 6; x < L / 2 - 14; x += 9) g.cyl(x, 4.2, D, D + 1.2, 0.7, 0.7, 8, true);
        break;
      }
      case 'ferry': {
        const L = 60, B = 14, D = 4;
        info.L = L; info.W = B; info.H = 22;
        hull(L, B, D, 3, 1, 0x7d7f82);
        house(-L / 2 + 2, L / 2 - 14, D, D + 3.2, 6.8, 1);
        house(-L / 2 + 5, L / 2 - 17, D + 3.2, D + 9.2, 6.4, 2);
        house(-L / 2 + 12, L / 2 - 21, D + 9.2, D + 11.6, 5, 1);
        funnel(-L / 2 + 14, D + 11.6, D + 16, 1.4); funnel(-L / 2 + 19, D + 11.6, D + 16, 1.4);
        info.smokeX = -L / 2 + 16; info.smokeY = D + 16.3;
        LINE(); g.box(-L / 2 + 2, D + 2.4, -6.85, L / 2 - 14, D + 2.9, 6.85, FZ0 | FZ1);
        break;
      }
      default: {
        // Hydrofoil: slim hull riding above the water on struts and foils.
        const L = 25, B = 5, lift = 1.4;
        info.L = L; info.W = B + 2; info.H = 6;
        g.push(); g.translate(0, lift, 0);
        hull(L, B, 1.6, 0.8, 0.9, 0x5a5d60);
        LIV(); g.box(-9, 1.6, -2.1, 6, 3.4, 2.1);
        LIV(0.95); g.loft([6, 1.6, 3.4, 2.1, 2.1, 9, 1.6, 2.2, 1.6, 1.2], false, true, false);
        band(-8.6, 8.6, 2.3, 3.1, 2.1, false, true);
        N(GLASS); g.box(6.2, 2.5, -1.8, 8.4, 3.2, 1.8, FY1 | FX1);
        stripe(-9, 6, 1.8, 2.05, 2.1);
        g.pop();
        N(0x3c4044);
        for (let s = -1; s <= 1; s += 2) { g.beam(6, -0.6, s * 2.2, 6, lift, s * 1.8, 0.3, 0.3); g.beam(-6, -0.6, s * 2.2, -6, lift, s * 1.8, 0.3, 0.3); }
        g.box(5, -0.75, -3.4, 7, -0.55, 3.4); g.box(-7, -0.75, -3, -5, -0.55, 3);
        info.smokeX = -9.5; info.smokeY = lift + 2;
      }
    }
  }

  // ------------------------------------------------------------------ aircraft
  /** Fuselage along x from nose (+L/2) to tail, radius R, axis height cy. */
  function fuselage(L, R, cy, nose) {
    LIV();
    g.loftN([
      L / 2, cy - R * 0.1, R * 0.08, R * 0.08,
      L / 2 - L * nose * 0.35, cy - R * 0.05, R * 0.7, R * 0.75,
      L / 2 - L * nose, cy, R, R,
      -L / 2 + L * 0.28, cy, R, R,
      -L / 2 + L * 0.08, cy + R * 0.45, R * 0.45, R * 0.4,
      -L / 2, cy + R * 0.7, R * 0.12, R * 0.1,
    ], 10, false, false);
    LINE(); g.box(-L / 2 + L * 0.2, cy - R * 0.32, -R - 0.03, L / 2 - L * nose, cy - R * 0.16, R + 0.03, FZ0 | FZ1);
    N(GLASS); g.box(-L / 2 + L * 0.3, cy + R * 0.12, -R - 0.02, L / 2 - L * nose - 0.5, cy + R * 0.28, R + 0.02, FZ0 | FZ1);
    g.loftN([L / 2 - L * nose * 0.5, cy + R * 0.25, R * 0.3, R * 0.62, L / 2 - L * nose * 0.18, cy + R * 0.05, R * 0.2, R * 0.35], 8, true, true);
  }
  /** Flat wing pair: root chord at xr centred, tip chord, sweep (m the tip leading edge sits behind), dihedral rise. */
  function wings(xr, y, span, cRoot, cTip, sweep, rise, color) {
    if (color === undefined) LIV(0.92); else N(color);
    for (let s = -1; s <= 1; s += 2) {
      const zt = s * span, yt = y + rise;
      g.q2(xr + cRoot / 2, y, 0, xr - cRoot / 2, y, 0, xr - sweep - cTip / 2, yt, zt, xr - sweep + cTip / 2, yt, zt);
      g.q2(xr + cRoot / 2, y - 0.12, 0, xr + cRoot / 2, y + 0.12, 0, xr - sweep + cTip / 2, yt + 0.05, zt, xr - sweep + cTip / 2, yt - 0.05, zt);
    }
  }
  function engine(x, y, z, r, len, prop) {
    N(0xa2a7ad); g.tube(x - len / 2, y, z, x + len / 2, y, z, r * 0.8, r, 8, true, false);
    N(0x202124); g.tube(x + len / 2, y, z, x + len / 2 + 0.05, y, z, r * 0.9, r * 0.9, 8, false, true);
    if (prop) { N(0x2f3033); g.q2(x + len / 2 + 0.15, y - r * 2.2, z - 0.15, x + len / 2 + 0.15, y - r * 2.2, z + 0.15, x + len / 2 + 0.15, y + r * 2.2, z + 0.15, x + len / 2 + 0.15, y + r * 2.2, z - 0.15); }
  }
  function tail(x, cy, R, fin, plane, tee) {
    LIV(0.92);
    g.q2(x + fin * 0.2, cy + R * 0.5, -0.06, x - fin * 0.35, cy + R * 0.5, -0.06, x - fin * 0.62, cy + R * 0.5 + fin, -0.06, x - fin * 0.3, cy + R * 0.5 + fin, -0.06);
    LINE(); g.q2(x - fin * 0.25, cy + R * 0.5 + fin * 0.45, 0.07, x - fin * 0.48, cy + R * 0.5 + fin * 0.45, 0.07, x - fin * 0.6, cy + R * 0.5 + fin * 0.95, 0.07, x - fin * 0.33, cy + R * 0.5 + fin * 0.95, 0.07);
    const py = tee ? cy + R * 0.5 + fin * 0.95 : cy + R * 0.4;
    wings(x - fin * 0.3, py, plane, fin * 0.55, fin * 0.3, fin * 0.25, 0);
  }
  function gear(x, z, h, r) { N(DARK); g.beam(x, r, z, x, h, z, 0.15, 0.15); wheel(x, z, r, 0.28); }
  function planeModel(kind) {
    switch (kind) {
      case 'plane_biplane': {
        const L = 8, R = 0.62, cy = 1.7;
        info.L = L; info.W = 10; info.H = 3.2;
        fuselage(L, R, cy, 0.18);
        wings(0.9, 1.05, 4.8, 1.5, 1.3, 0.1, 0.1);
        wings(1.2, 2.75, 5.0, 1.5, 1.3, 0.2, 0.1);
        N(DARK); for (let s = -1; s <= 1; s += 2) { g.beam(1.0, 1.1, s * 3.4, 1.2, 2.8, s * 3.5, 0.08, 0.08); g.beam(0.3, 1.1, s * 3.4, 0.5, 2.8, s * 3.5, 0.08, 0.08); }
        tail(-L / 2 + 0.8, cy, R, 1.3, 1.7, false);
        N(0x2f3033); g.q2(L / 2 + 0.1, cy - 1.1, -0.1, L / 2 + 0.1, cy - 1.1, 0.1, L / 2 + 0.1, cy + 1.1, 0.1, L / 2 + 0.1, cy + 1.1, -0.1);
        gear(1.6, -0.7, 1.2, 0.35); gear(1.6, 0.7, 1.2, 0.35);
        break;
      }
      case 'plane_prop':
      case 'plane_prop_large': {
        const big = kind === 'plane_prop_large';
        const L = big ? 30 : 20, R = big ? 1.9 : 1.4, cy = big ? 3.6 : 2.8, span = big ? 18 : 12;
        info.L = L; info.W = span * 2; info.H = cy + R + (big ? 5 : 3.6);
        fuselage(L, R, cy, 0.12);
        wings(L * 0.05, cy - R * 0.55, span, big ? 5.5 : 3.8, big ? 2 : 1.6, big ? 1.4 : 0.6, 0.5);
        const ne = big ? 2 : 1;
        for (let s = -1; s <= 1; s += 2) for (let k = 0; k < ne; k++) engine(L * 0.05 + 1.4 - k * 0.5, cy - R * 0.5, s * (big ? 4.6 + k * 4.6 : 4.2), big ? 0.8 : 0.65, big ? 4 : 3, true);
        tail(-L / 2 + 2.8, cy, R, big ? 5.5 : 3.8, big ? 6 : 4.2, false);
        gear(L * 0.05, -(big ? 4.6 : 4.2), cy - R * 0.5, 0.6); gear(L * 0.05, big ? 4.6 : 4.2, cy - R * 0.5, 0.6); gear(L / 2 - 2.5, 0, cy - R, 0.4);
        break;
      }
      case 'plane_cargo': {
        const L = 40, R = 2.7, cy = 4.4, span = 22;
        info.L = L; info.W = span * 2; info.H = cy + R + 8;
        fuselage(L, R, cy, 0.1);
        wings(L * 0.06, cy + R * 0.85, span, 5.5, 2.6, 0.5, -0.4);
        for (let s = -1; s <= 1; s += 2) for (let k = 0; k < 2; k++) engine(L * 0.06 + 2.2, cy + R * 0.6, s * (5.5 + k * 6), 0.9, 4.5, true);
        tail(-L / 2 + 3.5, cy + R * 0.2, R, 7.5, 7, true);
        for (let s = -1; s <= 1; s += 2) { N(0x6e7277); g.box(-2, cy - R * 0.95, s * R * 0.7 - 0.6, 4, cy - R * 0.4, s * R * 0.7 + 0.6); gear(0, s * R * 0.75, cy - R * 0.9, 0.6); gear(2.5, s * R * 0.75, cy - R * 0.9, 0.6); }
        gear(L / 2 - 4, 0, cy - R, 0.5);
        break;
      }
      default: {
        const big = kind === 'plane_jet_large';
        const L = big ? 60 : 36, R = big ? 3.2 : 2.0, cy = big ? 5.2 : 3.4, span = big ? 30 : 17;
        info.L = L; info.W = span * 2; info.H = cy + R + (big ? 10 : 6.5);
        fuselage(L, R, cy, 0.1);
        const xr = L * 0.06;
        wings(xr, cy - R * 0.55, span, big ? 12 : 7, big ? 3 : 1.8, big ? 13 : 7.5, big ? 2 : 1.2);
        const ne = big ? 2 : 1;
        for (let s = -1; s <= 1; s += 2) for (let k = 0; k < ne; k++) {
          const z = s * (big ? 9 + k * 8 : 5.8), x = xr + 1.5 - Math.abs(z) / span * (big ? 13 : 7.5);
          engine(x, cy - R * 0.55 - (big ? 1.6 : 1.1), z, big ? 1.4 : 0.95, big ? 5.5 : 3.6, false);
          N(0x9aa0a6); g.beam(x, cy - R * 0.55 - (big ? 0.6 : 0.4), z, x - 1, cy - R * 0.55, z, 0.3, 0.6);
        }
        tail(-L / 2 + (big ? 6 : 3.8), cy, R, big ? 10 : 6, big ? 11 : 6.5, false);
        gear(xr - 1.5, -(big ? 3.5 : 2.4), cy - R * 0.8, big ? 0.75 : 0.55); gear(xr - 1.5, big ? 3.5 : 2.4, cy - R * 0.8, big ? 0.75 : 0.55);
        gear(L / 2 - L * 0.1, 0, cy - R, 0.45);
      }
    }
  }
}

function shade(k) {
  const v = Math.max(0, Math.min(255, Math.round(255 * k)));
  return (v << 16) | (v << 8) | v;
}
