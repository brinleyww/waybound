// Consist validation and summary, and the motion physics shared by every mode.
// Speeds here are physical m/s; the movement code integrates them with DT * MOTION_SCALE.

import { MODE, VKIND, ERR, ERR_TEXT, MAX_TRAIN_UNITS, COUPLING_GAP, CARGO_CLASS_COUNT, kmh } from '../core/index.js';
import { modelByKey } from './catalogue.js';

export const G_ACC = 9.81;
/** Tonnes per carried unit, per CARGO_CLASS. */
export const CLASS_UNIT_T = Object.freeze([0.08, 0.5, 1.0, 0.9, 1.0, 0.6]);
/** Comfortable braking (m/s^2) per MODE: what the movement code plans with. */
export const BRAKE = Object.freeze([2.5, 1.6, 1.1, 0.12, 1.5]);
/** Speed above which only high-speed sets run (and only on high-speed track), m/s. */
export const HS_CAP = kmh(200);

const KIND_OF_MODE = [[VKIND.BUS, VKIND.TRUCK], [VKIND.TRAM], [VKIND.LOCO, VKIND.WAGON, VKIND.MU], [VKIND.SHIP], [VKIND.PLANE]];

/**
 * Validate and summarise a list of model keys (no prices; see the api's consistInfo for those).
 * @param {string[]} units
 */
export function consistSummary(units) {
  const out = {
    ok: false, error: ERR.INVALID, message: '', mode: 0, lenM: 0, weight: 0, power: 0, te: 0, topSpeed: 0,
    capacity: new Array(CARGO_CLASS_COUNT).fill(0), capN: 0, classes: 0, electric: false, hs: false, runway: 0,
    loadSpeed: 0, emissions: 0, steam: false, models: [],
  };
  if (!Array.isArray(units) || units.length === 0) { out.message = 'Pick at least one vehicle'; return out; }
  let top = Infinity, allHs = true, powered = false;
  for (let i = 0; i < units.length; i++) {
    const m = typeof units[i] === 'string' ? modelByKey(units[i]) : null;
    if (!m) { out.message = 'Unknown model'; return out; }
    if (i === 0) out.mode = m.mode;
    else if (m.mode !== out.mode) { out.message = 'Units of different transport modes'; return out; }
    if (KIND_OF_MODE[m.mode].indexOf(m.kind) < 0) { out.message = 'Unit does not fit this mode'; return out; }
    out.models.push(m);
    out.lenM += m.lenM + (i > 0 ? COUPLING_GAP : 0);
    out.weight += m.weight;
    out.power += m.power;
    out.te += m.te;
    if (m.power > 0) powered = true;
    if (m.topSpeed < top) top = m.topSpeed;
    if (m.capacity > 0) {
      out.capN += m.capacity;
      out.classes |= m.classes;
      out.loadSpeed += m.loadSpeed;
      for (let c = 0; c < CARGO_CLASS_COUNT; c++) if (m.classes & (1 << c)) { out.capacity[c] += m.capacity; break; }
    }
    if (m.electric) out.electric = true;
    if (!m.hs) allHs = false;
    if (m.runway > out.runway) out.runway = m.runway;
    out.emissions += m.emissions;
    if (m.traction === 'steam') out.steam = true;
  }
  out.hs = allHs;
  out.topSpeed = top;
  out.weight = Math.round(out.weight * 10) / 10;
  out.lenM = Math.round(out.lenM * 10) / 10;
  if (out.mode !== MODE.RAIL && units.length !== 1) { out.message = 'Only trains are made of several units'; return out; }
  if (out.mode === MODE.RAIL && units.length > MAX_TRAIN_UNITS) {
    out.error = ERR.LIMIT; out.message = 'At most ' + MAX_TRAIN_UNITS + ' units per train'; return out;
  }
  if (!powered) { out.message = 'A train needs a locomotive or a powered unit'; return out; }
  out.ok = true; out.error = undefined; out.message = '';
  return out;
}

export function consistErrorText(s) { return s.message || ERR_TEXT[s.error] || 'Invalid'; }

/** Payload mass in tonnes of a vehicle's current load (per compartment class). */
export function payloadTonnes(v) {
  let t = 0;
  const comps = v.comps;
  for (let i = 0; i < comps.length; i++) {
    const c = comps[i];
    if (c.used <= 0) continue;
    let cls = 0;
    while (cls < CARGO_CLASS_COUNT && !(c.mask & (1 << cls))) cls++;
    t += c.used * CLASS_UNIT_T[cls < CARGO_CLASS_COUNT ? cls : 1];
  }
  return t;
}

/**
 * Acceleration (m/s^2, physical) of a powered vehicle at speed `speed` on a slope `pitch` (radians).
 * Tractive force = min(te, power / speed); resistance from rolling, air and gradient.
 * mode selects the resistance coefficients.
 */
export function tractionAccel(mode, power, te, massT, units, speed, pitch) {
  const m = massT * 1000;
  if (m <= 0) return 0;
  const v = speed > 0.5 ? speed : 0.5;
  let f = power * 1000 / v;
  const teN = te * 1000;
  if (f > teN) f = teN;
  let roll, air;
  if (mode === MODE.RAIL) { roll = 0.0018; air = 0.6 * (6 + units); }
  else if (mode === MODE.TRAM) { roll = 0.004; air = 1.2; }
  else { roll = 0.012; air = 0.5; }
  const r = m * G_ACC * roll + air * speed * speed + m * G_ACC * Math.sin(pitch);
  return (f - r) / (m * 1.06);
}

/** Simple power-to-weight curve for ships: full acceleration at rest, fading towards top speed. */
export function shipAccel(power, massT, speed, top) {
  const a0 = Math.min(0.25, Math.max(0.04, power / Math.max(1, massT) * 0.02));
  const r = top > 0 ? speed / top : 1;
  return a0 * (1 - r * r);
}

/**
 * Seconds from 0 to 50 km/h (or to 95% of top speed when that is lower) on level ground, empty,
 * in physical time.
 */
export function accelTime(s) {
  if (!s.ok || s.power <= 0) return 0;
  const target = Math.min(kmh(50), kmh(s.topSpeed) * 0.95);
  let v = 0, t = 0;
  const dt = 0.25, n = s.models.length;
  while (v < target && t < 900) {
    let a;
    if (s.mode === MODE.WATER) a = shipAccel(s.power, s.weight, v, kmh(s.topSpeed));
    else if (s.mode === MODE.AIR) a = 2.2;
    else a = tractionAccel(s.mode, s.power, s.te, s.weight, n, v, 0);
    if (a <= 1e-4) return 0;
    v += a * dt;
    t += dt;
  }
  return Math.round(t * 10) / 10;
}
