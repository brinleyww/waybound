// Ships (tile paths over navigable water, docks with a waiting area) and aircraft (gate, taxi, runway
// reservation, take-off, climb, cruise, descent with a holding circle, landing, taxi in).
//
// Ship pos: route = water tile indices of the leg, ri = segment (route[ri] -> route[ri+1]), off = metres
// along it, rem = metres left. Plane pos: phase (AIRPHASE), ap = airport it is at / leaving, dst = airport
// it flies to, the current phase segment (sx,sy,sz) -> (ex,ey,ez) of length len, off along it.

import { MODE, VSTATE, AIRPHASE, TILE, SQRT2, kmh, clamp } from '../core/index.js';
import { shipAccel, BRAKE } from './physics.js';

const DOCK_WAIT = 45;            // metres short of an occupied berth where a ship waits
const APRON_WAIT = 40;           // metres short of an occupied gate where a plane waits
const TAXI_SPEED = 9;            // m/s
const HOLD_RADIUS = 700;
const FINAL_DIST = 1600;         // a landing needs the runway from this far out
const CLIMB_RUN = 6, MIN_CRUISE = 150, MAX_CRUISE = 1800;
const DIAG = TILE * SQRT2;

export function createShips(ctx) {
  const { state } = ctx;
  const net = state.net, world = state.world, N = world.size;
  const dts = ctx.dts;

  function segLen(a, b) { const d = b - a; return d === 1 || d === -1 || d === N || d === -N ? TILE : DIAG; }
  function tileOfPos(x, z) {
    const tx = clamp(Math.floor(x / TILE), 0, N - 1), ty = clamp(Math.floor(z / TILE), 0, N - 1);
    return ty * N + tx;
  }
  function berthFor(v, st) {
    const p = v.pos, occ = state.fleet.termOcc;
    if (p.tsTerminal >= 0 && p.tsTerminal < st.terminals.length) return p.tsTerminal;
    for (let i = 0; i < st.terminals.length; i++) { const o = occ[st.id + ':' + i]; if (!o || o === v.id) return i; }
    return st.terminals.length ? 0 : -1;
  }

  function begin(v) {
    const p = v.pos;
    const inDepot = v.state === VSTATE.IN_DEPOT;
    let from;
    if (inDepot) {
      const d = net.depots[v.depot];
      if (!d || d.tile < 0) return 'nopath';
      from = d.tile;
    } else from = p.route.length ? p.route[p.route.length - 1] : tileOfPos(v.x, v.z);
    let goal = -1;
    p.dockWait = 0;
    if (p.tk === ctx.TK_DEPOT) {
      const d = net.depots[p.tsid];
      if (!d || d.tile < 0) return 'nopath';
      goal = d.tile;
    } else {
      const st = net.stations[p.tsid];
      if (!st || !st.terminals.length) return 'nopath';
      const idx = berthFor(v, st);
      if (idx < 0) return 'nopath';
      goal = st.terminals[idx].tile;
      p.tidx = idx;
    }
    if (from === goal) {
      if (inDepot) return 'nopath';
      return 'arrived';
    }
    const path = ctx.network().findWaterPath(from, goal);
    if (!path) return 'nopath';
    p.route = Array.from(path.tiles);
    p.ri = 0; p.off = 0; p.rem = path.total; p.stall = 0; p.goal = goal;
    p.mass = v.weight + ctx.payload(v);
    if (p.tk === ctx.TK_STATION) {
      const key = p.tsid + ':' + p.tidx, o = state.fleet.termOcc[key];
      if (!o || o === v.id) ctx.claimTerminal(v, p.tsid, p.tidx); else p.dockWait = 1;
    }
    if (inDepot) { p.tp = 1; v.speed = 0; }
    return 'ok';
  }

  function retarget(v) {
    const p = v.pos;
    ctx.releaseTerminal(v);
    // Plan from the tile the ship is heading to; keep what it has driven for the wake.
    const from = p.route.length ? p.route[Math.min(p.ri + 1, p.route.length - 1)] : tileOfPos(v.x, v.z);
    let goal = -1;
    if (p.tk === ctx.TK_DEPOT) { const d = net.depots[p.tsid]; goal = d ? d.tile : -1; }
    else { const st = net.stations[p.tsid]; if (st && st.terminals.length) { const i = berthFor(v, st); p.tidx = i; goal = st.terminals[i].tile; } }
    p.goal = goal;
    const path = goal >= 0 ? ctx.network().findWaterPath(from, goal) : null;
    if (!path) { p.route.length = Math.min(p.route.length, p.ri + 2); p.rem = remOf(p); return; }
    p.route.length = Math.min(p.route.length, p.ri + 1);
    for (let i = 0; i < path.tiles.length; i++) if (i > 0 || p.route[p.route.length - 1] !== path.tiles[0]) p.route.push(path.tiles[i]);
    p.rem = remOf(p);
    if (p.tk === ctx.TK_STATION) {
      const o = state.fleet.termOcc[p.tsid + ':' + p.tidx];
      if (!o || o === v.id) { ctx.claimTerminal(v, p.tsid, p.tidx); p.dockWait = 0; } else p.dockWait = 1;
    }
  }

  function remOf(p) {
    let d = -p.off;
    for (let i = p.ri; i + 1 < p.route.length; i++) d += segLen(p.route[i], p.route[i + 1]);
    return d > 0 ? d : 0;
  }

  function move(v) {
    const p = v.pos;
    if (p.dockWait) {
      const st = net.stations[p.tsid];
      if (st) {
        let idx = p.tidx;
        const occ = state.fleet.termOcc;
        const o = occ[p.tsid + ':' + idx];
        if (o && o !== v.id && p.tsTerminal < 0) {
          // Another dock of the same harbour may be free by now.
          for (let i = 0; i < st.terminals.length; i++) { const q = occ[p.tsid + ':' + i]; if (!q || q === v.id) { idx = i; break; } }
        }
        const q = occ[p.tsid + ':' + idx];
        if (!q || q === v.id) {
          if (idx !== p.tidx && p.rem < 400) { p.tidx = idx; retarget(v); }
          else if (idx === p.tidx) { ctx.claimTerminal(v, p.tsid, idx); p.dockWait = 0; }
        }
      } else p.dockWait = 0;
    }
    const top = v.topSpeed, b = BRAKE[MODE.WATER];
    let obst = p.dockWait ? p.rem - DOCK_WAIT : p.rem;
    if (obst < 0) obst = 0;
    const stopV = Math.sqrt(2 * b * obst);
    let allowed = top < stopV ? top : stopV;
    if (obst > 0 && allowed < 0.4) allowed = Math.min(0.4, obst / dts);
    let s = v.speed;
    if (s < allowed) { s += Math.max(0.02, shipAccel(v.power, p.mass, s, top)) * dts; if (s > allowed) s = allowed; }
    else if (s > allowed) { s -= 3 * b * dts; if (s < allowed) s = allowed; }
    if (s * dts > obst) s = obst / dts;
    v.speed = s;
    const dist = s * dts;
    if (dist > 0) {
      p.off += dist; p.rem -= dist;
      v.stats.km += dist / 1000; p.kmDay += dist;
      while (p.ri + 1 < p.route.length) {
        const L = segLen(p.route[p.ri], p.route[p.ri + 1]);
        if (p.off < L) break;
        if (p.ri + 2 >= p.route.length) { p.off = L; break; }
        p.off -= L; p.ri++;
      }
    }
    if (!p.dockWait && p.rem < 0.3) {
      p.rem = 0;
      v.speed = 0;
      if (p.route.length && p.route[p.route.length - 1] !== p.goal) { ctx.noPath(v); return; }
      ctx.arrive(v);
      return;
    }
    if (v.speed < 0.02) {
      p.stall++;
      if (p.stall > 10 && v.state === VSTATE.MOVING) ctx.setState(v, VSTATE.WAITING);
    } else {
      p.stall = 0;
      if (v.state === VSTATE.WAITING) ctx.setState(v, VSTATE.MOVING);
    }
  }

  function remove(v) {
    const p = v.pos;
    p.route = []; p.ri = 0; p.off = 0; p.rem = 0; p.dockWait = 0;
  }

  /** Points behind the bow along the wake: out[i*5..] = x, y, z, 0, 0. */
  function sample(v, ds, count, out) {
    const p = v.pos, route = p.route;
    const wy = world.waterY;
    if (route.length === 0) {
      for (let i = 0; i < count; i++) {
        const o = i * 5;
        out[o] = v.x - Math.cos(v.heading) * ds[i]; out[o + 1] = v.y; out[o + 2] = v.z - Math.sin(v.heading) * ds[i];
        out[o + 3] = 0; out[o + 4] = 0;
      }
      return;
    }
    let seg = p.ri < route.length - 1 ? p.ri : route.length - 2;
    let segAlong = seg >= 0 ? p.off : 0;
    let base = 0;
    for (let i = 0; i < count; i++) {
      const d = ds[i];
      while (seg > 0 && d > base + segAlong) {
        base += segAlong;
        seg--;
        segAlong = segLen(route[seg], route[seg + 1]);
      }
      const o = i * 5;
      if (seg < 0) {
        const t0 = route[0];
        out[o] = (t0 % N + 0.5) * TILE; out[o + 1] = wy[t0]; out[o + 2] = (((t0 / N) | 0) + 0.5) * TILE;
        out[o + 3] = 0; out[o + 4] = 0;
        continue;
      }
      const a = route[seg], bT = route[seg + 1];
      const ax = (a % N + 0.5) * TILE, az = (((a / N) | 0) + 0.5) * TILE;
      const bx = (bT % N + 0.5) * TILE, bz = (((bT / N) | 0) + 0.5) * TILE;
      const L = segLen(a, bT);
      const along = segAlong - (d - base);      // may run negative before the start of the leg
      const t = along / L;
      out[o] = ax + (bx - ax) * t; out[o + 2] = az + (bz - az) * t;
      out[o + 1] = t > 0.5 ? wy[bT] : wy[a];
      out[o + 3] = 0; out[o + 4] = 0;
    }
  }

  return { begin, move, retarget, remove, sample };
}

export function createPlanes(ctx) {
  const { state } = ctx;
  const net = state.net;
  const dts = ctx.dts;

  function runwayFree(stationId, vid) { const r = state.fleet.runway[stationId]; return !r || r === vid; }
  function takeRunway(stationId, vid) { state.fleet.runway[stationId] = vid; }
  function freeRunway(stationId, vid) { if (state.fleet.runway[stationId] === vid) delete state.fleet.runway[stationId]; }

  function setSeg(p, phase, sx, sy, sz, ex, ey, ez) {
    p.phase = phase;
    p.sx = sx; p.sy = sy; p.sz = sz; p.ex = ex; p.ey = ey; p.ez = ez;
    const dx = ex - sx, dy = ey - sy, dz = ez - sz;
    p.len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    p.off = 0;
  }

  function gateFor(v, st) {
    const p = v.pos, occ = state.fleet.termOcc;
    if (p.tsTerminal >= 0 && p.tsTerminal < st.terminals.length) return p.tsTerminal;
    for (let i = 0; i < st.terminals.length; i++) { const o = occ[st.id + ':' + i]; if (!o || o === v.id) return i; }
    return st.terminals.length ? 0 : -1;
  }

  /** Flight geometry between two airports: top of climb and top of descent. */
  function flightPoints(a, b, out) {
    const ra = a.runway, rb = b.runway;
    const ua = (ra.bx - ra.ax) / ra.len, wa = (ra.bz - ra.az) / ra.len;
    const ub = (rb.bx - rb.ax) / rb.len, wb = (rb.bz - rb.az) / rb.len;
    const dist = Math.hypot(rb.ax - ra.bx, rb.az - ra.bz);
    const lo = Math.max(ra.y, rb.y);
    let top = lo + clamp(dist * 0.08, MIN_CRUISE, MAX_CRUISE);
    const fit = (0.8 * dist / CLIMB_RUN + ra.y + rb.y) / 2;
    if (top > fit) top = Math.max(lo + 40, fit);
    const climb = (top - ra.y) * CLIMB_RUN, descent = (top - rb.y) * CLIMB_RUN;
    out.tcx = ra.bx + ua * climb; out.tcz = ra.bz + wa * climb;
    out.tdx = rb.ax - ub * descent; out.tdz = rb.az - wb * descent;
    out.top = top;
    return out;
  }
  const fp = { tcx: 0, tcz: 0, tdx: 0, tdz: 0, top: 0 };

  function targetAirport(v) {
    const p = v.pos;
    if (p.tk === ctx.TK_DEPOT) { const d = net.depots[p.tsid]; return d ? d.station : 0; }
    return p.tsid;
  }

  function begin(v) {
    const p = v.pos;
    const inDepot = v.state === VSTATE.IN_DEPOT;
    const d = net.depots[v.depot];
    let here, x, y, z;
    if (inDepot) {
      if (!d) return 'nopath';
      here = d.station; x = d.x; y = d.y; z = d.z;
    } else { here = p.ap; x = v.x; y = v.y; z = v.z; }
    const to = targetAirport(v);
    const hs = net.stations[here], ts = net.stations[to];
    if (!hs || !ts || !hs.runway || !ts.runway) return 'nopath';
    if (ts.size < v.runway || hs.size < v.runway) return 'nopath';
    p.ap = here;
    p.dst = to;
    p.hold = 0;
    if (here === to) {
      if (p.tk === ctx.TK_DEPOT) {
        const hd = net.depots[p.tsid];
        setSeg(p, AIRPHASE.TAXI_IN, x, y, z, hd.x, hs.runway.y, hd.z);
        if (inDepot) p.tp = 1;
        return 'ok';
      }
      if (!inDepot) return 'arrived';
      const g = gateFor(v, ts);
      if (g < 0) return 'nopath';
      const t = ts.terminals[g];
      p.tidx = g;
      setSeg(p, AIRPHASE.TAXI_IN, x, y, z, t.x, t.y, t.z);
      p.apron = gateBusy(v, ts, g) ? 1 : 0;
      if (!p.apron) ctx.claimTerminal(v, ts.id, g);
      p.tp = 1;
      return 'ok';
    }
    const r = hs.runway;
    setSeg(p, AIRPHASE.TAXI_OUT, x, y, z, r.ax, r.y, r.az);
    if (inDepot) p.tp = 1;
    return 'ok';
  }

  function gateBusy(v, st, g) { const o = state.fleet.termOcc[st.id + ':' + g]; return !!(o && o !== v.id); }

  function retarget(v) {
    const p = v.pos;
    ctx.releaseTerminal(v);
    if (p.phase === AIRPHASE.TAXI_OUT || p.phase === AIRPHASE.TAXI_IN || p.phase === AIRPHASE.GATE) {
      // On the ground: start again from where it stands.
      freeRunway(p.ap, v.id);
      const r = begin(v);
      if (r === 'arrived') ctx.arrive(v);
      else if (r === 'nopath') ctx.noPath(v);
      return;
    }
    // In the air: finish this flight, then the next leg goes to the new target.
  }

  function approach(s, target, up, down) {
    if (s < target) { s += up * dts; return s > target ? target : s; }
    s -= down * dts;
    return s < target ? target : s;
  }

  function move(v) {
    const p = v.pos;
    const top = v.topSpeed;
    const vRot = Math.max(kmh(110), top * 0.32), vClimb = top * 0.62, vApp = Math.max(vRot * 1.1, top * 0.45);
    let s = v.speed;
    let target;
    switch (p.phase) {
      case AIRPHASE.TAXI_OUT: case AIRPHASE.TAXI_IN: {
        const left = p.len - p.off - (p.apron ? APRON_WAIT : 0);
        target = Math.min(TAXI_SPEED, Math.sqrt(2 * 1.5 * Math.max(0, left)));
        if (left > 0 && target < 0.5) target = Math.min(0.5, left / dts);
        s = approach(s, target, 1.5, 3);
        if (s * dts > left) s = left > 0 ? left / dts : 0;
        break;
      }
      case AIRPHASE.TAKEOFF: s = approach(s, vRot, Math.max(2, vRot * vRot / (2 * Math.max(200, p.len * 0.85))), 1); break;
      case AIRPHASE.CLIMB: s = approach(s, vClimb, 1.5, 1); break;
      case AIRPHASE.CRUISE: s = approach(s, top, 1.2, 1.2); break;
      case AIRPHASE.DESCEND: case AIRPHASE.HOLD: s = approach(s, vApp, 1, 1.5); break;
      case AIRPHASE.LANDING: {
        const left = p.len - p.off;
        target = Math.max(TAXI_SPEED, Math.sqrt(2 * 2.5 * Math.max(0, left - 20)));
        s = approach(s, Math.min(target, vApp), 1, 3.5);
        break;
      }
      default: s = 0;
    }
    v.speed = s;
    const dist = s * dts;
    if (dist > 0) { v.stats.km += dist / 1000; p.kmDay += dist; }

    if (p.phase === AIRPHASE.HOLD) {
      p.hold += dist / HOLD_RADIUS;
      if (p.hold >= Math.PI * 2) {
        p.hold -= Math.PI * 2;
        if (runwayFree(p.dst, v.id)) { takeRunway(p.dst, v.id); p.phase = AIRPHASE.DESCEND; p.hold = 0; }
      }
      return;
    }
    p.off += dist;
    if (p.phase === AIRPHASE.DESCEND && state.fleet.runway[p.dst] !== v.id && p.len - p.off < FINAL_DIST) {
      if (runwayFree(p.dst, v.id)) takeRunway(p.dst, v.id);
      else {
        p.phase = AIRPHASE.HOLD;
        p.hold = 0;
        const h = Math.atan2(p.ez - p.sz, p.ex - p.sx), t = p.len > 0 ? p.off / p.len : 0;
        const x = p.sx + (p.ex - p.sx) * t, z = p.sz + (p.ez - p.sz) * t;
        p.hcx = x - Math.sin(h) * HOLD_RADIUS; p.hcz = z + Math.cos(h) * HOLD_RADIUS;
        p.hr = h;
        return;
      }
    }
    if (p.off < p.len) {
      if (v.speed < 0.05 && v.state === VSTATE.MOVING && (p.phase === AIRPHASE.TAXI_IN || p.phase === AIRPHASE.TAXI_OUT)) ctx.setState(v, VSTATE.WAITING);
      else if (v.speed >= 0.05 && v.state === VSTATE.WAITING) ctx.setState(v, VSTATE.MOVING);
      if (p.apron && p.phase === AIRPHASE.TAXI_IN) checkApron(v);
      return;
    }
    p.off = p.len;
    const a = net.stations[p.ap], b = net.stations[p.dst];
    switch (p.phase) {
      case AIRPHASE.TAXI_OUT:
        if (!a || !b) { ctx.noPath(v); return; }
        if (!runwayFree(a.id, v.id)) { v.speed = 0; if (v.state === VSTATE.MOVING) ctx.setState(v, VSTATE.WAITING); return; }
        takeRunway(a.id, v.id);
        if (v.state === VSTATE.WAITING) ctx.setState(v, p.tk === ctx.TK_DEPOT ? VSTATE.TO_DEPOT : VSTATE.MOVING);
        setSeg(p, AIRPHASE.TAKEOFF, a.runway.ax, a.runway.y, a.runway.az, a.runway.bx, a.runway.y, a.runway.bz);
        return;
      case AIRPHASE.TAKEOFF:
        freeRunway(p.ap, v.id);
        if (!b) { ctx.noPath(v); return; }
        flightPoints(a, b, fp);
        setSeg(p, AIRPHASE.CLIMB, a.runway.bx, a.runway.y, a.runway.bz, fp.tcx, fp.top, fp.tcz);
        return;
      case AIRPHASE.CLIMB:
        if (!b) { ctx.noPath(v); return; }
        flightPoints(a, b, fp);
        setSeg(p, AIRPHASE.CRUISE, p.ex, p.ey, p.ez, fp.tdx, fp.top, fp.tdz);
        return;
      case AIRPHASE.CRUISE:
        if (!b) { ctx.noPath(v); return; }
        setSeg(p, AIRPHASE.DESCEND, p.ex, p.ey, p.ez, b.runway.ax, b.runway.y, b.runway.az);
        return;
      case AIRPHASE.DESCEND:
        if (!b) { ctx.noPath(v); return; }
        takeRunway(b.id, v.id);
        setSeg(p, AIRPHASE.LANDING, b.runway.ax, b.runway.y, b.runway.az, b.runway.bx, b.runway.y, b.runway.bz);
        return;
      case AIRPHASE.LANDING: {
        freeRunway(p.dst, v.id);
        p.ap = p.dst;
        if (!b) { ctx.noPath(v); return; }
        ctx.chooseTarget(v);
        const here = b.id;
        if (p.tk === ctx.TK_DEPOT) {
          const hd = net.depots[p.tsid];
          if (hd && hd.station === here) { setSeg(p, AIRPHASE.TAXI_IN, p.ex, p.ey, p.ez, hd.x, b.runway.y, hd.z); p.apron = 0; return; }
        }
        if (p.tk === ctx.TK_STATION && p.tsid === here) {
          const g = gateFor(v, b);
          if (g >= 0) {
            const t = b.terminals[g];
            p.tidx = g;
            p.apron = gateBusy(v, b, g) ? 1 : 0;
            if (!p.apron) ctx.claimTerminal(v, b.id, g);
            setSeg(p, AIRPHASE.TAXI_IN, p.ex, p.ey, p.ez, t.x, t.y, t.z);
            return;
          }
        }
        // The target moved elsewhere during the flight: park at a gate here and plan from there.
        const g = gateFor(v, b);
        const t = g >= 0 ? b.terminals[g] : null;
        setSeg(p, AIRPHASE.TAXI_OUT, p.ex, p.ey, p.ez, t ? t.x : b.runway.ax, b.runway.y, t ? t.z : b.runway.az);
        p.phase = AIRPHASE.GATE;
        const r = begin(v);
        if (r === 'arrived') ctx.arrive(v); else if (r === 'nopath') ctx.noPath(v);
        return;
      }
      case AIRPHASE.TAXI_IN:
        if (p.apron) { checkApron(v); return; }
        p.phase = AIRPHASE.GATE;
        v.speed = 0;
        ctx.arrive(v);
        return;
      default:
    }
  }

  function checkApron(v) {
    const p = v.pos;
    const st = net.stations[p.dst || p.ap];
    if (!st) { p.apron = 0; return; }
    let g = p.tidx;
    if (gateBusy(v, st, g) && p.tsTerminal < 0) {
      for (let i = 0; i < st.terminals.length; i++) if (!gateBusy(v, st, i)) { g = i; break; }
    }
    if (gateBusy(v, st, g)) return;
    p.apron = 0;
    ctx.claimTerminal(v, st.id, g);
    if (g !== p.tidx || p.off >= p.len) {
      const t = st.terminals[g];
      const k = p.len > 0 ? p.off / p.len : 1;
      const x = p.sx + (p.ex - p.sx) * k, z = p.sz + (p.ez - p.sz) * k;
      setSeg(p, AIRPHASE.TAXI_IN, x, p.ey, z, t.x, t.y, t.z);
    }
    p.tidx = g;
  }

  function remove(v) {
    const p = v.pos;
    freeRunway(p.ap, v.id);
    freeRunway(p.dst, v.id);
    p.phase = AIRPHASE.GATE; p.off = 0; p.len = 0; p.apron = 0; p.hold = 0;
  }

  /** Position, heading and pitch of the aircraft now: out = [x, y, z, heading, pitch]. */
  function pose(v, out) {
    const p = v.pos;
    if (p.phase === AIRPHASE.HOLD) {
      const ang = p.hr - Math.PI / 2 + p.hold;
      out[0] = p.hcx + Math.cos(ang) * HOLD_RADIUS;
      out[2] = p.hcz + Math.sin(ang) * HOLD_RADIUS;
      const t = p.len > 0 ? p.off / p.len : 0;
      out[1] = p.sy + (p.ey - p.sy) * t;
      out[3] = ang + Math.PI / 2;
      out[4] = 0;
      return out;
    }
    const t = p.len > 0 ? Math.min(1, p.off / p.len) : 1;
    out[0] = p.sx + (p.ex - p.sx) * t;
    out[1] = p.sy + (p.ey - p.sy) * t;
    out[2] = p.sz + (p.ez - p.sz) * t;
    const dx = p.ex - p.sx, dz = p.ez - p.sz, h = Math.sqrt(dx * dx + dz * dz);
    if (h > 0.5) out[3] = Math.atan2(dz, dx);
    else out[3] = v.heading;
    if (p.phase === AIRPHASE.GATE) out[3] = v.heading;
    out[4] = h > 0.5 ? Math.atan2(p.ey - p.sy, h) : 0;
    if (p.phase === AIRPHASE.TAKEOFF) out[4] = t > 0.75 ? (t - 0.75) * 0.5 : 0;
    return out;
  }

  return { begin, move, retarget, remove, pose, freeRunway };
}
