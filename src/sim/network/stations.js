// Stations of every mode and depots: 'station.build / extend / rename / remove', 'depot.build /
// remove', their bulldozers, and the automatic joins between them and the open network.
//
// Layouts are described in the local frame of util.js: u runs along the facing direction `rot`,
// v to its right. Every structure levels its footprint to one height.

import {
  TILE, NET, LVL, OCC, TFLAG, OWNER, MODE, LEDGER, ERR, WATER, HEIGHT_STEP, TERRAFORM_MAX_STEP, NAV_MIN_DEPTH,
  STATION_TYPES, STATION_CARGO, AIRPORT_SIZES, AIRPORT_CARGO_TERMINAL_COST, DEPOT_TYPES, REFUND_FACTOR,
  ROAD_TYPE, RAIL_TYPE, TRAM,
  heightAt, ok, fail, allocId, tableAdd, tableRemove, setOcc, clearOcc, inBuildBounds, isVertexLocked, markTileDirty,
  DX4, DY4, dirTurn, dirHeading, chebyshev,
} from '../core/index.js';
import { PART, CLEARANCE, frame, dims, emptyPreview, clampInt } from './util.js';

const KIND_WORD = Object.freeze({
  bus_stop: 'Bus Stop', tram_stop: 'Tram Stop', truck_station: 'Freight Yard', train_station: 'Station',
  harbour: 'Harbour', airport: 'Airport',
});
const DEPOT_WORD = Object.freeze(['Road Depot', 'Tram Depot', 'Engine Shed', 'Shipyard', 'Hangar']);
const NO_TOWN_WORD = 'Wayside';
const TOWN_RANGE = 20;            // tiles: a station belongs to the nearest town within this distance
const INDUSTRY_RANGE = 12;
const HARBOUR_DEPTH = 2, HARBOUR_QUAY = 3;
const DOCK_ROWS = Object.freeze([1, 0, 2]);   // quay row of dock 0, 1, 2
const BERTH_LEN = 90, BAY_LEN = 14;
const GATE_SPACING = 5;           // tiles between aircraft stands
const GATE_LEN = Object.freeze([30, 48, 76]);
const HANGAR_RANGE = 3;
const QUAY_FREEBOARD = 1;         // quay height above the water (m)
const LINK_RISE = Object.freeze([2.3, 0.8]);   // max height step of an automatic join, per NET
const TRAIN_TILE_MAINT = 60, TRUCK_BAY_MAINT = 150, DOCK_MAINT = 800;
const MAX_NAME = 40;

export function createStations(ctx, B) {
  const { sim, state, net, G } = ctx;
  const world = state.world, N = G.N, S1 = N + 1;

  // ------------------------------------------------------------------ parameters and footprints
  function cargoOf(v, allowed, def) { return allowed.indexOf(v) >= 0 ? v : def; }

  /** Normalised build parameters of a station kind, or null for an unknown kind. */
  function stationSpec(kind, o) {
    const def = STATION_TYPES[kind];
    if (!def) return null;
    o = o || {};
    const s = {
      kind, def, mode: def.mode, platforms: 0, length: 0, bays: 0, docks: 0, air: null, size: 1, terminus: false,
      cargo: STATION_CARGO.PAX, radius: def.radius, capacity: def.capacity, base: def.cost, maint: def.maint, yearFrom: def.yearFrom,
    };
    if (kind === 'truck_station') {
      s.bays = clampInt(o.bays, def.bays[0], def.bays[1], def.bays[0]);
      s.size = s.bays; s.cargo = STATION_CARGO.CARGO;
      s.capacity = Math.round(def.capacity * s.bays / def.bays[0]);
      s.base = def.cost + def.costPerBay * s.bays;
      s.maint = def.maint + TRUCK_BAY_MAINT * s.bays;
    } else if (kind === 'train_station') {
      s.platforms = clampInt(o.platforms, def.platforms[0], def.platforms[1], def.platforms[0]);
      const step = def.lengths[0], last = def.lengths[def.lengths.length - 1];
      s.length = Math.round(clampInt(o.length, step, last, step) / step) * step;
      s.terminus = !!o.terminus;
      s.size = s.platforms;
      s.cargo = cargoOf(o.cargo, [STATION_CARGO.PAX, STATION_CARGO.CARGO, STATION_CARGO.BOTH], STATION_CARGO.PAX);
      s.capacity = Math.round(def.capacity * s.platforms * s.length / step);
      s.base = def.cost + def.costPerTile * s.platforms * s.length;
      s.maint = def.maint + TRAIN_TILE_MAINT * s.platforms * s.length;
    } else if (kind === 'harbour') {
      s.docks = clampInt(o.docks, def.docks[0], def.docks[1], def.docks[0]);
      s.size = s.docks;
      s.cargo = cargoOf(o.cargo, [STATION_CARGO.PAX, STATION_CARGO.CARGO, STATION_CARGO.BOTH], STATION_CARGO.PAX);
      s.capacity = def.capacity * s.docks;
      s.base = def.cost + def.costPerDock * s.docks;
      s.maint = def.maint + DOCK_MAINT * s.docks;
    } else if (kind === 'airport') {
      const a = AIRPORT_SIZES[clampInt(o.size, 0, AIRPORT_SIZES.length - 1, 0)];
      s.air = a; s.size = a.size;
      s.cargo = o.cargo === STATION_CARGO.BOTH || o.cargo === STATION_CARGO.CARGO ? STATION_CARGO.BOTH : STATION_CARGO.PAX;
      const f = s.cargo === STATION_CARGO.BOTH ? 1 + AIRPORT_CARGO_TERMINAL_COST : 1;
      s.radius = a.radius; s.capacity = a.capacity; s.base = Math.round(a.cost * f); s.maint = Math.round(a.maint * f);
      s.yearFrom = a.yearFrom;
    }
    return s;
  }

  function stationDims(s, rot) {
    if (s.kind === 'truck_station') return dims(s.bays, 2, rot);
    if (s.kind === 'train_station') return dims(s.length, s.platforms + 1, rot);
    if (s.kind === 'harbour') return dims(HARBOUR_DEPTH, HARBOUR_QUAY, rot);
    if (s.kind === 'airport') return dims(s.air.w, s.air.h, rot);
    return { w: 1, h: 1 };
  }

  function depotDef(key) {
    if (Number.isInteger(key)) return DEPOT_TYPES[key] || null;
    for (let i = 0; i < DEPOT_TYPES.length; i++) if (DEPOT_TYPES[i].key === key) return DEPOT_TYPES[i];
    return null;
  }
  function depotDims(def, rot) {
    return def.mode === MODE.RAIL ? dims(2, 1, rot) : def.mode === MODE.WATER || def.mode === MODE.AIR ? dims(2, 2, rot) : { w: 1, h: 1 };
  }

  function footprint(kind, opts, rot) {
    rot = (rot | 0) & 3;
    const s = stationSpec(kind, opts);
    if (s) return stationDims(s, rot);
    const d = depotDef(kind);
    return d ? depotDims(d, rot) : { w: 1, h: 1 };
  }

  const tileX = (F, u, v) => F.ox + u * F.fx + v * F.sx;
  const tileY = (F, u, v) => F.oy + u * F.fy + v * F.sy;
  const pointX = (F, U, V) => F.cx + (U * F.fx + V * F.sx) * TILE;
  const pointZ = (F, U, V) => F.cz + (U * F.fy + V * F.sy) * TILE;
  function tileOf(F, u, v) {
    const x = tileX(F, u, v), y = tileY(F, u, v);
    return x < 0 || y < 0 || x >= N || y >= N ? -1 : y * N + x;
  }
  function rectTiles(tx, ty, w, h) {
    const out = [];
    for (let y = ty; y < ty + h; y++) for (let x = tx; x < tx + w; x++) out.push(y * N + x);
    return out;
  }
  function pushBox(preview, F, U, V, y, su, sy, sv, rot) {
    preview.boxes.push(pointX(F, U, V), y, pointZ(F, U, V), su, sy, sv, dirHeading(rot * 2));
  }
  function pushSeg(preview, F, U0, V0, U1, V1, y, width, kind) {
    preview.segs.push(pointX(F, U0, V0), y, pointZ(F, U0, V0), pointX(F, U1, V1), y, pointZ(F, U1, V1), width, kind);
  }

  // ------------------------------------------------------------------ site checks and levelling
  /**
   * Can a structure claim the rectangle? Lists its tiles in the preview, the offending ones in
   * preview.bad. `own(ti)` marks tiles the structure already holds (extensions).
   * @returns {string|null} first ERR code
   */
  function checkTiles(tx, ty, w, h, preview, own) {
    let error = null;
    for (let y = ty; y < ty + h; y++) {
      for (let x = tx; x < tx + w; x++) {
        if (x < 0 || y < 0 || x >= N || y >= N) { error = error || ERR.OUT_OF_BOUNDS; continue; }
        const ti = y * N + x;
        preview.tiles.push(ti);
        let code = null;
        if (!inBuildBounds(world, x, y)) code = ERR.OUT_OF_BOUNDS;
        else if (own && own(ti)) code = null;
        else if (world.water[ti] !== WATER.NONE) code = ERR.WATER;
        else if (world.occ[ti] !== OCC.NONE || (world.tflags[ti] & (TFLAG.NO_BUILD | TFLAG.BRIDGE_ABOVE))) code = ERR.OCCUPIED;
        if (code) { preview.bad.push(ti); error = error || code; }
      }
    }
    return error;
  }

  /** Tunnels under the site need solid ground left above them. */
  function tunnelClash(tx, ty, w, h, y, preview) {
    let clash = false;
    for (let yy = ty; yy < ty + h; yy++) {
      for (let x = tx; x < tx + w; x++) {
        const el = net.elevated[yy * N + x];
        if (!el) continue;
        for (let k = 0; k < el.length; k++) {
          if (y - net.nodes[el[k]].y < CLEARANCE) { preview.bad.push(yy * N + x); clash = true; break; }
        }
      }
    }
    return clash;
  }

  /** Ground that another levelled structure holds: its corners must keep their height. */
  function isHard(ti, own) {
    const occ = world.occ[ti];
    if (occ === OCC.STATION || occ === OCC.DEPOT) return !(own && own(ti));
    if (occ === OCC.RAIL) {
      const r = net.tileRail[ti];
      return r !== 0 && net.nodes[r].station !== 0 && !(own && own(ti));
    }
    return false;
  }
  function vertexHard(vx, vy, tx, ty, w, h, own) {
    for (let k = 0; k < 4; k++) {
      const x = vx - (k & 1), y = vy - (k >> 1);
      if (x < 0 || y < 0 || x >= N || y >= N) continue;
      if (x >= tx && x < tx + w && y >= ty && y < ty + h) continue;
      if (isHard(y * N + x, own)) return true;
    }
    return false;
  }
  function vertexWet(vx, vy) {
    for (let k = 0; k < 4; k++) {
      const x = vx - (k & 1), y = vy - (k >> 1);
      if (x >= 0 && y >= 0 && x < N && y < N && world.water[y * N + x] !== WATER.NONE) return true;
    }
    return false;
  }
  /** Highest water surface on or beside the rectangle, or -Infinity on dry sites. */
  function waterBeside(tx, ty, w, h) {
    let top = -Infinity;
    for (let y = Math.max(0, ty - 1); y <= Math.min(N - 1, ty + h); y++) {
      for (let x = Math.max(0, tx - 1); x <= Math.min(N - 1, tx + w); x++) {
        const ti = y * N + x;
        if (world.water[ti] !== WATER.NONE && world.waterY[ti] > top) top = world.waterY[ti];
      }
    }
    return top;
  }

  /** Result of the last planFlat; consumed before the next call. newH: vertex index -> planned height. */
  const flat = { ok: false, error: null, message: null, y: 0, vis: [], ys: [], volume: 0, cost: 0, newH: new Map() };
  const queue = [];
  function flatFail(error, message) { flat.ok = false; flat.error = error; flat.message = message || null; return flat; }
  const snap = (v) => Math.round(v / HEIGHT_STEP) * HEIGHT_STEP;

  /**
   * Plan levelling a tile rectangle: every corner goes to one height, corners shared with another
   * levelled structure dictate that height, free neighbours are dragged along so that no step
   * exceeds TERRAFORM_MAX_STEP (the sea bed is left alone).
   * @param {{y?:number, fixed?:boolean, minY?:number, own?:(ti:number)=>boolean}} o  y = preferred height
   *        (required one when `fixed`), minY = lowest acceptable height
   */
  function planFlat(tx, ty, w, h, o) {
    const hv = world.heightV, newH = flat.newH;
    newH.clear(); flat.vis.length = 0; flat.ys.length = 0; flat.volume = 0; flat.cost = 0;
    flat.error = null; flat.message = null;
    let sum = 0, cnt = 0, lockY = NaN;
    for (let vy = ty; vy <= ty + h; vy++) {
      for (let vx = tx; vx <= tx + w; vx++) {
        const cur = hv[vy * S1 + vx];
        sum += cur; cnt++;
        if (!vertexHard(vx, vy, tx, ty, w, h, o.own)) continue;
        if (Number.isNaN(lockY)) lockY = cur;
        else if (Math.abs(cur - lockY) > 1e-3) return flatFail(ERR.TOO_STEEP, 'Neighbouring structures stand at different heights');
      }
    }
    let y = o.y !== undefined ? o.y : snap(sum / cnt);
    if (!o.fixed && o.minY !== undefined && y < o.minY) y = Math.ceil(o.minY / HEIGHT_STEP) * HEIGHT_STEP;
    if (!Number.isNaN(lockY)) {
      if (o.fixed && Math.abs(lockY - y) > 1e-3) return flatFail(ERR.TOO_STEEP, 'Neighbouring structures stand at different heights');
      y = lockY;
    }
    if (o.minY !== undefined && y < o.minY - 1e-3) return flatFail(ERR.TOO_STEEP, 'Too close to the water level');
    flat.y = y;

    queue.length = 0;
    for (let vy = ty; vy <= ty + h; vy++) {
      for (let vx = tx; vx <= tx + w; vx++) {
        const vi = vy * S1 + vx;
        newH.set(vi, y);
        if (Math.abs(hv[vi] - y) > 1e-6) queue.push(vi);
      }
    }
    const limit = queue.length * 16 + 4096;
    for (let q = 0; q < queue.length && queue.length < limit; q++) {
      const vi = queue[q], vx = vi % S1, vy = (vi / S1) | 0, hh = newH.get(vi);
      for (let d = 0; d < 4; d++) {
        const nx = vx + DX4[d], ny = vy + DY4[d];
        if (nx < 0 || ny < 0 || nx > N || ny > N) continue;
        if (nx >= tx && nx <= tx + w && ny >= ty && ny <= ty + h) continue;
        const ni = ny * S1 + nx, had = newH.has(ni), cur = had ? newH.get(ni) : hv[ni];
        let t;
        if (cur - hh > TERRAFORM_MAX_STEP) t = hh + TERRAFORM_MAX_STEP;
        else if (hh - cur > TERRAFORM_MAX_STEP) t = hh - TERRAFORM_MAX_STEP;
        else continue;
        if (!had && (isVertexLocked(world, nx, ny) || vertexWet(nx, ny))) continue;
        newH.set(ni, t);
        queue.push(ni);
      }
    }
    for (const [vi, v] of newH) {
      if (Math.abs(hv[vi] - v) > 1e-6) { flat.vis.push(vi); flat.ys.push(v); }
    }
    if (flat.vis.length) {
      const r = sim.api.world.setVertexHeights(flat.vis, flat.ys, { dryRun: true, force: true });
      if (!r.ok) return flatFail(r.error || ERR.INVALID);
      flat.volume = r.volume; flat.cost = r.cost;
    }
    flat.ok = true;
    return flat;
  }

  /** Carry out the last planFlat and put neighbouring roads and track back on the ground. */
  function applyFlat() {
    const vis = flat.vis;
    if (!vis.length) return;
    let x0 = N, y0 = N, x1 = 0, y1 = 0;
    for (let k = 0; k < vis.length; k++) {
      const vx = vis[k] % S1, vy = (vis[k] / S1) | 0;
      if (vx < x0) x0 = vx; if (vy < y0) y0 = vy; if (vx > x1) x1 = vx; if (vy > y1) y1 = vy;
    }
    ctx.selfTerrain = true;
    sim.api.world.setVertexHeights(vis, flat.ys, { force: true });
    ctx.selfTerrain = false;
    const moved = G.refreshHeights(x0 - 1, y0 - 1, x1, y1);
    if (moved & 1) ctx.changed(NET.ROAD, x0 - 1, y0 - 1, x1, y1);
    if (moved & 2) ctx.changed(NET.RAIL, x0 - 1, y0 - 1, x1, y1);
  }

  /** Depth the water of a tile will have once the last planFlat is carried out. */
  function plannedDepth(ti) {
    const tx = ti % N, ty = (ti / N) | 0, hv = world.heightV, newH = flat.newH;
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      const vi = (ty + (k >> 1)) * S1 + tx + (k & 1), v = newH.get(vi);
      sum += v === undefined ? hv[vi] : v;
    }
    return world.waterY[ti] - sum * 0.25;
  }

  /**
   * Navigable tile in front of a structure: within two tiles of its front (u = depth, depth + 1),
   * as close to row `v` as possible, not in `used`, still deep enough after the earthworks.
   */
  function findBerth(F, depth, v, rows, used) {
    for (let d = 0; d < 2; d++) {
      for (let k = 0; k < rows * 2; k++) {
        const vv = v + ((k & 1) ? -((k + 1) >> 1) : (k >> 1));
        if (vv < 0 || vv >= rows) continue;
        const ti = tileOf(F, depth + d, vv);
        if (ti < 0 || world.nav[ti] !== 1 || used.indexOf(ti) >= 0) continue;
        if (plannedDepth(ti) < NAV_MIN_DEPTH) continue;
        return ti;
      }
    }
    return -1;
  }

  // ------------------------------------------------------------------ names
  function nearestTown(tx, ty) {
    const towns = state.towns;
    let best = 0, bd = TOWN_RANGE + 1;
    for (let i = 1; i < towns.length; i++) {
      const t = towns[i];
      if (!t) continue;
      const d = chebyshev(tx, ty, t.tx, t.ty);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }
  function placeName(tx, ty, town) {
    if (town && state.towns[town]) return state.towns[town].name;
    const inds = state.industries;
    let best = null, bd = INDUSTRY_RANGE + 1;
    for (let i = 1; i < inds.length; i++) {
      const d0 = inds[i];
      if (!d0) continue;
      const d = chebyshev(tx, ty, d0.tx + (d0.w >> 1), d0.ty + (d0.h >> 1));
      if (d < bd) { bd = d; best = d0; }
    }
    return best ? best.name : NO_TOWN_WORD;
  }
  function uniqueName(base, table) {
    for (let k = 1; ; k++) {
      const name = k === 1 ? base : base + ' ' + k;
      let taken = false;
      for (let i = 1; i < table.length && !taken; i++) taken = !!table[i] && table[i].name === name;
      if (!taken) return name;
    }
  }
  function cleanName(v) {
    if (typeof v !== 'string') return '';
    return v.trim().slice(0, MAX_NAME);
  }

  // ------------------------------------------------------------------ joins with the open network
  /** May a train that leaves towards `dirOut` continue from node f? */
  function railAligned(f, dirOut) {
    if (f.edges.length === 0 || f.station) return true;
    for (let i = 0; i < f.edges.length; i++) {
      if (dirTurn(G.dirFrom(net.edges[f.edges[i]], f.id), dirOut) <= 1) return true;
    }
    return false;
  }

  /** Ground node of `netId` on the tile that a structure node at height y can be joined to, or 0. */
  function joinTarget(netId, tx, ty, dir8, y) {
    const id = G.nodeAt(netId, tx, ty, LVL.GROUND), f = net.nodes[id];
    if (!f) return 0;
    if (y !== undefined && Math.abs(f.y - y) > LINK_RISE[netId]) return 0;
    if (!B.canAttach(f, (dir8 + 4) & 7)) return 0;
    if (netId === NET.RAIL && !railAligned(f, dir8)) return 0;
    return id;
  }

  function typeAt(f, netId) {
    for (let i = 0; i < f.edges.length; i++) { const e = net.edges[f.edges[i]]; if (!e.part) return e.type; }
    return f.edges.length ? net.edges[f.edges[0]].type : netId === NET.ROAD ? ROAD_TYPE.STREET_S : RAIL_TYPE.STANDARD;
  }

  function link(aId, fId, netId) {
    const f = net.nodes[fId];
    G.newEdge({ net: netId, a: aId, b: fId, type: typeAt(f, netId), part: PART.LINK });
    G.touchNode(aId); G.touchNode(fId);
    inherit(fId);
  }

  function hasLink(n) {
    for (let i = 0; i < n.edges.length; i++) if (net.edges[n.edges[i]].part === PART.LINK) return true;
    return false;
  }

  /**
   * Catenary and tram track carry on from the open network into what hangs on it: platform track
   * and the joins of depots and stations take the wire of the track that reaches them.
   */
  const stack = [];
  function inherit(id) {
    const n = net.nodes[id], edges = net.edges;
    if (!n) return;
    if (n.net === NET.RAIL) {
      let elec = false;
      for (let i = 0; i < n.edges.length && !elec; i++) elec = edges[n.edges[i]].elec;
      if (!elec) return;
      stack.length = 0; stack.push(id);
      while (stack.length) {
        const m = net.nodes[stack.pop()];
        for (let i = 0; i < m.edges.length; i++) {
          const e = edges[m.edges[i]];
          if (!e.part || e.elec) continue;
          e.elec = true;
          markEdge(e);
          stack.push(e.a === m.id ? e.b : e.a);
        }
      }
    } else {
      let tram = 0;
      for (let i = 0; i < n.edges.length; i++) { const e = edges[n.edges[i]]; if (!e.part && e.tram > tram) tram = e.tram; }
      if (!tram) return;
      for (let i = 0; i < n.edges.length; i++) {
        const e = edges[n.edges[i]];
        if (e.part !== PART.LINK || e.tram >= tram) continue;
        const o = net.nodes[e.a === id ? e.b : e.a];
        const d = net.depots[o.depot];
        if (!d || d.mode !== MODE.TRAM) continue;
        e.tram = tram;
        markEdge(e);
      }
    }
  }
  function markEdge(e) {
    const a = net.nodes[e.a], b = net.nodes[e.b];
    markTileDirty(state, 'net', a.tx, a.ty);
    markTileDirty(state, 'net', b.tx, b.ty);
  }

  /** A new ground node may be what a depot or truck station in front of it was waiting for. */
  function hookNewNode(n) {
    if (n.lvl !== LVL.GROUND || n.station || n.depot) return;
    for (let rot = 0; rot < 4; rot++) {
      const bx = n.tx - DX4[rot], by = n.ty - DY4[rot];
      if (bx < 0 || by < 0 || bx >= N || by >= N) continue;
      const ti = by * N + bx, occ = world.occ[ti];
      let from = 0;
      if (occ === OCC.DEPOT) {
        const d = net.depots[world.occId[ti]];
        if (d && !d.free && d.rot === rot && d.node && net.nodes[d.node].edges.length === 0) from = d.node;
      } else if (occ === OCC.STATION && n.net === NET.ROAD) {
        const st = net.stations[world.occId[ti]];
        if (st && st.kind === 'truck_station' && st.rot === rot && st.access && !hasLink(net.nodes[st.access])) from = st.access;
      } else if (occ === OCC.RAIL && n.net === NET.RAIL) {
        const p = net.nodes[net.tileRail[ti]], st = p && net.stations[p.station];
        if (st && st.kind === 'train_station' && (st.rot & 1) === (rot & 1) && platformEndOpen(st, p, rot * 2)) from = p.id;
      }
      const a = net.nodes[from];
      if (!a || a.net !== n.net || a.tx !== bx || a.ty !== by) continue;
      if (joinTarget(n.net, n.tx, n.ty, rot * 2, a.y) === n.id) link(from, n.id, n.net);
    }
  }

  /** Is this platform end open for track leaving in direction dirOut? (through ends; not buffer stops) */
  function platformEndOpen(st, n, dirOut) {
    const t = st.terminals[n.term];
    if (!t || t.nodes.length < 2) return false;
    const last = t.nodes[t.nodes.length - 1];
    const axis = st.rot & 1 ? 2 : 0;
    let out;
    if (n.id === t.nodes[0]) out = (axis + 4) & 7;
    else if (n.id === last) out = axis;
    else return false;
    if (st.terminus && out === st.rot * 2) return false;
    return dirTurn(dirOut, out) <= 1;
  }

  // ------------------------------------------------------------------ any-angle sites
  // A site given with a world point and an angle (radians) is not tied to the tile grid: its frame
  // is a rotated rectangle, its tiles are whatever the rectangle covers, its nodes carry real positions.
  const isAngled = (cmd) => Number.isFinite(cmd.angle) && Number.isFinite(cmd.x) && Number.isFinite(cmd.z);
  /** Frame of a U x V tile rectangle centred on (x, z), U along `angle`. */
  function aframe(x, z, U, V, angle) {
    const fx = Math.cos(angle), fy = Math.sin(angle), sx = -fy, sy = fx;
    return { fx, fy, sx, sy, ox: 0, oy: 0, cx: x - (fx * U + sx * V) * TILE * 0.5, cz: z - (fy * U + sy * V) * TILE * 0.5, U, V, angle };
  }
  /** Tiles a frame covers, with their bounding box. Out-of-map samples give -1 once. */
  function frameTiles(F) {
    const seen = new Set(), tiles = [];
    let x0 = N, y0 = N, x1 = -1, y1 = -1, out = false;
    for (let v = 0.25; v < F.V; v += 0.5) {
      for (let u = 0.25; u < F.U; u += 0.5) {
        const tx = Math.floor(pointX(F, u, v) / TILE), ty = Math.floor(pointZ(F, u, v) / TILE);
        if (tx < 0 || ty < 0 || tx >= N || ty >= N) { out = true; continue; }
        const ti = ty * N + tx;
        if (seen.has(ti)) continue;
        seen.add(ti); tiles.push(ti);
        if (tx < x0) x0 = tx; if (ty < y0) y0 = ty; if (tx > x1) x1 = tx; if (ty > y1) y1 = ty;
      }
    }
    return { tiles, out, tx: x0, ty: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }
  /** okOcc: an occupancy the site may sit beside (the road or track it serves keeps those tiles). */
  function checkList(tiles, preview, okOcc) {
    let error = null;
    for (let k = 0; k < tiles.length; k++) {
      const ti = tiles[k], x = ti % N, y = (ti / N) | 0;
      preview.tiles.push(ti);
      let code = null;
      if (!inBuildBounds(world, x, y)) code = ERR.OUT_OF_BOUNDS;
      else if (world.water[ti] !== WATER.NONE) code = ERR.WATER;
      else if (okOcc !== undefined && world.occ[ti] === okOcc) code = null;
      else if (world.occ[ti] !== OCC.NONE || (world.tflags[ti] & (TFLAG.NO_BUILD | TFLAG.BRIDGE_ABOVE | TFLAG.TUNNEL_BELOW))) code = ERR.OCCUPIED;
      if (code) { preview.bad.push(ti); error = error || code; }
    }
    return error;
  }
  /** Level the listed tiles to one height (their mean, or `want`). */
  function levelList(tiles, want, dry) {
    const S1 = N + 1, vis = [], ys = [], seen = new Set();
    let sum = 0;
    for (let k = 0; k < tiles.length; k++) sum += heightAt(world, (tiles[k] % N + 0.5) * TILE, (((tiles[k] / N) | 0) + 0.5) * TILE);
    const y = Math.round((want === undefined ? sum / tiles.length : want) / HEIGHT_STEP) * HEIGHT_STEP;
    for (let k = 0; k < tiles.length; k++) {
      const tx = tiles[k] % N, ty = (tiles[k] / N) | 0;
      for (let c = 0; c < 4; c++) {
        const vx = tx + (c & 1), vy = ty + (c >> 1), vi = vy * S1 + vx;
        if (seen.has(vi)) continue;
        seen.add(vi);
        if (isVertexLocked(world, vx, vy)) continue;
        vis.push(vi); ys.push(y);
      }
    }
    if (!dry) ctx.selfTerrain = true;
    const r = sim.api.world.setVertexHeights(vis, ys, { dryRun: !!dry, force: true });
    if (!dry) ctx.selfTerrain = false;
    return { ok: r.ok, error: r.error, cost: r.cost || 0, y };
  }

  function buildTrainAngled(cmd, spec) {
    const preview = emptyPreview(), P = spec.platforms, L = spec.length;
    const F = aframe(cmd.x, cmd.z, L, P + 1, cmd.angle), box = frameTiles(F);
    if (box.out) return fail(ERR.OUT_OF_BOUNDS, null, { preview });
    const err = checkList(box.tiles, preview);
    if (err) return fail(err, null, { preview });
    const fl = levelList(box.tiles, undefined, true);
    if (!fl.ok) return fail(fl.error || ERR.INVALID, null, { preview });
    for (let v = 0; v < P; v++) {
      pushSeg(preview, F, 0.5, v + 0.5, L - 0.5, v + 0.5, fl.y, 4, 1);
      pushSeg(preview, F, -1.1, v + 0.5, -0.1, v + 0.5, fl.y, 1.6, 2);      // connect track at either end
      pushSeg(preview, F, L + 0.1, v + 0.5, L + 1.1, v + 0.5, fl.y, 1.6, 2);
    }
    preview.boxes.push(pointX(F, L / 2, P + 0.5), fl.y, pointZ(F, L / 2, P + 0.5), Math.min(L, 6) * TILE * 0.8, 7, TILE * 0.7, cmd.angle);
    const cost = sim.money.price(spec.base) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    levelList(box.tiles, fl.y, false);
    const st = newStation(spec, box.tx, box.ty, box.w, box.h, 0, fl.y, cmd);
    st.tiles = box.tiles; st.x = cmd.x; st.z = cmd.z;
    st.free = true; st.angle = cmd.angle; st.ox = F.cx; st.oz = F.cz; st.fu = L; st.fv = P + 1;
    for (let v = 0; v < P; v++) {
      const ids = [];
      for (let u = 0; u < L; u++) {
        const x = pointX(F, u + 0.5, v + 0.5), z = pointZ(F, u + 0.5, v + 0.5);
        const n = G.newNode(NET.RAIL, Math.floor(x / TILE), Math.floor(z / TILE), fl.y, LVL.GROUND, OWNER.PLAYER, x, z);
        n.free = true; n.station = st.id; n.term = v;
        G.claimGround(n);
        if (u) G.newEdge({ net: NET.RAIL, a: ids[u - 1], b: n.id, type: RAIL_TYPE.STANDARD, part: PART.STATION });
        ids.push(n.id);
      }
      for (let u = 0; u < L; u++) { net.nodes[ids[u]].y = fl.y; G.touchNode(ids[u]); }
      st.terminals.push({ idx: v, node: ids[L - 1], nodes: ids, tile: -1, x: pointX(F, L / 2, v + 0.5), y: fl.y, z: pointZ(F, L / 2, v + 0.5), heading: cmd.angle, lenM: L * TILE });
    }
    claimTiles(st.tiles, OCC.STATION, st.id);
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    ctx.changed(NET.RAIL, box.tx - 1, box.ty - 1, box.tx + box.w, box.ty + box.h);
    stationsChanged(st.id, 'station:added');
    return ok({ cost, preview, station: st.id });
  }

  /** Truck station at any angle: a driveway row and a row of bays; the driveway end joins the road in front. */
  function buildTruckAngled(cmd, spec) {
    const preview = emptyPreview(), bays = spec.bays;
    const F = aframe(cmd.x, cmd.z, bays, 2, cmd.angle), box = frameTiles(F);
    if (box.out) return fail(ERR.OUT_OF_BOUNDS, null, { preview });
    const err = checkList(box.tiles, preview, OCC.ROAD);
    if (err) return fail(err, null, { preview });
    let dv = -1, front = 0;
    for (let v = 0; v < 2 && !front; v++) {
      front = G.nearestNode(NET.ROAD, pointX(F, bays + 0.45, v + 0.5), pointZ(F, bays + 0.45, v + 0.5), TILE * 0.9, LVL.GROUND);
      if (front && (net.nodes[front].station || net.nodes[front].depot)) front = 0;
      if (front) dv = v;
    }
    if (!front) return fail(ERR.NEED_ROAD, null, { preview });
    const fy = net.nodes[front].y;
    const fl = levelList(box.tiles, fy, true);
    if (!fl.ok) return fail(fl.error || ERR.INVALID, null, { preview });
    pushSeg(preview, F, 0.5, dv + 0.5, bays + 0.5, dv + 0.5, fl.y, 8, 0);
    for (let u = 0; u < bays; u++) preview.boxes.push(pointX(F, u + 0.5, 1.5 - dv), fl.y, pointZ(F, u + 0.5, 1.5 - dv), 12, 4, 12, cmd.angle);
    const cost = sim.money.price(spec.base) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    levelList(box.tiles, fl.y, false);
    const st = newStation(spec, box.tx, box.ty, box.w, box.h, 0, fl.y, cmd);
    st.tiles = box.tiles; st.x = cmd.x; st.z = cmd.z; st.driveRow = dv;
    st.free = true; st.angle = cmd.angle; st.ox = F.cx; st.oz = F.cz; st.fu = bays; st.fv = 2; st.own = [];
    claimTiles(st.tiles, OCC.STATION, st.id);
    const bv = 1 - dv, mk = (u, v) => {
      const x = pointX(F, u + 0.5, v + 0.5), z = pointZ(F, u + 0.5, v + 0.5);
      const n = G.newNode(NET.ROAD, Math.floor(x / TILE), Math.floor(z / TILE), fl.y, LVL.GROUND, OWNER.PLAYER, x, z);
      n.free = true; n.station = st.id; n.y = fl.y;
      st.own.push(n.id);
      return n;
    };
    let ahead = 0;
    for (let u = bays - 1; u >= 0; u--) {
      const drive = mk(u, dv), bay = mk(u, bv), idx = bays - 1 - u;
      bay.term = idx;
      yardEdge(drive.id, bay.id);
      if (ahead) yardEdge(drive.id, ahead);
      if (u === bays - 1) st.access = drive.id;
      ahead = drive.id;
      st.terminals[idx] = { idx, node: bay.id, nodes: [], tile: -1, x: bay.x, y: fl.y, z: bay.z, heading: cmd.angle + (bv ? 1 : -1) * Math.PI / 2, lenM: BAY_LEN };
    }
    for (let k = 0; k < st.own.length; k++) { net.nodes[st.own[k]].y = fl.y; G.touchNode(st.own[k]); }
    link(st.access, front, NET.ROAD);
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    ctx.changed(NET.ROAD, box.tx - 1, box.ty - 1, box.tx + box.w, box.ty + box.h);
    stationsChanged(st.id, 'station:added');
    return ok({ cost, preview, station: st.id });
  }

  /** Airport at any angle: the runway runs along `angle`. */
  function buildAirportAngled(cmd, spec) {
    const preview = emptyPreview(), a = spec.air;
    const F = aframe(cmd.x, cmd.z, a.w, a.h, cmd.angle), box = frameTiles(F);
    if (box.out) return fail(ERR.OUT_OF_BOUNDS, null, { preview });
    const err = checkList(box.tiles, preview);
    if (err) return fail(err, null, { preview });
    const fl = levelList(box.tiles, undefined, true);
    if (!fl.ok) return fail(fl.error || ERR.INVALID, null, { preview });
    const u0 = (a.w - a.runway) / 2, rv = (a.h >> 2) + 0.5;
    pushSeg(preview, F, u0, rv, u0 + a.runway, rv, fl.y, 20, 0);
    preview.boxes.push(pointX(F, a.w / 2, a.h - 1.5), fl.y, pointZ(F, a.w / 2, a.h - 1.5), Math.min(a.w, 8) * TILE * 0.7, 8, TILE * 1.4, cmd.angle);
    const cost = sim.money.price(spec.base) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    levelList(box.tiles, fl.y, false);
    const st = newStation(spec, box.tx, box.ty, box.w, box.h, 0, fl.y, cmd);
    st.tiles = box.tiles; st.x = cmd.x; st.z = cmd.z;
    st.free = true; st.angle = cmd.angle; st.ox = F.cx; st.oz = F.cz; st.fu = a.w; st.fv = a.h; st.own = [];
    claimTiles(st.tiles, OCC.STATION, st.id);
    st.runway = { ax: pointX(F, u0, rv), az: pointZ(F, u0, rv), bx: pointX(F, u0 + a.runway, rv), bz: pointZ(F, u0 + a.runway, rv), y: fl.y, len: a.runway * TILE };
    const gv = a.h - 2.5, nose = cmd.angle + Math.PI / 2;
    for (let i = 0; i < a.gates; i++) {
      const gu = a.w / 2 + (i - (a.gates - 1) / 2) * GATE_SPACING;
      st.terminals.push({ idx: i, node: 0, nodes: [], tile: -1, x: pointX(F, gu, gv), y: fl.y, z: pointZ(F, gu, gv), heading: nose, lenM: GATE_LEN[a.size] });
    }
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    stationsChanged(st.id, 'station:added');
    return ok({ cost, preview, station: st.id });
  }

  /** Road, tram and rail depots at any angle: the door faces along `angle` and joins the nearest way in front. */
  function buildDepotAngled(cmd, def) {
    const mode = def.mode, netId = mode === MODE.RAIL ? NET.RAIL : NET.ROAD;
    const depth = netId === NET.RAIL ? 2 : 1;
    const preview = emptyPreview();
    const F = aframe(cmd.x, cmd.z, depth, 1, cmd.angle), box = frameTiles(F);
    if (box.out) return fail(ERR.OUT_OF_BOUNDS, null, { preview });
    const err = checkList(box.tiles, preview, netId === NET.RAIL ? OCC.RAIL : OCC.ROAD);
    if (err) return fail(err, null, { preview });
    const nx = pointX(F, depth - 0.5, 0.5), nz = pointZ(F, depth - 0.5, 0.5);
    let front = G.nearestNode(netId, pointX(F, depth + 0.45, 0.5), pointZ(F, depth + 0.45, 0.5), TILE * 0.9, LVL.GROUND);
    if (front && (net.nodes[front].station || net.nodes[front].depot)) front = 0;
    const fl = levelList(box.tiles, front ? net.nodes[front].y : undefined, true);
    if (!fl.ok) return fail(fl.error || ERR.INVALID, null, { preview });
    preview.boxes.push(cmd.x, fl.y, cmd.z, depth * TILE * 0.85, 6, TILE * 0.85, cmd.angle);
    if (front) preview.segs.push(nx, fl.y, nz, net.nodes[front].x, net.nodes[front].y, net.nodes[front].z, 4, netId === NET.RAIL ? 1 : 0);
    else pushSeg(preview, F, depth + 0.1, 0.5, depth + 1.1, 0.5, fl.y, 1.6, 2);          // the door: a road or track must come in here
    const cost = sim.money.price(def.cost) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview, joins: front });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    levelList(box.tiles, fl.y, false);
    const id = allocId(state, 'depot');
    const ctx0 = Math.floor(cmd.x / TILE), cty = Math.floor(cmd.z / TILE);
    const d = {
      id, name: cleanName(cmd.name) || uniqueName(placeName(ctx0, cty, nearestTown(ctx0, cty)) + ' ' + DEPOT_WORD[mode], net.depots),
      mode, tx: box.tx, ty: box.ty, w: box.w, h: box.h, rot: Math.round(cmd.angle / (Math.PI / 2)) & 3, tiles: box.tiles, node: 0, tile: -1, station: 0,
      x: nx, y: fl.y, z: nz, heading: cmd.angle, year: state.calendar.year, maint: def.maint,
      free: true, angle: cmd.angle, ox: F.cx, oz: F.cz, depth, fu: depth, fv: 1,
    };
    tableAdd(net.depots, d);
    net.maint[mode] += def.maint;
    claimTiles(d.tiles, OCC.DEPOT, id);
    const n = G.newNode(netId, Math.floor(nx / TILE), Math.floor(nz / TILE), fl.y, LVL.GROUND, OWNER.PLAYER, nx, nz);
    n.free = true; n.depot = id; n.y = fl.y;
    d.node = n.id;
    if (front) link(n.id, front, netId);
    ctx.changed(netId, box.tx - 1, box.ty - 1, box.tx + box.w, box.ty + box.h);
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    state.ver.depots++;
    sim.emit('depot:added', { id });
    return ok({ cost, preview, depot: id });
  }

  // ------------------------------------------------------------------ station records
  function newStation(spec, tx, ty, w, h, rot, y, cmd) {
    const id = allocId(state, 'station');
    const mx = tx + (w >> 1), my = ty + (h >> 1);
    const town = nearestTown(mx, my);
    const word = spec.kind === 'airport' && spec.size === 0 ? 'Airfield' : KIND_WORD[spec.kind];
    const st = {
      id, name: cleanName(cmd.name) || uniqueName(placeName(mx, my, town) + ' ' + word, net.stations),
      kind: spec.kind, mode: spec.mode, cargo: spec.cargo, tx, ty, w, h, rot, tiles: rectTiles(tx, ty, w, h),
      x: (tx + w / 2) * TILE, y, z: (ty + h / 2) * TILE, radius: spec.radius, capacity: spec.capacity, terminals: [],
      size: spec.size, lenTiles: spec.length, terminus: spec.terminus, runway: null, town, year: state.calendar.year,
      owner: OWNER.PLAYER, maint: 0, access: 0, driveRow: 0,
    };
    tableAdd(net.stations, st);
    setMaint(st, spec.maint);
    return st;
  }
  function setMaint(st, maint) {
    net.maint[st.mode] += maint - st.maint;
    st.maint = maint;
  }
  function specOf(st) {
    return stationSpec(st.kind, { platforms: st.size, length: st.lenTiles, bays: st.size, docks: st.size, size: st.size, terminus: st.terminus, cargo: st.cargo });
  }
  function stationsChanged(id, name) {
    state.ver.stations++;
    sim.emit(name, { id });
  }
  function claimTiles(tiles, occ, id) {
    for (let k = 0; k < tiles.length; k++) {
      const ti = tiles[k];
      if (world.occ[ti] === OCC.NONE) setOcc(state, ti % N, (ti / N) | 0, occ, id);
      markTileDirty(state, 'net', ti % N, (ti / N) | 0);
    }
  }

  // ------------------------------------------------------------------ roadside stops
  function buildStop(cmd, spec, tx, ty) {
    const preview = emptyPreview();
    if (tx < 0 || ty < 0 || tx >= N || ty >= N) return fail(ERR.OUT_OF_BOUNDS, null, { preview });
    const ti = ty * N + tx;
    preview.tiles.push(ti);
    const nope = (code, msg) => { preview.bad.push(ti); return fail(code, msg, { preview }); };
    // With a world point (cmd.x, cmd.z) the stop goes on the road node nearest to it, free-form roads included.
    const near = Number.isFinite(cmd.x) && Number.isFinite(cmd.z) ? G.nearestNode(NET.ROAD, cmd.x, cmd.z, TILE, LVL.GROUND) : 0;
    const n = net.nodes[near || net.tileNode[ti]];
    if (!n) return nope(ERR.NEED_ROAD);
    if (n.station || n.depot || n.crossing) return nope(ERR.OCCUPIED);
    if (n.edges.length !== 2) return nope(ERR.INVALID, 'A stop needs a straight stretch of road');
    const e0 = net.edges[n.edges[0]], e1 = net.edges[n.edges[1]];
    const d0 = G.dirFrom(e0, n.id);
    let bend = (G.headFrom(e1, n.id) - G.headFrom(e0, n.id) - 128) & 255;
    if (bend > 128) bend = 256 - bend;
    if (bend > 12 || e0.part || e1.part) return nope(ERR.INVALID, 'A stop needs a straight stretch of road');
    if (spec.kind === 'tram_stop' && (e0.tram < TRAM.TRACK || e1.tram < TRAM.TRACK)) return nope(ERR.NEED_RAIL, 'A tram stop needs tram tracks');
    const free = e0.free || e1.free || !!n.free;
    const heading = free ? ((G.headFrom(e0, n.id) & 127) / 128) * Math.PI : dirHeading(d0 & 3);
    const x = n.x, z = n.z;
    tx = n.tx; ty = n.ty;
    const side = TILE * 0.5 - 1.5;
    preview.boxes.push(x - Math.sin(heading) * side, n.y, z + Math.cos(heading) * side, 6, 2.6, 2, heading);
    const cost = sim.money.price(spec.base);
    if (cmd.dryRun) return ok({ cost, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });
    const st = newStation(spec, tx, ty, 1, 1, 0, n.y, cmd);
    st.terminals.push({ idx: 0, node: n.id, nodes: [], tile: -1, x, y: n.y, z, heading, lenM: TILE });
    n.station = st.id; n.term = 0;
    markTileDirty(state, 'net', tx, ty);
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    stationsChanged(st.id, 'station:added');
    return ok({ cost, preview, station: st.id });
  }

  // ------------------------------------------------------------------ truck stations
  function yardNode(st, x, y) {
    const n = G.newNode(NET.ROAD, x, y, st.y, LVL.GROUND, OWNER.PLAYER);
    n.station = st.id;
    return n;
  }
  function yardEdge(a, b) { G.newEdge({ net: NET.ROAD, a, b, type: ROAD_TYPE.STREET_S, part: PART.STATION }); }

  /** Driveway and bay nodes for frame rows u0..u1-1; bay index = distance from the front. */
  function buildYard(st, F, u0, u1, bays) {
    const dv = st.driveRow, bv = 1 - dv;
    for (let u = u1 - 1; u >= u0; u--) {
      const drive = yardNode(st, tileX(F, u, dv), tileY(F, u, dv));
      const bay = yardNode(st, tileX(F, u, bv), tileY(F, u, bv));
      const idx = bays - 1 - u;
      bay.term = idx;
      yardEdge(drive.id, bay.id);
      const ahead = u + 1 < bays ? net.tileNode[tileOf(F, u + 1, dv)] : 0;
      if (ahead) yardEdge(drive.id, ahead);
      if (u === bays - 1) st.access = drive.id;
      st.terminals[idx] = {
        idx, node: bay.id, nodes: [], tile: -1, x: (bay.tx + 0.5) * TILE, y: st.y, z: (bay.ty + 0.5) * TILE,
        heading: dirHeading(((st.rot + (bv ? 1 : 3)) & 3) * 2), lenM: BAY_LEN,
      };
    }
    for (let u = u0; u < u1; u++) {
      G.touchNode(net.tileNode[tileOf(F, u, dv)]);
      G.touchNode(net.tileNode[tileOf(F, u, bv)]);
    }
    if (u0 > 0) G.touchNode(net.tileNode[tileOf(F, u0 - 1, dv)]);
  }

  function yardPreview(preview, F, bays, dv, y, rot) {
    pushSeg(preview, F, 0.5, dv + 0.5, bays + 0.5, dv + 0.5, y, 8, 0);
    for (let u = 0; u < bays; u++) pushBox(preview, F, u + 0.5, 1.5 - dv, y, 12, 4, 12, rot);
  }

  function buildTruck(cmd, spec, tx, ty, rot) {
    const preview = emptyPreview(), bays = spec.bays;
    const { w, h } = stationDims(spec, rot), F = frame(tx, ty, w, h, rot);
    const err = checkTiles(tx, ty, w, h, preview, null);
    if (err) return fail(err, null, { preview });
    let dv = -1, front = 0;
    for (let v = 0; v < 2 && !front; v++) {
      front = joinTarget(NET.ROAD, tileX(F, bays, v), tileY(F, bays, v), rot * 2);
      if (front) dv = v;
    }
    if (!front) {
      for (let v = 0; v < 2; v++) { const ti = tileOf(F, bays - 1, v); if (ti >= 0) preview.bad.push(ti); }
      return fail(ERR.NEED_ROAD, null, { preview });
    }
    const fy = net.nodes[front].y;
    const fl = planFlat(tx, ty, w, h, { y: fy });
    if (!fl.ok) return fail(fl.error, fl.message, { preview });
    if (Math.abs(fl.y - fy) > LINK_RISE[NET.ROAD]) return fail(ERR.TOO_STEEP, null, { preview });
    if (tunnelClash(tx, ty, w, h, fl.y, preview)) return fail(ERR.OCCUPIED, null, { preview });
    yardPreview(preview, F, bays, dv, fl.y, rot);
    const cost = sim.money.price(spec.base) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    applyFlat();
    const st = newStation(spec, tx, ty, w, h, rot, fl.y, cmd);
    st.driveRow = dv;
    claimTiles(st.tiles, OCC.STATION, st.id);
    buildYard(st, F, 0, bays, bays);
    link(st.access, front, NET.ROAD);
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    ctx.changed(NET.ROAD, tx - 1, ty - 1, tx + w, ty + h);
    stationsChanged(st.id, 'station:added');
    return ok({ cost, preview, station: st.id });
  }

  // ------------------------------------------------------------------ train stations
  /** Terminal of platform row v, read back from the tiles (end A = west / north). */
  function platformTerminal(st, F, v, len) {
    const ids = [];
    for (let u = 0; u < len; u++) ids.push(net.tileRail[tileOf(F, u, v)]);
    if (st.rot >= 2) ids.reverse();
    return {
      idx: v, node: ids[ids.length - 1], nodes: ids, tile: -1, x: pointX(F, len / 2, v + 0.5), y: st.y, z: pointZ(F, len / 2, v + 0.5),
      heading: dirHeading(st.rot & 1 ? 2 : 0), lenM: len * TILE,
    };
  }

  /** Lay (or adopt) the platform track of row v over u0..u1-1 and join it to its neighbours along the row. */
  function buildPlatform(st, F, v, u0, u1, len) {
    const nodes = net.nodes;
    for (let u = u0; u < u1; u++) {
      const ti = tileOf(F, u, v);
      let n = nodes[net.tileRail[ti]];
      if (!n) {
        if (world.occ[ti] === OCC.STATION) clearOcc(state, ti % N, (ti / N) | 0);
        n = G.newNode(NET.RAIL, ti % N, (ti / N) | 0, st.y, LVL.GROUND, OWNER.PLAYER);
        G.claimGround(n);
      }
      n.station = st.id; n.term = v;
    }
    for (let u = Math.max(0, u0 - 1); u < Math.min(len - 1, u1); u++) {
      const a = net.tileRail[tileOf(F, u, v)], b = net.tileRail[tileOf(F, u + 1, v)];
      const e = net.edges[G.edgeBetween(a, b)];
      if (!e) G.newEdge({ net: NET.RAIL, a, b, type: RAIL_TYPE.STANDARD, part: PART.STATION });
      else if (e.part !== PART.STATION) { G.applyMaint(e, -1); e.part = PART.STATION; }
    }
    for (let u = Math.max(0, u0 - 1); u < Math.min(len, u1 + 1); u++) G.touchNode(net.tileRail[tileOf(F, u, v)]);
    inherit(net.tileRail[tileOf(F, u0, v)]);
    inherit(net.tileRail[tileOf(F, u1 - 1, v)]);
  }

  /** Join open platform ends to aligned track that already ends on the tile beyond them. */
  function joinPlatformEnds(st, F, platforms, len) {
    const front = st.rot * 2, back = (front + 4) & 7;
    for (let v = 0; v < platforms; v++) {
      for (let side = 0; side < 2; side++) {
        const u = side ? len - 1 : 0, dir = side ? front : back;
        const n = net.nodes[net.tileRail[tileOf(F, u, v)]];
        if (!n || !platformEndOpen(st, n, dir)) continue;
        const target = joinTarget(NET.RAIL, tileX(F, side ? len : -1, v), tileY(F, side ? len : -1, v), dir, st.y);
        if (target && !G.edgeBetween(n.id, target)) link(n.id, target, NET.RAIL);
      }
    }
  }

  function trainPreview(preview, F, platforms, len, y, rot) {
    for (let v = 0; v < platforms; v++) pushSeg(preview, F, 0.5, v + 0.5, len - 0.5, v + 0.5, y, 4, 1);
    pushBox(preview, F, len / 2, platforms + 0.5, y, Math.min(len, 6) * TILE * 0.8, 7, TILE * 0.7, rot);
  }

  function buildTrain(cmd, spec, tx, ty, rot) {
    const preview = emptyPreview(), P = spec.platforms, L = spec.length;
    const { w, h } = stationDims(spec, rot), F = frame(tx, ty, w, h, rot);
    const err = checkTiles(tx, ty, w, h, preview, null);
    if (err) return fail(err, null, { preview });
    const fl = planFlat(tx, ty, w, h, {});
    if (!fl.ok) return fail(fl.error, fl.message, { preview });
    if (tunnelClash(tx, ty, w, h, fl.y, preview)) return fail(ERR.OCCUPIED, null, { preview });
    trainPreview(preview, F, P, L, fl.y, rot);
    const cost = sim.money.price(spec.base) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    applyFlat();
    const st = newStation(spec, tx, ty, w, h, rot, fl.y, cmd);
    for (let v = 0; v < P; v++) {
      buildPlatform(st, F, v, 0, L, L);
      st.terminals.push(platformTerminal(st, F, v, L));
    }
    claimTiles(st.tiles, OCC.STATION, st.id);
    joinPlatformEnds(st, F, P, L);
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    ctx.changed(NET.RAIL, tx - 1, ty - 1, tx + w, ty + h);
    stationsChanged(st.id, 'station:added');
    return ok({ cost, preview, station: st.id });
  }

  /** Plain straight track along the platform axis that a longer platform may take over. */
  function absorbable(ti, axis, y) {
    const n = net.nodes[net.tileRail[ti]];
    if (!n || world.occ[ti] !== OCC.RAIL || n.station || n.depot || n.crossing) return null;
    for (let i = 0; i < n.edges.length; i++) {
      const e = net.edges[n.edges[i]];
      if ((G.dirFrom(e, n.id) & 3) !== axis || e.sigAB || e.sigBA || e.part === PART.STATION) return null;
    }
    return Math.abs(n.y - y) <= LINK_RISE[NET.RAIL] ? n : null;
  }

  // ------------------------------------------------------------------ harbours
  function berthTerminal(idx, ti, rot) {
    return {
      idx, node: 0, nodes: [], tile: ti, x: (ti % N + 0.5) * TILE, y: world.waterY[ti], z: (((ti / N) | 0) + 0.5) * TILE,
      heading: dirHeading((rot * 2 + 4) & 7), lenM: BERTH_LEN,
    };
  }
  /** Berth tiles for docks first..count-1, avoiding `used`. Null when the water in front does not reach. */
  function findBerths(F, first, count, used) {
    const out = [];
    for (let j = first; j < count; j++) {
      const ti = findBerth(F, HARBOUR_DEPTH, DOCK_ROWS[j], HARBOUR_QUAY, used.concat(out));
      if (ti < 0) return null;
      out.push(ti);
    }
    return out;
  }
  function harbourPreview(preview, F, y, rot, berths) {
    pushBox(preview, F, HARBOUR_DEPTH / 2, HARBOUR_QUAY / 2, y, HARBOUR_DEPTH * TILE, 1.5, HARBOUR_QUAY * TILE, rot);
    pushBox(preview, F, 0.5, HARBOUR_QUAY / 2, y, TILE * 0.8, 6, TILE * 2, rot);
    for (let k = 0; k < berths.length; k++) preview.tiles.push(berths[k]);
  }

  function buildHarbour(cmd, spec, tx, ty, rot) {
    const preview = emptyPreview();
    const { w, h } = stationDims(spec, rot), F = frame(tx, ty, w, h, rot);
    const err = checkTiles(tx, ty, w, h, preview, null);
    if (err) return fail(err, null, { preview });
    const top = waterBeside(tx, ty, w, h);
    const fl = planFlat(tx, ty, w, h, top > -Infinity ? { minY: top + QUAY_FREEBOARD } : {});
    if (!fl.ok) return fail(fl.error, fl.message, { preview });
    const berths = findBerths(F, 0, spec.docks, []);
    if (!berths) {
      for (let v = 0; v < HARBOUR_QUAY; v++) preview.bad.push(tileOf(F, HARBOUR_DEPTH - 1, v));
      return fail(ERR.NEED_WATER, null, { preview });
    }
    if (tunnelClash(tx, ty, w, h, fl.y, preview)) return fail(ERR.OCCUPIED, null, { preview });
    harbourPreview(preview, F, fl.y, rot, berths);
    const cost = sim.money.price(spec.base) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    applyFlat();
    const st = newStation(spec, tx, ty, w, h, rot, fl.y, cmd);
    claimTiles(st.tiles, OCC.STATION, st.id);
    for (let j = 0; j < berths.length; j++) st.terminals.push(berthTerminal(j, berths[j], rot));
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    stationsChanged(st.id, 'station:added');
    return ok({ cost, preview, station: st.id });
  }

  // ------------------------------------------------------------------ airports
  const runwayV = (a) => (a.h >> 2) + 0.5;
  const runwayU = (a) => (a.w - a.runway) / 2;
  function airportPreview(preview, F, a, y, rot) {
    const u0 = runwayU(a), v = runwayV(a);
    pushSeg(preview, F, u0, v, u0 + a.runway, v, y, a.size === 0 ? 14 : a.size === 1 ? 22 : 30, 0);
    pushBox(preview, F, a.w / 2, a.h - 0.5, y, a.gates * GATE_SPACING * TILE * 0.8, 8, TILE * 0.8, rot);
  }

  function buildAirport(cmd, spec, tx, ty, rot) {
    const preview = emptyPreview(), a = spec.air;
    const { w, h } = stationDims(spec, rot), F = frame(tx, ty, w, h, rot);
    const err = checkTiles(tx, ty, w, h, preview, null);
    if (err) return fail(err, null, { preview });
    const top = waterBeside(tx, ty, w, h);
    const fl = planFlat(tx, ty, w, h, top > -Infinity ? { minY: top + QUAY_FREEBOARD } : {});
    if (!fl.ok) return fail(fl.error, fl.message, { preview });
    if (tunnelClash(tx, ty, w, h, fl.y, preview)) return fail(ERR.OCCUPIED, null, { preview });
    airportPreview(preview, F, a, fl.y, rot);
    const cost = sim.money.price(spec.base) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    applyFlat();
    const st = newStation(spec, tx, ty, w, h, rot, fl.y, cmd);
    claimTiles(st.tiles, OCC.STATION, st.id);
    const u0 = runwayU(a), rv = runwayV(a);
    st.runway = {
      ax: pointX(F, u0, rv), az: pointZ(F, u0, rv), bx: pointX(F, u0 + a.runway, rv), bz: pointZ(F, u0 + a.runway, rv),
      y: fl.y, len: a.runway * TILE,
    };
    const gv = a.h - 2.5, nose = dirHeading(((rot + 1) & 3) * 2);
    for (let i = 0; i < a.gates; i++) {
      const gu = a.w / 2 + (i - (a.gates - 1) / 2) * GATE_SPACING;
      st.terminals.push({ idx: i, node: 0, nodes: [], tile: -1, x: pointX(F, gu, gv), y: fl.y, z: pointZ(F, gu, gv), heading: nose, lenM: GATE_LEN[a.size] });
    }
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    stationsChanged(st.id, 'station:added');
    return ok({ cost, preview, station: st.id });
  }

  // ------------------------------------------------------------------ station commands
  function buildStation(cmd) {
    const spec = stationSpec(cmd.kind, cmd);
    if (spec && isAngled(cmd) && !Number.isFinite(cmd.tx)) { cmd = Object.assign({}, cmd, { tx: Math.floor(cmd.x / TILE), ty: Math.floor(cmd.z / TILE) }); }
    if (!spec || !Number.isFinite(cmd.tx) || !Number.isFinite(cmd.ty)) return fail(ERR.BAD_ARGS);
    const tx = cmd.tx | 0, ty = cmd.ty | 0, rot = (cmd.rot | 0) & 3;
    if (state.calendar.year < spec.yearFrom) return fail(ERR.NOT_AVAILABLE);
    switch (spec.kind) {
      case 'truck_station': return isAngled(cmd) ? buildTruckAngled(cmd, spec) : buildTruck(cmd, spec, tx, ty, rot);
      case 'train_station': return isAngled(cmd) ? buildTrainAngled(cmd, spec) : buildTrain(cmd, spec, tx, ty, rot);
      case 'harbour': return buildHarbour(cmd, spec, tx, ty, rot);
      case 'airport': return isAngled(cmd) ? buildAirportAngled(cmd, spec) : buildAirport(cmd, spec, tx, ty, rot);
      default: return buildStop(cmd, spec, tx, ty);
    }
  }

  function extendTruck(cmd, st, cur, next) {
    const k = next.bays - cur.bays, preview = emptyPreview();
    const F0 = frame(st.tx, st.ty, st.w, st.h, st.rot);
    const tx = st.tx - k * Math.max(F0.fx, 0), ty = st.ty - k * Math.max(F0.fy, 0);
    const w = st.w + k * Math.abs(F0.fx), h = st.h + k * Math.abs(F0.fy);
    const own = (ti) => world.occ[ti] === OCC.STATION && world.occId[ti] === st.id;
    const err = checkTiles(tx, ty, w, h, preview, own);
    if (err) return fail(err, null, { preview });
    const fl = planFlat(tx, ty, w, h, { y: st.y, fixed: true, own });
    if (!fl.ok) return fail(fl.error, fl.message, { preview });
    if (tunnelClash(tx, ty, w, h, st.y, preview)) return fail(ERR.OCCUPIED, null, { preview });
    const F = frame(tx, ty, w, h, st.rot);
    yardPreview(preview, F, next.bays, st.driveRow, st.y, st.rot);
    const cost = sim.money.price(next.base - cur.base) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview, station: st.id });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    applyFlat();
    st.tx = tx; st.ty = ty; st.w = w; st.h = h; st.tiles = rectTiles(tx, ty, w, h);
    st.x = (tx + w / 2) * TILE; st.z = (ty + h / 2) * TILE;
    claimTiles(st.tiles, OCC.STATION, st.id);
    buildYard(st, F, 0, k, next.bays);
    finishExtend(st, next, cost);
    ctx.changed(NET.ROAD, tx - 1, ty - 1, tx + w, ty + h);
    return ok({ cost, preview, station: st.id });
  }

  function extendTrain(cmd, st, cur, next) {
    const P0 = cur.platforms, L0 = cur.length, P = next.platforms, L = next.length, k = L - L0;
    const rot = st.rot, axis = rot & 1 ? 2 : 0;
    const F0 = frame(st.tx, st.ty, st.w, st.h, rot);
    const own = (ti) => (world.occ[ti] === OCC.STATION && world.occId[ti] === st.id)
      || (net.tileRail[ti] !== 0 && net.nodes[net.tileRail[ti]].station === st.id);
    let best = null;
    // Longer platforms grow at the buffer-stop end first, then at the other end.
    for (let side = 0; side < (k > 0 ? 2 : 1) && !(best && best.ok); side++) {
      const shift = side === 0 ? 0 : k;                 // tiles added before the old u = 0
      const d = dims(L, P + 1, rot);
      const x0 = tileX(F0, -shift, 0), y0 = tileY(F0, -shift, 0), x1 = tileX(F0, L - shift - 1, P), y1 = tileY(F0, L - shift - 1, P);
      const tx = Math.min(x0, x1), ty = Math.min(y0, y1);
      const preview = emptyPreview();
      const mine = (ti) => own(ti) || absorbRow(ti, F0, P0, axis, st.y);
      const res = { ok: false, error: null, message: null, preview, tx, ty, w: d.w, h: d.h, cost: 0 };
      res.error = checkTiles(tx, ty, d.w, d.h, preview, mine);
      if (!res.error && k > 0 && !rowEndsStraight(F0, P0, side === 0 ? L0 - 1 : 0, axis)) res.error = ERR.OCCUPIED;
      if (!res.error) {
        const fl = planFlat(tx, ty, d.w, d.h, { y: st.y, fixed: true, own: mine });
        if (!fl.ok) { res.error = fl.error; res.message = fl.message; }
        else if (tunnelClash(tx, ty, d.w, d.h, st.y, preview)) res.error = ERR.OCCUPIED;
        else {
          res.ok = true;
          res.cost = sim.money.price(next.base - cur.base) + fl.cost;
          trainPreview(preview, frame(tx, ty, d.w, d.h, rot), P, L, st.y, rot);
        }
      }
      if (!best || res.ok) best = res;
    }
    if (!best.ok) return fail(best.error, best.message, { preview: best.preview });
    if (cmd.dryRun) return ok({ cost: best.cost, preview: best.preview, station: st.id });
    if (!sim.money.canAfford(best.cost)) return fail(ERR.NO_MONEY, null, { cost: best.cost, preview: best.preview });

    applyFlat();
    const { tx, ty, w, h } = best, F = frame(tx, ty, w, h, rot);
    st.tx = tx; st.ty = ty; st.w = w; st.h = h; st.tiles = rectTiles(tx, ty, w, h);
    st.x = (tx + w / 2) * TILE; st.z = (ty + h / 2) * TILE;
    st.terminals.length = 0;
    for (let v = 0; v < P; v++) {
      buildPlatform(st, F, v, 0, L, L);
      st.terminals.push(platformTerminal(st, F, v, L));
    }
    claimTiles(st.tiles, OCC.STATION, st.id);
    joinPlatformEnds(st, F, P, L);
    finishExtend(st, next, best.cost);
    ctx.changed(NET.RAIL, tx - 1, ty - 1, tx + w, ty + h);
    return ok({ cost: best.cost, preview: best.preview, station: st.id });
  }
  /** A platform can only grow past an end whose track carries straight on. */
  function rowEndsStraight(F0, rows, u, axis) {
    for (let v = 0; v < rows; v++) {
      const n = net.nodes[net.tileRail[tileOf(F0, u, v)]];
      for (let i = 0; i < n.edges.length; i++) if ((G.dirFrom(net.edges[n.edges[i]], n.id) & 3) !== axis) return false;
    }
    return true;
  }
  /** Extension tile on the line of an existing platform row that holds takeable track. */
  function absorbRow(ti, F0, rows, axis, y) {
    const x = ti % N, yy = (ti / N) | 0;
    const v = (x - F0.ox) * F0.sx + (yy - F0.oy) * F0.sy;
    return v >= 0 && v < rows && absorbable(ti, axis, y) !== null;
  }

  function extendHarbour(cmd, st, cur, next) {
    const preview = emptyPreview(), F = frame(st.tx, st.ty, st.w, st.h, st.rot);
    for (let k = 0; k < st.tiles.length; k++) preview.tiles.push(st.tiles[k]);
    flat.newH.clear();
    const used = st.terminals.map((t) => t.tile);
    const berths = findBerths(F, cur.docks, next.docks, used);
    if (!berths) return fail(ERR.NEED_WATER, null, { preview });
    harbourPreview(preview, F, st.y, st.rot, berths);
    const cost = sim.money.price(next.base - cur.base);
    if (cmd.dryRun) return ok({ cost, preview, station: st.id });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });
    for (let j = 0; j < berths.length; j++) st.terminals.push(berthTerminal(cur.docks + j, berths[j], st.rot));
    finishExtend(st, next, cost);
    return ok({ cost, preview, station: st.id });
  }

  /**
   * Modular growth of an any-angle train station: more platforms on the building side, longer
   * platforms at end B (default) or end A (cmd.end = 'a'). Existing platform track stays where it is.
   */
  function extendTrainAngled(cmd, st, cur, next) {
    const preview = emptyPreview();
    const v = sim.api.vehicles;
    if (v && v.isStationBusy && v.isStationBusy(st.id)) return fail(ERR.IN_USE, 'Wait until no train is in the station', { preview });
    const P0 = cur.platforms, L0 = cur.length, P1 = next.platforms, L1 = next.length;
    const addA = cmd.end === 'a' ? L1 - L0 : 0;
    const c = Math.cos(st.angle), s = Math.sin(st.angle);
    const F = { fx: c, fy: s, sx: -s, sy: c, ox: 0, oy: 0, cx: st.ox - c * addA * TILE, cz: st.oz - s * addA * TILE, U: L1, V: P1 + 1, angle: st.angle };
    const box = frameTiles(F);
    if (box.out) return fail(ERR.OUT_OF_BOUNDS, null, { preview });
    const fresh = box.tiles.filter((ti) => st.tiles.indexOf(ti) < 0);
    const err = checkList(fresh, preview);
    if (err) return fail(err, err === ERR.OCCUPIED ? 'Something is in the way of the new part (track beyond the platform end counts: clear it first)' : null, { preview });
    const fl = fresh.length ? levelList(fresh, st.y, true) : { ok: true, cost: 0 };
    if (!fl.ok) return fail(fl.error || ERR.INVALID, null, { preview });
    for (let k = 0; k < P1; k++) pushSeg(preview, F, 0.5, k + 0.5, L1 - 0.5, k + 0.5, st.y, 4, 1);
    const cost = sim.money.price(Math.max(0, next.base - cur.base)) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview, station: st.id });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    if (fresh.length) levelList(fresh, st.y, false);
    for (let k = 0; k < P1; k++) {
      const old = k < P0 ? st.terminals[k].nodes : null, ids = [];
      for (let u = 0; u < L1; u++) {
        const uo = u - addA;
        let id = old && uo >= 0 && uo < L0 ? old[uo] : 0;
        if (!id) {
          const x = pointX(F, u + 0.5, k + 0.5), z = pointZ(F, u + 0.5, k + 0.5);
          const n = G.newNode(NET.RAIL, Math.floor(x / TILE), Math.floor(z / TILE), st.y, LVL.GROUND, OWNER.PLAYER, x, z);
          n.free = true; n.station = st.id; n.term = k; n.y = st.y;
          G.claimGround(n);
          id = n.id;
        }
        if (u && !G.edgeBetween(ids[u - 1], id)) G.newEdge({ net: NET.RAIL, a: ids[u - 1], b: id, type: RAIL_TYPE.STANDARD, part: PART.STATION });
        ids.push(id);
      }
      for (let u = 0; u < L1; u++) G.touchNode(ids[u]);
      inherit(ids[0]); inherit(ids[L1 - 1]);
      st.terminals[k] = { idx: k, node: ids[L1 - 1], nodes: ids, tile: -1, x: pointX(F, L1 / 2, k + 0.5), y: st.y, z: pointZ(F, L1 / 2, k + 0.5), heading: st.angle, lenM: L1 * TILE };
    }
    st.tiles = box.tiles; st.tx = box.tx; st.ty = box.ty; st.w = box.w; st.h = box.h;
    st.ox = F.cx; st.oz = F.cz; st.fu = L1; st.fv = P1 + 1;
    st.x = pointX(F, L1 / 2, (P1 + 1) / 2); st.z = pointZ(F, L1 / 2, (P1 + 1) / 2);
    claimTiles(st.tiles, OCC.STATION, st.id);
    ctx.changed(NET.RAIL, box.tx - 1, box.ty - 1, box.tx + box.w, box.ty + box.h);
    finishExtend(st, next, cost);
    return ok({ cost, preview, station: st.id });
  }

  function finishExtend(st, next, cost) {
    st.size = next.size; st.lenTiles = next.length; st.cargo = next.cargo; st.capacity = next.capacity;
    setMaint(st, next.maint);
    for (let k = 0; k < st.tiles.length; k++) markTileDirty(state, 'net', st.tiles[k] % N, (st.tiles[k] / N) | 0);
    if (cost) sim.money.spend(LEDGER.CONSTRUCTION, cost);
    stationsChanged(st.id, 'station:changed');
  }

  function extendStation(cmd) {
    const st = net.stations[cmd.station | 0];
    if (!st) return fail(ERR.NOT_FOUND);
    if (st.free && st.kind !== 'train_station' && Number.isFinite(cmd.bays) && cmd.bays > st.size) return fail(ERR.INVALID, 'An angled freight yard cannot be extended: rebuild it at the new size');
    const cur = specOf(st);
    const atLeast = (v, c) => (Number.isFinite(v) ? Math.max(v, c) : c);
    const next = stationSpec(st.kind, {
      platforms: atLeast(cmd.platforms, st.size), length: atLeast(cmd.length, st.lenTiles), bays: atLeast(cmd.bays, st.size),
      docks: atLeast(cmd.docks, st.size), size: st.size, terminus: st.terminus, cargo: cmd.cargo === undefined ? st.cargo : cmd.cargo,
    });
    if (st.kind === 'airport' && cur.cargo === STATION_CARGO.BOTH) { next.cargo = cur.cargo; next.base = cur.base; next.maint = cur.maint; }
    if (st.kind === 'truck_station' && next.bays > cur.bays) return extendTruck(cmd, st, cur, next);
    if (st.kind === 'train_station' && (next.platforms > cur.platforms || next.length > cur.length)) return st.free ? extendTrainAngled(cmd, st, cur, next) : extendTrain(cmd, st, cur, next);
    if (st.kind === 'harbour' && next.docks > cur.docks) return extendHarbour(cmd, st, cur, next);
    if (next.cargo === cur.cargo) return fail(ERR.NOTHING);
    const preview = emptyPreview();
    for (let k = 0; k < st.tiles.length; k++) preview.tiles.push(st.tiles[k]);
    const cost = sim.money.price(Math.max(0, next.base - cur.base));
    if (cmd.dryRun) return ok({ cost, preview, station: st.id });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });
    finishExtend(st, next, cost);
    return ok({ cost, preview, station: st.id });
  }

  function renameStation(cmd) {
    const st = net.stations[cmd.station | 0], name = cleanName(cmd.name);
    if (!st) return fail(ERR.NOT_FOUND);
    if (!name) return fail(ERR.BAD_ARGS);
    if (cmd.dryRun) return ok();
    st.name = name;
    stationsChanged(st.id, 'station:changed');
    return ok({ station: st.id });
  }

  function lineUses(stationId) {
    const lines = state.lines;
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i];
      if (!l || !l.stops) continue;
      for (let k = 0; k < l.stops.length; k++) if (l.stops[k].station === stationId) return true;
    }
    return false;
  }
  function edgeBusy(id) { const v = sim.api.vehicles; return !!(v && v.isEdgeBusy && v.isEdgeBusy(id)); }

  /** Nodes that belong to a station or depot footprint (both networks, ground level). */
  function ownedNodes(tiles, test, out) {
    out.length = 0;
    for (let k = 0; k < tiles.length; k++) {
      const a = net.nodes[net.tileNode[tiles[k]]], b = net.nodes[net.tileRail[tiles[k]]];
      if (a && test(a)) out.push(a.id);
      if (b && test(b)) out.push(b.id);
    }
    return out;
  }

  /**
   * Edges that go when the listed nodes go, their refund, and whether a vehicle is in the way.
   * @returns {{busy:boolean, cost:number, edges:number[]}}
   */
  function edgesOf(ids) {
    const list = [];
    let cost = 0, busy = false;
    for (let k = 0; k < ids.length; k++) {
      const n = net.nodes[ids[k]];
      for (let i = 0; i < n.edges.length; i++) {
        const id = n.edges[i];
        if (list.indexOf(id) >= 0) continue;
        list.push(id);
        if (edgeBusy(id)) busy = true;
        cost += G.removeCost(net.edges[id]);
      }
    }
    return { busy, cost, edges: list };
  }

  /** Delete the nodes with their edges; neighbours left bare are cleaned up. @returns {number} bit per NET touched */
  function dropNodes(ids, edges) {
    const others = [];
    let nets = 0;
    for (let k = 0; k < edges.length; k++) {
      const e = net.edges[edges[k]];
      nets |= 1 << e.net;
      if (ids.indexOf(e.a) < 0) others.push(e.a);
      if (ids.indexOf(e.b) < 0) others.push(e.b);
      G.delEdge(e.id);
    }
    for (let k = 0; k < ids.length; k++) { nets |= 1 << net.nodes[ids[k]].net; G.delNode(ids[k]); }
    for (let k = 0; k < others.length; k++) if (net.nodes[others[k]] && !G.gcNode(others[k])) G.touchNode(others[k]);
    return nets;
  }

  const tmpIds = [];
  /** Shared by 'station.remove' and the bulldozers. Charges / refunds itself on real runs. */
  function removeStation(id, dry) {
    const st = net.stations[id];
    if (!st) return { ok: false, error: ERR.NOT_FOUND, cost: 0 };
    const key = 'station:' + id;
    const v = sim.api.vehicles;
    if (lineUses(id) || (v && v.isStationBusy && v.isStationBusy(id))) return { ok: false, error: ERR.IN_USE, cost: 0, key };
    const roadside = st.kind === 'bus_stop' || st.kind === 'tram_stop';
    const ids = roadside ? tmpIds : ownedNodes(st.tiles, (n) => n.station === id, tmpIds);
    if (roadside) ids.length = 0;
    if (st.free) {
      ids.length = 0;
      for (const t of st.terminals) for (const nid of t.nodes) if (net.nodes[nid]) ids.push(nid);
      if (st.own) for (const nid of st.own) if (net.nodes[nid] && ids.indexOf(nid) < 0) ids.push(nid);
    }
    const hang = edgesOf(ids);
    if (hang.busy) return { ok: false, error: ERR.IN_USE, cost: 0, key };
    const cost = hang.cost - Math.round(sim.money.price(specOf(st).base) * REFUND_FACTOR);
    if (dry) return { ok: true, cost, key };
    if (!sim.money.canAfford(cost)) return { ok: false, error: ERR.NO_MONEY, cost, key };

    setMaint(st, 0);
    if (roadside) {
      const n = net.nodes[st.terminals[0].node];
      if (n) { n.station = 0; n.term = -1; }
    }
    const nets = dropNodes(ids.slice(), hang.edges);
    for (let k = 0; k < st.tiles.length; k++) {
      const ti = st.tiles[k], x = ti % N, y = (ti / N) | 0;
      if (world.occ[ti] === OCC.STATION && world.occId[ti] === id) clearOcc(state, x, y);
      markTileDirty(state, 'net', x, y);
    }
    tableRemove(net.stations, id);
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    if (nets & 1) ctx.changed(NET.ROAD, st.tx - 1, st.ty - 1, st.tx + st.w, st.ty + st.h);
    if (nets & 2) ctx.changed(NET.RAIL, st.tx - 1, st.ty - 1, st.tx + st.w, st.ty + st.h);
    state.ver.stations++;
    sim.emit('station:removed', { id, station: st });
    return { ok: true, cost, key };
  }

  function removeStationCommand(cmd) {
    const r = removeStation(cmd.station | 0, !!cmd.dryRun);
    return r.ok ? ok({ cost: r.cost }) : fail(r.error, null, { cost: r.cost });
  }

  // ------------------------------------------------------------------ depots
  function airportNear(tx, ty, w, h) {
    const stations = net.stations;
    for (let i = 1; i < stations.length; i++) {
      const s = stations[i];
      if (!s || s.kind !== 'airport') continue;
      const gx = Math.max(0, s.tx - (tx + w - 1), tx - (s.tx + s.w - 1)), gy = Math.max(0, s.ty - (ty + h - 1), ty - (s.ty + s.h - 1));
      if (Math.max(gx, gy) <= HANGAR_RANGE) return i;
    }
    return 0;
  }

  function buildDepot(cmd) {
    const def = Number.isInteger(cmd.mode) ? DEPOT_TYPES[cmd.mode] : null;
    if (!def) return fail(ERR.BAD_ARGS);
    if (state.calendar.year < def.yearFrom) return fail(ERR.NOT_AVAILABLE);
    if (isAngled(cmd) && (def.mode === MODE.ROAD || def.mode === MODE.TRAM || def.mode === MODE.RAIL)) return buildDepotAngled(cmd, def);
    if (!Number.isFinite(cmd.tx) || !Number.isFinite(cmd.ty)) return fail(ERR.BAD_ARGS);
    const mode = def.mode, tx = cmd.tx | 0, ty = cmd.ty | 0, rot = (cmd.rot | 0) & 3, dir = rot * 2;
    const { w, h } = depotDims(def, rot), F = frame(tx, ty, w, h, rot), depth = rot & 1 ? h : w;
    const preview = emptyPreview();
    const err = checkTiles(tx, ty, w, h, preview, null);
    if (err) return fail(err, null, { preview });
    const netId = mode === MODE.RAIL ? NET.RAIL : mode === MODE.ROAD || mode === MODE.TRAM ? NET.ROAD : -1;
    const nx = tileX(F, depth - 1, 0), ny = tileY(F, depth - 1, 0);   // tile of the depot's node
    const o = {};
    let front = 0, airport = 0;
    if (netId >= 0) {
      front = joinTarget(netId, nx + DX4[rot], ny + DY4[rot], dir);
      if (front) o.y = net.nodes[front].y;
    } else if (mode === MODE.WATER) {
      const top = waterBeside(tx, ty, w, h);
      if (top > -Infinity) o.minY = top + QUAY_FREEBOARD;
    } else {
      airport = airportNear(tx, ty, w, h);
      if (!airport) return fail(ERR.NEED_AIRPORT, null, { preview });
    }
    const fl = planFlat(tx, ty, w, h, o);
    if (!fl.ok) return fail(fl.error, fl.message, { preview });
    if (front && Math.abs(net.nodes[front].y - fl.y) > LINK_RISE[netId]) front = 0;
    let berth = -1;
    if (mode === MODE.WATER) {
      berth = findBerth(F, 2, 0, 2, []);
      if (berth < 0) {
        for (let v = 0; v < 2; v++) preview.bad.push(tileOf(F, 1, v));
        return fail(ERR.NEED_WATER, null, { preview });
      }
      preview.tiles.push(berth);
    }
    if (tunnelClash(tx, ty, w, h, fl.y, preview)) return fail(ERR.OCCUPIED, null, { preview });
    pushBox(preview, F, depth / 2, (rot & 1 ? w : h) / 2, fl.y, depth * TILE * 0.85, mode === MODE.AIR ? 9 : 6, (rot & 1 ? w : h) * TILE * 0.85, rot);
    const cost = sim.money.price(def.cost) + fl.cost;
    if (cmd.dryRun) return ok({ cost, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });

    applyFlat();
    const id = allocId(state, 'depot');
    const town = nearestTown(tx, ty);
    const d = {
      id, name: cleanName(cmd.name) || uniqueName(placeName(tx, ty, town) + ' ' + DEPOT_WORD[mode], net.depots),
      mode, tx, ty, w, h, rot, tiles: rectTiles(tx, ty, w, h), node: 0, tile: berth, station: airport,
      x: pointX(F, depth, (rot & 1 ? w : h) / 2), y: fl.y, z: pointZ(F, depth, (rot & 1 ? w : h) / 2), heading: dirHeading(dir),
      year: state.calendar.year, maint: def.maint,
    };
    tableAdd(net.depots, d);
    net.maint[mode] += def.maint;
    claimTiles(d.tiles, OCC.DEPOT, id);
    if (netId >= 0) {
      const n = G.newNode(netId, nx, ny, fl.y, LVL.GROUND, OWNER.PLAYER);
      n.depot = id;
      d.node = n.id;
      d.x = (nx + 0.5) * TILE; d.z = (ny + 0.5) * TILE;
      if (front) link(n.id, front, netId);
      ctx.changed(netId, tx - 1, ty - 1, tx + w, ty + h);
    } else if (mode === MODE.WATER) {
      d.x = (berth % N + 0.5) * TILE; d.z = (((berth / N) | 0) + 0.5) * TILE; d.y = world.waterY[berth];
    }
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    state.ver.depots++;
    sim.emit('depot:added', { id });
    return ok({ cost, preview, depot: id });
  }

  function homeVehicles(id) {
    const v = sim.api.vehicles;
    if (v && v.depotVehicleCount && v.depotVehicleCount(id) > 0) return true;
    const list = state.vehicles;
    for (let i = 1; i < list.length; i++) if (list[i] && list[i].depot === id) return true;
    return false;
  }

  function removeDepot(id, dry) {
    const d = net.depots[id];
    if (!d) return { ok: false, error: ERR.NOT_FOUND, cost: 0 };
    const key = 'depot:' + id;
    if (homeVehicles(id)) return { ok: false, error: ERR.IN_USE, cost: 0, key };
    const ids = tmpIds;
    ids.length = 0;
    if (d.node && net.nodes[d.node]) ids.push(d.node);
    const hang = edgesOf(ids);
    if (hang.busy) return { ok: false, error: ERR.IN_USE, cost: 0, key };
    const cost = hang.cost - Math.round(sim.money.price(DEPOT_TYPES[d.mode].cost) * REFUND_FACTOR);
    if (dry) return { ok: true, cost, key };
    if (!sim.money.canAfford(cost)) return { ok: false, error: ERR.NO_MONEY, cost, key };

    net.maint[d.mode] -= d.maint;
    const nets = dropNodes(ids.slice(), hang.edges);
    for (let k = 0; k < d.tiles.length; k++) {
      const ti = d.tiles[k], x = ti % N, y = (ti / N) | 0;
      if (world.occ[ti] === OCC.DEPOT && world.occId[ti] === id) clearOcc(state, x, y);
      markTileDirty(state, 'net', x, y);
    }
    tableRemove(net.depots, id);
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    if (nets & 1) ctx.changed(NET.ROAD, d.tx - 1, d.ty - 1, d.tx + d.w, d.ty + d.h);
    if (nets & 2) ctx.changed(NET.RAIL, d.tx - 1, d.ty - 1, d.tx + d.w, d.ty + d.h);
    state.ver.depots++;
    sim.emit('depot:removed', { id });
    return { ok: true, cost, key };
  }

  function removeDepotCommand(cmd) {
    const r = removeDepot(cmd.depot | 0, !!cmd.dryRun);
    return r.ok ? ok({ cost: r.cost }) : fail(r.error, null, { cost: r.cost });
  }

  ctx.platformEndOpen = platformEndOpen;
  ctx.hookNewNode = hookNewNode;
  ctx.inherit = inherit;
  ctx.removeStation = removeStation;

  return {
    footprint, buildStation, extendStation, renameStation, removeStation, removeStationCommand,
    buildDepot, removeDepot, removeDepotCommand,
  };
}
