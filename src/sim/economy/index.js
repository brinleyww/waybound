// sim/economy: towns, industries, cargo and passenger flow.
// Contract: SPEC.md sections 3.5 (state.towns/buildings/industries/econ), 6.4, 7 (cargo flow), 8.3.
//
//   data.js        tuning tables                    coverage.js    what each station's catchment serves
//   towns.js       streets, buildings, growth       routing.js     line-network route tables
//   industries.js  production, levels               pools.js       station pools, load/unload, payment
//   generate.js    passengers and freight offers    pollution.js   emissions field

import {
  OCC, ERR, LEDGER, INDUSTRY_TYPES, sliceStart, sliceEnd, rngInt, isBuildable,
} from '../core/index.js';
import { createCoverage } from './coverage.js';
import { createRouting } from './routing.js';
import { createPools } from './pools.js';
import { createTowns } from './towns.js';
import { createIndustries } from './industries.js';
import { createGeneration } from './generate.js';
import { createPollution } from './pollution.js';
import { DEMOLISH_COST } from './data.js';

/**
 * @typedef {Object} Town             state.towns[id]
 * @property {number} id
 * @property {string} name
 * @property {number} tx              centre tile (a road tile on the main street)
 * @property {number} ty
 * @property {number} pop             residents (sum of pop of its RES buildings)
 * @property {number[]} zoneCount     [res, com, ind] live building counts
 * @property {number} radius          current extent in tiles (max Chebyshev distance of a building from the centre)
 * @property {{cargo:number, need:number, got:number, lastGot:number, sat:number, store:number}[]} demand
 *           goods this town wants: need = units/month, got = delivered this month, sat = smoothed 0..1,
 *           store = units left over from earlier months (at most TOWN_STORE_MONTHS x need)
 * @property {{rate:number, pax:number, goods:number, reach:number, emissions:number, traffic:number}} growth
 *           rate = population change per month as a fraction (may be negative); factors 0..1 where
 *           pax/goods/reach help and emissions/traffic hurt
 * @property {number} paxMade         trips residents wanted to make over the network this month: generated
 *                                    ones plus those turned away because the queue or the station was full
 * @property {number} paxMoved        trips that reached their destination this month
 * @property {number} lastPaxMade
 * @property {number} lastPaxMoved
 * @property {number} rating          0..1 service quality as residents see it
 * @property {number} traffic         0..1 implicit private road traffic (slows road vehicles in town, hurts growth)
 * @property {number} emissions       0..1 mean pollution over the town
 * @property {number[]} history       population at each year end, oldest first
 * @property {number} jobsCom         jobs in commercial buildings
 * @property {number} jobsInd         jobs in industrial buildings
 * @property {number} gx              street grid spacing along x (tiles)
 * @property {number} gy              street grid spacing along y
 * @property {number} streets         street tiles the town has built
 * @property {number[]} lots          tile indices of free lots next to its streets
 * @property {number[]} open          packed street segments that may be built next
 * @property {number} growAcc         residents of growth not yet turned into buildings
 * @property {number} milestone       index of the next entry of TOWN_MILESTONES
 * @property {number} rescan          year the street frontier was last rebuilt
 * @property {number} penalty         0..1 anger about demolished buildings (fades)
 *
 * @typedef {Object} Industry         state.industries[id]
 * @property {number} id
 * @property {number} type            INDUSTRY_TYPES id
 * @property {string} name
 * @property {number} tx              NW tile of the footprint
 * @property {number} ty
 * @property {number} w               footprint after rotation
 * @property {number} h
 * @property {number} rot             0..3
 * @property {number} x               centre (world m)
 * @property {number} y
 * @property {number} z
 * @property {number} level           1..MAX_INDUSTRY_LEVEL
 * @property {number[]} inStock       units on hand, aligned with def.inputs then def.optional
 * @property {number[]} outStock      produced units not yet handed to a station, aligned with def.outputs
 * @property {number[]} made          produced this month per output
 * @property {number[]} lastMade
 * @property {number[]} sent          left on a vehicle this month per output
 * @property {number[]} lastSent
 * @property {number[]} got           received this month per input (inputs then optional)
 * @property {number[]} lastGot
 * @property {number} shipped         0..1 smoothed sent/made (the "shipped %" shown in the UI)
 * @property {number} supplied        0..1 smoothed input supply (1 for raw producers)
 * @property {number} trend           -1 shrinking, 0 stable, +1 growing
 * @property {number} town            nearest town id, or 0
 * @property {number} year            founded
 * @property {number} good            good months counted towards the next level
 * @property {number} bad             bad months counted towards losing a level
 * @property {number} idle            months in a row without anything shipped
 *
 * @typedef {Object} Packet           a group of identical units travelling together
 * @property {number} cargo           CARGO id
 * @property {number} n               units (integer > 0)
 * @property {number} to              final station id (where it leaves the transport network)
 * @property {number} next            station id where it must leave the vehicle it boards next
 * @property {number} line            line id it is waiting for at its current station (0 = walking transfer, -1 = no route)
 * @property {number} sk              source kind: 0 town, 1 industry
 * @property {number} si              source id (town id / industry id)
 * @property {number} dk              destination kind: 0 town, 1 industry
 * @property {number} di              destination id
 * @property {number} ox              origin tile
 * @property {number} oy
 * @property {number} dx              destination tile
 * @property {number} dy
 * @property {number} t0              tick it entered the network (payment uses total time)
 * @property {number} tw              tick it started waiting at the current station (give-up timer)
 * @property {number} hop             vehicles it has left so far
 * @property {number} c               on a vehicle: index of the compartment it sits in; else -1
 *
 * @typedef {Object} StationEcon      state.econ.stations[stationId]
 * @property {Packet[]} waiting
 * @property {number} count           total units waiting
 * @property {number[]} byCargo       units waiting per CARGO id
 * @property {number} rating          0..1 (frequency, waiting time, crowding, lost units); scales how much is offered here
 * @property {number} lastVisit       tick of the last vehicle call
 * @property {number} in              units that arrived here this month (unloaded or generated)
 * @property {number} out             units that departed on vehicles this month
 * @property {number} lost            units that gave up / spoiled this month
 * @property {number} lastIn
 * @property {number} lastOut
 * @property {number} lastLost
 * @property {number} waitEma         mean days boarded units had waited
 */

/**
 * @typedef {Object} EconomyApi
 * @property {() => Generator<{phase:string, progress:number}>} init
 *   NEW GAME ONLY, after world.generate and network.init. Creates industries from world.industrySites
 *   (claims tiles OCC.INDUSTRY, levels terrain) and towns from world.townSites (street grid through
 *   'road.build' with owner: OWNER.TOWN, buildings through buildingAdd). Yields progress.
 * @property {(vehicle:object, stationId:number, lineId:number, stopIndex:number, maxUnits:number) => number} loadVehicle
 *   Move up to maxUnits waiting units whose `line` is lineId from the station into the vehicle:
 *   appends/merges Packets into vehicle.load, increases vehicle.comps[i].used and vehicle.loadN, respects
 *   compartment class masks and free space, oldest packets first. stopIndex is the stop the vehicle is
 *   standing at (used when the same station appears twice in a line). Returns units loaded (0 = nothing
 *   more to load right now). No allocation when nothing moves.
 * @property {(vehicle:object, stationId:number, maxUnits:number, unloadRule:number) => {moved:number, income:number, remaining:number}} unloadVehicle
 *   Move up to maxUnits units off the vehicle at this station: packets with next === stationId (all
 *   packets when unloadRule === UNLOAD.ALL; nothing when UNLOAD.NONE). Units that reached their final
 *   station are delivered: paid through sim.money.earn(LEDGER.INCOME_ROAD + vehicle.mode, ...), counted
 *   in state.econ.delivered*, town/industry counters; 'cargo:delivered' {station, n, income} is emitted
 *   at most once per station per day. Others go into this station's waiting pool with a new next hop
 *   (re-routed, or lost when the station is full). Returns a SHARED scratch object (read it
 *   immediately): moved = units taken off now, income = crowns earned by them, remaining = units still
 *   on board that want to get off here.
 * @property {(stationId:number, lineId:number, classMask?:number) => number} waitingFor
 *   units waiting at the station for that line whose cargo class is in classMask (default: any)
 * @property {(stationId:number) => {cargo:number, n:number, to:number, next:number, line:number}[]} stationWaiting
 *   aggregated waiting list for the station window (allocates; UI rate only)
 * @property {(vehicle:object) => void} dropLoad
 *   discard everything on board (vehicle sold / line deleted); resets comps[].used and loadN
 * @property {(cargo:number, n:number, distM:number, seconds:number) => number} payment
 *   the delivery payment formula (SPEC 7.5), difficulty and inflation applied, rounded to whole crowns
 * @property {(tx:number, ty:number) => number} townAt       id of the town whose territory contains the tile, or 0
 * @property {(tx:number, ty:number) => number} industryAt   industry id occupying the tile, or 0
 * @property {(townId:number) => {town:number, mode:number, line:number, time:number}[]} connections
 *   other towns reachable by passenger service from this town (for the town window)
 * @property {(tx:number, ty:number) => number} trafficAt
 *   0..1 implicit private road traffic at a tile (0 outside towns). O(1). The vehicles module samples it
 *   when a road vehicle enters an edge and scales its speed by (1 - 0.4 * traffic).
 * @property {(x:number, z:number, amount:number) => void} addEmission
 *   add pollution at a world position (vehicles call it about once per vehicle per day with
 *   model.emissions * distance share). O(1), writes state.econ.pollution.
 * @property {(stationId:number) => {acceptsTown:number[], accepts:number[], supplies:number[]}} stationCargo
 *   what the station's catchment can sink / source: accepts = cargo ids consumed by covered industries
 *   and town zones (pax included when it covers RES/COM buildings), supplies = cargo ids produced there
 */

const INDUSTRIES_PER_TICK = 4;  // monthly industry updates handled per tick (system 440)

/** Fields the economy keeps in state.econ beyond the ones createState makes. */
function ensureFields(econ) {
  if (!econ.route) econ.route = { cur: null, next: null, cursor: 0, ver: 1, checkDay: 0, linksDay: 0 };
  if (!econ.flowsCur) econ.flowsCur = [];           // flows of the running month (econ.flows = last month)
  if (!econ.townQueue) econ.townQueue = [];         // town ids whose monthly update is due
  if (!econ.indQueue) econ.indQueue = [];           // industry ids whose monthly update is due
  if (econ.indListVer === undefined) econ.indListVer = 1; // bumps when an industry opens or closes
  if (econ.wind === undefined) econ.wind = 0;       // DIR4 the prevailing wind blows towards
  if (econ.pollRow === undefined) econ.pollRow = 0; // next row of the pollution grid to process
}

/** @param {object} sim */
export function install(sim) {
  const state = sim.state;
  const world = state.world, econ = state.econ, cal = state.calendar, b = state.buildings;
  ensureFields(econ);

  /** Shared by the parts of the module. sinkGen bumps whenever the set of cargo consumers changes. */
  const ctx = { sim, state, sinkGen: 0, cov: null, route: null, pools: null, poll: null, towns: null, inds: null, gen: null };
  const cov = ctx.cov = createCoverage(ctx);
  const route = ctx.route = createRouting(ctx);
  const pools = ctx.pools = createPools(ctx);
  const poll = ctx.poll = createPollution(ctx);
  const towns = ctx.towns = createTowns(ctx);
  const inds = ctx.inds = createIndustries(ctx);
  const gen = ctx.gen = createGeneration(ctx);

  function footprintFree(tx, ty, w, h) {
    for (let y = ty; y < ty + h; y++) for (let x = tx; x < tx + w; x++) if (!isBuildable(world, x, y, Infinity)) return false;
    return true;
  }

  /** @type {EconomyApi} */
  const api = {
    *init() {
      const townSites = world.townSites || [], industrySites = world.industrySites || [];
      econ.wind = rngInt(state.rng, 4);
      // Industries first, so town streets and buildings grow around their sites.
      for (let k = 0; k < industrySites.length; k++) {
        const s = industrySites[k], def = INDUSTRY_TYPES[s.type], rot = s.rot | 0;
        if (def && footprintFree(s.tx, s.ty, rot & 1 ? def.h : def.w, rot & 1 ? def.w : def.h)) inds.add(def.id, s.tx, s.ty, rot, 1);
        if (k % 16 === 15) yield { phase: 'industries', progress: 0.1 * k / industrySites.length };
      }
      for (let k = 0; k < townSites.length && state.ids.town <= 255; k++) {
        // eslint-disable-next-line no-unused-vars
        for (const _step of towns.create(townSites[k])) {
          yield { phase: 'towns', progress: 0.1 + 0.9 * (k + 0.5) / townSites.length };
        }
        yield { phase: 'towns', progress: 0.1 + 0.9 * (k + 1) / townSites.length };
      }
      inds.nameAll();
      yield { phase: 'towns', progress: 1 };
    },
    loadVehicle: pools.loadVehicle,
    unloadVehicle: pools.unloadVehicle,
    waitingFor: pools.waitingFor,
    stationWaiting: pools.stationWaiting,
    dropLoad: pools.dropLoad,
    payment: pools.payment,
    townAt: towns.townAt,
    industryAt(tx, ty) {
      const n = world.size;
      if (!(tx >= 0 && ty >= 0 && tx < n && ty < n)) return 0;
      const ti = ty * n + tx;
      return world.occ[ti] === OCC.INDUSTRY ? world.occId[ti] : 0;
    },
    connections: route.connections,
    trafficAt: towns.trafficAt,
    addEmission: poll.add,
    stationCargo: cov.stationCargo,
  };
  sim.api.economy = api;

  // ------------------------------------------------------------------------------ bulldozers
  sim.commands.registerBulldozer(OCC.INDUSTRY, () => ({ ok: false, error: ERR.NOT_OWNER, cost: 0 }));
  sim.commands.registerBulldozer(OCC.BUILDING, (_sim, tx, ty, dryRun) => {
    const i = world.occId[ty * world.size + tx];
    if (!(i >= 0 && i < b.count) || b.level[i] === 0) return { ok: false, error: ERR.NOT_FOUND, cost: 0 };
    const level = b.level[i];
    const cost = sim.money.price(DEMOLISH_COST * (1 + level));
    if (dryRun) return { ok: true, cost };
    if (!sim.money.canAfford(cost)) return { ok: false, error: ERR.NO_MONEY, cost };
    const town = state.towns[b.town[i]];
    towns.removeBuilding(i);
    if (town) {
      town.penalty = Math.min(1, town.penalty + 0.03 + 0.01 * level);
      town.rating = Math.max(0, town.rating - 0.03 - 0.01 * level);
    }
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    return { ok: true, cost };
  });

  // ------------------------------------------------------------------------------ systems (SPEC 4.3)
  sim.registerSystem({
    name: 'economy.generate', order: 400,
    update() {
      cov.ensure();
      const tick = cal.tick, period = cal.ticksPerDay;
      const townList = state.towns, indList = state.industries;
      for (let i = sliceStart(tick, townList.length, period), e = sliceEnd(tick, townList.length, period); i < e; i++) {
        if (townList[i]) gen.paxDaily(townList[i]);
      }
      for (let i = sliceStart(tick, indList.length, period), e = sliceEnd(tick, indList.length, period); i < e; i++) {
        const ind = indList[i];
        if (ind) { inds.daily(ind); gen.offerDaily(ind); }
      }
    },
  });
  sim.registerSystem({
    name: 'economy.stations', order: 410,
    update() {
      const count = Math.max(state.net.stations.length, econ.stations.length), tick = cal.tick, period = cal.ticksPerDay;
      for (let i = Math.max(1, sliceStart(tick, count, period)), e = sliceEnd(tick, count, period); i < e; i++) pools.stationDaily(i);
    },
  });
  sim.registerSystem({ name: 'economy.routing', order: 420, update: route.update });
  sim.registerSystem({
    name: 'economy.towns', order: 430,
    update() {
      const queue = econ.townQueue;
      if (queue.length === 0) return;
      const town = state.towns[queue.shift()];
      if (town) towns.monthly(town);
    },
  });
  sim.registerSystem({
    name: 'economy.industries', order: 440,
    update() {
      const queue = econ.indQueue;
      for (let k = 0; k < INDUSTRIES_PER_TICK && queue.length > 0; k++) {
        const ind = state.industries[queue.shift()];
        if (ind) inds.monthly(ind);
      }
    },
  });
  sim.registerSystem({ name: 'economy.pollution', order: 450, update: poll.update });

  // ------------------------------------------------------------------------------ calendar
  // Each town and industry has its own day of the month: day 1 + (id * 5) % 28 (SPEC 4.3).
  sim.on('calendar:day', () => {
    const dom = cal.dom, townList = state.towns, indList = state.industries;
    for (let id = 1; id < townList.length; id++) if (townList[id] && 1 + (id * 5) % 28 === dom) econ.townQueue.push(id);
    for (let id = 1; id < indList.length; id++) if (indList[id] && 1 + (id * 5) % 28 === dom) econ.indQueue.push(id);
  });
  sim.on('calendar:month', pools.monthly);
  sim.on('calendar:year', () => {
    pools.yearly();
    towns.yearly();
    inds.yearly();
  });
}
