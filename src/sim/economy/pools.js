// Station waiting pools and everything that moves packets: loading, unloading, transfers, delivery
// payment (SPEC 7.4, 7.5), give-up timers, station ratings and the monthly flow statistics.

import {
  CARGO, CARGO_COUNT, CARGO_ID, TILE, DT, LEDGER, UNLOAD,
  PAY_SCALE, PAY_SPEED_MIN, PAY_SPEED_MAX, PAY_MIN_DIST_KM, clamp, clamp01,
} from '../core/index.js';
import { IN_IDX, OUT_IDX } from './data.js';
import { MIN_ZONE_BUILDINGS } from './coverage.js';

const MERGE_SCAN = 12;          // how many of the newest packets are checked for a merge
const MERGE_DAYS = 5;           // packets created within this many days of each other may merge
const MAX_FLOWS = 2000;
const PAX = CARGO_ID.PAX;

export function createPools(ctx) {
  const { sim, state } = ctx;
  const econ = state.econ, cal = state.calendar;
  const free = [];                                   // recycled packet objects
  const result = { moved: 0, income: 0, remaining: 0 };
  const ahead = [];                                  // scratch: stations a vehicle reaches before it is back here
  const lostEvent = { station: 0, cargo: 0, n: 0 };
  const deliveredEvent = { station: 0, n: 0, income: 0 };
  let flowMap = null, flowMapFor = null;

  function newPacket(cargo, n, to, next, line, sk, si, dk, di, ox, oy, dx, dy, t0, tw, hop, c) {
    const p = free.length > 0 ? free.pop() : { cargo: 0, n: 0, to: 0, next: 0, line: 0, sk: 0, si: 0, dk: 0, di: 0, ox: 0, oy: 0, dx: 0, dy: 0, t0: 0, tw: 0, hop: 0, c: -1 };
    p.cargo = cargo; p.n = n; p.to = to; p.next = next; p.line = line; p.sk = sk; p.si = si; p.dk = dk; p.di = di;
    p.ox = ox; p.oy = oy; p.dx = dx; p.dy = dy; p.t0 = t0; p.tw = tw; p.hop = hop; p.c = c;
    return p;
  }

  function makeStationEcon() {
    return {
      waiting: [], count: 0, byCargo: new Array(CARGO_COUNT).fill(0), rating: 0.5, lastVisit: 0,
      in: 0, out: 0, lost: 0, lastIn: 0, lastOut: 0, lastLost: 0,
      rv: econ.route.ver,        // routing version the waiting packets were routed with
      waitEma: 0,                // mean days boarded units had waited
      lostDay: 0, lostCargo: 0,  // units lost since the last daily visit (for the 'cargo:lost' event)
      dn: 0, dinc: 0,            // units delivered here and income since the last daily visit
      acc: 0,                    // fractional passengers carried over to the next day's generation
      accR: 0,                   // fractional passengers turned away (full queue or station), counted in paxMade
    };
  }

  /** StationEcon of a live station (created on first use), or null. */
  function seOf(id) {
    const se = econ.stations[id];
    if (se) return se;
    if (!state.net.stations[id]) return null;
    while (econ.stations.length <= id) econ.stations.push(null);
    return (econ.stations[id] = makeStationEcon());
  }

  function capacityOf(stationId) {
    const s = state.net.stations[stationId];
    return s && s.capacity > 0 ? s.capacity : 0;
  }

  /** Free space for a cargo at a station (0 when the station does not exist). */
  function spaceAt(stationId, cargo) {
    const se = seOf(stationId);
    if (!se) return 0;
    const space = capacityOf(stationId) - se.byCargo[cargo];
    return space > 0 ? space : 0;
  }

  /**
   * Put units into a station's pool, merging with a recent identical packet. The caller checked
   * capacity. `next`/`line` come from the routing table (line 0 = walk to next, -1 = stranded).
   */
  function place(stationId, cargo, n, to, next, line, sk, si, dk, di, ox, oy, dx, dy, t0, hop) {
    const se = seOf(stationId);
    if (!se || !(n > 0)) return;
    const tick = cal.tick, w = se.waiting, window = MERGE_DAYS * cal.ticksPerDay;
    se.count += n; se.byCargo[cargo] += n; se.in += n;
    for (let i = w.length - 1, lo = Math.max(0, w.length - MERGE_SCAN); i >= lo; i--) {
      const p = w[i];
      if (p.cargo === cargo && p.to === to && p.next === next && p.line === line && p.dk === dk && p.di === di
        && p.sk === sk && p.si === si && p.hop === hop && p.ox === ox && p.oy === oy && p.dx === dx && p.dy === dy
        && Math.abs(p.t0 - t0) <= window && tick - p.tw <= window) {
        const total = p.n + n;
        p.t0 = Math.round((p.t0 * p.n + t0 * n) / total);
        p.tw = Math.round((p.tw * p.n + tick * n) / total);
        p.n = total;
        return;
      }
    }
    w.push(newPacket(cargo, n, to, next, line, sk, si, dk, di, ox, oy, dx, dy, t0, tick, hop, -1));
  }

  /** Units waiting at a station for one line, passengers or freight. */
  function queuedFor(se, lineId, pax) {
    const w = se.waiting;
    let n = 0;
    for (let i = 0; i < w.length; i++) {
      const p = w[i];
      if (p.line === lineId && (p.cargo === PAX) === pax) n += p.n;
    }
    return n;
  }

  /** SPEC 7.5. @returns {number} whole crowns */
  function payment(cargo, n, distM, seconds) {
    const c = CARGO[cargo];
    if (!c || !(n > 0)) return 0;
    const distKm = Math.max(PAY_MIN_DIST_KM, distM / 1000);
    const sec = Math.max(1, seconds);
    const vEff = distKm * 1000 / sec;
    const speedF = clamp(0.5 + 0.5 * vEff / c.refSpeed, PAY_SPEED_MIN, PAY_SPEED_MAX);
    return sim.money.income(n * c.value * distKm * speedF * PAY_SCALE);
  }

  /** Book k units of a packet as arrived at their destination. @returns {number} crowns earned */
  function deliver(p, k, vehicle, se) {
    const dxm = (p.dx - p.ox) * TILE, dym = (p.dy - p.oy) * TILE;
    const pay = vehicle ? payment(p.cargo, k, Math.sqrt(dxm * dxm + dym * dym), (cal.tick - p.t0) * DT) : 0;
    if (pay > 0) sim.money.earn(LEDGER.INCOME_ROAD + vehicle.mode, pay);
    econ.delivered[p.cargo] += k; econ.deliveredYear[p.cargo] += k;
    if (p.cargo === PAX) {
      const origin = state.towns[p.si];
      if (p.sk === 0 && origin) origin.paxMoved += k;
    } else if (p.dk === 0) {
      const town = state.towns[p.di];
      if (town) for (let i = 0; i < town.demand.length; i++) if (town.demand[i].cargo === p.cargo) { town.demand[i].got += k; break; }
    } else {
      const ind = state.industries[p.di];
      if (ind) {
        const i = IN_IDX[ind.type][p.cargo];
        if (i >= 0) { ind.got[i] += k; ind.inStock[i] += k; }
      }
    }
    se.dn += k; se.dinc += pay;
    return pay;
  }

  function noteLost(se, cargo, n) {
    se.lost += n; se.lostDay += n; se.lostCargo = cargo;
  }

  /** Stations where the packet's destination place can be reached; picks the fastest from `from`. */
  function retarget(p, from) {
    const cov = ctx.cov, route = ctx.route, cls = CARGO[p.cargo].cls;
    const list = p.dk === 1 ? cov.indSt[p.di] : p.cargo === PAX ? cov.townPax[p.di] : cov.townFreight[p.di];
    if (!list) return false;
    let best = Infinity, bestId = 0;
    for (let i = 0; i < list.length; i++) {
      const g = list[i];
      if (g === from || g === p.to || !route.served(g, cls)) continue;
      if (p.dk === 0 && p.cargo !== PAX) {
        const e = cov.st[g], k = e.towns.indexOf(p.di);
        if (k < 0 || cov.zoneCount(e, k, CARGO[p.cargo].townZone) < MIN_ZONE_BUILDINGS) continue;
      }
      const t = route.lookup(from, g, cls);
      if (t < best) { best = t; bestId = g; }
    }
    if (bestId === 0) return false;
    p.to = bestId;
    if (p.cargo === PAX) {
      const s = state.net.stations[bestId];
      p.dx = Math.floor(s.x / TILE); p.dy = Math.floor(s.z / TILE);
    }
    return true;
  }

  /**
   * Give a waiting packet its next hop from `stationId` (stranded: line -1 when no route exists).
   * A destination station no line of the class calls at any more is swapped for the best served
   * station covering the same place.
   */
  function reroute(p, stationId) {
    const route = ctx.route, cls = CARGO[p.cargo].cls;
    if (!route.served(p.to, cls)) retarget(p, stationId);
    let t = route.lookup(stationId, p.to, cls);
    if (!(t < Infinity) && retarget(p, stationId)) t = route.lookup(stationId, p.to, cls);
    if (t < Infinity && p.to !== stationId) { p.next = route.R.next; p.line = route.R.line; }
    else { p.next = 0; p.line = -1; }
  }

  function fillAhead(line, stopIndex, stationId) {
    const stops = line.stops, m = stops.length;
    ahead.length = 0;
    if (stopIndex >= 0 && stopIndex < m && stops[stopIndex].station === stationId) {
      for (let step = 1; step < m; step++) {
        const sid = stops[(stopIndex + step) % m].station;
        if (sid === stationId) break;
        ahead.push(sid);
      }
    } else {
      for (let i = 0; i < m; i++) if (stops[i].station !== stationId) ahead.push(stops[i].station);
    }
  }

  function addFlow(from, to, line, cargo, n) {
    const flows = econ.flowsCur;
    if (flowMapFor !== flows) {
      flowMap = new Map();
      for (let i = 0; i < flows.length; i++) flowMap.set(flowKey(flows[i].from, flows[i].to, flows[i].line, flows[i].cargo), i);
      flowMapFor = flows;
    }
    const key = flowKey(from, to, line, cargo);
    const i = flowMap.get(key);
    if (i !== undefined) { flows[i].n += n; return; }
    if (flows.length >= MAX_FLOWS) return;
    flowMap.set(key, flows.length);
    flows.push({ from, to, line, cargo, n });
  }
  function flowKey(from, to, line, cargo) { return ((from * 16384 + to) * 16384 + line) * 32 + cargo; }

  function unitBudget(maxUnits) { return maxUnits >= 1 ? Math.floor(maxUnits) : maxUnits > 0 ? 1 : 0; }

  /** SPEC 8.3 loadVehicle. */
  function loadVehicle(v, stationId, lineId, stopIndex, maxUnits) {
    const se = seOf(stationId);
    if (se === null) return 0;
    const tick = cal.tick;
    se.lastVisit = tick;
    if (se.count === 0 || v.loadN >= v.capN) return 0;
    const line = state.lines[lineId];
    let budget = unitBudget(maxUnits);
    if (!line || budget === 0) return 0;
    const waiting = se.waiting, comps = v.comps, tpd = cal.ticksPerDay;
    let moved = 0, haveAhead = false, emptied = false;
    for (let i = 0; i < waiting.length && budget > 0; i++) {
      const p = waiting[i];
      if (p.line !== lineId) continue;
      if (!haveAhead) { fillAhead(line, stopIndex, stationId); haveAhead = true; }
      if (ahead.indexOf(p.next) < 0) continue;
      const bit = 1 << CARGO[p.cargo].cls;
      for (let ci = 0; ci < comps.length && p.n > 0 && budget > 0; ci++) {
        const comp = comps[ci];
        if (!(comp.mask & bit)) continue;
        const room = comp.cap - comp.used;
        if (room <= 0) continue;
        const k = Math.min(room, p.n, budget);
        board(v, p, k, ci, lineId);
        comp.used += k; v.loadN += k;
        p.n -= k; budget -= k; moved += k;
        se.count -= k; se.byCargo[p.cargo] -= k; se.out += k;
        se.waitEma += ((tick - p.tw) / tpd - se.waitEma) * 0.1;
        if (p.sk === 1 && p.hop === 0) {
          const ind = state.industries[p.si];
          if (ind) { const o = OUT_IDX[ind.type][p.cargo]; if (o >= 0) ind.sent[o] += k; }
        }
        addFlow(stationId, p.next, lineId, p.cargo, k);
      }
      if (p.n === 0) emptied = true;
    }
    if (emptied) compact(waiting);
    return moved;
  }

  function compact(list) {
    let w = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (p.n > 0) list[w++] = p; else free.push(p);
    }
    list.length = w;
  }

  function board(v, p, k, ci, lineId) {
    const load = v.load, window = MERGE_DAYS * cal.ticksPerDay;
    for (let i = load.length - 1; i >= 0; i--) {
      const q = load[i];
      if (q.c === ci && q.cargo === p.cargo && q.to === p.to && q.next === p.next && q.dk === p.dk && q.di === p.di
        && q.sk === p.sk && q.si === p.si && q.ox === p.ox && q.oy === p.oy && q.dx === p.dx && q.dy === p.dy
        && Math.abs(q.t0 - p.t0) <= window) {
        const total = q.n + k;
        q.t0 = Math.round((q.t0 * q.n + p.t0 * k) / total);
        q.n = total;
        return;
      }
    }
    load.push(newPacket(p.cargo, k, p.to, p.next, lineId, p.sk, p.si, p.dk, p.di, p.ox, p.oy, p.dx, p.dy, p.t0, p.tw, p.hop, ci));
  }

  function lineCalls(line, stationId) {
    const stops = line.stops;
    for (let i = 0; i < stops.length; i++) if (stops[i].station === stationId) return true;
    return false;
  }

  /** Units of a packet that leave a vehicle here but travel on: into this station's pool. */
  function transfer(p, k, stationId, se, vehicle) {
    const route = ctx.route, cls = CARGO[p.cargo].cls;
    let t = route.lookup(stationId, p.to, cls);
    if (t < Infinity && route.R.line === 0 && route.R.next === p.to) {
      // The destination station is a short walk from here: the journey ends with this vehicle.
      return deliver(p, k, vehicle, se);
    }
    const space = capacityOf(stationId) - se.byCargo[p.cargo];
    const fit = space >= k ? k : space > 0 ? space : 0;
    if (fit < k) noteLost(se, p.cargo, k - fit);
    if (fit > 0) {
      const to0 = p.to, dx0 = p.dx, dy0 = p.dy;
      if (!(t < Infinity) && retarget(p, stationId)) t = route.lookup(stationId, p.to, cls);
      const next = t < Infinity ? route.R.next : 0, line = t < Infinity ? route.R.line : -1;
      place(stationId, p.cargo, fit, p.to, next, line, p.sk, p.si, p.dk, p.di, p.ox, p.oy, p.dx, p.dy, p.t0, p.hop + 1);
      p.to = to0; p.dx = dx0; p.dy = dy0;
    }
    return 0;
  }

  /** SPEC 8.3 unloadVehicle. Returns the shared result object. */
  function unloadVehicle(v, stationId, maxUnits, rule) {
    result.moved = 0; result.income = 0; result.remaining = 0;
    const load = v.load;
    if (!load || load.length === 0 || rule === UNLOAD.NONE) return result;
    const se = seOf(stationId);
    if (se === null) return result;
    se.lastVisit = cal.tick;
    const line = state.lines[v.line], comps = v.comps;
    let budget = unitBudget(maxUnits), w = 0;
    for (let i = 0; i < load.length; i++) {
      const p = load[i];
      const off = rule === UNLOAD.ALL || p.next === stationId || p.to === stationId
        || (line !== undefined && line !== null && !lineCalls(line, p.next));
      if (!off) { load[w++] = p; continue; }
      if (budget <= 0) { result.remaining += p.n; load[w++] = p; continue; }
      const k = p.n < budget ? p.n : budget;
      budget -= k; result.moved += k;
      const comp = comps[p.c];
      if (comp) comp.used = comp.used > k ? comp.used - k : 0;
      v.loadN = v.loadN > k ? v.loadN - k : 0;
      if (p.to === stationId) result.income += deliver(p, k, v, se);
      else result.income += transfer(p, k, stationId, se, v);
      p.n -= k;
      if (p.n > 0) { result.remaining += p.n; load[w++] = p; } else free.push(p);
    }
    load.length = w;
    return result;
  }

  function dropLoad(v) {
    if (!v) return;
    if (v.load) { for (let i = 0; i < v.load.length; i++) free.push(v.load[i]); v.load.length = 0; }
    if (v.comps) for (let i = 0; i < v.comps.length; i++) v.comps[i].used = 0;
    v.loadN = 0;
  }

  function waitingFor(stationId, lineId, classMask) {
    const se = econ.stations[stationId];
    if (!se || se.count === 0) return 0;
    const w = se.waiting;
    let n = 0;
    for (let i = 0; i < w.length; i++) {
      const p = w[i];
      if (p.line === lineId && (classMask === undefined || (classMask & (1 << CARGO[p.cargo].cls)) !== 0)) n += p.n;
    }
    return n;
  }

  /** Aggregated waiting list for the station window (allocates). */
  function stationWaiting(stationId) {
    const se = econ.stations[stationId], out = [];
    if (!se) return out;
    const map = new Map();
    for (const p of se.waiting) {
      const key = ((p.cargo * 16384 + p.to) * 16384 + p.next) * 4096 + (p.line + 1);
      let row = map.get(key);
      if (!row) { row = { cargo: p.cargo, n: 0, to: p.to, next: p.next, line: p.line < 0 ? 0 : p.line }; map.set(key, row); out.push(row); }
      row.n += p.n;
    }
    out.sort((a, b) => a.cargo - b.cargo || b.n - a.n);
    return out;
  }

  function removeFromPool(se, p, n) {
    se.count -= n; se.byCargo[p.cargo] -= n;
  }

  /** Walking transfer: move a line-0 packet to the neighbouring station it is walking to. */
  function walk(p, se) {
    const dst = seOf(p.next), route = ctx.route;
    if (dst === null) { p.next = 0; p.line = -1; return; }
    if (p.next === p.to) {
      // Arrived on foot. Units that never rode a vehicle were not transported: they leave uncounted.
      removeFromPool(se, p, p.n);
      if (p.hop > 0) deliver(p, p.n, null, dst);
      p.n = 0;
      return;
    }
    const space = capacityOf(p.next) - dst.byCargo[p.cargo];
    if (space <= 0) return;
    const k = p.n < space ? p.n : space, at = p.next;
    const t = route.lookup(at, p.to, CARGO[p.cargo].cls);
    removeFromPool(se, p, k);
    place(at, p.cargo, k, p.to, t < Infinity ? route.R.next : 0, t < Infinity ? route.R.line : -1,
      p.sk, p.si, p.dk, p.di, p.ox, p.oy, p.dx, p.dy, p.t0, p.hop);
    p.n -= k;
  }

  function updateRating(se, stationId) {
    const tpd = cal.ticksPerDay;
    const headway = ctx.route.headwayAt(stationId);
    let target = 0.3;
    if (headway < Infinity) {
      const refWait = 0.35 * CARGO[PAX].maxWaitDays * tpd * DT;
      let freq = 1 / (1 + headway / refWait);
      if (se.lastVisit === 0 || cal.tick - se.lastVisit > 60 * tpd) freq *= 0.3;
      const cap = capacityOf(stationId);
      let crowd = 0;
      if (cap > 0) for (let c = 0; c < CARGO_COUNT; c++) { const x = se.byCargo[c] / cap; if (x > crowd) crowd = x; }
      const waitScore = 1 - clamp01(se.waitEma / 30);
      const lostShare = clamp01((se.lost + se.lastLost) / (se.in + se.lastIn + 1));
      target = 0.1 + 0.4 * freq + 0.2 * waitScore + 0.15 * (1 - clamp01(crowd)) + 0.15 * (1 - lostShare);
    }
    se.rating = clamp01(se.rating + (target - se.rating) * 0.08);
  }

  /** System 410, once per day per station: re-routing, walking transfers, give-up, rating, events. */
  function stationDaily(id) {
    let se = econ.stations[id];
    if (!state.net.stations[id]) {
      if (se) { for (const p of se.waiting) free.push(p); econ.stations[id] = null; }
      return;
    }
    if (!se) se = seOf(id);
    const w = se.waiting, tick = cal.tick, tpd = cal.ticksPerDay;
    const stale = se.rv !== econ.route.ver;
    se.rv = econ.route.ver;
    if (w.length > 0) {
      if (stale) ctx.cov.ensure();
      let changed = false;
      for (let i = 0, n0 = w.length; i < n0; i++) {
        const p = w[i];
        if (stale) reroute(p, id);
        if (tick - p.tw > CARGO[p.cargo].maxWaitDays * tpd) {
          noteLost(se, p.cargo, p.n);
          removeFromPool(se, p, p.n);
          p.n = 0; changed = true;
          continue;
        }
        if (p.line === 0 && p.next > 0) { walk(p, se); if (p.n === 0) changed = true; }
      }
      if (changed) compact(w);
    }
    updateRating(se, id);
    if (se.lostDay > 0) {
      lostEvent.station = id; lostEvent.cargo = se.lostCargo; lostEvent.n = se.lostDay;
      se.lostDay = 0;
      sim.emit('cargo:lost', lostEvent);
    }
    if (se.dn > 0) {
      deliveredEvent.station = id; deliveredEvent.n = se.dn; deliveredEvent.income = se.dinc;
      se.dn = 0; se.dinc = 0;
      sim.emit('cargo:delivered', deliveredEvent);
    }
  }

  /** calendar:month: roll the station counters and publish last month's flows. */
  function monthly() {
    const list = econ.stations;
    for (let id = 1; id < list.length; id++) {
      const se = list[id];
      if (!se) continue;
      se.lastIn = se.in; se.lastOut = se.out; se.lastLost = se.lost;
      se.in = 0; se.out = 0; se.lost = 0;
    }
    econ.flows = econ.flowsCur;
    econ.flowsCur = [];
  }

  /** calendar:year. */
  function yearly() {
    for (let c = 0; c < CARGO_COUNT; c++) { econ.deliveredLastYear[c] = econ.deliveredYear[c]; econ.deliveredYear[c] = 0; }
  }

  return {
    seOf, spaceAt, capacityOf, queuedFor, place, payment, loadVehicle, unloadVehicle, dropLoad, waitingFor, stationWaiting,
    stationDaily, monthly, yearly,
  };
}
