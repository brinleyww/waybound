// The fleet: buying, selling, assigning and replacing vehicles, depots, and the daily service pass
// (aging, condition, resale value, running cost, emissions, breakdowns, auto-replace).

import {
  MODE, VSTATE, LEDGER, ERR, NEWS, CARGO_CLASS, MAX_VEHICLES, DAYS_PER_YEAR, TRAM, NET,
  allocId, tableAdd, ok, fail, kmh, rngFloat, rngIntRange, sliceStart, sliceEnd,
} from '../core/index.js';
import { modelByKey, isAvailable, successorOf } from './catalogue.js';
import { consistSummary, consistErrorText } from './physics.js';

const MAX_BUY = 20;
const NAME_MAX = 40;
const BREAKDOWN_RATE = 0.04;     // per day at condition 0.7 - 1 below the threshold
const BREAKDOWN_FROM = 0.7;
const COST_AT_END = 1;           // running cost factor added as condition falls from 1 to 0.25 (end of life: 2x)
const EMISSION_PER_KM = 0.1;

/** Every field a vehicle's pos can hold (plain data, all modes). */
export function newPos() {
  return {
    tk: 0, tsid: 0, tidx: -1, tsTerminal: -1, tcl: '',
    depart: 0, retry: 0, pend: 0, stay: 0, toDepot: 0, sell: 0,
    dw: 0, ph: 0, lacc: 0, inc: 0, ld: 0, ul: 0, arr: 0, wait: 0,
    legFrom: -1, legT0: 0, kmDay: 0, costAcc: 0, brokenUntil: 0, prev: 0, old: 0, wear: 0,
    mass: 0, stall: 0, tp: 1,
    edge: 0, enter: 0, off: 0, ds: 0, route: [], ri: 0, goal: 0, trail: [], tlen: 0, lane: 0, tf: 1, rev: 0,
    resN: 0, resNode: 0, ahead: 0, limV: -1, limD: 0, rem: 0, fails: 0, rr: 0, replan: 0, bayWait: 0,
    phase: 0, ap: 0, dst: 0, len: 0, sx: 0, sy: 0, sz: 0, ex: 0, ey: 0, ez: 0, hold: 0, hcx: 0, hcz: 0, hr: 0,
    apron: 0, dockWait: 0,
  };
}

function cleanName(s) { return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) : ''; }

export function createFleet(ctx) {
  const { sim, state } = ctx;
  const net = state.net;
  const cal = state.calendar;
  const diff = sim.difficulty;

  // ---------------------------------------------------------------- consist facts copied onto the vehicle
  function applyConsist(v, s) {
    v.units = s.models.map((m) => m.key);
    v.lenM = s.lenM;
    v.weight = s.weight;
    v.topSpeed = kmh(s.topSpeed);
    v.comps = [];
    for (const m of s.models) if (m.capacity > 0) v.comps.push({ mask: m.classes, cap: m.capacity, used: 0 });
    v.capN = s.capN;
    v.power = s.power;
    v.te = s.te;
    v.electric = s.electric;
    v.hs = s.hs;
    v.runway = s.runway;
    v.classes = s.classes;
    v.isBus = s.mode === MODE.ROAD && (s.classes & (1 << CARGO_CLASS.PAX)) !== 0;
    v.loadRate = s.loadSpeed;
    v.runCost = s.models.reduce((a, m) => a + m.runCost, 0);
    v.emissions = s.emissions;
    v.steam = s.steam;
    const head = s.models.find((m) => m.power > 0) || s.models[0];
    v.life = head.lifetime * DAYS_PER_YEAR;
  }

  function basePrice(s) { let p = 0; for (const m of s.models) p += sim.money.price(m.price); return p; }

  /**
   * Can this consist be bought at this depot now (apart from money)? Checks year, depot mode, wire and
   * runway. Returns {ok, error?, message?, summary?}.
   */
  function canBuy(depotId, units, lineId) {
    const d = net.depots[depotId | 0];
    if (!d) return fail(ERR.NOT_FOUND, 'No such depot');
    const s = consistSummary(units);
    if (!s.ok) return fail(s.error, consistErrorText(s));
    if (s.mode !== d.mode) return fail(ERR.WRONG_MODE);
    for (const m of s.models) if (!isAvailable(m, cal.year)) return fail(ERR.NOT_AVAILABLE, m.name + ' is not built in ' + cal.year);
    if (s.electric && (s.mode === MODE.RAIL || s.mode === MODE.TRAM)) {
      const n = net.nodes[d.node];
      let wired = false;
      if (n) {
        for (const eid of n.edges) {
          const e = net.edges[eid];
          if (!e) continue;
          if (s.mode === MODE.RAIL ? e.net === NET.RAIL && e.elec : e.tram === TRAM.ELECTRIC) { wired = true; break; }
        }
      }
      if (!wired) return fail(ERR.NEED_ELECTRIC, s.mode === MODE.RAIL ? 'The engine shed needs electrified track' : 'The tram depot needs tram wire');
    }
    if (s.mode === MODE.AIR) {
      const ap = net.stations[d.station];
      if (!ap || ap.size < s.runway) return fail(ERR.INVALID, 'The airport is too small for this aircraft');
    }
    if (lineId) {
      const line = state.lines[lineId | 0];
      if (!line) return fail(ERR.NOT_FOUND, 'No such line');
      if (line.mode !== s.mode) return fail(ERR.WRONG_MODE);
    }
    return ok({ summary: s });
  }

  function liveCount() {
    let n = 0;
    const list = state.vehicles;
    for (let i = 1; i < list.length; i++) if (list[i]) n++;
    return n;
  }

  function makeVehicle(d, s, lineId, name) {
    const id = allocId(state, 'vehicle');
    const head = s.models[0];
    const v = {
      id, name: name || head.name + ' ' + id, mode: s.mode, units: [], line: 0, depot: d.id,
      state: VSTATE.IN_DEPOT, stop: 0, x: d.x, y: d.y, z: d.z, heading: d.heading, speed: 0,
      lenM: 0, weight: 0, topSpeed: 0, comps: [], load: [], loadN: 0, capN: 0,
      bought: cal.day, age: 0, life: 1, condition: 1, price: basePrice(s), value: 0, autoReplace: false,
      stats: { income: [0, 0], cost: [0, 0], carried: [0, 0], km: 0, breakdowns: 0 },
      pos: newPos(),
      power: 0, te: 0, electric: false, hs: false, runway: 0, classes: 0, isBus: false, loadRate: 0, runCost: 0,
      emissions: 0, steam: false,
    };
    applyConsist(v, s);
    v.value = v.price;
    tableAdd(state.vehicles, v);
    if (lineId) attach(v, state.lines[lineId]);
    return v;
  }

  function attach(v, line) {
    v.line = line.id;
    v.stop = 0;
    line.vehicles.push(v.id);
    ctx.lines.touch(line);
  }

  function detach(v) {
    const line = v.line ? state.lines[v.line] : null;
    if (line) {
      const i = line.vehicles.indexOf(v.id);
      if (i >= 0) line.vehicles.splice(i, 1);
      ctx.lines.touch(line);
    }
    v.line = 0;
  }

  /** Space the departures of a line's vehicles that are still waiting in depots. */
  function spaceDepartures(line, ids) {
    const n = line.vehicles.length;
    if (!n || !ids.length) return;
    let gap = line.headway > 0 ? line.headway : line.roundTrip / n;
    if (!(gap > 0)) gap = 30;
    const ticks = Math.min(Math.round(gap / 0.1), 30 * cal.ticksPerDay);
    // Later than the last vehicle of the line that is still due to leave.
    let base = cal.tick;
    for (const id of line.vehicles) {
      const o = state.vehicles[id];
      if (o && o.state === VSTATE.IN_DEPOT && ids.indexOf(id) < 0 && o.pos.depart + ticks > base) base = o.pos.depart + ticks;
    }
    const anyOut = line.vehicles.some((id) => { const o = state.vehicles[id]; return o && o.state !== VSTATE.IN_DEPOT; });
    for (let k = 0; k < ids.length; k++) {
      const v = state.vehicles[ids[k]];
      v.pos.depart = base + (k + (anyOut ? 1 : 0)) * ticks;
    }
  }

  function bought(v) {
    sim.emit('vehicle:bought', { id: v.id });
  }

  // ---------------------------------------------------------------- commands
  function cmdBuy(cmd) {
    const units = Array.isArray(cmd.units) ? cmd.units : null;
    if (!units) return fail(ERR.BAD_ARGS, 'units must be a list of model keys');
    const count = cmd.count === undefined ? 1 : cmd.count | 0;
    if (count < 1 || count > MAX_BUY) return fail(ERR.BAD_ARGS, 'Buy 1 to ' + MAX_BUY + ' at a time');
    const lineId = cmd.line | 0;
    const chk = canBuy(cmd.depot, units, lineId);
    if (!chk.ok) return chk;
    if (liveCount() + count > MAX_VEHICLES) return fail(ERR.LIMIT, 'At most ' + MAX_VEHICLES + ' vehicles');
    const s = chk.summary;
    const cost = basePrice(s) * count;
    if (cmd.dryRun) return ok({ cost, vehicles: [] });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost });
    const d = net.depots[cmd.depot | 0];
    const name = cleanName(cmd.name);
    const ids = [];
    for (let k = 0; k < count; k++) {
      const v = makeVehicle(d, s, lineId, name ? (count > 1 ? name + ' ' + (k + 1) : name) : '');
      ids.push(v.id);
    }
    sim.money.spend(LEDGER.VEHICLES, cost);
    state.ver.vehicles++;
    if (lineId) {
      const line = state.lines[lineId];
      ctx.lines.recompute(line, true);
      spaceDepartures(line, ids);
    }
    for (const id of ids) bought(state.vehicles[id]);
    return ok({ cost, vehicles: ids });
  }

  /** Take a vehicle out of the world (it stays in the table). */
  function takeOut(v) {
    ctx.releaseTerminal(v);
    if (v.mode === MODE.WATER) ctx.ships.remove(v);
    else if (v.mode === MODE.AIR) ctx.planes.remove(v);
    else ctx.track.remove(v);
    v.speed = 0;
    ctx.renderDirty = true;
  }

  function sellNow(v) {
    const value = v.value;
    if (v.state !== VSTATE.IN_DEPOT) takeOut(v);
    const eco = ctx.econ();
    if (eco && eco.dropLoad) eco.dropLoad(v); else { v.load.length = 0; v.loadN = 0; for (const c of v.comps) c.used = 0; }
    detach(v);
    state.vehicles[v.id] = null;
    sim.money.earn(LEDGER.VEHICLES, value);
    state.ver.vehicles++;
    ctx.renderDirty = true;
    sim.emit('vehicle:sold', { id: v.id, value });
    return value;
  }

  function cmdSell(cmd) {
    const v = state.vehicles[cmd.vehicle | 0];
    if (!v) return fail(ERR.NOT_FOUND);
    const cost = -v.value;
    if (cmd.dryRun) return ok({ cost });
    sellNow(v);
    return ok({ cost });
  }

  function sendHome(v) {
    const p = v.pos;
    p.toDepot = 1;
    if (v.state === VSTATE.IN_DEPOT) return;
    ctx.orders.retarget(v);
  }

  function cmdAssign(cmd) {
    const v = state.vehicles[cmd.vehicle | 0];
    if (!v) return fail(ERR.NOT_FOUND);
    const lineId = cmd.line | 0;
    const line = lineId ? state.lines[lineId] : null;
    if (lineId && !line) return fail(ERR.NOT_FOUND, 'No such line');
    if (line && line.mode !== v.mode) return fail(ERR.WRONG_MODE);
    if (line && v.line === lineId) return fail(ERR.NOTHING);
    if (cmd.dryRun) return ok();
    reassign(v, line);
    return ok();
  }

  function reassign(v, line) {
    const eco = ctx.econ();
    if (v.loadN > 0 && eco && eco.dropLoad) eco.dropLoad(v);
    detach(v);
    const p = v.pos;
    p.sell = 0;
    p.legFrom = -1; p.legT0 = 0;
    if (!line) { sendHome(v); state.ver.vehicles++; return; }
    attach(v, line);
    p.toDepot = 0; p.stay = 0;
    ctx.lines.recompute(line, true);
    if (v.state === VSTATE.IN_DEPOT) spaceDepartures(line, [v.id]);
    else ctx.orders.retarget(v);
    state.ver.vehicles++;
  }

  function cmdToDepot(cmd) {
    const v = state.vehicles[cmd.vehicle | 0];
    if (!v) return fail(ERR.NOT_FOUND);
    if (v.pos.toDepot && v.pos.stay) return fail(ERR.NOTHING);
    if (cmd.dryRun) return ok();
    v.pos.stay = 1;
    sendHome(v);
    return ok();
  }

  function cmdStart(cmd) {
    const v = state.vehicles[cmd.vehicle | 0];
    if (!v) return fail(ERR.NOT_FOUND);
    const p = v.pos;
    if (!p.stay && !p.toDepot) return fail(ERR.NOTHING);
    if (cmd.dryRun) return ok();
    p.stay = 0; p.toDepot = 0; p.sell = 0;
    if (v.state === VSTATE.IN_DEPOT) { p.depart = cal.tick; p.retry = cal.tick; }
    else if (v.line) ctx.orders.retarget(v);
    return ok();
  }

  /** Default replacement units: the same models, or their successors where they are no longer built. */
  function successorUnits(v) {
    const out = [];
    for (const k of v.units) {
      const m = successorOf(modelByKey(k), cal.year);
      if (!m) return null;
      out.push(m.key);
    }
    return out;
  }

  function replaceCheck(v, units) {
    const s = consistSummary(units);
    if (!s.ok) return fail(s.error, consistErrorText(s));
    if (s.mode !== v.mode) return fail(ERR.WRONG_MODE);
    for (const m of s.models) if (!isAvailable(m, cal.year)) return fail(ERR.NOT_AVAILABLE, m.name + ' is not built in ' + cal.year);
    if (s.electric && !v.electric && (s.mode === MODE.RAIL || s.mode === MODE.TRAM)) {
      const c = canBuy(v.depot, units, 0);
      if (!c.ok && c.error === ERR.NEED_ELECTRIC) return c;
    }
    if (s.mode === MODE.AIR && s.runway > v.runway) {
      const d = net.depots[v.depot], ap = d ? net.stations[d.station] : null;
      if (!ap || ap.size < s.runway) return fail(ERR.INVALID, 'The airport is too small for this aircraft');
    }
    return ok({ summary: s, cost: basePrice(s) - v.value });
  }

  /** Swap the consist in place: new units, new age, cargo dropped, same id, line and position. */
  function replaceInPlace(v, s, cost) {
    const eco = ctx.econ();
    if (v.loadN > 0 && eco && eco.dropLoad) eco.dropLoad(v);
    v.load.length = 0; v.loadN = 0;
    const oldParts = v.units.length;
    applyConsist(v, s);
    v.price = basePrice(s);
    v.value = v.price;
    v.age = 0;
    v.condition = 1;
    v.bought = cal.day;
    v.pos.old = 0;
    v.pos.wear = 0;
    v.pos.mass = v.weight;
    if (oldParts !== v.units.length) ctx.renderDirty = true;
    sim.money.spend(LEDGER.VEHICLES, cost);
    state.ver.vehicles++;
    if (v.line) ctx.lines.touch(state.lines[v.line]);
    sim.emit('vehicle:replaced', { id: v.id });
  }

  function cmdReplace(cmd) {
    const v = state.vehicles[cmd.vehicle | 0];
    if (!v) return fail(ERR.NOT_FOUND);
    const units = Array.isArray(cmd.units) ? cmd.units : successorUnits(v);
    if (!units) return fail(ERR.NOT_AVAILABLE, 'No replacement model is built this year');
    const r = replaceCheck(v, units);
    if (!r.ok) return r;
    if (cmd.dryRun) return ok({ cost: r.cost });
    if (!sim.money.canAfford(r.cost)) return fail(ERR.NO_MONEY, null, { cost: r.cost });
    replaceInPlace(v, r.summary, r.cost);
    return ok({ cost: r.cost });
  }

  function cmdRename(cmd) {
    const v = state.vehicles[cmd.vehicle | 0];
    if (!v) return fail(ERR.NOT_FOUND);
    const name = cleanName(cmd.name);
    if (!name) return fail(ERR.BAD_ARGS, 'Give a name');
    if (cmd.dryRun) return ok();
    v.name = name;
    return ok();
  }

  function cmdSetAuto(cmd) {
    const v = state.vehicles[cmd.vehicle | 0];
    if (!v) return fail(ERR.NOT_FOUND);
    if (cmd.dryRun) return ok();
    v.autoReplace = !!cmd.on;
    return ok();
  }

  // ---------------------------------------------------------------- depots
  function enterDepot(v) {
    takeOut(v);
    const d = net.depots[v.depot];
    const p = v.pos;
    ctx.orders.setState(v, VSTATE.IN_DEPOT);
    if (d) { v.x = d.x; v.y = d.y; v.z = d.z; v.heading = d.heading; }
    p.toDepot = 0;
    p.pend = 0;
    p.legFrom = -1; p.legT0 = 0;
    p.depart = cal.tick + 20;
    p.retry = cal.tick + 20;
    if (p.sell) { sellNow(v); return; }
    if (!v.line) p.stay = 0;
  }

  // ---------------------------------------------------------------- daily service (system 310)
  function newsOld(v) {
    sim.emit('vehicle:old', { vehicle: v.id });
    sim.emit('news', {
      kind: NEWS.VEHICLE_OLD, text: v.name + ' has reached the end of its design life and costs more to run.',
      ref: { kind: 'vehicle', id: v.id }, x: v.state === VSTATE.IN_DEPOT ? -1 : v.x, z: v.state === VSTATE.IN_DEPOT ? -1 : v.z,
    });
  }

  function chargeRunning(v, days) {
    const p = v.pos;
    const factor = 1 + (1 - v.condition) * COST_AT_END / 0.75;
    p.costAcc += sim.money.running(v.runCost * days / DAYS_PER_YEAR * factor);
    const whole = Math.floor(p.costAcc);
    if (whole <= 0) return;
    p.costAcc -= whole;
    sim.money.spend(LEDGER.RUN_ROAD + v.mode, whole);
    v.stats.cost[0] += whole;
    const line = v.line ? state.lines[v.line] : null;
    if (line) { line.stats.cost[0] += whole; line.stats.cur -= whole; }
  }

  function breakdown(v) {
    const p = v.pos;
    p.prev = v.state;
    p.brokenUntil = cal.tick + rngIntRange(state.rng, 2, 6) * cal.ticksPerDay;
    p.wear += 0.02;
    v.stats.breakdowns++;
    v.speed = 0;
    ctx.orders.setState(v, VSTATE.BROKEN);
  }

  function tryAutoReplace(v) {
    const units = successorUnits(v);
    if (!units) return;
    const r = replaceCheck(v, units);
    if (!r.ok || !sim.money.canAfford(r.cost)) return;
    replaceInPlace(v, r.summary, r.cost);
  }

  function daily(v) {
    const p = v.pos;
    v.age++;
    const lifeShare = v.age / v.life;
    let c = 1 - 0.75 * lifeShare - p.wear;
    v.condition = c < 0.05 ? 0.05 : c > 1 ? 1 : Math.round(c * 1e4) / 1e4;
    v.value = Math.round(v.price * Math.max(0.1, 1 - 0.9 * lifeShare));
    if (v.age >= v.life && !p.old) { p.old = 1; newsOld(v); }
    const s = v.state;
    if (s !== VSTATE.IN_DEPOT) chargeRunning(v, 1);
    if (p.kmDay > 0) {
      const eco = ctx.econ();
      if (eco && eco.addEmission && v.emissions > 0) eco.addEmission(v.x, v.z, v.emissions * p.kmDay / 1000 * EMISSION_PER_KM);
      p.kmDay = 0;
    }
    const moving = s === VSTATE.MOVING || s === VSTATE.TO_DEPOT || s === VSTATE.WAITING;
    if (moving && (v.mode !== MODE.AIR || p.phase === 1 || p.phase === 7)) {
      const pr = (BREAKDOWN_FROM - v.condition) * BREAKDOWN_RATE * diff.breakdowns;
      if (pr > 0 && rngFloat(state.rng) < pr) breakdown(v);
    }
    const line = v.line ? state.lines[v.line] : null;
    if (p.old && (v.autoReplace || (line && line.autoReplace)) && (s === VSTATE.IN_DEPOT || (s === VSTATE.AT_STOP && v.loadN === 0))) tryAutoReplace(v);
  }

  function serviceSystem() {
    const list = state.vehicles, n = list.length, tpd = cal.ticksPerDay;
    const a = sliceStart(cal.tick, n, tpd), b = sliceEnd(cal.tick, n, tpd);
    for (let i = a; i < b; i++) { const v = list[i]; if (v) daily(v); }
  }

  function yearRoll() {
    const list = state.vehicles;
    for (let i = 1; i < list.length; i++) {
      const v = list[i];
      if (!v) continue;
      const s = v.stats;
      s.income[1] = s.income[0]; s.income[0] = 0;
      s.cost[1] = s.cost[0]; s.cost[0] = 0;
      s.carried[1] = s.carried[0]; s.carried[0] = 0;
    }
  }

  function depotVehicleCount(depotId) {
    let n = 0;
    const list = state.vehicles;
    for (let i = 1; i < list.length; i++) { const v = list[i]; if (v && v.depot === depotId) n++; }
    return n;
  }

  const reg = sim.commands;
  reg.register('vehicle.buy', (_s, c) => cmdBuy(c));
  reg.register('vehicle.sell', (_s, c) => cmdSell(c));
  reg.register('vehicle.assign', (_s, c) => cmdAssign(c));
  reg.register('vehicle.toDepot', (_s, c) => cmdToDepot(c));
  reg.register('vehicle.start', (_s, c) => cmdStart(c));
  reg.register('vehicle.replace', (_s, c) => cmdReplace(c));
  reg.register('vehicle.rename', (_s, c) => cmdRename(c));
  reg.register('vehicle.setAutoReplace', (_s, c) => cmdSetAuto(c));

  return {
    canBuy, makeVehicle, basePrice, enterDepot, sellNow, sendHome, reassign, serviceSystem, yearRoll,
    depotVehicleCount, successorUnits, spaceDepartures, replaceCheck, replaceInPlace,
  };
}
