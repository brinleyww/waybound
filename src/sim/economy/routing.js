// Line-network routing (SPEC 7.2): "at station S, bound for station D, class K: board line L, get
// off at station X", by shortest travel time over rides and walking transfers.
//
// Determinism: the tables are a pure function of a SNAPSHOT of the line network that lives in the
// state (state.econ.route.cur). Tables are computed lazily per (destination, class) from it, so it
// never matters when a table is computed and a loaded game answers exactly like the saved one.
// When lines or stations change, a second snapshot (route.next) is taken and system 420 warms its
// tables under a fixed work budget per tick (a count, never wall-clock time); queries keep using
// `cur` until the warm-up is done, then the two are swapped and state.ver.routes is bumped.

import { CARGO_CLASS, CARGO_CLASS_COUNT, STATION_CARGO, WALK_SPEED, MinHeap } from '../core/index.js';

const BOARD_PENALTY = 60;       // seconds added to every ride (SPEC 7.2)
const WALK_PENALTY = 30;        // seconds added to every walking transfer
const WORK_PER_TICK = 5000;     // edge relaxations per tick spent warming a new snapshot (about 0.1-0.2 ms)
const DRIFT_CHECK_DAYS = 10;    // how often measured leg times are compared with the snapshot
const DRIFT = 0.2;              // relative change of a line's round trip or headway that triggers a rebuild
const LINKS_DAYS = 30;          // town links are refreshed at least this often
const DEFAULT_LINE_CAPACITY = 20; // used until the vehicles module has measured line.capacity
const K = CARGO_CLASS_COUNT;
const PAX = CARGO_CLASS.PAX;
const FLAG_PAX = 1, FLAG_FREIGHT = 2;

export function createRouting(ctx) {
  const { sim, state } = ctx;
  const econ = state.econ, ver = state.ver;
  const heap = new MinHeap(256);
  /** Out-parameters of lookup(): where to get off and which line to board (0 = walk). */
  const R = { next: 0, line: 0 };
  let gCur = null, gNext = null;

  function round2(v) { return Math.round(v * 100) / 100; }

  function takeSnapshot() {
    const stations = state.net.stations, lines = state.lines, net = sim.api.network;
    const st = [], walk = [], ln = [];
    for (let id = 1; id < stations.length; id++) {
      const s = stations[id];
      if (!s) continue;
      const pax = s.cargo === STATION_CARGO.PAX || s.cargo === STATION_CARGO.BOTH;
      const freight = s.cargo === STATION_CARGO.CARGO || s.cargo === STATION_CARGO.BOTH;
      st.push(id, (pax ? FLAG_PAX : 0) | (freight ? FLAG_FREIGHT : 0));
      const nb = net.transferNeighbors(id);
      for (let k = 0; k < nb.length; k++) {
        if (nb[k].station !== id && stations[nb[k].station]) walk.push(id, nb[k].station, round2(nb[k].dist / WALK_SPEED + WALK_PENALTY));
      }
    }
    for (let id = 1; id < lines.length; id++) {
      const L = lines[id];
      if (!L || !L.valid || !L.classMask || !L.vehicles || L.vehicles.length === 0 || L.stops.length < 2) continue;
      const stops = [], t = [];
      let sum = 0;
      for (let i = 0; i < L.stops.length; i++) {
        stops.push(L.stops[i].station);
        let lt = L.legTime ? L.legTime[i] : 0;
        if (!(lt > 0) || !Number.isFinite(lt)) {
          const d = L.legDist ? L.legDist[i] : 0;
          lt = d > 0 ? d / 10 + 30 : 120;
        }
        lt = round2(lt);
        t.push(lt); sum += lt;
      }
      const h = L.headway > 0 && Number.isFinite(L.headway) ? L.headway : sum / L.vehicles.length;
      ln.push({ id, mask: L.classMask, stops, t, h: Math.max(1, round2(h)), c: L.capacity > 0 ? Math.round(L.capacity) : DEFAULT_LINE_CAPACITY });
    }
    return { linesVer: ver.lines, stationsVer: ver.stations, day: state.calendar.day, st, walk, ln };
  }

  function buildGraph(snap) {
    const st = snap.st, n = st.length >> 1;
    let maxId = 0;
    for (let i = 0; i < n; i++) if (st[2 * i] > maxId) maxId = st[2 * i];
    const idx = new Int32Array(maxId + 1).fill(-1), ids = new Int32Array(n), flags = new Uint8Array(n);
    for (let i = 0; i < n; i++) { ids[i] = st[2 * i]; flags[i] = st[2 * i + 1]; idx[ids[i]] = i; }
    const headway = new Float64Array(n).fill(Infinity), served = new Uint8Array(n);
    const lineAt = new Map();
    for (const L of snap.ln) {
      lineAt.set(L.id, L);
      for (const sid of L.stops) {
        const i = sid > 0 && sid <= maxId ? idx[sid] : -1;
        if (i < 0) continue;
        if (L.h < headway[i]) headway[i] = L.h;
        served[i] |= L.mask;
      }
    }
    // Tables worth computing ahead of time: destinations that some line of that class calls at.
    const warm = [];
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < K; k++) {
        if ((served[i] & (1 << k)) && (flags[i] & (k === PAX ? FLAG_PAX : FLAG_FREIGHT))) warm.push(i * K + k);
      }
    }
    return { snap, n, idx, ids, flags, headway, served, lineAt, warm, adj: new Array(K).fill(null), tables: new Array(n * K).fill(null) };
  }

  function graphFor(snap) {
    if (gCur && gCur.snap === snap) return gCur;
    if (gNext && gNext.snap === snap) return gNext;
    const g = buildGraph(snap);
    if (snap === econ.route.cur) gCur = g; else gNext = g;
    return g;
  }

  /** Reversed adjacency (edges grouped by their target) of one cargo class, CSR layout. */
  function adjacency(g, k) {
    const cat = k === PAX ? FLAG_PAX : FLAG_FREIGHT, bit = 1 << k;
    const { idx, flags, n } = g;
    const at = (sid) => (sid > 0 && sid < idx.length ? idx[sid] : -1);
    const eu = [], ev = [], ec = [], el = [];
    for (const L of g.snap.ln) {
      if (!(L.mask & bit)) continue;
      const s = L.stops, t = L.t, m = s.length, wait = L.h * 0.5 + BOARD_PENALTY;
      for (let i = 0; i < m; i++) {
        const ui = at(s[i]);
        if (ui < 0 || !(flags[ui] & cat)) continue;
        let cum = 0;
        for (let step = 1; step < m; step++) {
          cum += t[(i + step - 1) % m];
          const sj = s[(i + step) % m];
          if (sj === s[i]) break;                      // back at this station: later stops belong to the next call here
          const vj = at(sj);
          if (vj < 0 || !(flags[vj] & cat)) continue;
          eu.push(ui); ev.push(vj); ec.push(cum + wait); el.push(L.id);
        }
      }
    }
    const walk = g.snap.walk;
    for (let w = 0; w < walk.length; w += 3) {
      const a = at(walk[w]), bb = at(walk[w + 1]);
      if (a < 0 || bb < 0 || !(flags[a] & cat) || !(flags[bb] & cat)) continue;
      eu.push(a); ev.push(bb); ec.push(walk[w + 2]); el.push(0);
    }
    const E = eu.length;
    const start = new Int32Array(n + 1), src = new Int32Array(E), cost = new Float64Array(E), line = new Int32Array(E);
    for (let e = 0; e < E; e++) start[ev[e] + 1]++;
    for (let i = 0; i < n; i++) start[i + 1] += start[i];
    const fill = start.slice(0, n);
    for (let e = 0; e < E; e++) { const p = fill[ev[e]]++; src[p] = eu[e]; cost[p] = ec[e]; line[p] = el[e]; }
    return { start, src, cost, line };
  }

  /** Dijkstra backwards from one destination for one class. @returns {number} work units spent */
  function compute(g, key) {
    const d = (key / K) | 0, k = key % K, n = g.n;
    const adj = g.adj[k] || (g.adj[k] = adjacency(g, k));
    const { start, src, cost } = adj, lineOf = adj.line, ids = g.ids;
    const time = new Float64Array(n).fill(Infinity), next = new Int32Array(n), line = new Int32Array(n);
    let work = 8 + (n >> 3);
    time[d] = 0;
    heap.clear();
    heap.push(0, d);
    while (heap.size > 0) {
      const v = heap.pop(), tv = heap.topKey;
      if (tv > time[v]) continue;
      for (let e = start[v], end = start[v + 1]; e < end; e++) {
        const u = src[e], nd = tv + cost[e];
        work++;
        if (nd < time[u]) { time[u] = nd; next[u] = ids[v]; line[u] = lineOf[e]; heap.push(nd, u); }
      }
    }
    g.tables[key] = { time, next, line };
    return work;
  }

  /**
   * Travel time in seconds from one station to another for a cargo class over the current routing
   * tables, Infinity when there is no route. Fills R.next (station to get off at) and R.line (line
   * to board, 0 = walk to R.next).
   */
  function lookup(from, to, k) {
    const snap = econ.route.cur;
    if (!snap) return Infinity;
    const g = gCur !== null && gCur.snap === snap ? gCur : graphFor(snap);
    const idx = g.idx;
    if (!(from > 0) || !(to > 0) || from >= idx.length || to >= idx.length) return Infinity;
    const fi = idx[from], ti = idx[to];
    if (fi < 0 || ti < 0) return Infinity;
    const key = ti * K + k;
    let tb = g.tables[key];
    if (tb === null) { compute(g, key); tb = g.tables[key]; }
    R.next = tb.next[fi]; R.line = tb.line[fi];
    return tb.time[fi];
  }

  /** Smallest headway (seconds) of the lines calling at a station, Infinity when none does. */
  function headwayAt(stationId) {
    const snap = econ.route.cur;
    if (!snap) return Infinity;
    const g = graphFor(snap);
    const i = stationId > 0 && stationId < g.idx.length ? g.idx[stationId] : -1;
    return i < 0 ? Infinity : g.headway[i];
  }

  /** True when a line carrying that cargo class calls at the station (current tables). */
  function served(stationId, k) {
    const snap = econ.route.cur;
    if (!snap) return false;
    const g = gCur !== null && gCur.snap === snap ? gCur : graphFor(snap);
    const i = stationId > 0 && stationId < g.idx.length ? g.idx[stationId] : -1;
    return i >= 0 && (g.served[i] & (1 << k)) !== 0;
  }

  /** Snapshot row of a line in the current tables: {h: headway seconds, c: units per vehicle}, or null. */
  function lineInfo(lineId) {
    const snap = econ.route.cur;
    if (!snap) return null;
    const g = gCur !== null && gCur.snap === snap ? gCur : graphFor(snap);
    return g.lineAt.get(lineId) || null;
  }

  function drifted(snap) {
    const lines = state.lines;
    for (const sl of snap.ln) {
      const L = lines[sl.id];
      if (!L || !L.legTime) continue;
      let a = 0, bsum = 0;
      for (let i = 0; i < sl.t.length; i++) { a += sl.t[i]; bsum += L.legTime[i] > 0 ? L.legTime[i] : sl.t[i]; }
      if (Math.abs(bsum - a) > DRIFT * a) return true;
      if (L.headway > 0 && Math.abs(L.headway - sl.h) > DRIFT * sl.h) return true;
    }
    return false;
  }

  /** Passenger stations of a town that a passenger line calls at, best covered first (max 6). */
  function servedPaxStations(g, townId) {
    const cov = ctx.cov, list = cov.townPax[townId], out = [];
    if (!list) return out;
    for (const sid of list) {
      const i = sid < g.idx.length ? g.idx[sid] : -1;
      if (i < 0 || !(g.served[i] & (1 << PAX))) continue;
      const e = cov.st[sid], k = e.towns.indexOf(townId);
      out.push({ sid, w: e.res[k] + e.com[k] + e.ind[k] });
    }
    out.sort((x, y) => y.w - x.w || x.sid - y.sid);
    if (out.length > 6) out.length = 6;
    return out;
  }

  /** state.econ.links: town pairs joined by a working passenger service. */
  function computeLinks() {
    const r = econ.route, links = [];
    r.linksDay = state.calendar.day;
    if (r.cur && r.cur.ln.length > 0) {
      ctx.cov.ensure();
      const g = graphFor(r.cur), towns = state.towns, per = [];
      for (let a = 1; a < towns.length; a++) per[a] = towns[a] ? servedPaxStations(g, a) : null;
      for (let a = 1; a < towns.length; a++) {
        if (!per[a] || per[a].length === 0) continue;
        for (let bb = a + 1; bb < towns.length; bb++) {
          if (!per[bb] || per[bb].length === 0) continue;
          let found = false;
          for (let i = 0; i < per[a].length && !found; i++) {
            for (let j = 0; j < per[bb].length && !found; j++) {
              const sa = per[a][i].sid, sb = per[bb][j].sid;
              if (sa !== sb && (lookup(sa, sb, PAX) < Infinity || lookup(sb, sa, PAX) < Infinity)) found = true;
            }
          }
          if (found) links.push({ a, b: bb });
        }
      }
    }
    econ.links = links;
  }

  function swap() {
    const r = econ.route;
    r.cur = r.next; r.next = null; r.cursor = 0;
    gCur = gNext && gNext.snap === r.cur ? gNext : null;
    gNext = null;
    r.ver++;
    r.checkDay = state.calendar.day;
    ver.routes++;
    econ.routeLinesVer = r.cur.linesVer;
    computeLinks();
  }

  /** System 420. */
  function update() {
    const r = econ.route, day = state.calendar.day;
    if (r.next === null) {
      let need = r.cur === null || r.cur.linesVer !== ver.lines || r.cur.stationsVer !== ver.stations;
      if (!need && day - r.checkDay >= DRIFT_CHECK_DAYS) { r.checkDay = day; need = drifted(r.cur); }
      if (!need) {
        if (day - r.linksDay >= LINKS_DAYS) computeLinks();
        return;
      }
      r.next = takeSnapshot(); r.cursor = 0;
    } else if (r.next.linesVer !== ver.lines || r.next.stationsVer !== ver.stations) {
      r.next = takeSnapshot(); r.cursor = 0;
      gNext = null;
    }
    const g = graphFor(r.next), warm = g.warm;
    let budget = WORK_PER_TICK;
    while (r.cursor < warm.length && budget > 0) {
      const key = warm[r.cursor++];
      budget -= g.tables[key] === null ? compute(g, key) : 4;
    }
    if (r.cursor >= warm.length) swap();
  }

  /**
   * SPEC 8.3 connections: other towns reachable by passenger service from this town, with the first
   * line of the best route and its mode (allocates; UI rate).
   */
  function connections(townId) {
    const out = [], r = econ.route, towns = state.towns;
    if (!r.cur || !towns[townId]) return out;
    ctx.cov.ensure();
    const g = graphFor(r.cur), mine = servedPaxStations(g, townId);
    if (mine.length === 0) return out;
    for (let o = 1; o < towns.length; o++) {
      if (o === townId || !towns[o]) continue;
      const theirs = servedPaxStations(g, o);
      let best = Infinity, bestFrom = 0, bestTo = 0;
      for (const m of mine) for (const t of theirs) {
        if (m.sid === t.sid) continue;
        const time = lookup(m.sid, t.sid, PAX);
        if (time < best) { best = time; bestFrom = m.sid; bestTo = t.sid; }
      }
      if (best === Infinity) continue;
      let at = bestFrom, line = 0;
      for (let hop = 0; hop < 4 && line === 0 && at !== bestTo; hop++) {
        if (!(lookup(at, bestTo, PAX) < Infinity)) break;
        line = R.line; at = R.next;
      }
      const L = state.lines[line];
      out.push({ town: o, mode: L ? L.mode : -1, line, time: best });
    }
    return out;
  }

  return { R, lookup, update, headwayAt, served, lineInfo, connections, computeLinks, BOARD_PENALTY, WALK_PENALTY };
}
