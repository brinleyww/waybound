// Movement on the road and rail graphs: buses, lorries and trams (lanes, queues, stops, truck bays,
// level crossings) and trains (consist physics, platform choice, reversing, signal blocks and path
// reservation in state.fleet.railRes).
//
// Position of a vehicle on a graph (vehicle.pos, plain data only):
//   edge, enter, off   head on `edge`, `off` metres from node `enter` (edge 0: standing on node `enter`)
//   route, ri          edges still to drive (route[ri] is next); goal = the node the route ends at
//   trail              [edge, enterNode, len, ...] triplets behind the head, oldest first: the body
//   rail only: resN    route edges ahead whose far node the train has reserved; resNode = last reserved
//                      node; ahead = metres the head may drive before it must stop.
// Invariant for trains: every node under a train and every node it drives towards is reserved by it,
// so two trains never share a node and never meet on an edge. A train passes a signal only after it
// reserved everything up to the next signal facing it (or to the end of its route); it waits at the
// node in front of the signalled edge.

import { MODE, NET, LVL, SIGNAL, TILE, LANE_WIDTH, VSTATE, MinHeap } from '../core/index.js';
import { tractionAccel, BRAKE, HS_CAP } from './physics.js';

const ROAD_Y = 0.15;             // vehicles ride on the drawn surface (network draws it 0.15 m up)
const MIN_GAP = 2;               // metres between queued road vehicles
const CROSS_STOP = 7;            // road vehicles stop this far before a closed level crossing node
const LOOK_EDGES = 3;            // road vehicles look this many edges ahead for queues
const RAIL_SCAN_EDGES = 64;
const REROUTE_GAP = 150;         // ticks between reroute attempts of one train
const REVERSE_PENALTY = 40;      // seconds added to a departure that needs the train to reverse
const BUSY_PLATFORM_PENALTY = 400;
const RETRY_TICKS = 5;

const OPT_NONE = Object.freeze({});
const OPT_BUS = Object.freeze({ bus: true });
const OPT_ELEC = Object.freeze({ electric: true });

export function createTrack(ctx) {
  const { state } = ctx;
  const net = state.net;
  const dts = ctx.dts;

  // ---------------------------------------------------------------- derived data (rebuilt from the state)
  /** directed edge key (edge * 2 + side) -> ids of road vehicles whose head is on it. */
  const lanes = new Map();
  let occ = new Int32Array(1024);        // vehicles whose body covers the edge, per edge id

  function occEnsure(id) {
    if (id < occ.length) return;
    const n = new Int32Array(Math.max(id + 1, occ.length * 2));
    n.set(occ);
    occ = n;
  }
  function occInc(id) { if (id > 0) { occEnsure(id); occ[id]++; } }
  function occDec(id) { if (id > 0 && id < occ.length && occ[id] > 0) occ[id]--; }

  function joinQ(v) {
    const p = v.pos;
    if (!p.edge || v.mode === MODE.RAIL) return;
    const k = p.edge * 2 + p.ds;
    let q = lanes.get(k);
    if (!q) { q = []; lanes.set(k, q); }
    q.push(v.id);
  }
  function leaveQ(v) {
    const p = v.pos;
    if (!p.edge || v.mode === MODE.RAIL) return;
    const q = lanes.get(p.edge * 2 + p.ds);
    if (!q) return;
    const i = q.indexOf(v.id);
    if (i < 0) return;
    for (let j = i + 1; j < q.length; j++) q[j - 1] = q[j];
    q.length--;
  }

  function isGraph(v) { return v.mode === MODE.ROAD || v.mode === MODE.TRAM || v.mode === MODE.RAIL; }

  /** Rebuild queues and edge occupancy from the state (game start, loaded game). */
  function rebuild() {
    lanes.clear();
    occ.fill(0);
    const list = state.vehicles;
    for (let i = 1; i < list.length; i++) {
      const v = list[i];
      if (!v || !isGraph(v) || v.state === VSTATE.IN_DEPOT) continue;
      const p = v.pos;
      if (p.edge) { occInc(p.edge); joinQ(v); }
      for (let k = 0; k < p.trail.length; k += 3) occInc(p.trail[k]);
    }
  }

  // ---------------------------------------------------------------- small helpers
  function far(e, enterNode) { return e.a === enterNode ? e.b : e.a; }
  function facing(e, enterNode) { return (e.a === enterNode ? e.sigAB : e.sigBA) !== SIGNAL.NONE; }
  function travelDir(e, enterNode) { return e.a === enterNode ? e.h : (e.h + 128) & 255; }
  function edgeOf(v) { return v.pos.edge ? net.edges[v.pos.edge] || null : null; }
  function curLen(v) { const e = edgeOf(v); return e ? e.len : 0; }
  function atEdgeEnd(v) { return curLen(v) - v.pos.off < 0.5; }

  /** The node the head drives towards (or stands on). */
  function headNode(v) {
    const p = v.pos;
    const e = edgeOf(v);
    return e ? far(e, p.enter) : p.enter;
  }

  function sumRoute(p, from) {
    let d = 0;
    for (let i = from; i < p.route.length; i++) { const e = net.edges[p.route[i]]; if (e) d += e.len; }
    return d;
  }

  function laneFor(v, e) {
    if (v.mode !== MODE.ROAD) return 0;
    const n = e.lanes > 0 ? e.lanes : 1;
    if (e.busLane && n >= 2) return v.isBus ? n - 1 : v.id % (n - 1);
    return v.id % n;
  }

  function trafficFactor(v, e, enterNode) {
    if (v.mode !== MODE.ROAD || (e.busLane && v.isBus)) return 1;
    const eco = ctx.econ();
    if (!eco || !eco.trafficAt) return 1;
    const n = net.nodes[far(e, enterNode)];
    if (!n) return 1;
    const t = eco.trafficAt(n.tx, n.ty);
    return t > 0 ? 1 - 0.4 * (t > 1 ? 1 : t) : 1;
  }

  function edgePitch(e, enter) {
    const a = net.nodes[enter], b = net.nodes[far(e, enter)];
    if (!a || !b || e.len <= 0) return 0;
    const s = (b.y - a.y) / e.len;
    return Math.asin(s > 0.3 ? 0.3 : s < -0.3 ? -0.3 : s);
  }

  // ---------------------------------------------------------------- rail reservations
  function resGet(n) { const r = state.fleet.railRes; return n < r.length ? r[n] : 0; }
  function resSet(n, vid) {
    const r = state.fleet.railRes;
    while (r.length <= n) r.push(0);
    r[n] = vid;
  }
  function resFree(n, vid) { const r = state.fleet.railRes; if (n < r.length && r[n] === vid) r[n] = 0; }

  /** A road vehicle is on, or right in front of, the road node of a level crossing. */
  function crossingBusy(railNode) {
    const rn = net.nodes[railNode];
    if (!rn || !rn.crossing) return false;
    const road = net.nodes[rn.crossing];
    if (!road) return false;
    for (let i = 0; i < road.edges.length; i++) {
      const e = net.edges[road.edges[i]];
      if (!e) continue;
      for (let side = 0; side < 2; side++) {
        const q = lanes.get(e.id * 2 + side);
        if (!q) continue;
        const towards = (side === 0 ? e.b : e.a) === road.id;
        for (let k = 0; k < q.length; k++) {
          const o = state.vehicles[q[k]];
          if (!o) continue;
          if (towards ? o.pos.off > e.len - CROSS_STOP + 1 : o.pos.off < o.lenM + 4) return true;
        }
      }
    }
    return false;
  }

  function nodeInBody(v, n) {
    const p = v.pos;
    const e = edgeOf(v);
    if (e) { if (e.a === n || e.b === n) return true; }
    else if (p.enter === n) return true;
    const t = p.trail;
    for (let k = 0; k < t.length; k += 3) {
      const te = net.edges[t[k]];
      if (t[k + 1] === n || (te && (te.a === n || te.b === n))) return true;
    }
    return false;
  }

  function releaseAll(v) {
    const r = state.fleet.railRes, id = v.id;
    for (let i = 0; i < r.length; i++) if (r[i] === id) r[i] = 0;
    v.pos.resN = 0;
  }

  /** Release the reserved nodes in front of the head; keeps what the body stands on. */
  function releaseAhead(v) {
    const p = v.pos;
    let n = headNode(v);
    for (let i = 0; i < p.resN; i++) {
      const e = net.edges[p.route[p.ri + i]];
      if (!e) break;
      n = far(e, n);
      if (!nodeInBody(v, n)) resFree(n, v.id);
    }
    p.resN = 0;
    p.resNode = headNode(v);
    computeAhead(v);
  }

  function computeAhead(v) {
    const p = v.pos;
    let d = curLen(v) - p.off;
    for (let i = 0; i < p.resN; i++) { const e = net.edges[p.route[p.ri + i]]; if (e) d += e.len; }
    p.ahead = d > 0 ? d : 0;
  }

  /**
   * Reserve the next section: everything up to the node in front of the next signal facing the train,
   * or to the end of the route. All or nothing; true when the section is now held.
   */
  function tryReserve(v) {
    const p = v.pos, route = p.route, id = v.id;
    const k = p.ri + p.resN;
    if (k >= route.length) return true;
    let n = p.resNode, j = k;
    while (j < route.length) {
      const e = net.edges[route[j]];
      if (!e || (e.a !== n && e.b !== n)) { replanRail(v); return false; }
      if (j > k && facing(e, n)) break;
      const m = far(e, n);
      const r = resGet(m);
      if ((r && r !== id) || crossingBusy(m)) return false;
      n = m;
      j++;
    }
    n = p.resNode;
    for (let i = k; i < j; i++) {
      n = far(net.edges[route[i]], n);
      resSet(n, id);
    }
    p.resN += j - k;
    p.resNode = n;
    computeAhead(v);
    return true;
  }

  // ---------------------------------------------------------------- rail search that avoids held track
  /** Largest turn a train takes at a node, in 1/256 turns (just over 45 degrees). */
  const MAX_TURN_H = 36;
  const heap = new MinHeap(1024);
  let sCap = 0, sG = null, sSeen = null, sPrev = null, sGen = 0;
  function sReserve(n) {
    if (n <= sCap) return;
    sCap = Math.max(1024, n * 2);
    sG = new Float64Array(sCap); sSeen = new Uint32Array(sCap); sPrev = new Int32Array(sCap); sGen = 0;
  }

  function sPush(v, nodeId, dIn, g, prevState) {
    const edges = net.edges, list = net.nodes[nodeId].edges, id = v.id, gen = sGen;
    for (let i = 0; i < list.length; i++) {
      const e = edges[list[i]];
      if (!e) continue;
      const fwd = e.a === nodeId;
      if (dIn >= 0) {
        let t = ((fwd ? e.h : e.h + 128) - dIn) & 255;
        if (t > 128) t = 256 - t;
        if (t > MAX_TURN_H) continue;
      }
      if ((fwd ? e.sigBA : e.sigAB) === SIGNAL.ONEWAY) continue;
      if (v.electric && !e.elec) continue;
      const r = resGet(fwd ? e.b : e.a);
      if (r && r !== id) continue;
      const s = e.id * 2 + (fwd ? 0 : 1);
      const sp = !v.hs && e.speed > HS_CAP ? HS_CAP : e.speed;
      const ng = g + e.len / (sp > 0 ? sp : 1);
      if (sSeen[s] === gen && ng >= sG[s]) continue;
      sSeen[s] = gen; sG[s] = ng; sPrev[s] = prevState;
      heap.push(ng, s);
    }
  }

  /**
   * Fastest rail route from `from` (train facing DIR8 `dir`, -1 = any) to a node accepted by
   * isGoal(node, prevNode), treating nodes held by other trains as blocked. Edge ids, or null.
   */
  function railSearch(v, from, dir, isGoal) {
    const edges = net.edges;
    sReserve(edges.length * 2 + 2);
    if (++sGen === 0xffffffff) { sSeen.fill(0); sGen = 1; }
    heap.clear();
    sPush(v, from, dir, 0, -1);
    let goal = -1, expanded = 0;
    while (heap.size > 0 && expanded < 20000) {
      const s = heap.pop();
      const e = edges[s >> 1];
      const at = s & 1 ? e.a : e.b, prevNode = s & 1 ? e.b : e.a;
      expanded++;
      if (isGoal(at, prevNode)) { goal = s; break; }
      sPush(v, at, s & 1 ? (e.h + 128) & 255 : e.h, sG[s], s);
    }
    if (goal < 0) return null;
    const out = [];
    for (let s = goal; s >= 0; s = sPrev[s]) out.push(s >> 1);
    out.reverse();
    return out;
  }

  // ---------------------------------------------------------------- body bookkeeping
  /** Scan ahead for the most binding speed restriction (limV m/s at limD metres). */
  function scanLimits(v) {
    const p = v.pos;
    const rail = v.mode === MODE.RAIL;
    const b = BRAKE[v.mode];
    const cap = rail && !v.hs ? HS_CAP : Infinity;
    let d = curLen(v) - p.off;
    let best = Infinity;
    p.limV = -1; p.limD = 0;
    const maxD = rail ? Math.max(200, v.topSpeed * v.topSpeed / (2 * b) + 50) : 60;
    const maxN = rail ? RAIL_SCAN_EDGES : LOOK_EDGES;
    for (let i = p.ri, k = 0; i < p.route.length && k < maxN && d < maxD; i++, k++) {
      const e = net.edges[p.route[i]];
      if (!e) break;
      let s = e.speed < cap ? e.speed : cap;
      if (!rail) s *= p.tf;
      const q = s * s + 2 * b * d;
      if (q < best) { best = q; p.limV = s; p.limD = d; }
      d += e.len;
    }
  }

  function trimTrail(v) {
    const p = v.pos, t = p.trail;
    while (t.length >= 3) {
      const len0 = t[2];
      if (p.off + p.tlen - len0 < v.lenM) break;
      const e0 = t[0], n0 = t[1];
      t.shift(); t.shift(); t.shift();
      p.tlen -= len0;
      if (p.tlen < 1e-6) p.tlen = 0;
      occDec(e0);
      if (v.mode === MODE.RAIL && !nodeInBody(v, n0)) resFree(n0, v.id);
    }
  }

  /** Step from the end of the current edge (or a node) onto route[ri]. False when the route is broken. */
  function enterNext(v) {
    const p = v.pos;
    const e = edgeOf(v);
    const at = e ? far(e, p.enter) : p.enter;
    const next = net.edges[p.route[p.ri]];
    if (!next || (next.a !== at && next.b !== at)) return false;
    if (e) {
      leaveQ(v);
      p.trail.push(e.id, p.enter, e.len);
      p.tlen += e.len;
      p.off -= e.len;
      if (p.off < 0) p.off = 0;
    } else p.off = 0;
    p.edge = next.id;
    p.enter = at;
    p.ds = next.a === at ? 0 : 1;
    p.ri++;
    occInc(next.id);
    if (v.mode === MODE.RAIL) { if (p.resN > 0) p.resN--; }
    else {
      p.lane = laneFor(v, next);
      p.tf = trafficFactor(v, next, at);
      joinQ(v);
    }
    trimTrail(v);
    scanLimits(v);
    return true;
  }

  /** Take a vehicle off the graph (it entered a depot or was sold). */
  function remove(v) {
    const p = v.pos;
    leaveQ(v);
    if (p.edge) occDec(p.edge);
    for (let k = 0; k < p.trail.length; k += 3) occDec(p.trail[k]);
    if (v.mode === MODE.RAIL) releaseAll(v);
    p.edge = 0; p.enter = 0; p.off = 0; p.ds = 0; p.trail.length = 0; p.tlen = 0;
    p.route = []; p.ri = 0; p.goal = 0; p.resN = 0; p.resNode = 0; p.ahead = 0; p.rem = 0; p.rev = 0;
  }

  function placeAtNode(v, node) {
    const p = v.pos;
    p.edge = 0; p.enter = node; p.off = 0; p.ds = 0;
    p.trail.length = 0; p.tlen = 0;
    p.lane = 0; p.tf = 1; p.rev = 0;
    p.resN = 0; p.resNode = node; p.ahead = 0;
    p.tp = 1;
  }

  // ---------------------------------------------------------------- road vehicles: queues, crossings
  /** Free metres in front of a road vehicle before it would touch the one ahead in its lane. */
  function leaderGap(v) {
    const p = v.pos;
    const e = edgeOf(v);
    if (e) {
      const q = lanes.get(e.id * 2 + p.ds);
      let best = Infinity;
      if (q) {
        for (let i = 0; i < q.length; i++) {
          const id = q[i];
          if (id === v.id) continue;
          const o = state.vehicles[id];
          if (!o || o.pos.lane !== p.lane) continue;
          const oo = o.pos.off;
          if (oo > p.off || (oo === p.off && id < v.id)) {
            const g = oo - o.lenM - p.off;
            if (g < best) best = g;
          }
        }
      }
      if (best < Infinity) return best;
    }
    let acc = (e ? e.len : 0) - p.off;
    let n = e ? far(e, p.enter) : p.enter;
    for (let i = p.ri, k = 0; i < p.route.length && k < LOOK_EDGES && acc < 80; i++, k++) {
      const ne = net.edges[p.route[i]];
      if (!ne) break;
      const q = lanes.get(ne.id * 2 + (ne.a === n ? 0 : 1));
      if (q && q.length) {
        const lane = laneFor(v, ne);
        let minOff = Infinity, len = 0;
        for (let j = 0; j < q.length; j++) {
          const o = state.vehicles[q[j]];
          if (!o || o.id === v.id || o.pos.lane !== lane) continue;
          if (o.pos.off < minOff) { minOff = o.pos.off; len = o.lenM; }
        }
        if (minOff < Infinity) return acc + minOff - len;
      }
      acc += ne.len;
      n = far(ne, n);
    }
    return Infinity;
  }

  /** Metres to the stop line of a closed level crossing ahead (Infinity when none or already committed). */
  function crossingAhead(v) {
    const p = v.pos;
    const e = edgeOf(v);
    let acc = (e ? e.len : 0) - p.off;
    let n = e ? far(e, p.enter) : p.enter;
    for (let k = 0; k < 2; k++) {
      const node = net.nodes[n];
      if (node && node.crossing && resGet(node.crossing)) {
        const d = acc - CROSS_STOP;
        return d > -1 ? (d > 0 ? d : 0) : Infinity;
      }
      const i = p.ri + k;
      if (i >= p.route.length) break;
      const ne = net.edges[p.route[i]];
      if (!ne) break;
      acc += ne.len;
      n = far(ne, n);
      if (acc > 60) break;
    }
    return Infinity;
  }

  function roomToEnter(v, e, at) {
    const q = lanes.get(e.id * 2 + (e.a === at ? 0 : 1));
    if (!q) return true;
    const lane = laneFor(v, e);
    for (let i = 0; i < q.length; i++) {
      const o = state.vehicles[q[i]];
      if (o && o.pos.lane === lane && o.pos.off - o.lenM < v.lenM + MIN_GAP + 1) return false;
    }
    return true;
  }

  // ---------------------------------------------------------------- per-tick movement
  function move(v) {
    const p = v.pos;
    const rail = v.mode === MODE.RAIL;
    const b = BRAKE[v.mode];
    const e = edgeOf(v);

    if (rail && p.ri + p.resN < p.route.length && ctx.tick >= p.retry) {
      if (p.ahead < v.speed * v.speed / (2 * b) + 40) {
        if (tryReserve(v)) p.fails = 0;
        else {
          p.fails++;
          p.retry = ctx.tick + RETRY_TICKS;
          if (p.fails >= 3 && ctx.tick >= p.rr && ctx.budget.reroutes > 0) { ctx.budget.reroutes--; reroute(v); }
        }
      }
    }

    let vmax = v.topSpeed;
    if (e) {
      let s = e.speed;
      if (rail) { if (!v.hs && s > HS_CAP) s = HS_CAP; } else s *= p.tf;
      if (s < vmax) vmax = s;
    }
    if (p.limV >= 0) {
      const q = Math.sqrt(p.limV * p.limV + 2 * b * (p.limD > 0 ? p.limD : 0));
      if (q < vmax) vmax = q;
    }
    let obst = rail ? p.ahead : p.rem;
    if (!rail) {
      const g = leaderGap(v) - MIN_GAP;
      if (g < obst) obst = g;
      const c = crossingAhead(v);
      if (c < obst) obst = c;
    }
    if (obst < 0) obst = 0;
    const stopV = Math.sqrt(2 * b * obst);
    const allowed = vmax < stopV ? vmax : stopV;

    let s = v.speed;
    if (s < allowed) {
      let a = tractionAccel(v.mode, v.power, v.te, p.mass, v.units.length, s, e ? edgePitch(e, p.enter) : 0);
      const amax = rail ? 1.0 : v.mode === MODE.TRAM ? 1.3 : 2.0;
      if (a > amax) a = amax;
      if (a < 0.05 && s < 1) a = 0.05;  // crawl: nothing on this map is too steep to creep up
      if (a > 0) s += a * dts;
      if (s > allowed) s = allowed;
    } else if (s > allowed) {
      s -= 2 * b * dts;
      if (s < allowed) s = allowed;
    }
    if (s * dts > obst) s = obst / dts;
    v.speed = s;

    const dist = s * dts;
    if (dist > 0) advance(v, dist);
    else if (p.ri >= p.route.length && atEdgeEnd(v) && p.rem < 0.5) { arrived(v); return; }

    if (v.speed < 0.05) {
      p.stall++;
      if (p.stall > 10 && v.state === VSTATE.MOVING) ctx.setState(v, VSTATE.WAITING);
    } else {
      p.stall = 0;
      if (v.state === VSTATE.WAITING) ctx.setState(v, VSTATE.MOVING);
    }
  }

  function advance(v, dist) {
    const p = v.pos;
    const rail = v.mode === MODE.RAIL;
    p.off += dist;
    p.rem -= dist;
    if (rail) p.ahead -= dist;
    if (p.limV >= 0) p.limD -= dist;
    v.stats.km += dist / 1000;
    p.kmDay += dist;
    for (;;) {
      const L = curLen(v);
      if (p.off < L - 1e-6) break;
      if (p.ri >= p.route.length) {
        p.off = L;
        if (p.rem < 0.5) arrived(v);
        break;
      }
      if (rail && p.resN <= 0) { p.off = L; v.speed = 0; break; }
      if (!enterNext(v)) {
        p.off = L;
        v.speed = 0;
        if (rail) replanRail(v); else replanRoad(v);
        break;
      }
    }
    if (p.rem < 0) p.rem = 0;
    if (p.ahead < 0) p.ahead = 0;
    if (p.trail.length && p.off + p.tlen - p.trail[2] >= v.lenM) trimTrail(v);
  }

  function arrived(v) {
    const p = v.pos;
    v.speed = 0;
    p.rem = 0;
    p.stall = 0;
    if (p.bayWait) { waitForBay(v); return; }
    ctx.arrive(v);
  }

  // ---------------------------------------------------------------- legs: road and tram
  function setRoute(v, edges, goal, fromIdx) {
    const p = v.pos;
    p.route = edges;
    p.ri = fromIdx || 0;
    p.goal = goal;
    p.rem = curLen(v) - p.off + sumRoute(p, p.ri);
    p.stall = 0;
    p.replan = 0;
    p.mass = v.weight + ctx.payload(v);
    scanLimits(v);
  }

  function roadOpts(v) {
    if (v.mode === MODE.TRAM) return v.electric ? OPT_ELEC : OPT_NONE;
    return v.isBus ? OPT_BUS : OPT_NONE;
  }

  function pickBay(v, st) {
    const want = v.pos.tsTerminal, tab = state.fleet.termOcc;
    if (want >= 0 && want < st.terminals.length) {
      const o = tab[st.id + ':' + want];
      return !o || o === v.id ? want : -1;
    }
    for (let i = 0; i < st.terminals.length; i++) {
      const o = tab[st.id + ':' + i];
      if (!o || o === v.id) return i;
    }
    return -1;
  }

  /** Node a road vehicle drives to for its target; claims a truck bay (or aims at the yard entrance). */
  function roadGoal(v) {
    const p = v.pos;
    p.bayWait = 0;
    if (p.tk === ctx.TK_DEPOT) { const d = net.depots[p.tsid]; return d && d.node ? d.node : 0; }
    const st = net.stations[p.tsid];
    if (!st || !st.terminals.length) return 0;
    if (st.kind === 'truck_station') {
      const idx = pickBay(v, st);
      if (idx >= 0) { ctx.claimTerminal(v, st.id, idx); return st.terminals[idx].node; }
      ctx.releaseTerminal(v);
      p.bayWait = 1;
      return st.access || st.terminals[0].node;
    }
    const t = p.tsTerminal >= 0 && p.tsTerminal < st.terminals.length ? st.terminals[p.tsTerminal] : st.terminals[0];
    p.tidx = t.idx;
    return t.node;
  }

  /** Start driving to the current target. Returns 'ok', 'arrived', 'wait' or 'nopath'. */
  function begin(v) {
    if (v.mode === MODE.RAIL) return beginRail(v);
    const p = v.pos;
    const inDepot = v.state === VSTATE.IN_DEPOT;
    let start;
    if (inDepot) {
      const d = net.depots[v.depot];
      if (!d || !d.node || !net.nodes[d.node]) return 'nopath';
      start = d.node;
    } else start = headNode(v);
    const goal = roadGoal(v);
    if (!goal || !net.nodes[goal]) { ctx.releaseTerminal(v); return 'nopath'; }
    if (goal === start) {
      if (inDepot) return 'nopath';
      if (p.bayWait) { p.route = []; p.ri = 0; p.rem = 0; p.goal = goal; return 'ok'; }
      return 'arrived';
    }
    const path = ctx.network().findPath(v.mode, start, goal, roadOpts(v));
    if (!path || !path.edges.length) { ctx.releaseTerminal(v); return 'nopath'; }
    if (inDepot) {
      const first = net.edges[path.edges[0]];
      if (!first || !roomToEnter(v, first, start)) { ctx.releaseTerminal(v); return 'wait'; }
      placeAtNode(v, start);
    }
    setRoute(v, Array.from(path.edges), goal, 0);
    return 'ok';
  }

  /** At the entrance of a full truck station: wait for a bay, then drive into it. */
  function waitForBay(v) {
    const p = v.pos;
    p.bayWait = 2;
    p.retry = ctx.tick;
    if (v.state === VSTATE.MOVING) ctx.setState(v, VSTATE.WAITING);
  }

  function bayTick(v) {
    const p = v.pos;
    if (ctx.tick < p.retry) return;
    p.retry = ctx.tick + 10;
    const st = net.stations[p.tsid];
    if (!st) { p.bayWait = 0; ctx.arrive(v); return; }
    const idx = pickBay(v, st);
    if (idx < 0) return;
    const start = headNode(v), goal = st.terminals[idx].node;
    p.bayWait = 0;
    ctx.claimTerminal(v, st.id, idx);
    const path = start === goal ? null : ctx.network().findPath(v.mode, start, goal, roadOpts(v));
    if (!path) { ctx.arrive(v); return; }
    setRoute(v, Array.from(path.edges), goal, 0);
    ctx.setState(v, VSTATE.MOVING);
  }

  /** The route ahead broke (an edge was removed): find a new way from the next node. */
  function replanRoad(v) {
    const p = v.pos;
    const start = headNode(v);
    const goal = roadGoal(v);
    const path = goal && start !== goal && net.nodes[goal] ? ctx.network().findPath(v.mode, start, goal, roadOpts(v)) : null;
    if (path && path.edges.length) { setRoute(v, Array.from(path.edges), goal, 0); return; }
    if (goal === start && goal) { setRoute(v, [], goal, 0); return; }
    p.route = []; p.ri = 0; p.rem = 0; p.goal = goal;
    p.replan = 1;
    p.retry = ctx.tick + 50;
  }

  /** New target while driving (line changed, sent to the depot): keep the current edge, re-plan from its end. */
  function retarget(v) {
    if (v.mode === MODE.RAIL) { replanRail(v); return; }
    ctx.releaseTerminal(v);
    replanRoad(v);
  }

  // ---------------------------------------------------------------- legs: trains
  /** Where the tail is: seg = -1 (current edge) or the trail triplet index, off = metres from its enter node. */
  function locateTail(v, out) {
    const p = v.pos;
    let need = v.lenM;
    if (p.off >= need || p.trail.length === 0) { out.seg = -1; out.off = p.off > need ? p.off - need : 0; return out; }
    need -= p.off;
    for (let k = p.trail.length - 3; k >= 0; k -= 3) {
      const L = p.trail[k + 2];
      if (L >= need || k === 0) { out.seg = k; out.off = L > need ? L - need : 0; return out; }
      need -= L;
    }
    out.seg = 0; out.off = 0;
    return out;
  }
  const tailTmp = { seg: -1, off: 0 };

  /** Turn a train around where it stands (head at the end of its edge): the old tail leads. */
  function reverseTrain(v) {
    const p = v.pos;
    const cur = edgeOf(v);
    if (!cur) return false;
    releaseAhead(v);
    const tail = locateTail(v, tailTmp);
    const first = tail.seg < 0 ? p.trail.length : tail.seg;
    // Body segments from the tail to the head as [edge, enter, len] (the head segment is fully driven).
    const segs = [];
    for (let k = first; k < p.trail.length; k += 3) segs.push(p.trail[k], p.trail[k + 1], p.trail[k + 2]);
    segs.push(cur.id, p.enter, cur.len);
    // Anything older than the tail segment is not under the train any more.
    for (let k = 0; k < first; k += 3) occDec(p.trail[k]);
    const dropped = p.trail.slice(0, first);
    const te = net.edges[segs[0]];
    const newEnter = far(te, segs[1]);
    const tOff = tail.seg < 0 ? (p.off > v.lenM ? p.off - v.lenM : 0) : tail.off;
    p.trail.length = 0;
    p.tlen = 0;
    for (let k = segs.length - 3; k >= 3; k -= 3) {
      const e = net.edges[segs[k]];
      p.trail.push(e.id, far(e, segs[k + 1]), segs[k + 2]);
      p.tlen += segs[k + 2];
    }
    p.edge = te.id;
    p.enter = newEnter;
    p.off = te.len - tOff;
    if (p.off < 0) p.off = 0;
    p.ds = te.a === newEnter ? 0 : 1;
    p.rev ^= 1;
    p.resN = 0;
    p.resNode = segs[1];
    for (let k = 0; k < dropped.length; k += 3) if (!nodeInBody(v, dropped[k + 1])) resFree(dropped[k + 1], v.id);
    computeAhead(v);
    return true;
  }

  const railOpts = { electric: false, hs: false, fromH: 0 };
  const railOptsAny = { electric: false, hs: false };
  function findRail(v, from, to, dir) {
    let o;
    if (dir >= 0) { o = railOpts; o.fromH = dir; } else o = railOptsAny;
    o.electric = v.electric; o.hs = v.hs;
    return ctx.network().findPath(MODE.RAIL, from, to, o);
  }

  function railStarts(v, out) {
    const p = v.pos;
    out.length = 0;
    if (v.state === VSTATE.IN_DEPOT) {
      const d = net.depots[v.depot];
      if (d && d.node && net.nodes[d.node]) out.push(startOf(0, d.node, -1, false));
      return out;
    }
    const e = edgeOf(v);
    if (!e) { out.push(startOf(0, p.enter, -1, false)); return out; }
    out.push(startOf(0, far(e, p.enter), travelDir(e, p.enter), false));
    if (atEdgeEnd(v) && canReverseHere(v)) {
      const tail = locateTail(v, tailTmp);
      let tEdge, tEnter;
      if (tail.seg < 0) { tEdge = e; tEnter = p.enter; } else { tEdge = net.edges[p.trail[tail.seg]]; tEnter = p.trail[tail.seg + 1]; }
      if (tEdge) out.push(startOf(1, tEnter, (travelDir(tEdge, tEnter) + 128) & 255, true));
    }
    return out;
  }
  const startPool = [{ node: 0, dir: -1, rev: false }, { node: 0, dir: -1, rev: false }];
  function startOf(i, node, dir, rev) { const s = startPool[i]; s.node = node; s.dir = dir; s.rev = rev; return s; }
  const startsTmp = [];

  /** Trains reverse only at station platforms and at depots. */
  function canReverseHere(v) {
    const n = net.nodes[headNode(v)];
    return !!(n && (n.station || n.depot));
  }

  /** Cheapest (platform, end, start) for a train bound for station st. */
  function choosePlatform(v, st, starts, best) {
    const want = v.pos.tsTerminal, tab = state.fleet.termOcc;
    best.cost = Infinity; best.path = null; best.start = null; best.term = -1; best.goal = 0;
    for (let t = 0; t < st.terminals.length; t++) {
      if (want >= 0 && t !== want) continue;
      const nodes = st.terminals[t].nodes;
      if (!nodes || nodes.length < 2) continue;
      const o = tab[st.id + ':' + t];
      let busy = !!(o && o !== v.id);
      for (let i = 0; !busy && i < nodes.length; i++) { const r = resGet(nodes[i]); if (r && r !== v.id) busy = true; }
      for (let si = 0; si < starts.length; si++) {
        const s = starts[si];
        for (let end = 0; end < 2; end++) {
          const goal = end ? nodes[nodes.length - 1] : nodes[0];
          const prev = end ? nodes[nodes.length - 2] : nodes[1];
          if (goal === s.node) continue;
          const path = findRail(v, s.node, goal, s.dir);
          if (!path || path.nodes.length < 2 || path.nodes[path.nodes.length - 2] !== prev) continue;
          const cost = path.time + (s.rev ? REVERSE_PENALTY : 0) + (busy ? BUSY_PLATFORM_PENALTY : 0);
          if (cost < best.cost) { best.cost = cost; best.path = path; best.start = s; best.term = t; best.goal = goal; }
        }
      }
    }
    return best;
  }
  const best = { cost: 0, path: null, start: null, term: -1, goal: 0 };

  function beginRail(v) {
    const p = v.pos;
    const inDepot = v.state === VSTATE.IN_DEPOT;
    const starts = railStarts(v, startsTmp);
    if (!starts.length) return 'nopath';
    best.path = null; best.start = null; best.term = -1; best.goal = 0; best.cost = Infinity;
    if (p.tk === ctx.TK_DEPOT) {
      const d = net.depots[p.tsid];
      if (!d || !d.node || !net.nodes[d.node]) return 'nopath';
      for (let i = 0; i < starts.length; i++) {
        const s = starts[i];
        if (s.node === d.node) { if (inDepot) return 'nopath'; if (!s.rev) return 'arrived'; continue; }
        const path = findRail(v, s.node, d.node, s.dir);
        if (!path) continue;
        const c = path.time + (s.rev ? REVERSE_PENALTY : 0);
        if (c < best.cost) { best.cost = c; best.path = path; best.start = s; best.goal = d.node; }
      }
      if (!best.path) return 'nopath';
    } else {
      const st = net.stations[p.tsid];
      if (!st) return 'nopath';
      if (!inDepot && atEdgeEnd(v)) {
        const hn = net.nodes[headNode(v)];
        if (hn && hn.station === st.id && hn.term >= 0 && (p.tsTerminal < 0 || hn.term === p.tsTerminal)) {
          const t = st.terminals[hn.term];
          if (t && t.nodes && (hn.id === t.nodes[0] || hn.id === t.nodes[t.nodes.length - 1])) { p.tidx = hn.term; return 'arrived'; }
        }
      }
      choosePlatform(v, st, starts, best);
      if (!best.path) return 'nopath';
    }
    if (inDepot) {
      const dn = best.start.node;
      const r = resGet(dn);
      if (r && r !== v.id) return 'wait';
      placeAtNode(v, dn);
      resSet(dn, v.id);
    } else if (best.start.rev) reverseTrain(v);
    else releaseAhead(v);
    if (p.tk !== ctx.TK_DEPOT) { p.tidx = best.term; ctx.claimTerminal(v, p.tsid, best.term); }
    p.route = Array.from(best.path.edges);
    p.ri = 0;
    p.goal = best.goal;
    p.resN = 0;
    p.resNode = headNode(v);
    p.fails = 0;
    p.retry = 0;
    p.replan = 0;
    p.stall = 0;
    p.rem = curLen(v) - p.off + sumRoute(p, 0);
    p.mass = v.weight + ctx.payload(v);
    scanLimits(v);
    computeAhead(v);
    tryReserve(v);
    return 'ok';
  }

  /** Keep what is reserved and plan the rest again from its end (broken route, new target). */
  function replanRail(v) {
    const p = v.pos;
    p.route.length = p.ri + p.resN;
    computeAhead(v);
    const from = p.resNode;
    let dir = -1;
    if (p.resN > 0) { const e = net.edges[p.route[p.route.length - 1]]; dir = travelDir(e, far(e, from)); }
    else { const e = edgeOf(v); if (e) dir = travelDir(e, p.enter); }
    p.replan = 1;
    p.retry = ctx.tick + 50;
    if (!net.nodes[from]) return;
    let path = null, goal = 0;
    if (p.tk === ctx.TK_DEPOT) {
      const d = net.depots[p.tsid];
      goal = d && d.node ? d.node : 0;
      if (goal && goal !== from) path = findRail(v, from, goal, dir);
    } else if (p.tk === ctx.TK_STATION) {
      const st = net.stations[p.tsid];
      if (st) {
        const s = startOf(0, from, dir, false);
        startsTmp.length = 0; startsTmp.push(s);
        choosePlatform(v, st, startsTmp, best);
        path = best.path; goal = best.goal;
        if (path) { ctx.releaseTerminal(v); p.tidx = best.term; ctx.claimTerminal(v, st.id, best.term); }
      }
    }
    if (goal && goal === from) { p.goal = goal; p.replan = 0; p.rem = p.ahead; return; }
    if (!path) { p.rem = p.ahead; return; }
    for (let i = 0; i < path.edges.length; i++) p.route.push(path.edges[i]);
    p.goal = goal;
    p.replan = 0;
    p.rem = curLen(v) - p.off + sumRoute(p, p.ri);
    scanLimits(v);
  }

  /** Reservation keeps failing: look for a way around the trains in the way (other platform, other track). */
  function reroute(v) {
    const p = v.pos;
    p.rr = ctx.tick + REROUTE_GAP;
    const k = p.ri + p.resN;
    if (k >= p.route.length) return;
    const from = p.resNode;
    let dir = -1;
    if (p.resN > 0) { const e = net.edges[p.route[k - 1]]; dir = travelDir(e, far(e, from)); }
    else { const e = edgeOf(v); if (e) dir = travelDir(e, p.enter); }
    const st = p.tk === ctx.TK_STATION ? net.stations[p.tsid] : null;
    let isGoal;
    if (st && p.tsTerminal < 0) {
      isGoal = (node, prev) => {
        const n = net.nodes[node];
        if (!n || n.station !== st.id) return false;
        const t = st.terminals[n.term];
        if (!t || !t.nodes || t.nodes.length < 2) return false;
        const L = t.nodes.length;
        return (node === t.nodes[L - 1] && prev === t.nodes[L - 2]) || (node === t.nodes[0] && prev === t.nodes[1]);
      };
    } else {
      const g = p.goal;
      isGoal = (node) => node === g;
    }
    const edges = railSearch(v, from, dir, isGoal);
    if (!edges || !edges.length) return;
    let same = edges.length === p.route.length - k;
    for (let i = 0; same && i < edges.length; i++) if (edges[i] !== p.route[k + i]) same = false;
    if (same) return;
    p.route.length = k;
    let n = from;
    for (let i = 0; i < edges.length; i++) { p.route.push(edges[i]); n = far(net.edges[edges[i]], n); }
    p.goal = n;
    if (st) {
      const gn = net.nodes[n];
      if (gn && gn.station === st.id && gn.term !== p.tidx) { ctx.releaseTerminal(v); p.tidx = gn.term; ctx.claimTerminal(v, st.id, gn.term); }
    }
    p.rem = curLen(v) - p.off + sumRoute(p, p.ri);
    scanLimits(v);
    if (tryReserve(v)) p.fails = 0;
  }

  /**
   * Mode-specific waiting before movement: truck bay queue, a route that must be planned again.
   * Returns true when the vehicle must not move this tick.
   */
  function waitTick(v) {
    const p = v.pos;
    if (p.bayWait === 2) { bayTick(v); return true; }
    if (p.replan) {
      if (ctx.tick < p.retry) return p.ri >= p.route.length && atEdgeEnd(v);
      if (v.mode === MODE.RAIL) replanRail(v); else replanRoad(v);
      if (p.replan && p.ri >= p.route.length && atEdgeEnd(v)) { ctx.noPath(v); return true; }
    }
    return false;
  }

  // ---------------------------------------------------------------- queries
  function isEdgeBusy(edgeId) {
    if (edgeId > 0 && edgeId < occ.length && occ[edgeId] > 0) return true;
    const e = net.edges[edgeId];
    if (e && e.net === NET.RAIL) {
      const a = resGet(e.a);
      if (a && a === resGet(e.b)) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- body sampling for the renderer
  /**
   * Points at increasing distances ds[0..count) behind the head. out[i*5..]: x, y, z, underground (0|1),
   * beyond the body (0|1: that part is still inside its depot). Road points are shifted into the lane.
   */
  function sample(v, ds, count, out) {
    const p = v.pos, nodes = net.nodes, edges = net.edges;
    const road = v.mode !== MODE.RAIL;
    let k = p.trail.length;           // trail triplet index of the segment (trail.length = current edge)
    let segE = edgeOf(v), segEnter = p.enter, segLen = segE ? p.off : 0;
    let base = 0, lane = p.lane;
    for (let i = 0; i < count; i++) {
      const d = ds[i];
      while (d > base + segLen && k >= 3) {
        const nk = k - 3;
        const ne = edges[p.trail[nk]];
        if (!ne) break;
        base += segLen;
        k = nk;
        segE = ne; segEnter = p.trail[nk + 1]; segLen = p.trail[nk + 2];
        lane = laneFor(v, ne);
      }
      const o = i * 5;
      if (!segE) {
        const n = nodes[segEnter];
        out[o] = n ? n.x : 0; out[o + 1] = (n ? n.y : 0) + ROAD_Y; out[o + 2] = n ? n.z : 0;
        out[o + 3] = 0; out[o + 4] = d > 1 ? 1 : 0;
        continue;
      }
      const a = nodes[segEnter], b = nodes[far(segE, segEnter)];
      if (!a || !b) { out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 0; out[o + 4] = 1; continue; }
      let along = segLen - (d - base), beyond = 0;
      if (along < 0) { beyond = -along > 1 ? 1 : 0; along = 0; }
      const t = segE.len > 0 ? along / segE.len : 0;
      const ax = a.x, az = a.z, bx = b.x, bz = b.z;
      let x = ax + (bx - ax) * t, z = az + (bz - az) * t;
      if (road) {
        const dx = bx - ax, dz = bz - az, l = Math.sqrt(dx * dx + dz * dz) || 1;
        const n = segE.lanes > 0 ? segE.lanes : 1;
        const sh = segE.oneWay ? (lane + 0.5 - n * 0.5) * LANE_WIDTH : (lane + 0.5) * LANE_WIDTH;
        x -= dz / l * sh; z += dx / l * sh;
      }
      out[o] = x; out[o + 1] = a.y + (b.y - a.y) * t + ROAD_Y; out[o + 2] = z;
      out[o + 3] = segE.lvl === LVL.TUNNEL ? 1 : 0;
      out[o + 4] = beyond;
    }
  }

  return {
    rebuild, begin, move, waitTick, retarget, remove, releaseAll, isEdgeBusy, sample,
    headNode, tryReserve, reverseTrain, laneFor, resGet, atEdgeEnd,
  };
}
