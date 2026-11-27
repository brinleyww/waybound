// Road and track construction: 'road.build' / 'rail.build' (drag a path, get cut and fill, bridges,
// tunnels, junctions and level crossings), 'road.upgrade' / 'rail.upgrade', 'net.remove' and the
// bulldozers for road, rail, crossing and bridge tiles.
//
// A build is planned completely (planBuild) without touching the state, which is also the dry run;
// the real run then applies the plan held in the scratch arrays.

import {
  TILE, NET, LVL, OCC, TFLAG, OWNER, LEDGER, ERR, WATER, HEIGHT_STEP, TERRAFORM_MAX_STEP,
  ROAD_TYPES, RAIL_TYPES, BRIDGE_TYPES, TUNNEL, TRAM, BRIDGE_MIN_CLEARANCE, TUNNEL_MIN_COVER,
  BUS_LANE_YEAR, TRAM_TRACK_YEAR, TRAM_WIRE_YEAR, CATENARY_YEAR, BUS_LANE_COST, TRAM_TRACK_COST, TRAM_WIRE_COST,
  CATENARY_COST,
  ok, fail, expandPath8, dir8Of, dirTurn, DX8, DY8, SQRT2, tileHeight, inBuildBounds, isVertexLocked,
  markTileDirty,
} from '../core/index.js';
import { PART, CLEARANCE, WATER_DECK, SHORE_FREEBOARD, MAX_PATH_TILES, emptyPreview } from './util.js';

const K_GROUND = 0, K_BRIDGE = 1, K_TUNNEL = 2, K_EXIST = 3, K_EXIST_ELEV = 4;
const SLOPE_TOL = 0.3;

function findType(table, v) {
  if (typeof v === 'string') { for (let i = 0; i < table.length; i++) if (table[i].key === v) return table[i]; return null; }
  return Number.isInteger(v) && table[v] ? table[v] : null;
}

/** Validate and expand a waypoint path. @returns {number[]|null} flat tile list */
function parsePath(path) {
  if (!Array.isArray(path) || path.length < 1) return null;
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
  }
  return expandPath8(path);
}

export function createBuilder(ctx) {
  const { sim, state, net, G } = ctx;
  const N = G.N, S1 = N + 1;

  // Path scratch, grown on demand and reused by every plan.
  let cap = 0;
  let pTx, pTy, pTi, pDir, pTerr, pLb, pD, pLo, pHi, pFw, pG, pSel, pOth, pKind, pFlag, pBt, pNode;
  const F_WP = 1, F_FLY = 2, F_CROSS = 4, F_HARD = 8, F_SOFT = 16, F_WATER = 32, F_BAD = 64;
  function reserve(n) {
    if (n <= cap) return;
    cap = Math.max(256, n * 2);
    pTx = new Int32Array(cap); pTy = new Int32Array(cap); pTi = new Int32Array(cap); pDir = new Int8Array(cap);
    pTerr = new Float64Array(cap); pLb = new Float64Array(cap); pD = new Float64Array(cap);
    pLo = new Float64Array(cap); pHi = new Float64Array(cap); pFw = new Float64Array(cap); pG = new Float64Array(cap);
    pSel = new Int32Array(cap); pOth = new Int32Array(cap); pKind = new Uint8Array(cap); pFlag = new Uint8Array(cap);
    pBt = new Int8Array(cap); pNode = new Int32Array(cap);
  }
  // Tile and vertex scratch (generation stamped, never cleared).
  let tStamp = null, tIdx = null, vStamp = null, rStamp = null, vVal = null, vPos = null;
  let gen = 0, vgen = 0;
  function reserveGrid() {
    if (tStamp) return;
    tStamp = new Uint32Array(N * N); tIdx = new Int32Array(N * N);
    vStamp = new Uint32Array(S1 * S1); rStamp = new Uint32Array(S1 * S1);
    vVal = new Float32Array(S1 * S1); vPos = new Int32Array(S1 * S1);
  }
  const vis = [], vys = [], queue = [];
  const newEdgeAt = [];   // path index i of every new edge (i -> i+1)
  const diagKeys = [];
  const tmp = [];
  const spec = { net: 0, type: 0, lvl: 0, bridge: -1, busLane: false, tram: 0, elec: false, dir: 0, part: 0, sigAB: 0, sigBA: 0 };

  function edgeBusy(id) { const v = sim.api.vehicles; return !!(v && v.isEdgeBusy && v.isEdgeBusy(id)); }

  // ------------------------------------------------------------------ attach rules
  /** May a new edge leave this existing node in direction `dirOut`? */
  function canAttach(n, dirOut) {
    if (n.lvl !== LVL.GROUND || n.edges.length >= 8) return false;
    if (n.depot) {
      const d = net.depots[n.depot];
      return !!d && n.edges.length === 0 && dirOut === d.rot * 2;
    }
    if (n.station) {
      const st = net.stations[n.station];
      if (!st) return false;
      if (st.kind === 'train_station') return ctx.platformEndOpen(st, n, dirOut);
      if (st.kind !== 'bus_stop' && st.kind !== 'tram_stop') return false;
      return collinearOnly(n, dirOut);
    }
    if (n.crossing) return collinearOnly(n, dirOut);
    return true;
  }
  /** Stops and crossings stay straight: a new edge may only restore the missing collinear side. */
  function collinearOnly(n, dirOut) {
    if (n.edges.length !== 1) return false;
    return G.dirFrom(net.edges[n.edges[0]], n.id) === ((dirOut + 4) & 7);
  }

  function crossingAllowed(netId, i, n) {
    if (i <= 0 || i >= n - 1 || pDir[i - 1] !== pDir[i]) return false;
    const o = net.nodes[pOth[i]];
    if (o.station || o.depot || o.crossing || o.lvl !== LVL.GROUND) return false;
    const k = o.edges.length;
    if (k < 1 || k > 2) return false;
    const e0 = net.edges[o.edges[0]], d0 = G.dirFrom(e0, o.id);
    if (e0.part || e0.sigAB || e0.sigBA) return false;
    if (k === 2) {
      const e1 = net.edges[o.edges[1]];
      if (e1.part || e1.sigAB || e1.sigBA || G.dirFrom(e1, o.id) !== ((d0 + 4) & 7)) return false;
    }
    return (d0 & 3) !== (pDir[i] & 3);
  }

  /** Would a new diagonal step from (x,y) by (dx,dy) at height ym cut through an existing diagonal? */
  function diagBlocked(x, y, dx, dy, ym) {
    const tiP = y * N + x + dx, qx = x, qy = y + dy;
    const list = G.nodesAtTile(tiP, tmp), nodes = net.nodes, edges = net.edges;
    for (let i = 0; i < list.length; i++) {
      const p = nodes[list[i]];
      for (let k = 0; k < p.edges.length; k++) {
        const e = edges[p.edges[k]], q = nodes[e.a === p.id ? e.b : e.a];
        if (q.tx === qx && q.ty === qy && Math.abs((p.y + q.y) * 0.5 - ym) < CLEARANCE) return true;
      }
    }
    return false;
  }

  function pickBridge(netId, span, height, want, year, out) {
    const bit = netId === NET.ROAD ? 1 : 2;
    if (want !== undefined && want !== null && want !== 'auto') {
      const b = findType(BRIDGE_TYPES, want);
      if (!b || !(b.modes & bit)) { out.error = ERR.BAD_ARGS; return -1; }
      if (year < b.yearFrom || year > b.yearTo) { out.error = ERR.NOT_AVAILABLE; return -1; }
      if (span > b.maxSpan) { out.error = ERR.TOO_LONG; return -1; }
      if (height > b.maxHeight) { out.error = ERR.TOO_HIGH; return -1; }
      return b.id;
    }
    let best = -1, spanFits = false;
    for (let i = 0; i < BRIDGE_TYPES.length; i++) {
      const b = BRIDGE_TYPES[i];
      if (!(b.modes & bit) || year < b.yearFrom || year > b.yearTo) continue;
      if (span <= b.maxSpan) {
        spanFits = true;
        if (height <= b.maxHeight && (best < 0 || b.cost < BRIDGE_TYPES[best].cost)) best = i;
      }
    }
    if (best < 0) out.error = spanFits ? ERR.TOO_HIGH : ERR.TOO_LONG;
    return best;
  }

  // ------------------------------------------------------------------ planning
  function bad(out, i, error, message) {
    if (!(pFlag[i] & F_BAD)) { pFlag[i] |= F_BAD; out.preview.bad.push(pTi[i]); }
    if (!out.error) { out.error = error; out.message = message || null; }
  }

  /** Linear grade between consecutive anchors (F_HARD | F_SOFT tiles); pD holds anchor heights on entry. */
  function interpolate(n) {
    let prev = 0;
    for (let i = 1; i < n; i++) {
      if (!(pFlag[i] & (F_HARD | F_SOFT))) continue;
      const a = pD[prev], step = (pD[i] - a) / (i - prev);
      for (let k = prev + 1; k < i; k++) pD[k] = a + step * (k - prev);
      prev = i;
    }
  }

  /**
   * Plan a 'road.build' / 'rail.build'. Leaves the plan in the scratch arrays for applyBuild.
   * @returns {{ok:boolean,error:string|null,message:string|null,cost:number,preview:object,n:number,
   *            edges:number,bridges:number,tunnels:number,volume:number,owner:number,type:object}}
   */
  function planBuild(netId, cmd) {
    const world = state.world, year = state.calendar.year, nodes = net.nodes, edges = net.edges;
    const isRoad = netId === NET.ROAD;
    const out = {
      ok: false, error: null, message: null, cost: 0, preview: emptyPreview(), n: 0, edges: 0, bridges: 0, tunnels: 0,
      volume: 0, owner: cmd.owner === OWNER.TOWN ? OWNER.TOWN : OWNER.PLAYER, type: null,
      oneWay: false, busLane: false, tram: 0, elec: false, lanes: 1,
    };
    const type = findType(isRoad ? ROAD_TYPES : RAIL_TYPES, isRoad ? cmd.roadType : cmd.railType);
    const flat = parsePath(cmd.path);
    if (!type || !flat || flat.length < 4) { out.error = ERR.BAD_ARGS; return out; }
    const n = flat.length >> 1;
    if (n > MAX_PATH_TILES) { out.error = ERR.TOO_LONG; return out; }
    out.type = type; out.n = n;
    reserve(n); reserveGrid();
    gen++;
    newEdgeAt.length = 0; diagKeys.length = 0;

    // Tiles, bounds, self-crossing.
    for (let i = 0; i < n; i++) {
      const tx = flat[i * 2], ty = flat[i * 2 + 1];
      pTx[i] = tx; pTy[i] = ty; pFlag[i] = 0; pSel[i] = 0; pOth[i] = 0; pBt[i] = -1; pNode[i] = 0; pKind[i] = K_GROUND;
      if (tx < 0 || ty < 0 || tx >= N || ty >= N) { pTi[i] = -1; if (!out.error) out.error = ERR.OUT_OF_BOUNDS; continue; }
      const ti = ty * N + tx;
      pTi[i] = ti;
      out.preview.tiles.push(ti);
      if (!inBuildBounds(world, tx, ty)) { bad(out, i, ERR.OUT_OF_BOUNDS); continue; }
      if (tStamp[ti] === gen) { bad(out, i, ERR.INVALID, 'The path crosses itself'); continue; }
      tStamp[ti] = gen; tIdx[ti] = i;
    }
    if (out.error) return out;
    for (let i = 0; i < n - 1; i++) pDir[i] = dir8Of(pTx[i + 1] - pTx[i], pTy[i + 1] - pTy[i]);
    pDir[n - 1] = pDir[n - 2];
    if (!isRoad) {
      for (let i = 1; i < n - 1; i++) if (dirTurn(pDir[i - 1], pDir[i]) > 1) bad(out, i, ERR.INVALID, 'Curve too tight for track');
    }
    for (let k = 0; k < cmd.path.length; k++) {
      const wx = cmd.path[k][0] | 0, wy = cmd.path[k][1] | 0;
      pFlag[tIdx[wy * N + wx]] |= F_WP;
    }
    pFlag[0] |= F_WP; pFlag[n - 1] |= F_WP;

    // Attributes and era.
    if (year < type.yearFrom) out.error = ERR.NOT_AVAILABLE;
    if (isRoad) {
      out.oneWay = type.oneWay || !!cmd.oneWay;
      out.lanes = out.oneWay && !type.oneWay ? type.lanes * 2 : type.lanes;
      out.busLane = !!cmd.busLane;
      out.tram = cmd.tram | 0;
      if (out.tram < 0 || out.tram > TRAM.ELECTRIC) out.error = ERR.BAD_ARGS;
      else if (out.busLane && type.lanes < 2) { out.error = ERR.INVALID; out.message = 'A bus lane needs at least two lanes per direction'; }
      else if (out.tram && !type.tramOk) { out.error = ERR.INVALID; out.message = 'Tram tracks cannot be laid on this road type'; }
      else if ((out.busLane && year < BUS_LANE_YEAR) || (out.tram >= TRAM.TRACK && year < TRAM_TRACK_YEAR)
        || (out.tram === TRAM.ELECTRIC && year < TRAM_WIRE_YEAR)) out.error = ERR.NOT_AVAILABLE;
    } else {
      out.elec = !!cmd.elec;
      if (out.elec && year < CATENARY_YEAR) out.error = ERR.NOT_AVAILABLE;
    }
    if (out.error) return out;

    // What is on each tile already.
    const waterArr = world.water, waterY = world.waterY;
    for (let i = 0; i < n; i++) {
      const ti = pTi[i], tx = pTx[i], ty = pTy[i];
      pTerr[i] = tileHeight(world, tx, ty);
      pSel[i] = G.ground(netId, ti);
      pOth[i] = G.ground(netId ^ 1, ti);
      let lb = -Infinity;
      if (waterArr[ti] !== WATER.NONE) { pFlag[i] |= F_WATER; lb = waterY[ti] + WATER_DECK; }
      else {
        for (let d = 0; d < 8; d++) {
          const nx = tx + DX8[d], ny = ty + DY8[d];
          if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
          const ni = ny * N + nx;
          if (waterArr[ni] !== WATER.NONE && waterY[ni] + SHORE_FREEBOARD > lb) lb = waterY[ni] + SHORE_FREEBOARD;
        }
      }
      pLb[i] = lb;
    }
    // Follow existing bridges and tunnels of this network that the path runs along.
    for (let pass = 0; pass < 2; pass++) {
      for (let s = 0; s < n - 1; s++) {
        const i = pass === 0 ? s : n - 1 - s, j = pass === 0 ? i + 1 : i - 1;
        if (!pSel[i] || pSel[j]) continue;
        const p = nodes[pSel[i]];
        for (let k = 0; k < p.edges.length; k++) {
          const e = edges[p.edges[k]], q = nodes[e.a === p.id ? e.b : e.a];
          if (q.tx === pTx[j] && q.ty === pTy[j]) { pSel[j] = q.id; break; }
        }
      }
    }

    // First grade line: straight between the waypoints.
    for (let i = 0; i < n; i++) {
      const f = pFlag[i];
      if (pSel[i] && ((f & F_WP) || nodes[pSel[i]].lvl !== LVL.GROUND)) { pFlag[i] |= F_HARD; pD[i] = nodes[pSel[i]].y; }
      else if (f & F_WP) {
        if (pOth[i] && !pSel[i]) { pFlag[i] |= F_SOFT; pD[i] = nodes[pOth[i]].y; }
        else if (!(f & F_WATER) || i === 0 || i === n - 1) { pFlag[i] |= F_SOFT; pD[i] = pTerr[i]; }
      }
    }
    interpolate(n);
    // Existing ground nodes along the way: join / cross them at grade, or pass well above or below.
    for (let i = 0; i < n; i++) {
      if (pFlag[i] & F_HARD) continue;
      const selGround = pSel[i] !== 0, y = selGround ? nodes[pSel[i]].y : pOth[i] ? nodes[pOth[i]].y : 0;
      if (!selGround && !pOth[i]) continue;
      const interior = i > 0 && i < n - 1;
      const clear = interior && (pD[i] - y >= CLEARANCE || y - pD[i] >= TUNNEL_MIN_COVER);
      if (selGround) {
        if (clear) { pSel[i] = 0; pFlag[i] = (pFlag[i] | F_FLY) & ~F_SOFT; }
        else { pFlag[i] = (pFlag[i] | F_HARD) & ~F_SOFT; pD[i] = y; }
      } else if (clear && !(pFlag[i] & F_WP)) {
        pFlag[i] |= F_FLY;
      } else if (crossingAllowed(netId, i, n)) {
        pFlag[i] = (pFlag[i] | F_HARD | F_CROSS) & ~F_SOFT; pD[i] = y;
      } else {
        pFlag[i] &= ~F_SOFT;
        bad(out, i, ERR.OCCUPIED, interior ? null : 'A crossing must run straight across');
      }
    }
    if (!(pFlag[0] & (F_HARD | F_SOFT))) { pFlag[0] |= F_SOFT; pD[0] = pTerr[0]; }
    if (!(pFlag[n - 1] & (F_HARD | F_SOFT))) { pFlag[n - 1] |= F_SOFT; pD[n - 1] = pTerr[n - 1]; }
    for (let end = 0; end < 2; end++) {
      const i = end ? n - 1 : 0;
      if (!(pFlag[i] & F_WATER) || pSel[i]) continue;
      if (G.nodeAt(netId, pTx[i], pTy[i], LVL.BRIDGE)) bad(out, i, ERR.OCCUPIED, 'Cannot branch off a bridge or tunnel');
      else bad(out, i, ERR.WATER);
    }
    interpolate(n);

    // Keep decks and beds above water, ramping up to them at the allowed slope.
    const r = type.maxRise;
    let env = -Infinity;
    for (let i = 0; i < n; i++) { env = Math.max(pLb[i], env - r); pFw[i] = env; }
    env = -Infinity;
    for (let i = n - 1; i >= 0; i--) {
      env = Math.max(pLb[i], env - r);
      const e2 = Math.max(env, pFw[i]);
      if (pD[i] < e2) pD[i] = e2;
    }
    // Feasible band around the fixed heights, then clamp the slope from both ends and average.
    let hi = Infinity, lo = -Infinity;
    for (let i = 0; i < n; i++) {
      if (pFlag[i] & F_HARD) hi = lo = pD[i]; else { hi += r; lo -= r; }
      pHi[i] = hi; pLo[i] = lo;
    }
    hi = Infinity; lo = -Infinity;
    for (let i = n - 1; i >= 0; i--) {
      if (pFlag[i] & F_HARD) hi = lo = pD[i]; else { hi += r; lo -= r; }
      if (hi < pHi[i]) pHi[i] = hi;
      if (lo > pLo[i]) pLo[i] = lo;
      if (pLo[i] > pHi[i] + 1e-6) bad(out, i, ERR.TOO_STEEP);
    }
    if (out.error) return out;
    let g = 0;
    for (let i = 0; i < n; i++) {
      let a = pLo[i], b = pHi[i];
      if (i > 0) { if (g - r > a) a = g - r; if (g + r < b) b = g + r; }
      g = pD[i] < a ? a : pD[i] > b ? b : pD[i];
      pFw[i] = g;
    }
    for (let i = n - 1; i >= 0; i--) {
      let a = pLo[i], b = pHi[i];
      if (i < n - 1) { if (g - r > a) a = g - r; if (g + r < b) b = g + r; }
      g = pD[i] < a ? a : pD[i] > b ? b : pD[i];
      pG[i] = pFlag[i] & F_HARD ? pD[i] : Math.round((g + pFw[i]) * 0.5 / HEIGHT_STEP) * HEIGHT_STEP;
    }

    // Classify every tile and check what it would stand on, pass over or pass under.
    const occArr = world.occ, tflags = world.tflags;
    for (let i = 0; i < n; i++) {
      const ti = pTi[i], gy = pG[i], f = pFlag[i];
      if (pSel[i]) { pKind[i] = nodes[pSel[i]].lvl === LVL.GROUND ? K_EXIST : K_EXIST_ELEV; pNode[i] = pSel[i]; continue; }
      let kind;
      if (pTerr[i] - gy > TUNNEL_MIN_COVER) kind = K_TUNNEL;
      else if ((f & F_WATER) || gy - pTerr[i] > BRIDGE_MIN_CLEARANCE) kind = K_BRIDGE;
      else kind = K_GROUND;
      pKind[i] = kind;
      const occ = occArr[ti];
      if (kind === K_GROUND) {
        if (f & F_FLY) { bad(out, i, ERR.OCCUPIED); continue; }
        if (!(f & F_CROSS) && occ !== OCC.NONE) { bad(out, i, ERR.OCCUPIED); continue; }
        if (tflags[ti] & TFLAG.NO_BUILD) { bad(out, i, ERR.OCCUPIED); continue; }
      } else if (kind === K_BRIDGE) {
        if ((f & F_WATER) && gy < waterY[ti] + SHORE_FREEBOARD) { bad(out, i, ERR.TOO_STEEP, 'The approach is too low to bridge the water'); continue; }
        if (tflags[ti] & TFLAG.NO_BUILD) { bad(out, i, ERR.OCCUPIED); continue; }
        if (occ === OCC.ROAD || occ === OCC.RAIL || occ === OCC.CROSSING) {
          const a = net.tileNode[ti], b = net.tileRail[ti];
          if ((a && gy - nodes[a].y < CLEARANCE) || (b && gy - nodes[b].y < CLEARANCE)) { bad(out, i, ERR.OCCUPIED); continue; }
        } else if (occ !== OCC.NONE) { bad(out, i, ERR.OCCUPIED); continue; }
      }
      const el = net.elevated[ti];
      if (el) {
        for (let k = 0; k < el.length; k++) {
          if (Math.abs(nodes[el[k]].y - gy) < CLEARANCE) { bad(out, i, ERR.OCCUPIED); break; }
        }
      }
    }

    // Bridge and tunnel runs.
    for (let s = 0; s < n; s++) {
      const kind = pKind[s];
      if (kind !== K_BRIDGE && kind !== K_TUNNEL) continue;
      let e = s;
      while (e + 1 < n && pKind[e + 1] === kind) e++;
      const span = e - s + 1;
      const before = s > 0 ? pKind[s - 1] : -1, after = e < n - 1 ? pKind[e + 1] : -1;
      if ((before !== K_GROUND && before !== K_EXIST) || (after !== K_GROUND && after !== K_EXIST)) {
        for (let i = s; i <= e; i++) bad(out, i, ERR.INVALID, 'A bridge or tunnel needs solid ground at both ends');
      } else if (kind === K_BRIDGE) {
        let height = 0;
        for (let i = s; i <= e; i++) {
          const floor = pFlag[i] & F_WATER ? Math.max(waterY[pTi[i]], pTerr[i]) : pTerr[i];
          if (pG[i] - floor > height) height = pG[i] - floor;
        }
        const res = { error: null };
        const bt = pickBridge(netId, span, height, cmd.bridge, year, res);
        if (bt < 0) for (let i = s; i <= e; i++) bad(out, i, res.error);
        else { for (let i = s; i <= e; i++) pBt[i] = bt; out.bridges += span; }
      } else if (year < TUNNEL.yearFrom) {
        for (let i = s; i <= e; i++) bad(out, i, ERR.NOT_AVAILABLE);
      } else if (span > (year < TUNNEL.earlyUntil ? TUNNEL.maxLenEarly : TUNNEL.maxLen)) {
        for (let i = s; i <= e; i++) bad(out, i, ERR.TOO_LONG);
      } else out.tunnels += span;
      s = e;
    }

    // Edges.
    let base = 0;
    spec.net = netId; spec.type = type.id; spec.busLane = out.busLane; spec.tram = out.tram; spec.elec = out.elec;
    for (let i = 0; i < n - 1; i++) {
      const a = pSel[i], b = pSel[i + 1], dir = pDir[i];
      if (a && b && G.edgeBetween(a, b)) continue;
      const ka = pKind[i], kb = pKind[i + 1];
      if (ka === K_EXIST_ELEV) { bad(out, i, ERR.OCCUPIED, 'Cannot branch off a bridge or tunnel'); continue; }
      if (kb === K_EXIST_ELEV) { bad(out, i + 1, ERR.OCCUPIED, 'Cannot branch off a bridge or tunnel'); continue; }
      if (a && !canAttach(nodes[a], dir)) { bad(out, i, ERR.OCCUPIED); continue; }
      if (b && !canAttach(nodes[b], (dir + 4) & 7)) { bad(out, i + 1, ERR.OCCUPIED); continue; }
      if (a && b && Math.abs(pG[i] - pG[i + 1]) > r + SLOPE_TOL) { bad(out, i, ERR.TOO_STEEP); bad(out, i + 1, ERR.TOO_STEEP); continue; }
      if (dir & 1) {
        const ym = (pG[i] + pG[i + 1]) * 0.5;
        const vx = Math.max(pTx[i], pTx[i + 1]), vy = Math.max(pTy[i], pTy[i + 1]);
        const key = (vy * S1 + vx) * 2 + (dir === 1 || dir === 5 ? 0 : 1);
        if (diagBlocked(pTx[i], pTy[i], DX8[dir], DY8[dir], ym) || diagKeys.indexOf(key ^ 1) >= 0) {
          bad(out, i, ERR.OCCUPIED); bad(out, i + 1, ERR.OCCUPIED); continue;
        }
        diagKeys.push(key);
      }
      spec.dir = dir;
      if (ka === K_BRIDGE || kb === K_BRIDGE) { spec.lvl = LVL.BRIDGE; spec.bridge = ka === K_BRIDGE ? pBt[i] : pBt[i + 1]; if (spec.bridge < 0) continue; }
      else if (ka === K_TUNNEL || kb === K_TUNNEL) { spec.lvl = LVL.TUNNEL; spec.bridge = -1; }
      else { spec.lvl = LVL.GROUND; spec.bridge = -1; }
      base += G.edgeBase(spec);
      newEdgeAt.push(i);
    }
    out.edges = newEdgeAt.length;
    if (out.error) return out;

    // Earthworks.
    const earth = planEarth(n);
    if (!earth.ok) { out.error = earth.error || ERR.INVALID; return out; }
    out.volume = earth.volume;
    out.cost = out.owner === OWNER.TOWN ? 0 : sim.money.price(base) + earth.cost;

    // Ghost segments: straight runs of one kind and slope are merged.
    const segs = out.preview.segs, width = isRoad ? type.width : 4;
    let lastKind = -1, lastDir = -1, lastSlope = 0;
    for (let i = 0; i < n - 1; i++) {
      const ka = pKind[i], kb = pKind[i + 1];
      const elevA = ka === K_EXIST_ELEV ? nodes[pSel[i]].lvl : ka === K_BRIDGE ? LVL.BRIDGE : ka === K_TUNNEL ? LVL.TUNNEL : 0;
      const elevB = kb === K_EXIST_ELEV ? nodes[pSel[i + 1]].lvl : kb === K_BRIDGE ? LVL.BRIDGE : kb === K_TUNNEL ? LVL.TUNNEL : 0;
      const kind = elevA === LVL.BRIDGE || elevB === LVL.BRIDGE ? 2 : elevA === LVL.TUNNEL || elevB === LVL.TUNNEL ? 3 : isRoad ? 0 : 1;
      const slope = pG[i + 1] - pG[i];
      const bx = (pTx[i + 1] + 0.5) * TILE, bz = (pTy[i + 1] + 0.5) * TILE;
      if (kind === lastKind && pDir[i] === lastDir && Math.abs(slope - lastSlope) < 1e-6) {
        const o = segs.length - 8;
        segs[o + 3] = bx; segs[o + 4] = pG[i + 1]; segs[o + 5] = bz;
      } else {
        segs.push((pTx[i] + 0.5) * TILE, pG[i], (pTy[i] + 0.5) * TILE, bx, pG[i + 1], bz, width, kind);
        lastKind = kind; lastDir = pDir[i]; lastSlope = slope;
      }
    }
    out.ok = true;
    return out;
  }

  /**
   * Terrain targets for the new ground tiles of the current plan: every corner becomes the mean bed
   * height of the network tiles around it; corners held by other structures stay; neighbours that
   * would end up more than TERRAFORM_MAX_STEP away are dragged along. Fills vis / vys.
   */
  function planEarth(n) {
    const world = state.world, hv = world.heightV, nodes = net.nodes;
    vgen++;
    vis.length = 0; vys.length = 0;
    for (let i = 0; i < n; i++) {
      if (pKind[i] !== K_GROUND) continue;
      for (let c = 0; c < 4; c++) {
        const vx = pTx[i] + (c & 1), vy = pTy[i] + (c >> 1), vi = vy * S1 + vx;
        if (vStamp[vi] === vgen) continue;
        vStamp[vi] = vgen;
        vVal[vi] = hv[vi];
        let sum = 0, cnt = 0, locked = false;
        for (let t = 0; t < 4 && !locked; t++) {
          const tx = vx - (t & 1), ty = vy - (t >> 1);
          if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
          const ti = ty * N + tx;
          if (tStamp[ti] === gen && pKind[tIdx[ti]] === K_GROUND) { sum += pG[tIdx[ti]]; cnt++; }
          else if (G.tileLocked(ti)) locked = true;
          else {
            const a = net.tileNode[ti] || net.tileRail[ti];
            if (a) { sum += nodes[a].y; cnt++; }
          }
        }
        if (locked || cnt === 0) continue;
        const y = Math.round(sum / cnt / HEIGHT_STEP) * HEIGHT_STEP;
        if (Math.abs(y - hv[vi]) < 1e-6) continue;
        vVal[vi] = y; vPos[vi] = vis.length;
        vis.push(vi); vys.push(y);
      }
    }
    // Drag free neighbours so no step exceeds the terraform limit (cut and fill slopes).
    queue.length = 0;
    for (let k = 0; k < vis.length; k++) queue.push(vis[k]);
    const limit = vis.length * 8 + 64;
    for (let q = 0; q < queue.length && queue.length < limit; q++) {
      const vi = queue[q], vx = vi % S1, vy = (vi / S1) | 0, h = vVal[vi];
      for (let d = 0; d < 4; d++) {
        const nx = vx + (d === 0 ? 1 : d === 2 ? -1 : 0), ny = vy + (d === 1 ? 1 : d === 3 ? -1 : 0);
        if (nx < 0 || ny < 0 || nx > N || ny > N) continue;
        const ni = ny * S1 + nx;
        if (vStamp[ni] === vgen) continue;
        const ringed = rStamp[ni] === vgen, cur = ringed ? vVal[ni] : hv[ni];
        let y = cur;
        if (cur - h > TERRAFORM_MAX_STEP) y = h + TERRAFORM_MAX_STEP;
        else if (h - cur > TERRAFORM_MAX_STEP) y = h - TERRAFORM_MAX_STEP;
        else continue;
        if (!ringed && isVertexLocked(world, nx, ny)) continue;
        if (ringed) vys[vPos[ni]] = y;
        else { rStamp[ni] = vgen; vPos[ni] = vis.length; vis.push(ni); vys.push(y); }
        vVal[ni] = y;
        queue.push(ni);
      }
    }
    if (vis.length === 0) return { ok: true, volume: 0, cost: 0 };
    return sim.api.world.setVertexHeights(vis, vys, { dryRun: true, force: true });
  }

  function applyBuild(netId, plan) {
    const n = plan.n, type = plan.type, nodes = net.nodes;
    const created = [];
    let x0 = N, y0 = N, x1 = 0, y1 = 0;
    for (let i = 0; i < n; i++) {
      const tx = pTx[i], ty = pTy[i], kind = pKind[i];
      if (tx < x0) x0 = tx; if (ty < y0) y0 = ty; if (tx > x1) x1 = tx; if (ty > y1) y1 = ty;
      if (kind === K_EXIST || kind === K_EXIST_ELEV) continue;
      const lvl = kind === K_BRIDGE ? LVL.BRIDGE : kind === K_TUNNEL ? LVL.TUNNEL : LVL.GROUND;
      const node = G.newNode(netId, tx, ty, pG[i], lvl, plan.owner);
      pNode[i] = node.id;
      if (lvl === LVL.GROUND) { G.claimGround(node); created.push(node.id); }
    }
    for (let k = 0; k < newEdgeAt.length; k++) {
      const i = newEdgeAt[k], ka = pKind[i], kb = pKind[i + 1];
      const lvl = ka === K_BRIDGE || kb === K_BRIDGE ? LVL.BRIDGE : ka === K_TUNNEL || kb === K_TUNNEL ? LVL.TUNNEL : LVL.GROUND;
      G.newEdge({
        net: netId, a: pNode[i], b: pNode[i + 1], type: type.id, lvl, bridge: ka === K_BRIDGE ? pBt[i] : pBt[i + 1],
        lanes: plan.lanes, oneWay: plan.oneWay, busLane: plan.busLane, tram: plan.tram, elec: plan.elec, owner: plan.owner,
      });
    }
    if (vis.length) {
      ctx.selfTerrain = true;
      sim.api.world.setVertexHeights(vis, vys, { force: true });
      ctx.selfTerrain = false;
      G.refreshHeights(x0 - 3, y0 - 3, x1 + 3, y1 + 3);
    }
    for (let i = 0; i < n; i++) G.touchNode(pNode[i]);
    for (let k = 0; k < created.length; k++) if (nodes[created[k]]) ctx.hookNewNode(nodes[created[k]]);
    for (let i = 0; i < n; i++) if (pKind[i] === K_EXIST) ctx.inherit(pNode[i]);
    ctx.changed(netId, x0, y0, x1, y1);
    return { startNode: pNode[0], endNode: pNode[n - 1] };
  }

  function buildCommand(netId, cmd) {
    const plan = planBuild(netId, cmd);
    if (!plan.ok) return fail(plan.error, plan.message, { preview: plan.preview });
    const info = { cost: plan.cost, preview: plan.preview, tiles: plan.edges, bridges: plan.bridges, tunnels: plan.tunnels, earthwork: plan.volume };
    if (cmd.dryRun) { info.startNode = pSel[0]; info.endNode = pSel[plan.n - 1]; return ok(info); }
    if (plan.owner !== OWNER.TOWN && !sim.money.canAfford(plan.cost)) return fail(ERR.NO_MONEY, null, info);
    const ends = applyBuild(netId, plan);
    if (plan.cost) sim.money.spend(LEDGER.CONSTRUCTION, plan.cost);
    info.startNode = ends.startNode; info.endNode = ends.endNode;
    return ok(info);
  }

  // ------------------------------------------------------------------ upgrade
  function tramStopAt(nodeId) {
    const st = net.stations[net.nodes[nodeId].station];
    return !!st && st.kind === 'tram_stop';
  }

  function upgradeCommand(netId, cmd) {
    const isRoad = netId === NET.ROAD, year = state.calendar.year, edges = net.edges, nodes = net.nodes;
    const flat = parsePath(cmd.path);
    if (!flat || flat.length < 4) return fail(ERR.BAD_ARGS);
    const n = flat.length >> 1;
    const table = isRoad ? ROAD_TYPES : RAIL_TYPES, typeArg = isRoad ? cmd.roadType : cmd.railType;
    const newType = typeArg === undefined ? null : findType(table, typeArg);
    if (typeArg !== undefined && !newType) return fail(ERR.BAD_ARGS);
    const preview = emptyPreview();
    const changes = [];
    let base = 0, error = null, message = null;
    const flag = (ti, code, msg) => { preview.bad.push(ti); if (!error) { error = code; message = msg || null; } };
    for (let i = 0; i < n - 1; i++) {
      const ax = flat[i * 2], ay = flat[i * 2 + 1], bx = flat[i * 2 + 2], by = flat[i * 2 + 3];
      if (ax < 0 || ay < 0 || ax >= N || ay >= N || bx < 0 || by < 0 || bx >= N || by >= N) continue;
      const tiA = ay * N + ax, tiB = by * N + bx;
      const e = edges[G.edgeBetweenTiles(netId, tiA, tiB)];
      if (!e || (isRoad && e.part === PART.STATION)) continue;
      const cur = table[e.type], type = newType || cur, f = e.dir & 1 ? SQRT2 : 1;
      const forward = nodes[e.a].tx === ax && nodes[e.a].ty === ay;
      const c = { e, type: type.id, oneWay: e.oneWay, flip: false, busLane: e.busLane, tram: e.tram, elec: e.elec, lanes: e.lanes };
      let cost = 0, differs = type !== cur;
      if (differs) {
        if (year < type.yearFrom) { flag(tiA, ERR.NOT_AVAILABLE); continue; }
        cost += Math.max(type.cost - cur.cost, type.cost * 0.2);
      }
      if (isRoad) {
        if (type.oneWay) c.oneWay = true;
        else if (cmd.oneWay !== undefined) c.oneWay = !!cmd.oneWay;
        else if (cur.oneWay && differs) c.oneWay = false;
        if (c.oneWay && !forward && (cmd.oneWay === true || !e.oneWay)) c.flip = true;
        c.lanes = c.oneWay && !type.oneWay ? type.lanes * 2 : type.lanes;
        if (cmd.busLane !== undefined) c.busLane = !!cmd.busLane;
        if (cmd.tram !== undefined) c.tram = cmd.tram | 0;
        if (c.tram < 0 || c.tram > TRAM.ELECTRIC) return fail(ERR.BAD_ARGS);
        if (c.busLane && type.lanes < 2) { flag(tiA, ERR.INVALID, 'A bus lane needs at least two lanes per direction'); continue; }
        if (c.tram && !type.tramOk) { flag(tiA, ERR.INVALID, 'Tram tracks cannot be laid on this road type'); continue; }
        if ((c.busLane && !e.busLane && year < BUS_LANE_YEAR) || (c.tram > e.tram && c.tram >= TRAM.TRACK && year < TRAM_TRACK_YEAR)
          || (c.tram > e.tram && c.tram === TRAM.ELECTRIC && year < TRAM_WIRE_YEAR)) { flag(tiA, ERR.NOT_AVAILABLE); continue; }
        if (c.tram < TRAM.TRACK && e.tram >= TRAM.TRACK && (tramStopAt(e.a) || tramStopAt(e.b))) {
          flag(tiA, ERR.IN_USE, 'Remove the tram stop first'); continue;
        }
        if (c.busLane && !e.busLane) cost += BUS_LANE_COST;
        if (c.tram >= TRAM.TRACK && e.tram < TRAM.TRACK) cost += TRAM_TRACK_COST;
        if (c.tram === TRAM.ELECTRIC && e.tram < TRAM.ELECTRIC) cost += TRAM_WIRE_COST;
        differs = differs || c.oneWay !== e.oneWay || c.flip || c.busLane !== e.busLane || c.tram !== e.tram;
        if (c.flip && edgeBusy(e.id)) { flag(tiA, ERR.IN_USE); continue; }
      } else {
        if (cmd.elec !== undefined) c.elec = !!cmd.elec;
        if (c.elec && !e.elec) {
          if (year < CATENARY_YEAR) { flag(tiA, ERR.NOT_AVAILABLE); continue; }
          cost += CATENARY_COST;
        }
        differs = differs || c.elec !== e.elec;
      }
      if (!differs) continue;
      base += cost * f;
      changes.push(c);
      preview.tiles.push(tiA, tiB);
      preview.segs.push((ax + 0.5) * TILE, nodes[e.a].y, (ay + 0.5) * TILE, (bx + 0.5) * TILE, nodes[e.b].y, (by + 0.5) * TILE,
        isRoad ? type.width : 4, e.lvl === LVL.BRIDGE ? 2 : e.lvl === LVL.TUNNEL ? 3 : isRoad ? 0 : 1);
    }
    if (error) return fail(error, message, { preview });
    if (changes.length === 0) return fail(ERR.NOTHING, null, { preview });
    const cost = sim.money.price(base);
    if (cmd.dryRun) return ok({ cost, preview, changed: changes.length });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });
    let x0 = N, y0 = N, x1 = 0, y1 = 0;
    for (let k = 0; k < changes.length; k++) {
      const c = changes[k], e = c.e;
      G.applyMaint(e, -1);
      e.type = c.type; e.oneWay = c.oneWay; e.lanes = c.lanes; e.busLane = c.busLane; e.tram = c.tram; e.elec = c.elec;
      e.year = year;
      if (c.flip) G.flipEdge(e);
      G.applyMaint(e, 1);
      for (let s = 0; s < 2; s++) {
        const nd = nodes[s ? e.b : e.a];
        if (nd.tx < x0) x0 = nd.tx; if (nd.ty < y0) y0 = nd.ty; if (nd.tx > x1) x1 = nd.tx; if (nd.ty > y1) y1 = nd.ty;
        markTileDirty(state, 'net', nd.tx, nd.ty);
      }
    }
    for (let k = 0; k < changes.length; k++) {
      const e = changes[k].e;
      G.touchNode(e.a); G.touchNode(e.b);
      ctx.inherit(e.a); ctx.inherit(e.b);
    }
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    ctx.changed(netId, x0, y0, x1, y1);
    return ok({ cost, preview, changed: changes.length });
  }

  // ------------------------------------------------------------------ removal
  /** Add an edge to `list`; a bridge or tunnel edge brings its whole span. */
  function collectSpan(eid, list) {
    const edges = net.edges, nodes = net.nodes, e = edges[eid];
    if (!e || list.indexOf(eid) >= 0) return;
    list.push(eid);
    if (e.lvl === LVL.GROUND) return;
    for (let side = 0; side < 2; side++) {
      let node = nodes[side ? e.b : e.a], from = eid;
      while (node.lvl !== LVL.GROUND) {
        let next = 0;
        for (let k = 0; k < node.edges.length; k++) if (node.edges[k] !== from) { next = node.edges[k]; break; }
        if (!next || list.indexOf(next) >= 0) break;
        list.push(next);
        const f = edges[next];
        node = nodes[f.a === node.id ? f.b : f.a];
        from = next;
      }
    }
  }

  /**
   * Validate and (unless dry) remove a set of edges, deleting nodes left without any.
   * @param {number[]} list edge ids @param {boolean} dry @param {Set<number>|null} seen dry runs: edges already costed
   * @returns {{ok:boolean,error?:string,message?:string,cost:number,removed:number}}
   */
  function removeEdges(list, dry, seen) {
    const edges = net.edges, nodes = net.nodes;
    let cost = 0;
    for (let k = 0; k < list.length; k++) {
      const e = edges[list[k]];
      if (e.part === PART.STATION) return { ok: false, error: ERR.INVALID, message: 'Part of a station: remove the station instead', cost: 0, removed: 0 };
      if (edgeBusy(e.id)) return { ok: false, error: ERR.IN_USE, cost: 0, removed: 0 };
      for (let s = 0; s < 2; s++) {
        const nd = nodes[s ? e.b : e.a];
        if (!nd.station || nd.depot) continue;
        const st = net.stations[nd.station];
        if (!st || (st.kind !== 'bus_stop' && st.kind !== 'tram_stop')) continue;
        let left = 0;
        for (let j = 0; j < nd.edges.length; j++) if (list.indexOf(nd.edges[j]) < 0) left++;
        if (left === 0) return { ok: false, error: ERR.IN_USE, message: 'Remove the stop first', cost: 0, removed: 0 };
      }
      if (!seen || !seen.has(e.id)) cost += G.removeCost(e);
    }
    if (dry) {
      if (seen) for (let k = 0; k < list.length; k++) seen.add(list[k]);
      return { ok: true, cost, removed: list.length };
    }
    if (!sim.money.canAfford(cost)) return { ok: false, error: ERR.NO_MONEY, cost, removed: 0 };
    let x0 = N, y0 = N, x1 = 0, y1 = 0, nets = 0;
    const touched = [];
    for (let k = 0; k < list.length; k++) {
      const e = edges[list[k]];
      nets |= 1 << e.net;
      for (let s = 0; s < 2; s++) {
        const id = s ? e.b : e.a, nd = nodes[id];
        if (touched.indexOf(id) < 0) touched.push(id);
        if (nd.tx < x0) x0 = nd.tx; if (nd.ty < y0) y0 = nd.ty; if (nd.tx > x1) x1 = nd.tx; if (nd.ty > y1) y1 = nd.ty;
      }
      G.delEdge(e.id);
    }
    for (let k = 0; k < touched.length; k++) if (!G.gcNode(touched[k])) G.touchNode(touched[k]);
    if (cost) sim.money.spend(LEDGER.CONSTRUCTION, cost);
    if (nets & 1) ctx.changed(NET.ROAD, x0, y0, x1, y1);
    if (nets & 2) ctx.changed(NET.RAIL, x0, y0, x1, y1);
    return { ok: true, cost, removed: list.length };
  }

  function removeCommand(cmd) {
    const netId = cmd.net === NET.RAIL ? NET.RAIL : cmd.net === NET.ROAD ? NET.ROAD : -1;
    const flat = parsePath(cmd.path);
    if (netId < 0 || !flat) return fail(ERR.BAD_ARGS);
    const n = flat.length >> 1, list = [], preview = emptyPreview();
    const inMap = (x, y) => x >= 0 && y >= 0 && x < N && y < N;
    if (n === 1) {
      if (!inMap(flat[0], flat[1])) return fail(ERR.OUT_OF_BOUNDS);
      const node = net.nodes[G.ground(netId, flat[1] * N + flat[0])];
      if (node) for (let k = 0; k < node.edges.length; k++) collectSpan(node.edges[k], list);
    }
    for (let i = 0; i < n - 1; i++) {
      const ax = flat[i * 2], ay = flat[i * 2 + 1], bx = flat[i * 2 + 2], by = flat[i * 2 + 3];
      if (!inMap(ax, ay) || !inMap(bx, by)) continue;
      const eid = G.edgeBetweenTiles(netId, ay * N + ax, by * N + bx);
      if (eid) collectSpan(eid, list);
    }
    if (list.length === 0) return fail(ERR.NOTHING);
    for (let k = 0; k < list.length; k++) {
      const e = net.edges[list[k]], a = net.nodes[e.a], b = net.nodes[e.b];
      preview.tiles.push(a.ty * N + a.tx, b.ty * N + b.tx);
    }
    const r = removeEdges(list, !!cmd.dryRun, null);
    if (!r.ok) return fail(r.error, r.message, { cost: r.cost, preview });
    return ok({ cost: r.cost, removed: r.removed, preview });
  }

  // ------------------------------------------------------------------ bulldozers
  const drySeen = new WeakMap();   // bulldoze command -> edges already costed in its dry run
  function seenFor(cmd, dry) {
    if (!dry || !cmd) return null;
    let s = drySeen.get(cmd);
    if (!s) drySeen.set(cmd, s = new Set());
    return s;
  }

  function bulldozeGround(tx, ty, dry, cmd, wantRoad, wantRail) {
    const ti = ty * N + tx, list = [];
    const ids = [wantRoad ? net.tileNode[ti] : 0, wantRail ? net.tileRail[ti] : 0];
    const ex = net.extra[ti];
    if (ex) for (let i = 0; i < ex.length; i++) { const m = net.nodes[ex[i]]; if (m && (m.net === NET.ROAD ? wantRoad : wantRail)) ids.push(m.id); }
    for (let s = 0; s < ids.length; s++) {
      const node = net.nodes[ids[s]];
      if (!node) continue;
      if (node.station) { const r = ctx.removeStation(node.station, dry); r.key = 'station:' + node.station; return r; }
      for (let k = 0; k < node.edges.length; k++) collectSpan(node.edges[k], list);
    }
    if (list.length === 0) return { ok: false, error: ERR.NOTHING, cost: 0 };
    return removeEdges(list, dry, seenFor(cmd, dry));
  }

  function bulldozeElevated(tx, ty, dry, cmd) {
    const el = net.elevated[ty * N + tx], list = [];
    if (el) {
      for (let i = 0; i < el.length; i++) {
        const node = net.nodes[el[i]];
        if (node.lvl !== LVL.BRIDGE) continue;
        for (let k = 0; k < node.edges.length; k++) collectSpan(node.edges[k], list);
      }
    }
    if (list.length === 0) return { ok: false, error: ERR.NOTHING, cost: 0 };
    return removeEdges(list, dry, seenFor(cmd, dry));
  }

  return { pickBridge, planBuild, buildCommand, upgradeCommand, removeCommand, removeEdges, collectSpan, bulldozeGround, bulldozeElevated, canAttach, findType };
}

export { findType, parsePath };
