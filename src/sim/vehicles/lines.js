// Lines: ordered stop lists with per-stop load rules, the vehicles that serve them, leg paths, travel
// time estimates (replaced by measured times), validity, statistics and the overlay polyline.

import {
  MODE, MODE_NAMES, VSTATE, LOAD, UNLOAD, ERR, NEWS, LEDGER, MOTION_SCALE, TILE, MAX_VEHICLES,
  allocId, tableAdd, ok, fail, kmh, clamp,
} from '../core/index.js';

const LINE_COLORS = Object.freeze([
  0xd1495b, 0x2e86ab, 0xedae49, 0x00798c, 0x8e5572, 0x66a182, 0xf18f01, 0x3d5a80,
  0xc73e1d, 0x6a4c93, 0x1b998b, 0xe36414,
]);
const STATION_KINDS = Object.freeze([['bus_stop', 'truck_station'], ['tram_stop'], ['train_station'], ['harbour'], ['airport']]);
const TYPICAL_SPEED = [kmh(40), kmh(30), kmh(80), kmh(20), kmh(250)];
const DWELL_EST = [6, 8, 20, 30, 45];      // seconds of dwell added to an estimated leg
const NAME_MAX = 40;
const RECOMPUTE_PER_RUN = 3;
const MAX_LINE_VEHICLES = 200;

function cleanName(s) { return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) : ''; }

export function createLines(ctx) {
  const { sim, state } = ctx;
  const net = state.net;
  const cal = state.calendar;

  function netVer(mode) {
    const v = state.ver;
    return mode === MODE.RAIL ? v.rail : mode === MODE.WATER ? v.nav : mode === MODE.AIR ? 0 : v.road;
  }

  function stationFits(mode, st) { return !!st && STATION_KINDS[mode].indexOf(st.kind) >= 0; }

  /** Path flags of the vehicle a line's validity is judged for (its first vehicle, else a permissive one). */
  function typical(line, out) {
    const v = line.vehicles.length ? state.vehicles[line.vehicles[0]] : null;
    out.electric = !!(v && v.electric);
    out.hs = !!(v && v.hs);
    out.bus = v ? !!v.isBus : true;
    out.runway = 0;
    for (const id of line.vehicles) { const o = state.vehicles[id]; if (o && o.runway > out.runway) out.runway = o.runway; }
    out.speed = v ? v.topSpeed : TYPICAL_SPEED[line.mode];
    return out;
  }
  const flags = { electric: false, hs: false, bus: true, runway: 0, speed: 1 };
  const roadOpts = { bus: false, electric: false };
  const railOpts = { electric: false, hs: false };

  function roadNode(st, terminal) {
    if (st.kind === 'truck_station') return st.access || (st.terminals[0] ? st.terminals[0].node : 0);
    const t = terminal >= 0 && terminal < st.terminals.length ? st.terminals[terminal] : st.terminals[0];
    return t ? t.node : 0;
  }

  function termList(st, terminal, out) {
    out.length = 0;
    if (terminal >= 0 && terminal < st.terminals.length) out.push(st.terminals[terminal]);
    else for (let i = 0; i < st.terminals.length && out.length < 4; i++) out.push(st.terminals[i]);
    return out;
  }
  const tA = [], tB = [];

  /** Flight distance between two airports along the route aircraft fly (m), or 0 when impossible. */
  function airDist(a, b) {
    const ra = a.runway, rb = b.runway;
    if (!ra || !rb) return 0;
    return ra.len + Math.hypot(rb.ax - ra.bx, rb.az - ra.bz) + rb.len;
  }

  /** Path of one leg as {dist, time (physical s at limits), path}, or null. */
  function legPath(line, a, b, f, out) {
    const sa = net.stations[a.station], sb = net.stations[b.station];
    if (!stationFits(line.mode, sa) || !stationFits(line.mode, sb)) return null;
    out.path = null; out.water = null;
    const api = ctx.network();
    if (sa.id === sb.id) { out.dist = 0; out.time = 0; return out; }
    switch (line.mode) {
      case MODE.ROAD: case MODE.TRAM: {
        const na = roadNode(sa, a.terminal), nb = roadNode(sb, b.terminal);
        if (!na || !nb) return null;
        roadOpts.bus = f.bus; roadOpts.electric = f.electric;
        const p = api.findPath(line.mode, na, nb, line.mode === MODE.TRAM ? (f.electric ? roadOpts : undefined) : roadOpts);
        if (!p) return null;
        out.dist = p.total; out.time = p.time; out.path = p;
        return out;
      }
      case MODE.RAIL: {
        railOpts.electric = f.electric; railOpts.hs = f.hs;
        termList(sa, a.terminal, tA); termList(sb, b.terminal, tB);
        for (const ta of tA) {
          if (!ta.nodes || ta.nodes.length < 2) continue;
          for (const tb of tB) {
            if (!tb.nodes || tb.nodes.length < 2) continue;
            for (let ea = 0; ea < 2; ea++) {
              for (let eb = 0; eb < 2; eb++) {
                const from = ea ? ta.nodes[ta.nodes.length - 1] : ta.nodes[0];
                const to = eb ? tb.nodes[tb.nodes.length - 1] : tb.nodes[0];
                const p = api.findPath(MODE.RAIL, from, to, railOpts);
                if (p) { out.dist = p.total; out.time = p.time; out.path = p; return out; }
              }
            }
          }
        }
        return null;
      }
      case MODE.WATER: {
        termList(sa, a.terminal, tA); termList(sb, b.terminal, tB);
        for (const ta of tA) for (const tb of tB) {
          if (ta.tile < 0 || tb.tile < 0) continue;
          const p = api.findWaterPath(ta.tile, tb.tile);
          if (p) { out.dist = p.total; out.time = p.total / TYPICAL_SPEED[MODE.WATER]; out.water = p; return out; }
        }
        return null;
      }
      case MODE.AIR: {
        if (sa.size < f.runway || sb.size < f.runway) return null;
        const d = airDist(sa, sb);
        if (!(d > 0)) return null;
        out.dist = d; out.time = d / Math.max(f.speed * 0.8, 1);
        return out;
      }
      default: return null;
    }
  }
  const legOut = { dist: 0, time: 0, path: null, water: null };

  function newLine(id, mode, name, color) {
    return {
      id, name, color, mode, stops: [], vehicles: [], valid: false, classMask: 0, legTime: [], legDist: [],
      roundTrip: 0, headway: 0, capacity: 0,
      stats: { income: [0, 0], cost: [0, 0], carried: [0, 0], months: new Array(12).fill(0), cur: 0 },
      autoReplace: false,
      rev: 1, calc: [-1, -1, -1], legMeasured: [], warned: false,
    };
  }

  /** Something about the line's stops or vehicles changed: recompute soon, tell readers now. */
  function touch(line) {
    if (!line) return;
    line.rev++;
    state.ver.lines++;
  }

  function vehicleFacts(line) {
    let mask = 0, cap = 0, n = 0;
    for (const id of line.vehicles) {
      const v = state.vehicles[id];
      if (!v) continue;
      mask |= v.classes;
      cap += v.capN;
      n++;
    }
    line.classMask = mask;
    line.capacity = n ? Math.round(cap / n) : 0;
  }

  function refreshTimes(line) {
    let sum = 0;
    for (let i = 0; i < line.legTime.length; i++) sum += line.legTime[i];
    line.roundTrip = Math.round(sum * 10) / 10;
    const n = line.vehicles.length;
    line.headway = n ? Math.round(line.roundTrip / n * 10) / 10 : 0;
  }

  /** Recompute legs, validity and capacity when the network, the stations or the line changed. */
  function recompute(line, force) {
    const c = line.calc, nv = netVer(line.mode), sv = state.ver.stations;
    const oldValid = line.valid, oldMask = line.classMask;
    vehicleFacts(line);
    if (force || c[0] !== nv || c[1] !== sv || c[2] !== line.rev) {
      c[0] = nv; c[1] = sv; c[2] = line.rev;
      const n = line.stops.length;
      typical(line, flags);
      let valid = n >= 2;
      if (line.legTime.length !== n || line.legMeasured.length !== n) { line.legTime = new Array(n).fill(0); line.legMeasured = new Array(n).fill(false); }
      line.legDist = new Array(n).fill(0);
      for (let i = 0; i < n; i++) {
        const r = legPath(line, line.stops[i], line.stops[(i + 1) % n], flags, legOut);
        if (!r) { valid = false; line.legDist[i] = 0; if (!line.legMeasured[i]) line.legTime[i] = 0; continue; }
        line.legDist[i] = Math.round(r.dist);
        if (!line.legMeasured[i]) {
          const t = Math.max(r.time, r.dist / Math.max(1, flags.speed)) / MOTION_SCALE;
          line.legTime[i] = Math.round((t * 1.1 + DWELL_EST[line.mode]) * 10) / 10;
        }
      }
      line.valid = valid;
    }
    refreshTimes(line);
    if (line.valid !== oldValid || line.classMask !== oldMask) {
      state.ver.lines++;
      sim.emit('line:changed', { id: line.id });
    }
  }

  function linesSystem() {
    let budget = RECOMPUTE_PER_RUN;
    const list = state.lines;
    for (let i = 1; i < list.length; i++) {
      const line = list[i];
      if (!line) continue;
      const c = line.calc;
      if (budget > 0 && (c[0] !== netVer(line.mode) || c[1] !== state.ver.stations || c[2] !== line.rev)) {
        budget--;
        recompute(line, false);
      } else refreshTimes(line);
    }
  }

  // ---------------------------------------------------------------- vehicle stop indices after edits
  function remapStops(line, map) {
    for (const id of line.vehicles) {
      const v = state.vehicles[id];
      if (!v) continue;
      const n = line.stops.length;
      let next = n ? map(v.stop, v) : 0;
      if (n === 0) { v.stop = 0; ctx.orders.retarget(v); continue; }
      if (next < 0 || next >= n) next = ((next % n) + n) % n;
      v.stop = next;
      v.pos.legFrom = -1;
      if (v.state === VSTATE.AT_STOP) continue;
      const s = line.stops[next];
      if (v.pos.tk !== 1 || v.pos.tsid !== s.station || v.pos.tsTerminal !== s.terminal) ctx.orders.retarget(v);
    }
  }

  // ---------------------------------------------------------------- commands
  function getLine(cmd) { return state.lines[cmd.line | 0] || null; }

  function cmdCreate(cmd) {
    const mode = cmd.mode;
    if (!Number.isInteger(mode) || mode < 0 || mode > 4) return fail(ERR.BAD_ARGS, 'Unknown transport mode');
    if (cmd.dryRun) return ok();
    const id = allocId(state, 'line');
    const name = cleanName(cmd.name) || MODE_NAMES[mode] + ' line ' + id;
    const color = Number.isInteger(cmd.color) ? cmd.color & 0xffffff : LINE_COLORS[(id - 1) % LINE_COLORS.length];
    const line = newLine(id, mode, name, color);
    tableAdd(state.lines, line);
    recompute(line, true);
    state.ver.lines++;
    sim.emit('line:added', { id });
    return ok({ line: id });
  }

  function cmdDelete(cmd) {
    const line = getLine(cmd);
    if (!line) return fail(ERR.NOT_FOUND);
    if (cmd.dryRun) return ok();
    const ids = line.vehicles.slice();
    for (const id of ids) {
      const v = state.vehicles[id];
      if (v) ctx.fleet.reassign(v, null);
    }
    state.lines[line.id] = null;
    lineCache.delete(line.id);
    state.ver.lines++;
    sim.emit('line:removed', { id: line.id });
    return ok();
  }

  function cmdRename(cmd) {
    const line = getLine(cmd);
    if (!line) return fail(ERR.NOT_FOUND);
    const name = cleanName(cmd.name);
    if (!name) return fail(ERR.BAD_ARGS, 'Give a name');
    if (cmd.dryRun) return ok();
    line.name = name;
    sim.emit('line:changed', { id: line.id });
    return ok();
  }

  function cmdColor(cmd) {
    const line = getLine(cmd);
    if (!line) return fail(ERR.NOT_FOUND);
    if (!Number.isInteger(cmd.color)) return fail(ERR.BAD_ARGS);
    if (cmd.dryRun) return ok();
    line.color = cmd.color & 0xffffff;
    sim.emit('line:changed', { id: line.id });
    return ok();
  }

  function stopRules(cmd, base) {
    const load = cmd.load === undefined ? base.load : cmd.load;
    const unload = cmd.unload === undefined ? base.unload : cmd.unload;
    if (!(load >= LOAD.AVAILABLE && load <= LOAD.NONE) || !Number.isInteger(load)) return null;
    if (!(unload >= UNLOAD.AUTO && unload <= UNLOAD.NONE) || !Number.isInteger(unload)) return null;
    return { load, unload };
  }

  function cmdAddStop(cmd) {
    const line = getLine(cmd);
    if (!line) return fail(ERR.NOT_FOUND);
    const st = net.stations[cmd.station | 0];
    if (!st) return fail(ERR.NOT_FOUND, 'No such station');
    if (!stationFits(line.mode, st)) return fail(ERR.WRONG_MODE, 'That station does not serve this line\'s vehicles');
    const terminal = cmd.terminal === undefined ? -1 : cmd.terminal | 0;
    if (terminal < -1 || terminal >= st.terminals.length) return fail(ERR.BAD_ARGS, 'No such platform or terminal');
    const rules = stopRules(cmd, { load: LOAD.AVAILABLE, unload: UNLOAD.AUTO });
    if (!rules) return fail(ERR.BAD_ARGS, 'Unknown load or unload rule');
    const n = line.stops.length;
    const index = cmd.index === undefined || cmd.index === null ? n : clamp(cmd.index | 0, 0, n);
    if (n > 0) {
      const before = line.stops[(index - 1 + n) % n], after = line.stops[index % n];
      if (before.station === st.id || after.station === st.id) return fail(ERR.INVALID, 'The line already stops there right before or after');
    }
    if (cmd.dryRun) return ok({ index, valid: line.valid });
    line.stops.splice(index, 0, { station: st.id, terminal, load: rules.load, unload: rules.unload });
    line.legTime.splice(index, 0, 0); line.legMeasured.splice(index, 0, false);
    if (index > 0) line.legMeasured[index - 1] = false;
    touch(line);
    remapStops(line, (s) => (s >= index && n > 0 ? s + 1 : s));
    recompute(line, true);
    sim.emit('line:changed', { id: line.id });
    return ok({ index, valid: line.valid });
  }

  function cmdRemoveStop(cmd) {
    const line = getLine(cmd);
    if (!line) return fail(ERR.NOT_FOUND);
    const i = cmd.index | 0;
    if (i < 0 || i >= line.stops.length) return fail(ERR.BAD_ARGS, 'No such stop');
    if (cmd.dryRun) return ok({ valid: line.valid });
    line.stops.splice(i, 1);
    line.legTime.splice(i, 1); line.legMeasured.splice(i, 1);
    if (i > 0) line.legMeasured[i - 1] = false;
    else if (line.legMeasured.length) line.legMeasured[line.legMeasured.length - 1] = false;
    touch(line);
    const n = line.stops.length;
    // A vehicle standing at the removed stop finishes there and then heads for the stop that took its place.
    remapStops(line, (s, v) => (s > i ? s - 1 : s === i ? (v.state === VSTATE.AT_STOP ? (i - 1 + n) % n : i % n) : s));
    recompute(line, true);
    sim.emit('line:changed', { id: line.id });
    return ok({ valid: line.valid });
  }

  function cmdMoveStop(cmd) {
    const line = getLine(cmd);
    if (!line) return fail(ERR.NOT_FOUND);
    const n = line.stops.length, from = cmd.from | 0, to = cmd.to | 0;
    if (from < 0 || from >= n || to < 0 || to >= n) return fail(ERR.BAD_ARGS, 'No such stop');
    if (from === to) return fail(ERR.NOTHING);
    if (cmd.dryRun) return ok({ valid: line.valid });
    const order = [];
    for (let k = 0; k < n; k++) order.push(k);
    const [moved] = order.splice(from, 1);
    order.splice(to, 0, moved);
    const [s] = line.stops.splice(from, 1);
    line.stops.splice(to, 0, s);
    line.legMeasured = new Array(n).fill(false);
    touch(line);
    remapStops(line, (old) => order.indexOf(old));
    recompute(line, true);
    sim.emit('line:changed', { id: line.id });
    return ok({ valid: line.valid });
  }

  function cmdSetStop(cmd) {
    const line = getLine(cmd);
    if (!line) return fail(ERR.NOT_FOUND);
    const i = cmd.index | 0;
    if (i < 0 || i >= line.stops.length) return fail(ERR.BAD_ARGS, 'No such stop');
    const stop = line.stops[i];
    const st = net.stations[stop.station];
    const terminal = cmd.terminal === undefined ? stop.terminal : cmd.terminal | 0;
    if (terminal < -1 || (st && terminal >= st.terminals.length)) return fail(ERR.BAD_ARGS, 'No such platform or terminal');
    const rules = stopRules(cmd, stop);
    if (!rules) return fail(ERR.BAD_ARGS, 'Unknown load or unload rule');
    if (cmd.dryRun) return ok();
    const termChanged = terminal !== stop.terminal;
    stop.terminal = terminal; stop.load = rules.load; stop.unload = rules.unload;
    if (termChanged) {
      line.legMeasured[i] = false;
      line.legMeasured[(i - 1 + line.stops.length) % line.stops.length] = false;
      touch(line);
      remapStops(line, (s) => s);
      recompute(line, true);
    }
    sim.emit('line:changed', { id: line.id });
    return ok();
  }

  function cmdSetCount(cmd) {
    const line = getLine(cmd);
    if (!line) return fail(ERR.NOT_FOUND);
    const count = cmd.count | 0;
    if (count < 0 || count > MAX_LINE_VEHICLES) return fail(ERR.BAD_ARGS, 'Between 0 and ' + MAX_LINE_VEHICLES + ' vehicles');
    const cur = line.vehicles.length;
    if (count === cur) return fail(ERR.NOTHING);
    if (count > cur) {
      const first = cur ? state.vehicles[line.vehicles[0]] : null;
      const units = Array.isArray(cmd.units) ? cmd.units : first ? first.units.slice() : null;
      const depotId = cmd.depot ? cmd.depot | 0 : first ? first.depot : 0;
      if (!units || !depotId) return fail(ERR.BAD_ARGS, 'Choose a vehicle model and a depot for the first vehicle');
      const chk = ctx.fleet.canBuy(depotId, units, line.id);
      if (!chk.ok) return chk;
      let live = 0;
      for (let i = 1; i < state.vehicles.length; i++) if (state.vehicles[i]) live++;
      if (live + count - cur > MAX_VEHICLES) return fail(ERR.LIMIT, 'At most ' + MAX_VEHICLES + ' vehicles');
      const cost = ctx.fleet.basePrice(chk.summary) * (count - cur);
      if (cmd.dryRun) return ok({ cost, vehicles: [], removing: [] });
      if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost });
      const d = net.depots[depotId];
      const ids = [];
      for (let k = cur; k < count; k++) ids.push(ctx.fleet.makeVehicle(d, chk.summary, line.id, '').id);
      sim.money.spend(LEDGER.VEHICLES, cost);
      state.ver.vehicles++;
      recompute(line, true);
      ctx.fleet.spaceDepartures(line, ids);
      for (const id of ids) sim.emit('vehicle:bought', { id });
      return ok({ cost, vehicles: ids, removing: [] });
    }
    const sorted = line.vehicles.slice().sort((a, b) => b - a).slice(0, cur - count);
    if (cmd.dryRun) return ok({ vehicles: [], removing: sorted });
    for (const id of sorted) {
      const v = state.vehicles[id];
      if (!v) continue;
      v.pos.sell = 1;
      ctx.fleet.reassign(v, null);
      v.pos.sell = 1;
      v.pos.stay = 1;
      if (v.state === VSTATE.IN_DEPOT) ctx.fleet.sellNow(v);
    }
    recompute(line, true);
    return ok({ vehicles: [], removing: sorted });
  }

  function cmdSetAuto(cmd) {
    const line = getLine(cmd);
    if (!line) return fail(ERR.NOT_FOUND);
    if (cmd.dryRun) return ok();
    line.autoReplace = !!cmd.on;
    sim.emit('line:changed', { id: line.id });
    return ok();
  }

  // ---------------------------------------------------------------- months and years
  function monthClose() {
    const list = state.lines;
    for (let i = 1; i < list.length; i++) {
      const line = list[i];
      if (!line) continue;
      const m = line.stats.months;
      m.shift();
      m.push(Math.round(line.stats.cur));
      line.stats.cur = 0;
      if (line.vehicles.length === 0) { line.warned = false; continue; }
      let bad = true;
      for (let k = 0; k < m.length; k++) if (m[k] >= 0) { bad = false; break; }
      if (bad && !line.warned) {
        line.warned = true;
        sim.emit('news', { kind: NEWS.LINE, text: line.name + ' has lost money for twelve months in a row.', ref: { kind: 'line', id: line.id } });
      } else if (!bad && m[m.length - 1] >= 0) line.warned = false;
    }
  }

  function yearRoll() {
    const list = state.lines;
    for (let i = 1; i < list.length; i++) {
      const line = list[i];
      if (!line) continue;
      const s = line.stats;
      s.income[1] = s.income[0]; s.income[0] = 0;
      s.cost[1] = s.cost[0]; s.cost[0] = 0;
      s.carried[1] = s.carried[0]; s.carried[0] = 0;
    }
  }

  // ---------------------------------------------------------------- overlay polyline
  const lineCache = new Map();
  const EMPTY = new Float32Array(0);
  function linePolyline(lineId) {
    const line = state.lines[lineId | 0];
    if (!line || line.stops.length < 2) return EMPTY;
    const key0 = netVer(line.mode), key1 = state.ver.stations, key2 = line.rev;
    const hit = lineCache.get(line.id);
    if (hit && hit.k0 === key0 && hit.k1 === key1 && hit.k2 === key2) return hit.arr;
    typical(line, flags);
    const pts = [];
    const n = line.stops.length;
    for (let i = 0; i < n; i++) {
      const a = line.stops[i], b = line.stops[(i + 1) % n];
      const r = legPath(line, a, b, flags, legOut);
      if (!r) continue;
      if (r.path) {
        for (let k = 0; k < r.path.nodes.length; k++) {
          const nd = net.nodes[r.path.nodes[k]];
          if (nd) pts.push((nd.tx + 0.5) * TILE, nd.y + 0.4, (nd.ty + 0.5) * TILE);
        }
      } else if (r.water) {
        const N = state.world.size;
        for (let k = 0; k < r.water.tiles.length; k++) {
          const t = r.water.tiles[k];
          pts.push((t % N + 0.5) * TILE, state.world.waterY[t] + 0.4, (((t / N) | 0) + 0.5) * TILE);
        }
      } else if (line.mode === MODE.AIR) {
        const sa = net.stations[a.station], sb = net.stations[b.station];
        const ra = sa.runway, rb = sb.runway, top = Math.max(ra.y, rb.y) + 300;
        pts.push(ra.ax, ra.y + 0.4, ra.az, ra.bx, ra.y + 0.4, ra.bz, (ra.bx + rb.ax) / 2, top, (ra.bz + rb.az) / 2, rb.ax, rb.y + 0.4, rb.az, rb.bx, rb.y + 0.4, rb.bz);
      }
    }
    const arr = new Float32Array(pts);
    lineCache.set(line.id, { k0: key0, k1: key1, k2: key2, arr });
    return arr;
  }

  const reg = sim.commands;
  reg.register('line.create', (_s, c) => cmdCreate(c));
  reg.register('line.delete', (_s, c) => cmdDelete(c));
  reg.register('line.rename', (_s, c) => cmdRename(c));
  reg.register('line.setColor', (_s, c) => cmdColor(c));
  reg.register('line.addStop', (_s, c) => cmdAddStop(c));
  reg.register('line.removeStop', (_s, c) => cmdRemoveStop(c));
  reg.register('line.moveStop', (_s, c) => cmdMoveStop(c));
  reg.register('line.setStop', (_s, c) => cmdSetStop(c));
  reg.register('line.setVehicleCount', (_s, c) => cmdSetCount(c));
  reg.register('line.setAutoReplace', (_s, c) => cmdSetAuto(c));

  return { touch, recompute, linesSystem, monthClose, yearRoll, linePolyline, stationFits, LINE_COLORS };
}
