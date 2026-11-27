// Tuning tables of the economy module: pure data and tiny pure helpers. The canonical cargo and
// industry tables live in core/cargo.js; this file only holds what the economy owner balances.

import { ZONE, CARGO, CARGO_COUNT, INDUSTRY_TYPES } from '../core/index.js';

/** Residents (RES) or jobs (COM, IND) of one building by level (index = level, 0 unused). */
export const RES_POP = Object.freeze([0, 6, 14, 30, 60, 110]);
export const COM_JOBS = Object.freeze([0, 5, 12, 26, 52, 96]);
export const IND_JOBS = Object.freeze([0, 8, 18, 36, 64, 100]);
export function buildingPop(zone, level) {
  return zone === ZONE.RES ? RES_POP[level] : zone === ZONE.COM ? COM_JOBS[level] : IND_JOBS[level];
}

export const START_POP_MIN = 300;
export const START_POP_MAX = 2500;
/** One trip per resident per this many days at station rating 1 (SPEC 14). */
export const TRIP_DAYS = 20;
/** Populations that post a 'town:grew' event and a news item when passed. */
export const TOWN_MILESTONES = Object.freeze([500, 1000, 2000, 3500, 5000, 7500, 10000, 15000, 20000, 30000, 50000, 75000, 100000]);
/** Largest Chebyshev extent of a town's street grid, in tiles. */
export const TOWN_MAX_RADIUS = 34;

const DEMAND_PER_100 = { food: 3, bread: 2.6, goods: 2, furniture: 1.2, glass: 1.2, fuel: 1.6, cmat: 1.8, tools: 1.2, machines: 1 };
/** Units of a town good wanted per 100 residents per month (index = cargo id; 0 = not a town good). */
export const DEMAND_RATE = Object.freeze(CARGO.map((c) => (c.townZone >= 0 ? DEMAND_PER_100[c.key] || 1.5 : 0)));

/** Monthly growth model (fractions of the population per month). */
export const GROWTH = Object.freeze({
  base: 0.0008, pax: 0.0036, goods: 0.003, reach: 0.0015, emissions: 0.0026, traffic: 0.0015,
  min: -0.003, sizeDamp: 20000,
});

/** Months of a good's need a town keeps in store from earlier deliveries. */
export const TOWN_STORE_MONTHS = 3;
/**
 * Consumers whose stores are full still take a trickle (paid, partly wasted), so a chain is never
 * cut off completely; the weight only steers goods towards whoever needs them most.
 */
export const SINK_FLOOR = 0.08;

/** A town of this size may demand this many different goods. */
export function demandSlots(pop) { return pop < 1200 ? 2 : pop < 4000 ? 3 : 4; }
/** Tallest building level the era allows. */
export function levelYearCap(year) { return year < 1870 ? 3 : year < 1910 ? 4 : 5; }

function piecewise(points, x) {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    if (x <= points[i][0]) {
      const a = points[i - 1], b = points[i];
      return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]);
    }
  }
  return points[points.length - 1][1];
}
const ALT_SPEED = [[1850, 1.8], [1900, 2.6], [1920, 5], [1950, 11], [1980, 15], [2010, 16]];
/** Physical m/s of the implicit private alternative (walking and cabs, later cars) in a given year. */
export function altSpeed(year) { return piecewise(ALT_SPEED, year); }
const CAR_ERA = [[1850, 0.25], [1900, 0.3], [1960, 1]];
/** 0..1 how much road traffic a resident causes in a given year. */
export function carEra(year) { return piecewise(CAR_ERA, year); }
const HEATING = [[1850, 1], [1950, 1], [2000, 0.3]];
/** Relative household emissions per resident by era (coal stoves fade out). */
export function heatingEra(year) { return piecewise(HEATING, year); }

/** addEmission amounts are multiplied by this before they enter state.econ.pollution. */
export const EMIT_SCALE = 2.5e-4;
/** Pollution decays by 1/e in this many calendar days. */
export const POLLUTION_TAU_DAYS = 60;
/** Share of the difference to its neighbours a cell evens out per calendar day. */
export const POLLUTION_DIFFUSE = 0.03;

/** IN_IDX[type][cargo] = index into industry.inStock/got (inputs then optional), or -1. */
export const IN_IDX = INDUSTRY_TYPES.map((d) => {
  const row = new Int8Array(CARGO_COUNT).fill(-1);
  d.inputs.forEach((q, i) => { row[q.cargo] = i; });
  d.optional.forEach((q, i) => { row[q.cargo] = d.inputs.length + i; });
  return row;
});
/** OUT_IDX[type][cargo] = index into industry.outStock/made/sent, or -1. */
export const OUT_IDX = INDUSTRY_TYPES.map((d) => {
  const row = new Int8Array(CARGO_COUNT).fill(-1);
  d.outputs.forEach((q, i) => { row[q.cargo] = i; });
  return row;
});

/** Months of full output an industry stores (inputs and outputs) before it stops accepting / producing. */
export const STOCK_MONTHS = 2;
export const LEVEL_UP_MONTHS = 12;
export const LEVEL_DOWN_MONTHS = 18;

/** Good months need at least this supply and shipping share; bad months ship less than SHIP_BAD. */
export const SUPPLY_GOOD = 0.7;
export const SHIP_GOOD = 0.7;
export const SHIP_BAD = 0.2;
/** Pollution an industry adds per day at full output: def.emissions x level multiplier x this. */
export const INDUSTRY_EMIT = 3.3;
/** Pollution a town adds per month per resident (scaled by heatingEra) and per industrial job. */
export const TOWN_EMIT_RES = 1.8e-4;
export const TOWN_EMIT_IND = 3e-4;

// Generation is limited by the service a station gets, so queues stay near what vehicles can carry
// within the patience of the cargo instead of filling every station to the roof.
/** New units per day may exceed a line's carrying rate by this factor. */
export const RATE_SLACK = 1.25;
/** A queue for one line holds at most this share of maxWaitDays worth of service (or one vehicle load). */
export const PAX_QUEUE_SHARE = 0.6;
export const FREIGHT_QUEUE_SHARE = 0.5;
/** Passengers ignore routes that take this many times longer than the private alternative. */
export const COMPETITIVE_MIN = 0.08;
const TRIP_REACH = [[1850, 2500], [1900, 4000], [1950, 7000], [2000, 12000]];
/** Distance (map metres) at which the appeal of a destination has halved, by year. */
export function tripReach(year) { return piecewise(TRIP_REACH, year); }

/** Town layout: street grid spacings (x, y) a town may use; blocks are always two lots deep. */
export const TOWN_GRIDS = Object.freeze([[4, 3], [3, 4], [5, 3], [3, 5]]);
/** Jobs a town wants per resident before it prefers more housing. */
export const COM_JOBS_PER_RES = 0.32;
export const IND_JOBS_PER_RES = 0.2;
/** Base price of demolishing a town building, times (1 + level). */
export const DEMOLISH_COST = 900;
/** Hard cap of industries on a map = towns x this (scaled by industry density). */
export const INDUSTRIES_PER_TOWN_MAX = 6;
