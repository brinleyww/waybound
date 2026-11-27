// Passenger and freight generation (SPEC 7.3): every unit gets its destination when it is created
// and goes into the waiting pool of a station that covers its origin and has a route there.
//
// Candidate destinations are cached per origin and rebuilt only when the routing tables, the
// coverage lists or the set of consumers change; the daily work is a pass over those candidates.
// How much is generated follows the service on the first line of the route: a line's queue is fed
// no faster than its vehicles carry units away and holds no more than they can move within the
// patience of the cargo, so stations do not fill up with units that are bound to give up.

import {
  CARGO, CARGO_COUNT, CARGO_ID, CARGO_CLASS, INDUSTRY_TYPES, INDUSTRY_LEVEL_MULT, TILE, DT, MOTION_SCALE,
  rngFloat, clamp01,
} from '../core/index.js';
import {
  TRIP_DAYS, IN_IDX, STOCK_MONTHS, altSpeed, tripReach, RATE_SLACK, PAX_QUEUE_SHARE, FREIGHT_QUEUE_SHARE,
  COMPETITIVE_MIN, SINK_FLOOR,
} from './data.js';
import { MIN_ZONE_BUILDINGS } from './coverage.js';

const PAX = CARGO_ID.PAX;
const PAX_CLASS = CARGO_CLASS.PAX;
const ALT_DETOUR = 1.3;         // the private alternative does not travel in a straight line either
const ALT_OVERHEAD = 60;        // seconds
const SHORT_TRIP = 400;         // metres; nobody rides for less
const TOWN_OVERSUPPLY = 1.5;    // a town takes up to this multiple of its monthly need

export function createGeneration(ctx) {
  const { state } = ctx;
  const econ = state.econ, cal = state.calendar, rng = state.rng, stations = state.net.stations;
  const paxCand = [];             // per station id: candidate destinations of passengers starting there
  const freightCand = [];         // per industry id * 4 + output index
  let sinks = null, sinkBuilt = -1;
  const weights = [], slot = [];
  const lineId = [], lineSum = [], lineFactor = [];

  // ------------------------------------------------------------------------------ passengers
  function paxCandidates(S) {
    const cov = ctx.cov, route = ctx.route;
    let c = paxCand[S];
    if (c === undefined) c = paxCand[S] = { rv: -1, cv: -1, n: 0, d: [], t: [], line: [], next: [], dist: [] };
    if (c.rv === econ.route.ver && c.cv === cov.ver) return c;
    c.rv = econ.route.ver; c.cv = cov.ver; c.n = 0;
    const from = stations[S];
    if (!from || !route.served(S, PAX_CLASS)) return c;
    for (let D = 1; D < cov.st.length; D++) {
      const e = cov.st[D];
      if (!e || !e.pax || D === S || e.towns.length === 0 || !route.served(D, PAX_CLASS)) continue;
      const t = route.lookup(S, D, PAX_CLASS);
      if (!(t < Infinity) || route.R.line <= 0) continue;
      const to = stations[D], n = c.n++;
      c.d[n] = D; c.t[n] = t; c.line[n] = route.R.line; c.next[n] = route.R.next;
      c.dist[n] = Math.hypot(to.x - from.x, to.z - from.z);
    }
    return c;
  }

  /**
   * The town most of a station's covered buildings belong to (lowest id on a tie), or 0. Looked up
   * when a trip is created, never cached: building counts change without the candidate lists changing.
   */
  function mainTown(e) {
    let town = 0, size = 0;
    for (let k = 0; k < e.towns.length; k++) {
      const s = e.nRes[k] + e.nCom[k] + e.nInd[k];
      if (s > size || (s === size && s > 0 && e.towns[k] < town)) { size = s; town = e.towns[k]; }
    }
    return town;
  }

  /** What draws people to a station: jobs around it, and residents of other towns to visit. */
  function attraction(e, origin) {
    let a = 0;
    for (let k = 0; k < e.towns.length; k++) a += e.com[k] + e.ind[k] + (e.towns[k] !== origin ? 0.5 * e.res[k] : 0);
    return a;
  }

  function lineSlot(id) {
    for (let i = 0; i < lineId.length; i++) if (lineId[i] === id) return i;
    lineId.push(id); lineSum.push(0); lineFactor.push(1);
    return lineId.length - 1;
  }

  /** Units a line's queue at a station may still take today. */
  function lineAllowance(se, id, pax, maxWaitDays, share) {
    const info = ctx.route.lineInfo(id);
    if (info === null) return 0;
    const perDay = info.c * cal.ticksPerDay * DT / info.h;
    const queueCap = Math.max(info.c, perDay * share * maxWaitDays);
    const room = queueCap - ctx.pools.queuedFor(se, id, pax);
    const rate = pax ? perDay * RATE_SLACK : room;
    return room <= 0 ? 0 : rate < room ? rate : room;
  }

  /** System 400, once per day per town: trips from its covered residents (SPEC 7.3). */
  function paxDaily(town) {
    const cov = ctx.cov, pools = ctx.pools, list = cov.townPax[town.id];
    if (list === undefined || town.pop <= 0) return;
    let sumRes = 0;
    for (let q = 0; q < list.length; q++) {
      const e = cov.st[list[q]], k = e.towns.indexOf(town.id);
      if (k >= 0) sumRes += e.res[k];
    }
    if (sumRes <= 0) return;
    // Residents covered by several stations are shared between them.
    const share = Math.min(1, cov.townRes[town.id] / sumRes);
    // Appeal of a destination is judged against everyone the network covers in the town, so how the
    // covered residents are split between stations does not change how many trips they make.
    const covered = cov.townRes[town.id] + 50;
    const year = cal.year, reach = tripReach(year);
    const alt = altSpeed(year) * MOTION_SCALE * (1 - 0.5 * town.traffic);
    const maxWait = CARGO[PAX].maxWaitDays;

    for (let q = 0; q < list.length; q++) {
      const S = list[q], e = cov.st[S], k = e.towns.indexOf(town.id);
      const res = k >= 0 ? e.res[k] * share : 0;
      if (res <= 0) continue;
      const cand = paxCandidates(S);
      if (cand.n === 0) continue;
      const se = pools.seOf(S);
      if (se === null) continue;
      const space = pools.spaceAt(S, PAX);

      let sum = 0;
      for (let c = 0; c < cand.n; c++) {
        const eD = cov.st[cand.d[c]], dist = cand.dist[c];
        const ratio = cand.t[c] / (dist * ALT_DETOUR / alt + ALT_OVERHEAD);
        const competitive = 1.6 / (1 + ratio * ratio);
        let w = 0;
        if (eD && competitive >= COMPETITIVE_MIN) {
          w = attraction(eD, town.id) / covered * Math.min(1, competitive) * Math.min(1, dist / SHORT_TRIP)
            / (1 + (dist / reach) * (dist / reach));
        }
        weights[c] = w; sum += w;
      }
      if (!(sum > 0)) continue;
      const potential = res / TRIP_DAYS * (0.25 + 0.75 * se.rating);
      const scale = potential * (sum > 1 ? 1 / sum : 1);

      lineId.length = 0; lineSum.length = 0; lineFactor.length = 0;
      let wanted = 0;
      for (let c = 0; c < cand.n; c++) {
        if (weights[c] <= 0) { slot[c] = -1; continue; }
        weights[c] *= scale;
        wanted += weights[c];
        slot[c] = lineSlot(cand.line[c]);
        lineSum[slot[c]] += weights[c];
      }
      if (space <= 0) {
        // The station is full: these trips are wanted but turned away (they still count as made).
        se.accR += wanted;
        const r = Math.floor(se.accR);
        se.accR -= r;
        town.paxMade += r;
        continue;
      }
      for (let i = 0; i < lineId.length; i++) {
        const allow = lineAllowance(se, lineId[i], true, maxWait, PAX_QUEUE_SHARE);
        lineFactor[i] = lineSum[i] > allow ? allow / lineSum[i] : 1;
      }
      let total = 0, last = -1;
      for (let c = 0; c < cand.n; c++) {
        if (slot[c] < 0) continue;
        weights[c] *= lineFactor[slot[c]];
        if (weights[c] > 0) { total += weights[c]; last = c; }
      }
      se.accR += wanted - total;
      const refused = Math.floor(se.accR);
      se.accR -= refused;
      town.paxMade += refused;
      if (!(total > 0)) continue;

      se.acc += total;
      let n = Math.floor(se.acc);
      if (n <= 0) continue;
      if (n > space) { town.paxMade += n - space; n = space; se.acc = 0; } else se.acc -= n;

      // Systematic sampling: n units spread over the candidates in proportion to their weights.
      const step = total / n, tick = cal.tick;
      const ox = Math.floor(stations[S].x / TILE), oy = Math.floor(stations[S].z / TILE);
      let pos = rngFloat(rng) * step, cum = 0, placed = 0;
      for (let c = 0; c < cand.n && placed < n; c++) {
        if (slot[c] < 0 || weights[c] <= 0) continue;
        cum += weights[c];
        let units = 0;
        while (pos < cum && placed + units < n) { units++; pos += step; }
        if (c === last) units = n - placed;
        if (units === 0) continue;
        const to = stations[cand.d[c]];
        pools.place(S, PAX, units, cand.d[c], cand.next[c], cand.line[c], 0, town.id, 0, mainTown(cov.st[cand.d[c]]),
          ox, oy, Math.floor(to.x / TILE), Math.floor(to.z / TILE), tick, 0);
        placed += units;
      }
      town.paxMade += placed;
    }
  }

  // ------------------------------------------------------------------------------ freight
  function buildSinks() {
    sinks = [];
    for (let c = 0; c < CARGO_COUNT; c++) sinks.push([]);
    const inds = state.industries, towns = state.towns;
    for (let id = 1; id < inds.length; id++) {
      const ind = inds[id];
      if (!ind) continue;
      const def = INDUSTRY_TYPES[ind.type];
      for (const q of def.inputs) sinks[q.cargo].push(1, id);
      for (const q of def.optional) sinks[q.cargo].push(1, id);
    }
    for (let id = 1; id < towns.length; id++) {
      const town = towns[id];
      if (town) for (const d of town.demand) sinks[d.cargo].push(0, id);
    }
    sinkBuilt = ctx.sinkGen;
  }

  /** Per consumer of the cargo that can be reached: the fastest (origin station, destination station) pair. */
  function freightCandidates(ind, o) {
    const cov = ctx.cov, route = ctx.route, key = ind.id * 4 + o;
    let c = freightCand[key];
    if (c === undefined) c = freightCand[key] = { rv: -1, cv: -1, sg: -1, n: 0, s: [], d: [], dk: [], di: [], t: [], line: [], next: [] };
    if (sinkBuilt !== ctx.sinkGen) buildSinks();
    if (c.rv === econ.route.ver && c.cv === cov.ver && c.sg === sinkBuilt) return c;
    c.rv = econ.route.ver; c.cv = cov.ver; c.sg = sinkBuilt; c.n = 0;
    const sources = cov.indSt[ind.id];
    if (sources === undefined) return c;
    const cargo = INDUSTRY_TYPES[ind.type].outputs[o].cargo, def = CARGO[cargo], cls = def.cls;
    const list = sinks[cargo];
    for (let q = 0; q < list.length; q += 2) {
      const dk = list[q], di = list[q + 1];
      if (dk === 1 && di === ind.id) continue;
      const dests = dk === 1 ? cov.indSt[di] : cov.townFreight[di];
      if (dests === undefined) continue;
      let best = Infinity, bS = 0, bD = 0, bLine = 0, bNext = 0;
      for (let a = 0; a < sources.length; a++) {
        const S = sources[a];
        if (!route.served(S, cls)) continue;
        for (let z = 0; z < dests.length; z++) {
          const D = dests[z];
          if (D === S || !route.served(D, cls)) continue;
          if (dk === 0) {
            const e = cov.st[D], k = e.towns.indexOf(di);
            if (k < 0 || cov.zoneCount(e, k, def.townZone) < MIN_ZONE_BUILDINGS) continue;
          }
          const t = route.lookup(S, D, cls);
          if (t < best && route.R.line > 0) { best = t; bS = S; bD = D; bLine = route.R.line; bNext = route.R.next; }
        }
      }
      if (best === Infinity) continue;
      const n = c.n++;
      c.s[n] = bS; c.d[n] = bD; c.dk[n] = dk; c.di[n] = di; c.t[n] = best; c.line[n] = bLine; c.next[n] = bNext;
    }
    return c;
  }

  /** 0..1 how much a consumer wants more of a cargo right now. */
  function sinkNeed(dk, di, cargo) {
    if (dk === 1) {
      const ind = state.industries[di];
      if (!ind) return 0;
      const def = INDUSTRY_TYPES[ind.type], i = IN_IDX[ind.type][cargo];
      if (i < 0) return 0;
      const required = i < def.inputs.length;
      const per = required ? def.inputs[i].per : def.optional[i - def.inputs.length].per;
      const cap = STOCK_MONTHS * def.base * INDUSTRY_LEVEL_MULT[ind.level] * per;
      return Math.max(SINK_FLOOR, clamp01(1 - ind.inStock[i] / cap)) * (required ? 1 : 0.6);
    }
    const town = state.towns[di];
    if (!town) return 0;
    for (let q = 0; q < town.demand.length; q++) {
      const d = town.demand[q];
      if (d.cargo === cargo) return Math.max(SINK_FLOOR, clamp01(TOWN_OVERSUPPLY - (d.got + d.store) / d.need));
    }
    return 0;
  }

  /** System 400, once per day per industry: hand finished stock to a station with a route to a consumer. */
  function offerDaily(ind) {
    const cov = ctx.cov, pools = ctx.pools;
    if (cov.indSt[ind.id] === undefined) return;
    const def = INDUSTRY_TYPES[ind.type], n = state.world.size;
    for (let o = 0; o < def.outputs.length && o < 4; o++) {
      const avail = Math.floor(ind.outStock[o] + 1e-9);
      if (avail < 1) continue;
      const cand = freightCandidates(ind, o);
      if (cand.n === 0) continue;
      const cargo = def.outputs[o].cargo;
      let sum = 0;
      for (let c = 0; c < cand.n; c++) {
        const need = sinkNeed(cand.dk[c], cand.di[c], cargo);
        weights[c] = need > 0 ? need / (cand.t[c] + 120) : 0;
        sum += weights[c];
      }
      if (!(sum > 0)) continue;
      let x = rngFloat(rng) * sum, pick = -1;
      for (let c = 0; c < cand.n; c++) {
        if (weights[c] <= 0) continue;
        pick = c; x -= weights[c];
        if (x < 0) break;
      }
      const S = cand.s[pick], se = pools.seOf(S);
      if (se === null) continue;
      const room = Math.floor(lineAllowance(se, cand.line[pick], false, CARGO[cargo].maxWaitDays, FREIGHT_QUEUE_SHARE));
      const offered = Math.max(1, Math.round(avail * (0.4 + 0.6 * se.rating)));
      const units = Math.min(avail, offered, room, pools.spaceAt(S, cargo));
      if (units <= 0) continue;
      let dx, dy;
      if (cand.dk[pick] === 1) {
        const dest = state.industries[cand.di[pick]];
        dx = dest.tx + (dest.w >> 1); dy = dest.ty + (dest.h >> 1);
      } else {
        const dest = state.towns[cand.di[pick]];
        dx = dest.tx; dy = dest.ty;
      }
      const ox = Math.min(n - 1, ind.tx + (ind.w >> 1)), oy = Math.min(n - 1, ind.ty + (ind.h >> 1));
      pools.place(S, cargo, units, cand.d[pick], cand.next[pick], cand.line[pick], 1, ind.id, cand.dk[pick], cand.di[pick],
        ox, oy, dx, dy, cal.tick, 0);
      ind.outStock[o] -= units;
    }
  }

  return { paxDaily, offerDaily, sinkNeed };
}
