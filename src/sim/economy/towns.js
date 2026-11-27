// Towns (SPEC 7.6): creation from world.townSites, the street grid that grows over time, zoned
// buildings with levels, goods demand, growth factors, implicit traffic and territory lookups.
//
// Layout model: a town owns an axis-aligned street grid with spacing (gx, gy) around its centre.
// A "segment" joins two neighbouring grid junctions and is built with one 'road.build' command
// (owner TOWN). Tiles on grid lines are kept free for streets; every other tile next to a street
// is a "lot" for one building. With one spacing equal to 3 every block is two lots deep, so every
// lot fronts a street. town.open is the frontier of segments that may be built next and town.lots
// the free lots; both live in the state, so growth after loading continues exactly as before.

import {
  OCC, OWNER, ZONE, WATER, TFLAG, NEWS, TILE, MAX_BUILDING_LEVEL, BUILD_MAX_SLOPE, POLLUTION_CELL, MAP_EDGE_MARGIN,
  ROAD_TYPES, ROAD_TYPE, allocId, tableAdd, tableRemove, rngFloat, rngInt, isBuildable, tileHeight, townGoods,
  clamp01, DX4, DY4,
} from '../core/index.js';
import {
  buildingPop, START_POP_MIN, START_POP_MAX, TRIP_DAYS, TOWN_MILESTONES, TOWN_MAX_RADIUS, DEMAND_RATE, GROWTH,
  demandSlots, levelYearCap, carEra, heatingEra, TOWN_GRIDS, COM_JOBS_PER_RES, IND_JOBS_PER_RES, TOWN_EMIT_RES,
  TOWN_EMIT_IND, TOWN_STORE_MONTHS,
} from './data.js';
import { createOrganic } from './organic.js';

const STREET_MAX_STEP = 1.5;    // metres of height change per tile a new street accepts
const STREET_MAX_DEV = 2.5;     // metres a tile may sit off the straight grade (more would need a bridge or cutting)
const WIDE_TOWN_POP = 1200;     // towns this large build their two main streets one size wider
const LOW_LOTS = 6;             // a growing town extends its streets when fewer free lots remain
const GROW_UNIT = 6;            // residents of pending growth that trigger one building action
const MAX_ACTIONS = 6;          // building actions per town per month
const JOB_ACTION = 3;           // pending growth used up by a commercial or industrial action
const NEW_BUILDING_SHARE = 0.35; // growth that goes into new buildings while existing ones can still be raised
const GROW_BANK = 400;          // pending growth a town may bank while it has no room
const ZONE_HEADROOM = 60;       // residents' worth of jobs a town may build ahead of its housing

const segKey = (i, j, axis) => (i + 32) | ((j + 32) << 6) | (axis << 12);
const mod = (v, m) => ((v % m) + m) % m;

export function createTowns(ctx) {
  const { sim, state } = ctx;
  const world = state.world, b = state.buildings, cal = state.calendar, econ = state.econ, rng = state.rng;
  const newsEvent = { kind: NEWS.TOWN, text: '', ref: null, x: -1, z: -1 };
  const grewEvent = { town: 0, pop: 0 };
  let streetRoads = 0;            // out-parameter of streetCheck: tiles of the segment that are road already
  let cells = null, cellDist = null, cellGen = -1, territoryGen = 0;
  let plan = null;                // while a town is being created: the size it is laid out for
  const organic = createOrganic(ctx);

  function onGrid(town, x, y) { return mod(x - town.tx, town.gx) === 0 || mod(y - town.ty, town.gy) === 0; }
  function cheb(town, x, y) { return Math.max(Math.abs(x - town.tx), Math.abs(y - town.ty)); }

  // ------------------------------------------------------------------------------ streets
  /** 0 = cannot be a street, 1 = can be built, 2 = every tile is a road already. */
  function streetCheck(ax, ay, bx, by) {
    const n = world.size, m = MAP_EDGE_MARGIN + 1;
    streetRoads = 0;
    if (ax < m || ay < m || bx < m || by < m || ax >= n - m || ay >= n - m || bx >= n - m || by >= n - m) return 0;
    const sx = Math.sign(bx - ax), sy = Math.sign(by - ay), len = Math.max(Math.abs(bx - ax), Math.abs(by - ay));
    const h0 = tileHeight(world, ax, ay), h1 = tileHeight(world, bx, by);
    let prev = h0;
    for (let k = 0; k <= len; k++) {
      const x = ax + sx * k, y = ay + sy * k, ti = y * n + x, occ = world.occ[ti];
      if (world.water[ti] !== WATER.NONE || (world.tflags[ti] & (TFLAG.NO_BUILD | TFLAG.BRIDGE_ABOVE))) return 0;
      if (occ === OCC.ROAD) streetRoads++; else if (occ !== OCC.NONE) return 0;
      const h = tileHeight(world, x, y);
      if (Math.abs(h - prev) > STREET_MAX_STEP || Math.abs(h - (h0 + (h1 - h0) * k / len)) > STREET_MAX_DEV) return 0;
      prev = h;
    }
    return streetRoads === len + 1 ? 2 : 1;
  }

  function isRoad(x, y) {
    const n = world.size;
    return x >= 0 && y >= 0 && x < n && y < n && world.occ[y * n + x] === OCC.ROAD;
  }

  function pushOpen(town, i, j, axis) {
    const hi = axis === 0 ? i + 1 : i, hj = axis === 1 ? j + 1 : j;
    if (Math.max(Math.abs(i), Math.abs(hi)) * town.gx > TOWN_MAX_RADIUS) return;
    if (Math.max(Math.abs(j), Math.abs(hj)) * town.gy > TOWN_MAX_RADIUS) return;
    const key = segKey(i, j, axis);
    if (town.open.indexOf(key) >= 0) return;
    const ax = town.tx + i * town.gx, ay = town.ty + j * town.gy;
    if (isRoad(ax, ay) && isRoad(ax + (axis === 0 ? 1 : 0), ay + (axis === 1 ? 1 : 0))
      && isRoad(town.tx + hi * town.gx, town.ty + hj * town.gy)) return;
    town.open.push(key);
  }

  function pushAround(town, i, j) {
    pushOpen(town, i, j, 0); pushOpen(town, i - 1, j, 0); pushOpen(town, i, j, 1); pushOpen(town, i, j - 1, 1);
  }

  function addLots(town, x, y) {
    const n = world.size, lots = town.lots, m = MAP_EDGE_MARGIN;
    for (let d = 0; d < 4; d++) {
      const nx = x + DX4[d], ny = y + DY4[d];
      if (nx < m || ny < m || nx >= n - m || ny >= n - m || onGrid(town, nx, ny)) continue;
      const ti = ny * n + nx;
      if (world.occ[ti] !== OCC.NONE || world.water[ti] !== WATER.NONE || lots.indexOf(ti) >= 0) continue;
      lots.push(ti);
    }
  }

  function buildSegment(town, key, wide) {
    const i = (key & 63) - 32, j = ((key >> 6) & 63) - 32, axis = key >> 12;
    const ax = town.tx + i * town.gx, ay = town.ty + j * town.gy;
    const bx = ax + (axis === 0 ? town.gx : 0), by = ay + (axis === 1 ? town.gy : 0);
    const status = streetCheck(ax, ay, bx, by);
    if (status === 0) return false;
    const len = axis === 0 ? town.gx : town.gy;
    if (status === 1) {
      const fresh = len + 1 - streetRoads;
      const main = axis === 0 ? j === 0 : i === 0;
      const medium = main && wide && cal.year >= ROAD_TYPES[ROAD_TYPE.STREET_M].yearFrom;
      const r = sim.exec({
        type: 'road.build', path: [[ax, ay], [bx, by]], roadType: medium ? 'street_m' : 'street_s', owner: OWNER.TOWN,
      });
      if (!r.ok) return false;
      town.streets += fresh;
    }
    for (let k = 0; k <= len; k++) addLots(town, ax + (axis === 0 ? k : 0), ay + (axis === 1 ? k : 0));
    pushAround(town, i, j);
    pushAround(town, axis === 0 ? i + 1 : i, axis === 1 ? j + 1 : j);
    return true;
  }

  /** Refill the frontier from the junctions that are roads today (terrain or the player may have changed things). */
  function rescan(town) {
    const reach = Math.min(TOWN_MAX_RADIUS, town.radius + 2 * Math.max(town.gx, town.gy));
    const I = Math.floor(reach / town.gx), J = Math.floor(reach / town.gy);
    for (let j = -J; j <= J; j++) {
      for (let i = -I; i <= I; i++) {
        if (isRoad(town.tx + i * town.gx, town.ty + j * town.gy)) pushAround(town, i, j);
      }
    }
    if (!isRoad(town.tx, town.ty)) pushAround(town, 0, 0);
  }

  /** Build one more street segment, nearest the centre first. @returns {boolean} */
  function expand(town, wide) {
    // Organic towns grow curved streets; the grid below remains for sims without the real network.
    if (town.organic) return organic.expand(town, wide, plan !== null ? plan.radius * 1.7 + 6 : 0, plan !== null);
    const open = town.open;
    if (open.length === 0) {
      if (town.rescan === cal.year) return false;
      town.rescan = cal.year;
      rescan(town);
    }
    for (let attempt = 0; attempt < 4 && open.length > 0; attempt++) {
      let best = 0, bestScore = Infinity;
      for (let q = 0; q < open.length; q++) {
        const key = open[q], i = (key & 63) - 32, j = ((key >> 6) & 63) - 32, axis = key >> 12;
        const mx = (i + (axis === 0 ? 0.5 : 0)) * town.gx, my = (j + (axis === 1 ? 0.5 : 0)) * town.gy;
        let score = Math.sqrt(mx * mx + my * my) + rngFloat(rng) * 5;
        if (axis === 0 ? j === 0 : i === 0) score -= 3;
        if (score < bestScore) { bestScore = score; best = q; }
      }
      const key = open[best];
      open[best] = open[open.length - 1];
      open.pop();
      if (buildSegment(town, key, wide)) return true;
    }
    return false;
  }

  // ------------------------------------------------------------------------------ buildings
  function applyPop(town, zone, delta) {
    if (zone === ZONE.RES) town.pop += delta; else if (zone === ZONE.COM) town.jobsCom += delta; else town.jobsInd += delta;
  }

  /** Tallest building the town supports at a distance from its centre. */
  function maxLevelAt(town, d) {
    const core = clamp01((plan !== null ? plan.pop : town.pop) / 8000);
    const radius = plan !== null && plan.radius > town.radius ? plan.radius : town.radius;
    const lv = 1 + Math.floor((1 - d / (radius + 3)) * (1.2 + 3.8 * core));
    const cap = Math.min(MAX_BUILDING_LEVEL, levelYearCap(cal.year));
    return lv < 1 ? 1 : lv > cap ? cap : lv;
  }

  /**
   * RES around, COM in the centre and along the two main streets, IND on the downwind edge. The lot
   * decides what suits it; the town's job balance only makes a use more or less likely.
   */
  function chooseZone(town, x, y) {
    const dx = x - town.tx, dy = y - town.ty, d = Math.max(Math.abs(dx), Math.abs(dy));
    const r = Math.max(town.radius, 6, plan !== null ? plan.radius : 0);
    const rel = d / r, downwind = (dx * DX4[econ.wind] + dy * DY4[econ.wind]) / r;
    const mainStreet = Math.abs(dx) === 1 || Math.abs(dy) === 1;
    let ind = downwind >= 0.5 && d >= 4 ? 0.75 : rel >= 0.75 ? 0.04 : 0;
    const core = rel <= 0.28;
    let com = core ? 0.85 : mainStreet && rel <= 0.8 ? 0.7 : 0.07;
    if (town.jobsInd >= IND_JOBS_PER_RES * (town.pop + ZONE_HEADROOM)) ind *= 0.2;
    if (town.jobsCom >= COM_JOBS_PER_RES * (town.pop + ZONE_HEADROOM)) com *= core ? 0.6 : 0.2;
    const u = rngFloat(rng);
    return u < ind ? ZONE.IND : u < ind + (1 - ind) * com ? ZONE.COM : ZONE.RES;
  }

  function frontRot(x, y) {
    for (let r = 0; r < 4; r++) if (isRoad(x + DX4[r], y + DY4[r])) return r;
    return -1;
  }

  /**
   * Put a building on a free lot (the nearest of three random picks, so towns stay compact).
   * @returns {number} residents added (0 for a commercial or industrial building), -1 when no lot was usable
   */
  function placeBuilding(town, initial) {
    const lots = town.lots, n = world.size;
    for (let attempt = 0; attempt < 8 && lots.length > 0; attempt++) {
      let pick = rngInt(rng, lots.length);
      for (let s = 0; s < 2; s++) {
        const other = rngInt(rng, lots.length);
        if (cheb(town, lots[other] % n, (lots[other] / n) | 0) < cheb(town, lots[pick] % n, (lots[pick] / n) | 0)) pick = other;
      }
      const ti = lots[pick], x = ti % n, y = (ti / n) | 0;
      lots[pick] = lots[lots.length - 1];
      lots.pop();
      if (!isBuildable(world, x, y, BUILD_MAX_SLOPE)) continue;
      const rot = frontRot(x, y);
      if (rot < 0) continue;
      const d = cheb(town, x, y);
      if (d > town.radius) { town.radius = d; territoryGen++; }
      const zone = chooseZone(town, x, y);
      const level = initial ? 1 + rngInt(rng, maxLevelAt(town, d)) : 1;
      const pop = buildingPop(zone, level);
      const year = initial ? Math.max(1800, cal.year - rngInt(rng, 45)) : cal.year;
      ctx.cov.addBuilding({ tx: x, ty: y, zone, level, town: town.id, style: rngInt(rng, 256), rot, pop, year });
      town.zoneCount[zone]++;
      applyPop(town, zone, pop);
      return zone === ZONE.RES ? pop : 0;
    }
    return -1;
  }

  /** Index of a random building of the town (rejection sampling over its extent), or -1. */
  function sampleBuilding(town, zone, tries) {
    const n = world.size, r = town.radius, span = 2 * r + 1;
    for (let t = 0; t < tries; t++) {
      const x = town.tx - r + rngInt(rng, span), y = town.ty - r + rngInt(rng, span);
      if (x < 0 || y < 0 || x >= n || y >= n) continue;
      const ti = y * n + x;
      if (world.occ[ti] !== OCC.BUILDING) continue;
      const i = world.occId[ti];
      if (b.town[i] === town.id && b.level[i] !== 0 && (zone < 0 || b.zone[i] === zone)) return i;
    }
    return -1;
  }

  /** Raise one building a level. @returns {number} residents added (0 for jobs), -1 when none could grow */
  function upgrade(town, zone) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const i = sampleBuilding(town, zone, 6);
      if (i < 0) continue;
      const level = b.level[i];
      if (level >= maxLevelAt(town, cheb(town, b.tx[i], b.ty[i]))) continue;
      const z = b.zone[i], before = b.pop[i], after = buildingPop(z, level + 1);
      ctx.cov.changeBuilding(i, level + 1, after, cal.year);
      applyPop(town, z, after - before);
      return z === ZONE.RES ? after - before : 0;
    }
    return -1;
  }

  /** Remove a building (shrinking town or bulldozer) and hand its lot back to the town. */
  function removeBuilding(i) {
    if (i < 0 || i >= b.count || b.level[i] === 0) return false;
    const town = state.towns[b.town[i]], zone = b.zone[i], pop = b.pop[i], ti = b.ty[i] * world.size + b.tx[i];
    ctx.cov.removeBuilding(i);
    if (town) {
      town.zoneCount[zone]--;
      applyPop(town, zone, -pop);
      if ((town.organic || !onGrid(town, b.tx[i], b.ty[i])) && town.lots.indexOf(ti) < 0) town.lots.push(ti);
    }
    return true;
  }

  /** Lose some housing. @returns {number} residents removed */
  function shrink(town) {
    const i = sampleBuilding(town, ZONE.RES, 10);
    if (i < 0) return 0;
    const level = b.level[i], before = b.pop[i];
    if (level > 1) {
      const after = buildingPop(ZONE.RES, level - 1);
      ctx.cov.changeBuilding(i, level - 1, after, b.year[i]);
      town.pop -= before - after;
      return before - after;
    }
    if (cheb(town, b.tx[i], b.ty[i]) < town.radius * 0.5) return 0;
    removeBuilding(i);
    return before;
  }

  // ------------------------------------------------------------------------------ demand
  function demandNeed(town, cargo) { return Math.max(1, Math.round(DEMAND_RATE[cargo] * town.pop / 100)); }

  /** Add goods until the town demands as many as its size allows (2 to 4, from what the climate and year offer). */
  function updateDemand(town) {
    const want = demandSlots(town.pop);
    if (town.demand.length >= want) return;
    const goods = townGoods(world.climate, cal.year);
    while (town.demand.length < want) {
      const missing = goods.filter((c) => !town.demand.some((d) => d.cargo === c));
      if (missing.length === 0) break;
      const cargo = missing[rngInt(rng, missing.length)];
      town.demand.push({ cargo, need: demandNeed(town, cargo), got: 0, lastGot: 0, sat: 0, store: 0 });
      ctx.sinkGen++;
    }
  }

  // ------------------------------------------------------------------------------ creation
  /** Create one town with streets and buildings. Yields now and then so the caller can show progress. */
  function* create(site) {
    const grid = TOWN_GRIDS[rngInt(rng, TOWN_GRIDS.length)];
    const town = {
      id: allocId(state, 'town'), name: site.name, tx: site.tx, ty: site.ty, pop: 0, zoneCount: [0, 0, 0], radius: 0,
      demand: [], growth: { rate: 0, pax: 0, goods: 0, reach: 0, emissions: 0, traffic: 0 },
      paxMade: 0, paxMoved: 0, lastPaxMade: 0, lastPaxMoved: 0, rating: 0.3, traffic: 0, emissions: 0, history: [],
      jobsCom: 0, jobsInd: 0, gx: grid[0], gy: grid[1], streets: 0, lots: [], open: [], growAcc: 0, milestone: 0,
      rescan: 0, penalty: 0, organic: organic.available() && state.options.gridTowns !== true, tips: [],
    };
    tableAdd(state.towns, town);
    const target = Math.round(START_POP_MIN + (START_POP_MAX - START_POP_MIN) * clamp01(site.size));
    const wide = target >= WIDE_TOWN_POP;
    plan = { pop: target, radius: 0.36 * Math.sqrt(target) };
    if (!town.organic) pushAround(town, 0, 0);
    let stuck = 0, built = 0;
    for (let guard = 0; guard < 20000 && town.pop < target && stuck < (town.organic ? 40 : 3); guard++) {
      if (town.lots.length < (town.organic ? 22 : LOW_LOTS)) {
        if (expand(town, wide)) { stuck = 0; if (++built % 8 === 0) yield town; } else if (town.lots.length === 0) stuck++;
      }
      if (town.lots.length > 0) placeBuilding(town, true);
    }
    plan = null;
    if (town.pop <= 0) {
      // Nothing could be built at this site (blocked centre): the map goes without this town.
      tableRemove(state.towns, town.id);
      return null;
    }
    while (town.milestone < TOWN_MILESTONES.length && town.pop >= TOWN_MILESTONES[town.milestone]) town.milestone++;
    updateDemand(town);
    town.traffic = trafficOf(town, 0);
    town.history.push(town.pop);
    state.ver.towns++;
    territoryGen++;
    return town;
  }

  // ------------------------------------------------------------------------------ monthly update
  function trafficOf(town, pax) {
    const density = town.pop / Math.max(20, town.streets);
    return clamp01(carEra(cal.year) * density / 28 * (1.15 - 0.75 * pax));
  }

  function meanPollution(town) {
    const cps = econ.pollutionCells, p = econ.pollution, r = town.radius + 2;
    const x0 = Math.max(0, ((town.tx - r) / POLLUTION_CELL) | 0), x1 = Math.min(cps - 1, ((town.tx + r) / POLLUTION_CELL) | 0);
    const y0 = Math.max(0, ((town.ty - r) / POLLUTION_CELL) | 0), y1 = Math.min(cps - 1, ((town.ty + r) / POLLUTION_CELL) | 0);
    let sum = 0, count = 0;
    for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) { sum += p[cy * cps + cx]; count++; }
    return count > 0 ? sum / count : 0;
  }

  /** Households and local industry pollute the cells the town covers. */
  function emit(town) {
    const cps = econ.pollutionCells, p = econ.pollution, r = town.radius;
    const x0 = Math.max(0, ((town.tx - r) / POLLUTION_CELL) | 0), x1 = Math.min(cps - 1, ((town.tx + r) / POLLUTION_CELL) | 0);
    const y0 = Math.max(0, ((town.ty - r) / POLLUTION_CELL) | 0), y1 = Math.min(cps - 1, ((town.ty + r) / POLLUTION_CELL) | 0);
    const count = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (count <= 0) return;
    const add = (town.pop * heatingEra(cal.year) * TOWN_EMIT_RES + town.jobsInd * TOWN_EMIT_IND) / count;
    for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) p[cy * cps + cx] += add;
  }

  /** How residents see the passenger service: coverage times the rating of the stations covering them. */
  function serviceRating(town, coverage) {
    const cov = ctx.cov, list = cov.townPax[town.id];
    if (!list) return 0;
    let sum = 0, weight = 0;
    for (let q = 0; q < list.length; q++) {
      const e = cov.st[list[q]], se = econ.stations[list[q]];
      const k = e ? e.towns.indexOf(town.id) : -1;
      if (k < 0 || !se) continue;
      sum += se.rating * e.res[k]; weight += e.res[k];
    }
    return weight > 0 ? coverage * sum / weight : 0;
  }

  function reachOf(town) {
    const links = econ.links, towns = state.towns;
    let pop = 0, count = 0;
    for (let q = 0; q < links.length; q++) {
      const other = links[q].a === town.id ? links[q].b : links[q].b === town.id ? links[q].a : 0;
      if (other > 0 && towns[other]) { pop += towns[other].pop; count++; }
    }
    if (count === 0) return 0;
    return clamp01(Math.sqrt(pop / (2 * town.pop + 3000)) * (0.7 + 0.1 * Math.min(3, count)));
  }

  /** Turn pending growth into buildings: taller ones where the town allows, new ones and new streets when it is full. */
  function grow(town) {
    let actions = 0, dense = false;
    while (town.growAcc >= GROW_UNIT && actions < MAX_ACTIONS) {
      actions++;
      const needCom = town.jobsCom < COM_JOBS_PER_RES * town.pop, needInd = town.jobsInd < IND_JOBS_PER_RES * town.pop;
      let gained = -1;
      if (town.lots.length > 0 && rngFloat(rng) < NEW_BUILDING_SHARE) gained = placeBuilding(town, false);
      if (gained < 0) {
        const jobs = (needCom || needInd) && rngFloat(rng) < 0.4;
        gained = upgrade(town, jobs ? (needCom ? ZONE.COM : ZONE.IND) : ZONE.RES);
        if (gained < 0) dense = true;
      }
      if (gained < 0 && town.lots.length > 0) gained = placeBuilding(town, false);
      if (gained < 0) break;
      town.growAcc -= Math.max(gained, JOB_ACTION);
    }
    if (town.growAcc > 0 && town.lots.length < LOW_LOTS && (dense || town.lots.length === 0)) expand(town, town.pop >= WIDE_TOWN_POP);
    for (let cuts = 0; cuts < 2 && town.growAcc <= -GROW_UNIT; cuts++) {
      const lost = shrink(town);
      if (lost <= 0) break;
      town.growAcc += lost;
    }
    if (town.growAcc > GROW_BANK) town.growAcc = GROW_BANK; else if (town.growAcc < -GROW_BANK) town.growAcc = -GROW_BANK;
  }

  /** System 430: one town's month (demand, growth factors, growth, traffic, emissions, milestones). */
  function monthly(town) {
    const g = town.growth, pop = Math.max(1, town.pop);
    let sat = 0;
    for (let q = 0; q < town.demand.length; q++) {
      // Shops keep what they cannot sell this month, so goods arriving in big loads still count.
      const d = town.demand[q], avail = d.got + d.store, used = Math.min(avail, d.need);
      d.sat += (used / d.need - d.sat) * 0.3;
      d.store = Math.min(avail - used, TOWN_STORE_MONTHS * d.need);
      d.lastGot = d.got; d.got = 0;
      sat += d.sat;
    }
    g.goods = town.demand.length > 0 ? sat / town.demand.length : 0;

    ctx.cov.ensure();
    const coverage = clamp01(ctx.cov.townRes[town.id] / pop);
    const quality = town.paxMade > 0 ? Math.min(1, town.paxMoved / town.paxMade) : 0;
    const era = clamp01((cal.year - 1850) / 150);
    const volume = clamp01(town.paxMoved / (pop * 30 / TRIP_DAYS * (0.03 + 0.12 * era)));
    g.pax += (clamp01(0.35 * coverage * quality + 0.65 * Math.sqrt(volume)) - g.pax) * 0.35;
    town.lastPaxMade = town.paxMade; town.lastPaxMoved = town.paxMoved;
    town.paxMade = 0; town.paxMoved = 0;

    g.reach = reachOf(town);
    emit(town);
    town.emissions = clamp01(meanPollution(town));
    g.emissions = town.emissions;
    town.traffic = trafficOf(town, g.pax);
    g.traffic = town.traffic;
    town.penalty *= 0.9;
    town.rating = clamp01(0.3 + 0.7 * serviceRating(town, coverage) - town.penalty);

    let rate = GROWTH.base + GROWTH.pax * g.pax + GROWTH.goods * g.goods + GROWTH.reach * g.reach
      - GROWTH.emissions * g.emissions - GROWTH.traffic * g.traffic - 0.002 * town.penalty;
    rate *= sim.difficulty.townGrowth / (1 + town.pop / GROWTH.sizeDamp);
    if (rate < GROWTH.min) rate = GROWTH.min;
    g.rate = rate;
    town.growAcc += Math.max(50, town.pop) * rate;
    grow(town);
    // Next month's needs follow the population the town has now.
    for (let q = 0; q < town.demand.length; q++) town.demand[q].need = demandNeed(town, town.demand[q].cargo);
    updateDemand(town);

    while (town.milestone < TOWN_MILESTONES.length && town.pop >= TOWN_MILESTONES[town.milestone]) {
      const reached = TOWN_MILESTONES[town.milestone++];
      grewEvent.town = town.id; grewEvent.pop = town.pop;
      sim.emit('town:grew', grewEvent);
      newsEvent.text = town.name + ' has grown to ' + reached.toLocaleString('en-US') + ' residents.';
      newsEvent.ref = { kind: 'town', id: town.id };
      newsEvent.x = (town.tx + 0.5) * TILE; newsEvent.z = (town.ty + 0.5) * TILE;
      sim.emit('news', newsEvent);
    }
  }

  /** calendar:year. */
  function yearly() {
    const towns = state.towns;
    for (let id = 1; id < towns.length; id++) if (towns[id]) towns[id].history.push(towns[id].pop);
  }

  // ------------------------------------------------------------------------------ territory
  /** Id of the town whose territory contains the tile, or 0. */
  function townAt(tx, ty) {
    const n = world.size, towns = state.towns;
    if (!(tx >= 0 && ty >= 0 && tx < n && ty < n)) return 0;
    const ti = ty * n + tx;
    if (world.occ[ti] === OCC.BUILDING) return b.town[world.occId[ti]];
    let best = 0, bestD = Infinity;
    for (let id = 1; id < towns.length; id++) {
      const t = towns[id];
      if (!t) continue;
      const d = cheb(t, tx, ty);
      if (d <= t.radius + 3 && d < bestD) { bestD = d; best = id; }
    }
    return best;
  }

  function territory() {
    const cps = econ.pollutionCells, towns = state.towns;
    if (cells === null || cells.length !== cps * cps) { cells = new Uint8Array(cps * cps); cellDist = new Float32Array(cps * cps); }
    cells.fill(0); cellDist.fill(Infinity);
    for (let id = 1; id < towns.length && id < 256; id++) {
      const t = towns[id];
      if (!t) continue;
      const r = t.radius + 2 + POLLUTION_CELL / 2;
      const x0 = Math.max(0, ((t.tx - r) / POLLUTION_CELL) | 0), x1 = Math.min(cps - 1, ((t.tx + r) / POLLUTION_CELL) | 0);
      const y0 = Math.max(0, ((t.ty - r) / POLLUTION_CELL) | 0), y1 = Math.min(cps - 1, ((t.ty + r) / POLLUTION_CELL) | 0);
      for (let cy = y0; cy <= y1; cy++) {
        for (let cx = x0; cx <= x1; cx++) {
          const d = Math.max(Math.abs((cx + 0.5) * POLLUTION_CELL - t.tx), Math.abs((cy + 0.5) * POLLUTION_CELL - t.ty));
          const c = cy * cps + cx;
          if (d <= r && d < cellDist[c]) { cellDist[c] = d; cells[c] = id; }
        }
      }
    }
    cellGen = territoryGen;
  }

  /** 0..1 implicit private road traffic at a tile. O(1). */
  function trafficAt(tx, ty) {
    if (cellGen !== territoryGen) territory();
    const cps = econ.pollutionCells;
    const cx = (tx / POLLUTION_CELL) | 0, cy = (ty / POLLUTION_CELL) | 0;
    if (!(cx >= 0 && cy >= 0 && cx < cps && cy < cps)) return 0;
    const id = cells[cy * cps + cx];
    return id !== 0 && state.towns[id] ? state.towns[id].traffic : 0;
  }

  return { create, monthly, yearly, removeBuilding, townAt, trafficAt, maxLevelAt, expand };
}
