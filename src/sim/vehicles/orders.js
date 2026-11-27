// What a vehicle does next, for every mode: pick the target (next line stop or the home depot), start
// the leg, arrive, unload and load by the stop's rules at the vehicle's loading speed, depart.

import { MODE, VSTATE, LOAD, UNLOAD, DT, MAX_FULL_LOAD_WAIT_DAYS } from '../core/index.js';

export const TK_NONE = 0, TK_STATION = 1, TK_DEPOT = 2;
/** Shortest stop per MODE in ticks, so a call is visible even when nothing moves. */
const MIN_DWELL = [8, 8, 25, 30, 40];
const LEG_EMA = 0.3;
const LOAD_RETRY_TICKS = 10;

export function createOrders(ctx) {
  const { sim, state } = ctx;
  const net = state.net;
  const dts = ctx.dts;

  const evArrived = { vehicle: 0, station: 0, line: 0 };
  const evDeparted = { vehicle: 0, station: 0, line: 0, income: 0, loaded: 0, unloaded: 0, x: 0, z: 0 };
  const evState = { vehicle: 0, state: 0 };

  function setState(v, s) {
    const old = v.state;
    if (old === s) return;
    v.state = s;
    if (s === VSTATE.BROKEN || s === VSTATE.NO_PATH || old === VSTATE.BROKEN || old === VSTATE.NO_PATH) {
      evState.vehicle = v.id; evState.state = s;
      sim.emit('vehicle:state', evState);
    }
  }

  // ---------------------------------------------------------------- terminal claims (state.fleet.termOcc)
  function claimTerminal(v, stationId, idx) {
    const p = v.pos;
    const key = stationId + ':' + idx;
    if (p.tcl === key) { p.tidx = idx; return; }
    releaseTerminal(v);
    const occ = state.fleet.termOcc;
    if (!occ[key]) occ[key] = v.id;
    p.tcl = occ[key] === v.id ? key : '';
    p.tidx = idx;
  }
  function releaseTerminal(v) {
    const p = v.pos;
    if (p.tcl) {
      const occ = state.fleet.termOcc;
      if (occ[p.tcl] === v.id) delete occ[p.tcl];
      p.tcl = '';
    }
  }

  // ---------------------------------------------------------------- targets
  function lineOf(v) { return v.line ? state.lines[v.line] || null : null; }

  /** Fill pos.tk / tsid / tsTerminal from the line and the depot order. */
  function chooseTarget(v) {
    const p = v.pos;
    const line = lineOf(v);
    p.tidx = -1;
    if (p.toDepot || !line || line.stops.length === 0) {
      p.tk = TK_DEPOT; p.tsid = v.depot; p.tsTerminal = -1;
      return;
    }
    if (v.stop >= line.stops.length || v.stop < 0) v.stop = 0;
    const s = line.stops[v.stop];
    p.tk = TK_STATION; p.tsid = s.station; p.tsTerminal = s.terminal;
  }

  function modeOf(v) { return v.mode === MODE.WATER ? ctx.ships : v.mode === MODE.AIR ? ctx.planes : ctx.track; }

  /**
   * Start the next leg. Uses one unit of the per-tick leg budget; without budget the vehicle tries
   * again next tick (pos.pend).
   */
  function planNext(v) {
    const p = v.pos;
    chooseTarget(v);
    const inDepot = v.state === VSTATE.IN_DEPOT;
    if (inDepot && p.tk === TK_DEPOT) { p.pend = 0; return; }
    if (ctx.budget.legs <= 0) { p.pend = 1; return; }
    ctx.budget.legs--;
    p.pend = 0;
    const r = modeOf(v).begin(v);
    if (r === 'ok') {
      if (inDepot) { ctx.renderDirty = true; p.tp = 1; }
      setState(v, p.tk === TK_DEPOT ? VSTATE.TO_DEPOT : VSTATE.MOVING);
    } else if (r === 'arrived') {
      arrive(v);
    } else if (r === 'wait') {
      p.retry = ctx.tick + 10;
      if (!inDepot) { p.pend = 1; setState(v, VSTATE.WAITING); }
    } else {
      releaseTerminal(v);
      p.retry = ctx.tick + 100;
      if (!inDepot) setState(v, VSTATE.NO_PATH);
      else p.depart = ctx.tick + 100;
    }
  }

  /** The target changed while the vehicle is out (line edited, depot order): steer to the new one. */
  function retarget(v) {
    const s = v.state;
    if (s === VSTATE.IN_DEPOT) return;
    if (s === VSTATE.AT_STOP) { v.pos.ph = Math.max(v.pos.ph, 1); return; }
    if (s === VSTATE.NO_PATH) { v.pos.retry = ctx.tick; return; }
    chooseTarget(v);
    modeOf(v).retarget(v);
    if (s !== VSTATE.BROKEN) setState(v, v.pos.tk === TK_DEPOT ? VSTATE.TO_DEPOT : VSTATE.MOVING);
    else v.pos.prev = v.pos.tk === TK_DEPOT ? VSTATE.TO_DEPOT : VSTATE.MOVING;
  }

  // ---------------------------------------------------------------- arrival, loading, departure
  function arrive(v) {
    const p = v.pos;
    if (p.tk === TK_DEPOT) { ctx.fleet.enterDepot(v); return; }
    const st = net.stations[p.tsid];
    if (!st) { p.pend = 1; advanceStop(v); setState(v, VSTATE.WAITING); return; }
    v.speed = 0;
    setState(v, VSTATE.AT_STOP);
    p.dw = 0; p.ph = 0; p.lacc = 0; p.inc = 0; p.ld = 0; p.ul = 0; p.arr = ctx.tick; p.wait = 0;
    if (p.tidx >= 0) claimTerminal(v, st.id, p.tidx);
    evArrived.vehicle = v.id; evArrived.station = st.id; evArrived.line = v.line;
    sim.emit('vehicle:arrived', evArrived);
  }

  function credit(v, line, income, moved) {
    v.stats.income[0] += income;
    v.stats.carried[0] += moved;
    if (line) {
      line.stats.income[0] += income;
      line.stats.carried[0] += moved;
      line.stats.cur += income;
    }
  }

  function compsFull(v, all) {
    const c = v.comps;
    let any = false;
    for (let i = 0; i < c.length; i++) {
      if (c[i].cap <= 0) continue;
      const full = c[i].used >= c[i].cap;
      if (full) any = true; else if (all) return false;
    }
    return all ? c.length > 0 : any;
  }

  /** One tick at a stop: unload, then load by the stop's rule, then leave. */
  function dwell(v) {
    const p = v.pos;
    const line = lineOf(v);
    p.dw++;
    if (!line || p.tk !== TK_STATION) { if (p.dw >= MIN_DWELL[v.mode]) depart(v); return; }
    let si = v.stop;
    if (si >= line.stops.length || line.stops[si].station !== p.tsid) si = line.stops.findIndex((s) => s.station === p.tsid);
    const stop = si >= 0 ? line.stops[si] : null;
    const eco = ctx.econ();
    const rate = v.loadRate * dts;
    p.lacc += rate;
    const cap = rate * 4 > 2 ? rate * 4 : 2;
    if (p.lacc > cap) p.lacc = cap;
    let n = Math.floor(p.lacc);

    if (p.ph === 0) {
      const rule = stop ? stop.unload : UNLOAD.AUTO;
      if (!eco || v.loadN === 0 || rule === UNLOAD.NONE) p.ph = 1;
      else {
        const r = eco.unloadVehicle(v, p.tsid, n, rule);
        const moved = r.moved, income = r.income, remaining = r.remaining;
        if (moved > 0) {
          p.lacc -= moved; n -= moved;
          p.ul += moved; p.inc += income;
          credit(v, line, income, moved);
        }
        if (remaining === 0) p.ph = 1;
      }
    }
    if (p.ph === 1) {
      const rule = stop ? stop.load : LOAD.NONE;
      if (!eco || rule === LOAD.NONE || v.capN === 0 || !stop) p.ph = 2;
      else if (v.loadN >= v.capN) p.ph = 2;
      else if (n >= 1 && ctx.tick >= p.wait) {
        const k = eco.loadVehicle(v, p.tsid, v.line, si, n);
        if (k > 0) { p.lacc -= k; p.ld += k; }
        else if (rule === LOAD.AVAILABLE) p.ph = 2;
        else if (compsFull(v, rule === LOAD.FULL_ALL)) p.ph = 2;
        else if (ctx.tick - p.arr > MAX_FULL_LOAD_WAIT_DAYS * state.calendar.ticksPerDay) p.ph = 2;
        else p.wait = ctx.tick + LOAD_RETRY_TICKS;
      }
    }
    if (p.ph >= 2 && p.dw >= MIN_DWELL[v.mode]) depart(v);
  }

  function advanceStop(v) {
    const line = lineOf(v);
    const n = line ? line.stops.length : 0;
    v.stop = n ? (v.stop + 1) % n : 0;
  }

  function depart(v) {
    const p = v.pos;
    const line = lineOf(v);
    evDeparted.vehicle = v.id; evDeparted.station = p.tsid; evDeparted.line = v.line;
    evDeparted.income = p.inc; evDeparted.loaded = p.ld; evDeparted.unloaded = p.ul;
    evDeparted.x = v.x; evDeparted.z = v.z;
    sim.emit('vehicle:departed', evDeparted);
    releaseTerminal(v);
    const tick = ctx.tick;
    if (line && line.stops.length) {
      const n = line.stops.length;
      const i = p.legFrom;
      if (i >= 0 && i < n && (i + 1) % n === v.stop && p.legT0 > 0 && line.stops[v.stop].station === p.tsid) {
        const secs = (tick - p.legT0) * DT;
        if (line.legMeasured[i]) line.legTime[i] += (secs - line.legTime[i]) * LEG_EMA;
        else { line.legTime[i] = secs; line.legMeasured[i] = true; }
      }
      p.legFrom = v.stop;
      p.legT0 = tick;
    } else { p.legFrom = -1; p.legT0 = 0; }
    p.inc = 0; p.ld = 0; p.ul = 0;
    advanceStop(v);
    p.mass = v.weight + ctx.payload(v);
    setState(v, VSTATE.WAITING);
    planNext(v);
  }

  return { setState, claimTerminal, releaseTerminal, chooseTarget, planNext, retarget, arrive, dwell, depart, lineOf };
}
