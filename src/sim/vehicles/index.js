// sim/vehicles - the vehicle catalogue, lines and orders, depots and the fleet, and the movement of
// every vehicle on road, tram track, rail, water and through the air. OWNER: vehicles.
// Contract: SPEC.md sections 3.6 (state.lines/vehicles/fleet), 6.5 (commands), 8.4 (sim.api.vehicles),
// 9.2 (render data). Readings of open points: SPEC.md section 17.4.
//
//   catalogue.js  VEHICLE_MODELS (124 invented models, 1850-2050), lookups, successors
//   physics.js    consist validation and summary, tractive force, resistance, acceleration
//   lines.js      line commands, leg paths and times, validity, statistics, overlay polyline
//   fleet.js      buy / sell / assign / replace / depot orders, daily aging, costs and breakdowns
//   orders.js     targets, arrival, loading and unloading by the stop rules, departure
//   track.js      road, tram and rail movement: lanes and queues, crossings, platforms, reversing,
//                 signal blocks and node reservations
//   craft.js      ships on water paths with docks, aircraft with runway reservation and holding
//   render.js     the per-tick render data
//
// Everything outside the state (queues, edge occupancy, render buffers, caches) is rebuilt from the
// state at start, so a loaded game continues exactly like the one that was saved.

import { MODE, VSTATE, DT, MOTION_SCALE, ERR, NEWS, CARGO_CLASS_COUNT } from '../core/index.js';
import { VEHICLE_MODELS, modelByKey, availableModels, isAvailable } from './catalogue.js';
import { consistSummary, consistErrorText, payloadTonnes, accelTime } from './physics.js';
import { createOrders, TK_STATION, TK_DEPOT } from './orders.js';
import { createTrack } from './track.js';
import { createShips, createPlanes } from './craft.js';
import { createLines } from './lines.js';
import { createFleet } from './fleet.js';
import { createRender, RFLAG, RENDER_STRIDE } from './render.js';

export { VEHICLE_MODELS, modelByKey, RFLAG, RENDER_STRIDE };
export { successorOf, availableModels } from './catalogue.js';
export { consistSummary } from './physics.js';

/**
 * @typedef {Object} Model            one catalogue entry (immutable)
 * @property {number} idx             index in VEHICLE_MODELS (stable within a save version; saves store keys)
 * @property {string} key             unique snake_case id, stored in saves
 * @property {string} name            invented display name (no real makers or models)
 * @property {number} mode            MODE the unit runs on
 * @property {string} kind            VKIND: bus|truck|tram|loco|wagon|mu|ship|plane
 * @property {string} body            one of BODY (what render-entities draws)
 * @property {number} era             0..4 visual era (eraOf(yearFrom))
 * @property {string} traction        TRACTION: horse|steam|diesel|electric|sail|jet|none (wagons/coaches)
 * @property {number} yearFrom        first year purchasable
 * @property {number} yearTo          last year purchasable (9999 = never retired)
 * @property {number} topSpeed        km/h
 * @property {number} power           kW (0 for unpowered wagons)
 * @property {number} te              starting tractive effort in kN (0 for unpowered)
 * @property {number} weight          tonnes empty
 * @property {number} lenM            length in metres
 * @property {number} capacity        units carried (0 for locomotives)
 * @property {number} classes         bitmask of (1 << CARGO_CLASS) it can carry; 0 for locomotives
 * @property {number} price           base purchase price (pass through sim.money.price)
 * @property {number} runCost         base running cost per year when new
 * @property {number} lifetime        design life in years
 * @property {number} emissions       0..10 relative pollution while running
 * @property {number} loadSpeed       units per second this unit loads/unloads
 * @property {boolean} electric       needs catenary (rail) / tram wire (tram)
 * @property {boolean} hs             high-speed set: may exceed 200 km/h only on high-speed track
 * @property {number} runway          planes: minimum AIRPORT_SIZES index it can use; else 0
 * @property {number} color           0xRRGGBB base livery (line colour tints the stripe)
 *
 * @typedef {Object} LineStop
 * @property {number} station         station id
 * @property {number} terminal        terminal index, or -1 = pick a free one on arrival
 * @property {number} load            LOAD rule
 * @property {number} unload          UNLOAD rule
 *
 * @typedef {Object} Line             state.lines[id]
 * @property {number} id
 * @property {string} name
 * @property {number} color           0xRRGGBB
 * @property {number} mode            MODE (ROAD lines use bus stops and truck stations; TRAM lines tram stops)
 * @property {LineStop[]} stops       visited cyclically: last -> first
 * @property {number[]} vehicles      vehicle ids assigned
 * @property {boolean} valid          >= 2 stops and every leg has a path for the line's first vehicle (any vehicle when none)
 * @property {number} classMask       OR of the cargo-class bits its vehicles can carry (0 = no vehicles)
 * @property {number[]} legTime       seconds from stop i to stop i+1 (wrapping), measured EMA incl. dwell; estimate until measured
 * @property {number[]} legDist       metres of each leg's path (0 = no path)
 * @property {number} roundTrip       sum of legTime
 * @property {number} headway         seconds between departures = roundTrip / vehicles.length (0 = no vehicles)
 * @property {number} capacity        units one vehicle of this line carries (mean)
 * @property {{income:number[], cost:number[], carried:number[], months:number[], cur:number}} stats
 *           income/cost/carried: [this year, last year]; months: profit of the last 12 months, oldest first;
 *           cur: profit of the running month
 * @property {boolean} autoReplace    replace vehicles of this line when they reach end of life
 * @property {number} rev             bumps when stops or the vehicle set change (cache key)
 * @property {number[]} calc          [network version, stations version, rev] the legs were computed for
 * @property {boolean[]} legMeasured  legTime[i] is a measurement (else an estimate)
 * @property {boolean} warned         the "lost money for twelve months" news was posted
 *
 * @typedef {Object} Vehicle          state.vehicles[id]
 * @property {number} id
 * @property {string} name
 * @property {number} mode            MODE
 * @property {string[]} units         model keys, head first (one entry for road/tram/ship/plane)
 * @property {number} line            line id, or 0
 * @property {number} depot           home depot id
 * @property {number} state           VSTATE
 * @property {number} stop            index into line.stops it is heading to / standing at
 * @property {number} x               front of the leading unit (world m), valid when not IN_DEPOT
 * @property {number} y
 * @property {number} z
 * @property {number} heading         direction of travel
 * @property {number} speed           m/s (physical, before MOTION_SCALE)
 * @property {number} lenM            total length incl. couplings
 * @property {number} weight          tonnes empty
 * @property {number} topSpeed        m/s (slowest unit)
 * @property {{mask:number, cap:number, used:number}[]} comps   cargo compartments (one per carrying unit)
 * @property {object[]} load          Packet[] on board (see economy)
 * @property {number} loadN           units on board
 * @property {number} capN            sum of comps[].cap
 * @property {number} bought          calendar day (state.calendar.day) of purchase
 * @property {number} age             days in service
 * @property {number} life            design life in days
 * @property {number} condition       0..1 (1 = new); lowers reliability and raises running cost
 * @property {number} price           crowns paid
 * @property {number} value           current resale value
 * @property {boolean} autoReplace
 * @property {{income:number[], cost:number[], carried:number[], km:number, breakdowns:number}} stats  [this year, last year]
 * @property {object} pos             mode-specific position and order state (private; see fleet.js newPos)
 * Consist facts kept on the vehicle for the movement code: power (kW), te (kN), electric, hs, runway,
 * classes, isBus, loadRate (units/s), runCost (base per year), emissions, steam.
 *
 * @typedef {Object} VehicleRenderData   sim.api.vehicles.render - rewritten every tick, never serialised
 * @property {number} count           parts in use (one part per consist unit of every visible vehicle)
 * @property {number} cap             allocated parts
 * @property {Float32Array} cur       stride 6: x, y, z, heading, pitch, roll at the current tick
 * @property {Float32Array} prev      same layout at the previous tick (interpolate prev -> cur with sim.alpha)
 * @property {Uint16Array} model      Model.idx per part
 * @property {Int32Array} veh         vehicle id per part
 * @property {Uint32Array} color      0xRRGGBB tint per part (line colour, company colour when unassigned)
 * @property {Uint8Array} flags       RFLAG bits per part
 * @property {number} ver             bumps when count or the part <-> vehicle mapping changed
 *
 * @typedef {Object} ConsistInfo
 * @property {boolean} ok
 * @property {string} [error]        ERR code: INVALID (empty / mixed modes / no power), LIMIT (too long), NOT_AVAILABLE
 * @property {string} [message]      readable reason when !ok
 * @property {number} mode
 * @property {number} lenM           total length incl. couplings
 * @property {number} weight         tonnes empty
 * @property {number} power          kW
 * @property {number} te             kN
 * @property {number} topSpeed       km/h (slowest unit)
 * @property {number[]} capacity     units per CARGO_CLASS (length 6; a multi-class unit counts under its first class)
 * @property {number} capN           total units
 * @property {number} classes        OR of the class bits
 * @property {number} price          crowns now (priced)
 * @property {number} runCost        crowns per year when new (difficulty and inflation applied)
 * @property {boolean} electric      needs wire
 * @property {boolean} hs            every unit is high-speed stock
 * @property {number} runway         aircraft: smallest AIRPORT_SIZES index it can use
 * @property {number} accel          0 -> 50 km/h (or 95% of top speed when lower) in seconds on level track, empty
 */

/**
 * @typedef {Object} VehiclesApi
 * @property {ReadonlyArray<Model>} models                       same array as VEHICLE_MODELS
 * @property {(key:string) => Model|null} modelByKey
 * @property {(year:number, filter?:{mode?:number, kind?:string}) => Model[]} available
 *   models purchasable in that year (yearFrom <= year <= yearTo), catalogue order
 * @property {(units:string[]) => ConsistInfo} consistInfo        validate + summarise a consist of model keys
 * @property {() => void} init                                   new game only
 * @property {(id:number) => Vehicle|null} get
 * @property {VehicleRenderData} render
 * @property {(vehicleId:number) => number} partStart
 *   index of the vehicle's first part in render (its units are consecutive), or -1 when not rendered
 * @property {(edgeId:number) => boolean} isEdgeBusy             a vehicle is on, or has reserved, the edge
 * @property {(stationId:number) => boolean} isStationBusy       a vehicle is at / bound for a terminal of the station
 * @property {(depotId:number) => number} depotVehicleCount      vehicles whose home is the depot
 * @property {(lineId:number) => Float32Array} linePolyline
 *   world polyline [x,y,z, x,y,z, ...] of the whole round trip for overlays; cached per line + network
 *   version; empty when the line has no valid leg. Read-only.
 * @property {(depotId:number, units:string[], lineId?:number) => {ok:boolean, error?:string, message?:string}} canBuy
 *   would 'vehicle.buy' succeed apart from money (era, depot mode, wire, runway, line mode)?
 * Additions:
 * @property {(vehicleId:number) => string[]|null} replacementUnits  what 'vehicle.replace' without units would buy
 * @property {(vehicleId:number) => number} replaceCost              net price of that replacement now (0 when impossible)
 */

const LEG_BUDGET = 6;            // leg starts (path queries) per tick; the rest wait a tick
const REROUTE_BUDGET = 1;        // reservation-aware rail searches per tick

/** @param {object} sim */
export function install(sim) {
  const state = sim.state;
  const cal = state.calendar;

  const ctx = {
    sim, state,
    dts: DT * MOTION_SCALE,
    tick: 0,
    TK_STATION, TK_DEPOT,
    budget: { legs: LEG_BUDGET, reroutes: REROUTE_BUDGET },
    renderDirty: true,
    econ: () => sim.api.economy || null,
    network: () => sim.api.network,
    payload: payloadTonnes,
  };
  const orders = createOrders(ctx);
  ctx.orders = orders;
  ctx.setState = orders.setState;
  ctx.arrive = orders.arrive;
  ctx.claimTerminal = orders.claimTerminal;
  ctx.releaseTerminal = orders.releaseTerminal;
  ctx.chooseTarget = orders.chooseTarget;
  ctx.noPath = (v) => {
    orders.releaseTerminal(v);
    v.speed = 0;
    v.pos.retry = cal.tick + 100;
    orders.setState(v, VSTATE.NO_PATH);
  };
  ctx.track = createTrack(ctx);
  ctx.ships = createShips(ctx);
  ctx.planes = createPlanes(ctx);
  ctx.lines = createLines(ctx);
  ctx.fleet = createFleet(ctx);
  const R = createRender(ctx);
  ctx.render = R;

  function ensureFleet() {
    const f = state.fleet;
    if (!Array.isArray(f.railRes)) f.railRes = [];
    if (!f.termOcc || typeof f.termOcc !== 'object') f.termOcc = {};
    if (!f.runway || typeof f.runway !== 'object') f.runway = {};
  }
  ensureFleet();

  // ---------------------------------------------------------------- systems
  function moveSystem() {
    const tick = cal.tick;
    ctx.tick = tick;
    ctx.budget.legs = LEG_BUDGET;
    ctx.budget.reroutes = REROUTE_BUDGET;
    const list = state.vehicles;
    for (let i = 1; i < list.length; i++) {
      const v = list[i];
      if (!v) continue;
      const p = v.pos;
      if (p.pend) {
        if (tick >= p.retry) orders.planNext(v);
        if (p.pend || list[i] !== v) continue;
      }
      switch (v.state) {
        case VSTATE.IN_DEPOT: {
          if (!v.line || p.stay || p.toDepot || tick < p.depart || tick < p.retry) break;
          const line = state.lines[v.line];
          if (line && line.valid && line.stops.length >= 2) orders.planNext(v);
          break;
        }
        case VSTATE.MOVING: case VSTATE.WAITING: case VSTATE.TO_DEPOT:
          if (v.mode === MODE.WATER) ctx.ships.move(v);
          else if (v.mode === MODE.AIR) ctx.planes.move(v);
          else if (!ctx.track.waitTick(v)) ctx.track.move(v);
          break;
        case VSTATE.AT_STOP:
          orders.dwell(v);
          break;
        case VSTATE.BROKEN:
          if (tick >= p.brokenUntil) orders.setState(v, p.prev === VSTATE.TO_DEPOT || p.prev === VSTATE.WAITING ? p.prev : VSTATE.MOVING);
          break;
        case VSTATE.NO_PATH:
          if (tick >= p.retry) orders.planNext(v);
          break;
        default:
      }
    }
    R.update();
  }

  sim.registerSystem({ name: 'vehicles.move', order: 300, update: moveSystem });
  sim.registerSystem({ name: 'vehicles.service', order: 310, update: () => ctx.fleet.serviceSystem() });
  sim.registerSystem({ name: 'vehicles.lines', order: 320, interval: 10, update: () => ctx.lines.linesSystem() });

  // ---------------------------------------------------------------- calendar
  sim.on('calendar:month', () => ctx.lines.monthClose());
  sim.on('calendar:year', (e) => {
    ctx.lines.yearRoll();
    ctx.fleet.yearRoll();
    const year = e.year;
    for (const m of VEHICLE_MODELS) {
      if (m.yearFrom === year) {
        sim.emit('model:available', { key: m.key });
        sim.emit('news', { kind: NEWS.VEHICLE_NEW, text: 'New model available: ' + m.name + '.', ref: { kind: 'model', id: m.key } });
      } else if (m.yearTo === year - 1) {
        sim.emit('model:retired', { key: m.key });
        sim.emit('news', { kind: NEWS.INFO, text: m.name + ' is no longer built. Vehicles in service keep running.', ref: { kind: 'model', id: m.key } });
      }
    }
  });

  // ---------------------------------------------------------------- api
  function consistInfo(units) {
    const s = consistSummary(units);
    let price = 0, run = 0;
    for (const m of s.models) { price += sim.money.price(m.price); run += m.runCost; }
    const info = {
      ok: s.ok, error: s.error, message: s.ok ? undefined : consistErrorText(s),
      mode: s.mode, lenM: s.lenM, weight: s.weight, power: s.power, te: s.te, topSpeed: s.topSpeed,
      capacity: s.capacity.slice(0, CARGO_CLASS_COUNT), capN: s.capN, classes: s.classes,
      price, runCost: Math.round(sim.money.running(run)), electric: s.electric, hs: s.hs, runway: s.runway,
      accel: accelTime(s),
    };
    if (info.ok) {
      for (const m of s.models) {
        if (!isAvailable(m, cal.year)) { info.ok = false; info.error = ERR.NOT_AVAILABLE; info.message = m.name + ' is not built in ' + cal.year; break; }
      }
    }
    return info;
  }

  function isStationBusy(stationId) {
    const list = state.vehicles;
    for (let i = 1; i < list.length; i++) {
      const v = list[i];
      if (!v || v.state === VSTATE.IN_DEPOT) continue;
      const p = v.pos;
      if (p.tk === TK_STATION && p.tsid === stationId) return true;
      if (v.mode === MODE.AIR && (p.ap === stationId || p.dst === stationId)) return true;
    }
    return false;
  }

  /** @type {VehiclesApi} */
  const api = {
    models: VEHICLE_MODELS,
    modelByKey,
    available: (year, filter) => availableModels(year, filter),
    consistInfo,
    init() { ctx.renderDirty = true; },
    get: (id) => state.vehicles[id] || null,
    render: R.data,
    partStart: R.partStart,
    isEdgeBusy: (edgeId) => ctx.track.isEdgeBusy(edgeId | 0),
    isStationBusy: (stationId) => isStationBusy(stationId | 0),
    depotVehicleCount: (depotId) => ctx.fleet.depotVehicleCount(depotId | 0),
    linePolyline: (lineId) => ctx.lines.linePolyline(lineId),
    canBuy(depotId, units, lineId) {
      const r = ctx.fleet.canBuy(depotId, units, lineId);
      return r.ok ? { ok: true } : { ok: false, error: r.error, message: r.message };
    },
    replacementUnits(vehicleId) {
      const v = state.vehicles[vehicleId | 0];
      return v ? ctx.fleet.successorUnits(v) : null;
    },
    replaceCost(vehicleId) {
      const v = state.vehicles[vehicleId | 0];
      const units = v ? ctx.fleet.successorUnits(v) : null;
      if (!units) return 0;
      const r = ctx.fleet.replaceCheck(v, units);
      return r.ok ? r.cost : 0;
    },
  };
  sim.api.vehicles = api;

  sim.onStart(() => {
    ensureFleet();
    ctx.tick = cal.tick;
    ctx.track.rebuild();
    ctx.renderDirty = true;
    R.update();
  });
}
