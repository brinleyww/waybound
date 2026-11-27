// Industries (SPEC 7.6): creation from world.industrySites, daily production along the chains,
// monthly statistics and level changes, and the rare openings and closures over the years.

import {
  OCC, TILE, NEWS, WATER, INDUSTRY_TYPES, INDUSTRY_COUNT, INDUSTRY_LEVEL_MULT, MAX_INDUSTRY_LEVEL, MAP_EDGE_MARGIN,
  allocId, tableAdd, tableRemove, setOcc, clearOcc, markRectDirty, tileHeight, tileSlope, isBuildable,
  industryAvailable, rngFloat, rngInt, clamp01,
} from '../core/index.js';
import {
  STOCK_MONTHS, LEVEL_UP_MONTHS, LEVEL_DOWN_MONTHS, SUPPLY_GOOD, SHIP_GOOD, SHIP_BAD, INDUSTRY_EMIT,
  INDUSTRIES_PER_TOWN_MAX,
} from './data.js';

const SITE_TRIES = 80;
const SITE_GAP = 4;             // free tiles kept around a new industry
const TOWN_GAP = 10;            // tiles between a new industry and any town centre (SPEC 3.3)
const NEAR_TOWN_MAX = 30;
const IDLE_CLOSE_MONTHS = 120;  // a level 1 industry nobody ever served may close after this long
const CLOSE_CHANCE = 0.03;      // per year, once idle that long
const FOUND_CHANCE = 0.012;     // per year and unit of placement weight, while the map has room

export function createIndustries(ctx) {
  const { sim, state } = ctx;
  const world = state.world, cal = state.calendar, econ = state.econ, rng = state.rng;
  const counts = new Int32Array(INDUSTRY_COUNT);
  const levelEvent = { industry: 0, level: 0, dir: 0 };
  const listEvent = { industry: 0 };
  const newsEvent = { kind: NEWS.INDUSTRY, text: '', ref: null, x: -1, z: -1 };

  function zeros(n) { return new Array(n).fill(0); }

  function nearestTown(tx, ty) {
    const towns = state.towns;
    let best = 0, bestD = Infinity;
    for (let id = 1; id < towns.length; id++) {
      const t = towns[id];
      if (!t) continue;
      const d = Math.max(Math.abs(t.tx - tx), Math.abs(t.ty - ty));
      if (d < bestD) { bestD = d; best = id; }
    }
    return best;
  }

  function uniqueName(base) {
    const list = state.industries;
    let n = 1, name = base;
    for (;;) {
      let taken = false;
      for (let id = 1; id < list.length; id++) if (list[id] && list[id].name === name) { taken = true; break; }
      if (!taken) return name;
      name = base + ' ' + (++n);
    }
  }

  function post(ind, text) {
    newsEvent.text = text;
    newsEvent.ref = { kind: 'industry', id: ind.id };
    newsEvent.x = ind.x; newsEvent.z = ind.z;
    sim.emit('news', newsEvent);
  }

  /** Create an industry on a free, buildable footprint (tx, ty = NW tile after rotation). */
  function add(type, tx, ty, rot, level) {
    const def = INDUSTRY_TYPES[type];
    const w = rot & 1 ? def.h : def.w, h = rot & 1 ? def.w : def.h;
    sim.api.world.flattenRect(tx, ty, w, h);
    const town = nearestTown(tx + (w >> 1), ty + (h >> 1));
    const nIn = def.inputs.length + def.optional.length, nOut = def.outputs.length;
    const ind = {
      id: allocId(state, 'industry'), type, name: '', tx, ty, w, h, rot,
      x: (tx + w / 2) * TILE, y: tileHeight(world, tx, ty), z: (ty + h / 2) * TILE,
      level: level || 1, inStock: zeros(nIn), outStock: zeros(nOut), made: zeros(nOut), lastMade: zeros(nOut),
      sent: zeros(nOut), lastSent: zeros(nOut), got: zeros(nIn), lastGot: zeros(nIn),
      shipped: 0, supplied: def.inputs.length === 0 ? 1 : 0, trend: 0, town, year: cal.year,
      good: 0, bad: 0, idle: 0,
    };
    ind.name = uniqueName((town ? state.towns[town].name + ' ' : '') + def.name);
    tableAdd(state.industries, ind);
    for (let y = ty; y < ty + h; y++) for (let x = tx; x < tx + w; x++) setOcc(state, x, y, OCC.INDUSTRY, ind.id);
    markRectDirty(state, 'buildings', tx, ty, tx + w - 1, ty + h - 1);
    state.ver.industries++;
    econ.indListVer++;
    ctx.sinkGen++;
    return ind;
  }

  /** New game: industries are placed before the towns exist, so they get their town and name afterwards. */
  function nameAll() {
    const list = state.industries;
    for (let id = 1; id < list.length; id++) if (list[id]) list[id].name = '';
    for (let id = 1; id < list.length; id++) {
      const ind = list[id];
      if (!ind) continue;
      ind.town = nearestTown(ind.tx + (ind.w >> 1), ind.ty + (ind.h >> 1));
      ind.name = uniqueName((ind.town ? state.towns[ind.town].name + ' ' : '') + INDUSTRY_TYPES[ind.type].name);
    }
    state.ver.industries++;
  }

  function close(ind) {
    for (let y = ind.ty; y < ind.ty + ind.h; y++) for (let x = ind.tx; x < ind.tx + ind.w; x++) clearOcc(state, x, y);
    markRectDirty(state, 'buildings', ind.tx, ind.ty, ind.tx + ind.w - 1, ind.ty + ind.h - 1);
    tableRemove(state.industries, ind.id);
    state.ver.industries++;
    econ.indListVer++;
    ctx.sinkGen++;
    listEvent.industry = ind.id;
    sim.emit('industry:closed', listEvent);
    post(ind, ind.name + ' has closed down for lack of transport.');
  }

  /** Stock of one input an industry holds before it stops asking for more. */
  function inputCap(ind, def, i) {
    const q = i < def.inputs.length ? def.inputs[i] : def.optional[i - def.inputs.length];
    return STOCK_MONTHS * def.base * INDUSTRY_LEVEL_MULT[ind.level] * q.per;
  }

  /**
   * System 400, once per day: turn inputs into outputs (SPEC 7.6). A raw producer whose store is
   * full stops producing. A processor keeps working whatever it is sent, so deliveries along a
   * chain never back up; output nobody collects beyond its store is lost.
   */
  function daily(ind) {
    const def = INDUSTRY_TYPES[ind.type];
    const full = def.base * INDUSTRY_LEVEL_MULT[ind.level] / 30;       // batches per day at full supply
    const inputs = def.inputs, outputs = def.outputs, optional = def.optional;
    const raw = inputs.length === 0;
    let batches = full;
    if (raw) {
      for (let o = 0; o < outputs.length; o++) {
        const room = (STOCK_MONTHS * 30 * full * outputs[o].per - ind.outStock[o]) / outputs[o].per;
        if (room < batches) batches = room;
      }
    }
    for (let i = 0; i < inputs.length; i++) {
      const can = ind.inStock[i] / inputs[i].per;
      if (can < batches) batches = can;
      // Deliveries past the store are paid for but cannot be kept.
      const cap = 1.5 * inputCap(ind, def, i);
      if (ind.inStock[i] > cap) ind.inStock[i] = cap;
    }
    if (!(batches > 1e-6)) return;
    let boost = 1;
    for (let k = 0; k < optional.length; k++) {
      const i = inputs.length + k, need = batches * optional[k].per;
      if (ind.inStock[i] >= need) { ind.inStock[i] -= need; boost += optional[k].boost; }
    }
    for (let i = 0; i < inputs.length; i++) {
      const left = ind.inStock[i] - batches * inputs[i].per;
      ind.inStock[i] = left > 1e-9 ? left : 0;
    }
    for (let o = 0; o < outputs.length; o++) {
      const amount = batches * outputs[o].per * boost;
      ind.made[o] += amount;
      const store = STOCK_MONTHS * 30 * full * outputs[o].per;
      const next = ind.outStock[o] + amount;
      ind.outStock[o] = raw || next <= store ? next : Math.max(ind.outStock[o], store);
    }
    if (def.emissions > 0) ctx.poll.add(ind.x, ind.z, def.emissions * INDUSTRY_LEVEL_MULT[ind.level] * INDUSTRY_EMIT * batches / full);
  }

  /** System 440, once per month: statistics, good and bad months, level changes. */
  function monthly(ind) {
    const def = INDUSTRY_TYPES[ind.type], nIn = def.inputs.length;
    const full = def.base * INDUSTRY_LEVEL_MULT[ind.level];
    let made = 0, sent = 0;
    for (let o = 0; o < def.outputs.length; o++) { made += ind.made[o]; sent += ind.sent[o]; }
    let supplied = 1;
    if (nIn > 0) {
      let got = 1;
      for (let i = 0; i < nIn; i++) got = Math.min(got, ind.got[i] / (full * def.inputs[i].per));
      supplied = clamp01(Math.max(got, ind.made[0] / (full * def.outputs[0].per)));
    }
    const shipped = made > 0 ? Math.min(1, sent / made) : sent > 0 ? 1 : 0;
    ind.supplied += (supplied - ind.supplied) * 0.35;
    ind.shipped += (shipped - ind.shipped) * 0.35;
    ind.idle = sent > 0 ? 0 : ind.idle + 1;
    // Judged on the smoothed shares: vehicles call in bursts, so single months swing widely.
    if (ind.supplied >= SUPPLY_GOOD && ind.shipped >= SHIP_GOOD) { ind.good++; ind.bad = 0; }
    else if (ind.shipped < SHIP_BAD) { ind.bad++; if (ind.good > 0) ind.good--; }
    else if (ind.bad > 0) ind.bad--;

    let dir = 0;
    if (ind.good >= LEVEL_UP_MONTHS && ind.level < MAX_INDUSTRY_LEVEL) { dir = 1; ind.good = 0; }
    else if (ind.bad >= LEVEL_DOWN_MONTHS && ind.level > 1) { dir = -1; ind.bad = 0; }
    if (dir !== 0) {
      ind.level += dir;
      state.ver.industries++;
      markRectDirty(state, 'buildings', ind.tx, ind.ty, ind.tx + ind.w - 1, ind.ty + ind.h - 1);
      levelEvent.industry = ind.id; levelEvent.level = ind.level; levelEvent.dir = dir;
      sim.emit('industry:level', levelEvent);
      post(ind, dir > 0 ? ind.name + ' is expanding production.' : ind.name + ' has cut back production.');
    }
    ind.trend = dir !== 0 ? dir : ind.good >= 3 ? 1 : ind.bad >= 6 && ind.level > 1 ? -1 : 0;

    for (let o = 0; o < def.outputs.length; o++) {
      ind.lastMade[o] = ind.made[o]; ind.made[o] = 0;
      ind.lastSent[o] = ind.sent[o]; ind.sent[o] = 0;
    }
    for (let i = 0; i < ind.got.length; i++) { ind.lastGot[i] = ind.got[i]; ind.got[i] = 0; }
  }

  // ------------------------------------------------------------------------------ openings and closures
  function siteFree(tx, ty, w, h) {
    const n = world.size, m = MAP_EDGE_MARGIN + 1, towns = state.towns;
    if (tx - SITE_GAP < m || ty - SITE_GAP < m || tx + w + SITE_GAP >= n - m || ty + h + SITE_GAP >= n - m) return false;
    for (let y = ty - SITE_GAP; y < ty + h + SITE_GAP; y++) {
      for (let x = tx - SITE_GAP; x < tx + w + SITE_GAP; x++) {
        const inside = x >= tx && y >= ty && x < tx + w && y < ty + h;
        if (inside) { if (!isBuildable(world, x, y)) return false; continue; }
        const occ = world.occ[y * n + x];
        if (occ === OCC.INDUSTRY || occ === OCC.BUILDING || occ === OCC.STATION || occ === OCC.DEPOT) return false;
      }
    }
    const cx = tx + (w >> 1), cy = ty + (h >> 1);
    for (let id = 1; id < towns.length; id++) {
      const t = towns[id];
      if (t && Math.max(Math.abs(t.tx - cx), Math.abs(t.ty - cy)) < Math.max(TOWN_GAP, t.radius + 5)) return false;
    }
    return true;
  }

  /** The placement preference of the type, honoured for the first half of the tries. */
  function siteFits(def, tx, ty, w, h) {
    const cx = tx + (w >> 1), cy = ty + (h >> 1);
    if (def.site === 'forest') return world.forest[cy * world.size + cx] > 0;
    if (def.site === 'hills') return tileHeight(world, cx, cy) > world.heightMin + 0.3 * (world.heightMax - world.heightMin);
    if (def.site === 'flat') return tileSlope(world, cx, cy) <= 1;
    return true;
  }

  function found(def) {
    const n = world.size, towns = state.towns;
    let townCount = 0;
    for (let id = 1; id < towns.length; id++) if (towns[id]) townCount++;
    for (let attempt = 0; attempt < SITE_TRIES; attempt++) {
      const rot = rngInt(rng, 4), w = rot & 1 ? def.h : def.w, h = rot & 1 ? def.w : def.h;
      let tx, ty;
      if (def.site === 'near_town' && townCount > 0) {
        let pick = rngInt(rng, townCount), town = null;
        for (let id = 1; id < towns.length; id++) if (towns[id] && pick-- === 0) { town = towns[id]; break; }
        tx = town.tx + rngInt(rng, 2 * NEAR_TOWN_MAX + 1) - NEAR_TOWN_MAX;
        ty = town.ty + rngInt(rng, 2 * NEAR_TOWN_MAX + 1) - NEAR_TOWN_MAX;
      } else {
        tx = rngInt(rng, n); ty = rngInt(rng, n);
      }
      if (tx < 0 || ty < 0 || tx + w > n || ty + h > n) continue;
      if (world.water[ty * n + tx] !== WATER.NONE) continue;
      if (attempt < SITE_TRIES / 2 && !siteFits(def, tx, ty, w, h)) continue;
      if (!siteFree(tx, ty, w, h)) continue;
      const ind = add(def.id, tx, ty, rot, 1);
      listEvent.industry = ind.id;
      sim.emit('industry:added', listEvent);
      post(ind, 'A new ' + def.name.toLowerCase() + ' has opened: ' + ind.name + '.');
      return ind;
    }
    return null;
  }

  function inputsAvailable(def) {
    for (let i = 0; i < def.inputs.length; i++) {
      let any = false;
      for (let t = 0; t < INDUSTRY_COUNT && !any; t++) {
        if (counts[t] > 0 && INDUSTRY_TYPES[t].outputs.some((o) => o.cargo === def.inputs[i].cargo)) any = true;
      }
      if (!any) return false;
    }
    return true;
  }

  /** calendar:year: close what nobody ever served, open the types the new year brings. */
  function yearly() {
    const list = state.industries, towns = state.towns, year = cal.year, cov = ctx.cov;
    let total = 0, townCount = 0;
    counts.fill(0);
    for (let id = 1; id < list.length; id++) if (list[id]) { counts[list[id].type]++; total++; }
    for (let id = 1; id < towns.length; id++) if (towns[id]) townCount++;
    cov.ensure();
    for (let id = 1; id < list.length; id++) {
      const ind = list[id];
      if (!ind || ind.level > 1 || ind.idle < IDLE_CLOSE_MONTHS || counts[ind.type] < 2) continue;
      if (cov.indSt[id] && cov.indSt[id].length > 0) continue;
      if (rngFloat(rng) < CLOSE_CHANCE) { counts[ind.type]--; total--; close(ind); }
    }
    const density = state.options.industryDensity;
    const room = townCount * INDUSTRIES_PER_TOWN_MAX * (0.4 + 1.2 * density);
    for (let t = 0; t < INDUSTRY_COUNT; t++) {
      const def = INDUSTRY_TYPES[t];
      if (!industryAvailable(t, world.climate, year) || !inputsAvailable(def)) continue;
      let n = 0;
      if (counts[t] === 0 && def.yearFrom === year) n = Math.max(1, Math.round(townCount * (0.3 + density) * def.weight / 20));
      else if (total < room && rngFloat(rng) < FOUND_CHANCE * def.weight) n = 1;
      for (let k = 0; k < n; k++) if (found(def)) { counts[t]++; total++; }
    }
  }

  return { add, nameAll, daily, monthly, yearly, inputCap, found, close };
}
