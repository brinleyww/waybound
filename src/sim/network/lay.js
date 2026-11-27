// Free-form construction: 'road.lay' / 'rail.lay' draw one curve between two world points at any
// angle. The curve is a straight, a circular arc tangent to the way it continues, or (tangents at
// both ends) a cubic; it is cut into short chords whose ends become ordinary graph nodes with real
// positions, so vehicles, signals and pathfinding treat it like any other road or track.
//
// The grade follows the terrain, smoothed and held to the type's maximum slope; where the ground
// falls away or rises too far the stretch becomes a bridge or a tunnel. Where the curve meets its own
// network it joins it (junction or switch), where it meets the other one it makes a level crossing.

import {
  TILE, NET, LVL, OCC, OWNER, LEDGER, ERR, WATER, HEIGHT_STEP, TERRAFORM_MAX_STEP,
  ROAD_TYPES, RAIL_TYPES, BRIDGE_TYPES, TUNNEL, TRAM, BRIDGE_MIN_CLEARANCE, TUNNEL_MIN_COVER,
  BUS_LANE_YEAR, TRAM_TRACK_YEAR, TRAM_WIRE_YEAR, CATENARY_YEAR,
  ok, fail, heightAt, inBuildBounds, isVertexLocked,
} from '../core/index.js';
import { PART, WATER_DECK, emptyPreview } from './util.js';

/** Chord length of the pieces a curve is cut into (m). */
const STEP_ROAD = 8, STEP_RAIL = 10;
/** An end point this close to a node of the same network joins it (m). */
export const LAY_SNAP = 9;
/** A point of the curve this close to a node it passes merges with it (m): less than a track spacing. */
const MERGE = 2.6;
const MIN_LEN = 4, MAX_LEN = 3000;
/** Tightest curve by type key (m). */
const MIN_RADIUS = { dirt: 10, country: 12, country_paved: 25, street_s: 10, street_m: 12, street_l: 16, highway: 70, rail: 45, rail_hs: 220 };
const K_GROUND = 0, K_BRIDGE = 1, K_TUNNEL = 2, K_EXIST = 3;
const TAU = Math.PI * 2;

function angDiff(a, b) { let d = (b - a) % TAU; if (d > Math.PI) d -= TAU; else if (d < -Math.PI) d += TAU; return d; }

export function createLayer(ctx, B) {
  const { sim, state, net, G } = ctx;
  const N = G.N, S1 = N + 1;
  const tmp = [];

  function pt(v) { return Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[1]) ? v : null; }

  /** Heading (radians) in which a node's way would continue: opposite its single edge, or the continuation nearest `toward`. */
  function tangentAt(node, toward, need) {
    const edges = net.edges;
    let best = null, bd = need ? Math.PI * 0.5 : Infinity;
    for (let i = 0; i < node.edges.length; i++) {
      const e = edges[node.edges[i]];
      const o = net.nodes[e.a === node.id ? e.b : e.a];
      const cont = Math.atan2(node.z - o.z, node.x - o.x);
      const d = Math.abs(angDiff(cont, toward));
      if (d < bd) { bd = d; best = cont; }
    }
    return best;
  }

  /** Sample the centreline. Fills xs / zs, returns the end heading or NaN when the shape is impossible. */
  function shape(x0, z0, x1, z1, h0, h1, step, xs, zs) {
    xs.length = 0; zs.length = 0;
    const dx = x1 - x0, dz = z1 - z0, d = Math.hypot(dx, dz), chord = Math.atan2(dz, dx);
    if (h0 !== null && h1 !== null) {
      // Cubic through both tangents.
      const k = d * 0.4;
      const ax = x0 + Math.cos(h0) * k, az = z0 + Math.sin(h0) * k, bx = x1 - Math.cos(h1) * k, bz = z1 - Math.sin(h1) * k;
      const n = Math.max(2, Math.ceil(d * 1.15 / step));
      for (let i = 0; i <= n; i++) {
        const t = i / n, u = 1 - t;
        xs.push(u * u * u * x0 + 3 * u * u * t * ax + 3 * u * t * t * bx + t * t * t * x1);
        zs.push(u * u * u * z0 + 3 * u * u * t * az + 3 * u * t * t * bz + t * t * t * z1);
      }
      return h1;
    }
    const rev = h0 === null && h1 !== null;
    // An arc leaving (x0,z0) along h0; with only the end tangent known, build it backwards.
    const sx = rev ? x1 : x0, sz = rev ? z1 : z0, ex = rev ? x0 : x1, ez = rev ? z0 : z1;
    const hs = rev ? h1 + Math.PI : h0, ch = rev ? chord + Math.PI : chord;
    const a = hs === null ? 0 : angDiff(hs, ch);
    if (Math.abs(a) > Math.PI * 0.6) return NaN;
    if (hs === null || Math.abs(a) < 0.004) {
      const n = Math.max(1, Math.ceil(d / step));
      for (let i = 0; i <= n; i++) { xs.push(x0 + dx * i / n); zs.push(z0 + dz * i / n); }
      return chord;
    }
    const R = d / (2 * Math.sin(a)), len = Math.abs(R * 2 * a), n = Math.max(2, Math.ceil(len / step));
    const cx = sx - Math.sin(hs) * R, cz = sz + Math.cos(hs) * R;
    const px = [], pz = [];
    for (let i = 0; i <= n; i++) {
      const th = hs + 2 * a * i / n;
      px.push(cx + Math.sin(th) * R); pz.push(cz - Math.cos(th) * R);
    }
    px[n] = ex; pz[n] = ez;
    if (rev) { px.reverse(); pz.reverse(); }
    for (let i = 0; i <= n; i++) { xs.push(px[i]); zs.push(pz[i]); }
    return rev ? h1 : hs + 2 * a;
  }

  function segCross(ax, az, bx, bz, cx, cz, dx, dz) {
    const rx = bx - ax, rz = bz - az, sx = dx - cx, sz = dz - cz, den = rx * sz - rz * sx;
    if (Math.abs(den) < 1e-9) return -1;
    const t = ((cx - ax) * sz - (cz - az) * sx) / den, u = ((cx - ax) * rz - (cz - az) * rx) / den;
    return t > 0.001 && t < 0.999 && u >= 0 && u <= 1 ? t : -1;
  }

  function plan(netId, cmd) {
    const world = state.world, year = state.calendar.year, nodes = net.nodes, edges = net.edges;
    const isRoad = netId === NET.ROAD;
    const out = {
      ok: false, error: null, message: null, cost: 0, preview: emptyPreview(), owner: cmd.owner === OWNER.TOWN ? OWNER.TOWN : OWNER.PLAYER,
      type: null, oneWay: false, busLane: false, tram: 0, elec: false, lanes: 1, length: 0, bridges: 0, tunnels: 0, volume: 0,
      xs: [], zs: [], g: [], kind: [], sel: [], bt: [], cross: [], vis: [], vys: [], clear: [], buildCost: 0, endHeading: 0, startNode: 0, endNode: 0,
    };
    const bad = (error, message) => { if (!out.error) { out.error = error; out.message = message || null; } return out; };
    const type = B.findType(isRoad ? ROAD_TYPES : RAIL_TYPES, isRoad ? cmd.roadType : cmd.railType);
    // cmd.points: an explicit centreline (used by the parallel tool) instead of a drawn curve.
    const poly = Array.isArray(cmd.points) && cmd.points.length >= 2 && cmd.points.every(pt) ? cmd.points : null;
    const from = poly ? poly[0] : pt(cmd.from), to = poly ? poly[poly.length - 1] : pt(cmd.to);
    if (!type || !from || !to) return bad(ERR.BAD_ARGS);
    out.type = type;
    if (year < type.yearFrom) return bad(ERR.NOT_AVAILABLE);
    if (isRoad) {
      out.oneWay = type.oneWay || !!cmd.oneWay;
      out.lanes = out.oneWay && !type.oneWay ? type.lanes * 2 : type.lanes;
      out.busLane = !!cmd.busLane;
      out.tram = cmd.tram | 0;
      if (out.busLane && (out.lanes < 2 || year < BUS_LANE_YEAR)) return bad(out.lanes < 2 ? ERR.INVALID : ERR.NOT_AVAILABLE, 'Bus lanes need two lanes each way');
      if (out.tram && (!type.tramOk || year < TRAM_TRACK_YEAR)) return bad(type.tramOk ? ERR.NOT_AVAILABLE : ERR.INVALID, 'No tram track on this road');
      if (out.tram === TRAM.ELECTRIC && year < TRAM_WIRE_YEAR) return bad(ERR.NOT_AVAILABLE);
    } else {
      out.elec = !!cmd.elec;
      if (out.elec && year < CATENARY_YEAR) return bad(ERR.NOT_AVAILABLE);
    }

    // Ends: join a node of the same network when one is close.
    // (A parallel line runs within snapping distance of the line it copies: its ends stay free.)
    const sId = poly ? 0 : G.nearestNode(netId, from[0], from[1], LAY_SNAP), eId = poly ? 0 : G.nearestNode(netId, to[0], to[1], LAY_SNAP);
    const sN = nodes[sId] || null, eN = nodes[eId] || null;
    if (sN && sN === eN) return bad(ERR.INVALID, 'Too short');
    const x0 = sN ? sN.x : from[0], z0 = sN ? sN.z : from[1], x1 = eN ? eN.x : to[0], z1 = eN ? eN.z : to[1];
    const d = Math.hypot(x1 - x0, z1 - z0), chord = Math.atan2(z1 - z0, x1 - x0);
    if (d < MIN_LEN) return bad(ERR.INVALID, 'Too short');
    if (d > MAX_LEN && !poly) return bad(ERR.TOO_LONG);
    if (cmd.connect && (!sN || !eN)) return bad(ERR.INVALID, 'Connect joins two existing ' + (isRoad ? 'roads' : 'tracks') + ': start and end on one');
    // tan0 / tan1: the way already there continues like this (what a join is checked against).
    let tan0 = null, tan1 = null;
    if (sN && (!isRoad || sN.edges.length === 1)) tan0 = tangentAt(sN, chord, !isRoad);
    if (eN && (!isRoad || eN.edges.length === 1)) { const t = tangentAt(eN, chord + Math.PI, !isRoad); if (t !== null) tan1 = t + Math.PI; }
    if (!isRoad && sN && sN.edges.length && tan0 === null) return bad(ERR.INVALID, 'Track must leave in line with the track it joins');
    if (!isRoad && eN && eN.edges.length && tan1 === null) return bad(ERR.INVALID, 'Track must arrive in line with the track it joins');
    // h0 / h1: the tangents the new curve is drawn with.
    const ctl = Array.isArray(cmd.controls) && pt(cmd.controls[0]) && pt(cmd.controls[1]) ? cmd.controls : null;
    let h0 = null, h1 = null;
    if (ctl) { h0 = Math.atan2(ctl[0][1] - z0, ctl[0][0] - x0); h1 = Math.atan2(z1 - ctl[1][1], x1 - ctl[1][0]); }
    else if (!cmd.straight && !poly) {
      h0 = Number.isFinite(cmd.heading) ? cmd.heading : tan0;
      h1 = Number.isFinite(cmd.endHeading) ? cmd.endHeading : tan1;
    }

    const xs = out.xs, zs = out.zs, step = isRoad ? STEP_ROAD : STEP_RAIL;
    let hEnd;
    if (poly) {
      for (let i = 0; i < poly.length; i++) { xs.push(poly[i][0]); zs.push(poly[i][1]); }
      xs[0] = x0; zs[0] = z0; xs[xs.length - 1] = x1; zs[zs.length - 1] = z1;
      hEnd = 0;
    } else if (ctl) {
      const est = Math.hypot(ctl[0][0] - x0, ctl[0][1] - z0) + Math.hypot(ctl[1][0] - ctl[0][0], ctl[1][1] - ctl[0][1]) + Math.hypot(x1 - ctl[1][0], z1 - ctl[1][1]);
      if (est > MAX_LEN) return bad(ERR.TOO_LONG);
      const m = Math.max(2, Math.ceil((est + d) * 0.5 / step));
      for (let i = 0; i <= m; i++) {
        const t = i / m, u = 1 - t;
        xs.push(u * u * u * x0 + 3 * u * u * t * ctl[0][0] + 3 * u * t * t * ctl[1][0] + t * t * t * x1);
        zs.push(u * u * u * z0 + 3 * u * u * t * ctl[0][1] + 3 * u * t * t * ctl[1][1] + t * t * t * z1);
      }
      hEnd = h1;
    } else hEnd = shape(x0, z0, x1, z1, h0, h1, step, xs, zs);
    if (tan0 !== null) h0 = tan0;
    if (tan1 !== null) h1 = tan1;
    if (!Number.isFinite(hEnd)) return bad(ERR.INVALID, 'Curve too tight');
    let n = xs.length;
    const kind = out.kind, sel = out.sel, g = out.g, bt = out.bt;
    for (let i = 0; i < n; i++) { kind.push(K_GROUND); sel.push(0); g.push(0); bt.push(-1); }
    sel[0] = sId; sel[n - 1] = eId;
    if (sId) kind[0] = K_EXIST;
    if (eId) kind[n - 1] = K_EXIST;

    // Meet the networks already there: merge with nodes we pass, cross what we cut.
    // (Track never merges by nearness: a turnout runs beside the line it leaves before it parts from it.)
    for (let i = 1; isRoad && i < n - 1; i++) {
      const m = nodes[G.nearestNode(netId, xs[i], zs[i], MERGE, LVL.GROUND)];
      if (m && sel.indexOf(m.id) < 0 && !m.station) { sel[i] = m.id; kind[i] = K_EXIST; xs[i] = m.x; zs[i] = m.z; }
    }
    for (let i = 0; i < n - 1; i++) {
      const cx = Math.floor((xs[i] + xs[i + 1]) * 0.5 / TILE), cz = Math.floor((zs[i] + zs[i + 1]) * 0.5 / TILE);
      for (let ty = cz - 2; ty <= cz + 2; ty++) {
        for (let tx = cx - 2; tx <= cx + 2; tx++) {
          if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
          const list = G.nodesAtTile(ty * N + tx, tmp);
          for (let q = 0; q < list.length; q++) {
            const a = nodes[list[q]];
            if (!a || a.lvl !== LVL.GROUND) continue;
            for (let k = 0; k < a.edges.length; k++) {
              const e = edges[a.edges[k]];
              if (e.a !== a.id || e.lvl !== LVL.GROUND) continue;
              const b = nodes[e.b];
              if (a.id === sel[i] || a.id === sel[i + 1] || b.id === sel[i] || b.id === sel[i + 1]) continue;
              const t = segCross(xs[i], zs[i], xs[i + 1], zs[i + 1], a.x, a.z, b.x, b.z);
              if (t < 0) continue;
              const ix = xs[i] + (xs[i + 1] - xs[i]) * t, iz = zs[i] + (zs[i + 1] - zs[i]) * t;
              const near = Math.hypot(a.x - ix, a.z - iz) <= Math.hypot(b.x - ix, b.z - iz) ? a : b;
              // The point of ours that moves onto the meeting point: an inner one, never an end.
              let j = t < 0.5 ? i : i + 1;
              if (j === 0) j = 1; else if (j === n - 1) j = n - 2;
              if (j <= 0 || j >= n - 1) return bad(ERR.INVALID, 'Too short to cross here');
              if (e.net === netId) {
                if (near.station || e.part === PART.STATION) return bad(ERR.OCCUPIED, 'Cannot cut through a station');
                if (sel.indexOf(near.id) >= 0) continue;
                if (kind[j] === K_EXIST) continue;
                sel[j] = near.id; kind[j] = K_EXIST; xs[j] = near.x; zs[j] = near.z;
              } else {
                if (near.station || near.crossing || e.part) return bad(ERR.OCCUPIED, 'No level crossing possible here');
                if (kind[j] === K_EXIST) return bad(ERR.OCCUPIED, 'No level crossing at a junction');
                if (out.cross.some((c) => c.other === near.id)) continue;
                xs[j] = ix; zs[j] = iz;
                out.cross.push({ i: j, other: near.id });
              }
            }
          }
        }
      }
    }

    // Shape limits.
    const minR = MIN_RADIUS[type.key] || 10;
    let len = 0;
    const seg = [];
    for (let i = 0; i < n - 1; i++) {
      const l = Math.hypot(xs[i + 1] - xs[i], zs[i + 1] - zs[i]);
      if (l < 0.5) return bad(ERR.INVALID, 'Too close to what is already there');
      seg.push(l); len += l;
    }
    for (let i = 0; i <= n - 1; i++) {
      const hin = i === 0 ? h0 : Math.atan2(zs[i] - zs[i - 1], xs[i] - xs[i - 1]);
      const hout = i === n - 1 ? h1 : Math.atan2(zs[i + 1] - zs[i], xs[i + 1] - xs[i]);
      if (hin === null || hout === null) continue;
      const bend = Math.abs(angDiff(hin, hout));
      const l = i === 0 ? seg[0] : i === n - 1 ? seg[n - 2] : (seg[i - 1] + seg[i]) * 0.5;
      const joined = isRoad && (kind[i] === K_EXIST || (i > 0 && kind[i - 1] === K_EXIST) || (i < n - 1 && kind[i + 1] === K_EXIST));
      if (!joined && bend > 0.02 && l / bend < minR * 0.8) return bad(ERR.INVALID, 'Curve too tight (minimum radius ' + minR + ' m)');
      if (!isRoad && bend > 0.8) return bad(ERR.INVALID, 'Curve too tight for track');
    }
    out.length = len;
    out.endHeading = Math.atan2(zs[n - 1] - zs[n - 2], xs[n - 1] - xs[n - 2]);

    // Ground under every point; grade = terrain, smoothed and slope-limited between fixed ends.
    const terr = [], wet = [];
    for (let i = 0; i < n; i++) {
      const tx = Math.floor(xs[i] / TILE), ty = Math.floor(zs[i] / TILE);
      if (tx < 0 || ty < 0 || tx >= N || ty >= N || !inBuildBounds(world, tx, ty)) return bad(ERR.OUT_OF_BOUNDS);
      const ti = ty * N + tx, w = world.water[ti] !== WATER.NONE;
      wet.push(w);
      terr.push(heightAt(world, xs[i], zs[i]));
      g[i] = kind[i] === K_EXIST ? nodes[sel[i]].y : w ? Math.max(terr[i], world.waterY[ti] + WATER_DECK) : terr[i];
      out.preview.tiles.push(ti);
    }
    if (wet[0] && kind[0] !== K_EXIST) return bad(ERR.WATER, 'Start on land');
    if (wet[n - 1] && kind[n - 1] !== K_EXIST) return bad(ERR.WATER, 'End on land');
    const slope = type.maxRise / TILE * (cmd.steep ? 2 : 1);
    const fixed = (i) => i === 0 || i === n - 1 || kind[i] === K_EXIST;
    // Feasible band between the fixed points, then the mean of the lowest and highest
    // slope-limited profiles that hug the (smoothed) terrain inside it: cuts and fills balance.
    const cum = [0];
    for (let i = 0; i < n - 1; i++) cum.push(cum[i] + seg[i]);
    const lo = new Array(n).fill(-Infinity), hi = new Array(n).fill(Infinity);
    for (let a = 0; a < n; a++) {
      if (!fixed(a)) continue;
      for (let i = 0; i < n; i++) {
        const r = Math.abs(cum[i] - cum[a]) * slope;
        if (g[a] - r > lo[i]) lo[i] = g[a] - r;
        if (g[a] + r < hi[i]) hi[i] = g[a] + r;
      }
    }
    for (let i = 0; i < n; i++) if (lo[i] > hi[i] + 0.02) return bad(ERR.TOO_STEEP);
    for (let pass = 0; pass < 3; pass++) for (let i = 1; i < n - 1; i++) if (!fixed(i)) g[i] = (g[i - 1] + 2 * g[i] + g[i + 1]) * 0.25;
    const A = [], Bv = [];
    for (let i = 0; i < n; i++) { const t = g[i] < lo[i] ? lo[i] : g[i] > hi[i] ? hi[i] : g[i]; A.push(t); Bv.push(t); }
    for (let i = 1; i < n; i++) { const m = seg[i - 1] * slope; if (A[i] > A[i - 1] + m) A[i] = A[i - 1] + m; if (Bv[i] < Bv[i - 1] - m) Bv[i] = Bv[i - 1] - m; }
    for (let i = n - 2; i >= 0; i--) { const m = seg[i] * slope; if (A[i] > A[i + 1] + m) A[i] = A[i + 1] + m; if (Bv[i] < Bv[i + 1] - m) Bv[i] = Bv[i + 1] - m; }
    for (let i = 0; i < n; i++) if (!fixed(i)) g[i] = (Math.max(A[i], lo[i]) + Math.min(Bv[i], hi[i])) * 0.5;
    for (let i = 0; i < n - 1; i++) if (Math.abs(g[i + 1] - g[i]) > seg[i] * slope + 0.05) return bad(ERR.TOO_STEEP);

    // Ground, bridge or tunnel.
    for (let i = 1; i < n - 1; i++) {
      if (kind[i] === K_EXIST) continue;
      if (wet[i] || g[i] - terr[i] > BRIDGE_MIN_CLEARANCE) kind[i] = K_BRIDGE;
      else if (terr[i] - g[i] > TUNNEL_MIN_COVER) kind[i] = K_TUNNEL;
    }
    for (let k = 0; k < out.cross.length; k++) if (kind[out.cross[k].i] !== K_GROUND) return bad(ERR.OCCUPIED, 'No level crossing on a bridge or in a tunnel');
    for (let i = 1; i < n - 1;) {
      if (kind[i] !== K_BRIDGE && kind[i] !== K_TUNNEL) { i++; continue; }
      const k0 = kind[i];
      let j = i, span = seg[i - 1], high = 0;
      while (j < n - 1 && kind[j] === k0) { span += seg[j]; const hgt = g[j] - (wet[j] ? terr[j] : terr[j]); if (hgt > high) high = hgt; j++; }
      if (k0 === K_BRIDGE) {
        const id = B.pickBridge(netId, Math.ceil(span / TILE), high, cmd.bridge, year, out);
        if (id < 0) return bad(out.error || ERR.TOO_LONG);
        for (let q = i; q < j; q++) bt[q] = id;
        out.bridges++;
      } else {
        if (year < TUNNEL.yearFrom) return bad(ERR.NOT_AVAILABLE);
        if (span / TILE > (year < TUNNEL.earlyUntil ? TUNNEL.maxLenEarly : TUNNEL.maxLen)) return bad(ERR.TOO_LONG, 'Tunnel too long');
        out.tunnels++;
      }
      i = j;
    }

    // What stands in the way.
    for (let i = 1; i < n - 1; i++) {
      if (kind[i] !== K_GROUND) continue;
      const ti = out.preview.tiles[i], occ = world.occ[ti];
      if (occ === OCC.NONE || occ === OCC.ROAD || occ === OCC.RAIL || occ === OCC.CROSSING) continue;
      if (occ === OCC.BUILDING && cmd.clear) { if (out.clear.indexOf(ti) < 0) out.clear.push(ti); continue; }
      // Leaving a station or depot we start or end at: its own apron is not in the way.
      const id = world.occId[ti];
      if (occ === OCC.STATION && ((sN && sN.station === id) || (eN && eN.station === id))) continue;
      if (occ === OCC.DEPOT && ((sN && sN.depot === id) || (eN && eN.depot === id))) continue;
      out.preview.bad.push(ti); bad(ERR.OCCUPIED);
    }
    if (out.error) return out;

    // Price: every new chord as an edge of this type.
    const spec = { net: netId, type: type.id, lvl: 0, bridge: -1, busLane: out.busLane, tram: out.tram, elec: out.elec, part: 0, free: true, hl: 0, dir: 0, sigAB: 0, sigBA: 0 };
    let base = 0;
    const segs = out.preview.segs, width = isRoad ? type.width : 4;
    for (let i = 0; i < n - 1; i++) {
      const ka = kind[i], kb = kind[i + 1];
      const lvl = ka === K_BRIDGE || kb === K_BRIDGE ? LVL.BRIDGE : ka === K_TUNNEL || kb === K_TUNNEL ? LVL.TUNNEL : LVL.GROUND;
      if (ka === K_EXIST && kb === K_EXIST && G.edgeBetween(sel[i], sel[i + 1])) continue;
      spec.lvl = lvl; spec.bridge = ka === K_BRIDGE ? bt[i] : bt[i + 1]; spec.hl = seg[i];
      base += G.edgeBase(spec);
      segs.push(xs[i], g[i], zs[i], xs[i + 1], g[i + 1], zs[i + 1], width, lvl === LVL.BRIDGE ? 2 : lvl === LVL.TUNNEL ? 3 : isRoad ? 0 : 1);
    }

    // Earthworks: the tiles under the way are benched to the grade.
    const acc = new Map();
    const half = (isRoad ? type.width : 5) * 0.5;
    for (let i = 0; i < n; i++) {
      if (kind[i] !== K_GROUND) continue;
      const hx = i < n - 1 ? xs[i + 1] - xs[i] : xs[i] - xs[i - 1], hz = i < n - 1 ? zs[i + 1] - zs[i] : zs[i] - zs[i - 1];
      const hl = Math.hypot(hx, hz) || 1, rx = -hz / hl, rz = hx / hl;
      for (let s = -1; s <= 1; s++) {
        const tx = Math.floor((xs[i] + rx * half * s) / TILE), ty = Math.floor((zs[i] + rz * half * s) / TILE);
        if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
        const occ = world.occ[ty * N + tx];
        if (occ !== OCC.NONE && s !== 0) continue;
        if (G.tileLocked(ty * N + tx)) continue;
        for (let c = 0; c < 4; c++) {
          const vx = tx + (c & 1), vy = ty + (c >> 1), vi = vy * S1 + vx;
          if (isVertexLocked(world, vx, vy)) continue;
          const a = acc.get(vi);
          if (a) { a[0] += g[i]; a[1]++; } else acc.set(vi, [g[i], 1]);
        }
      }
    }
    const hv = world.heightV, val = new Map(), queue = [];
    for (const [vi, a] of acc) {
      const y = Math.round(a[0] / a[1] / HEIGHT_STEP) * HEIGHT_STEP;
      val.set(vi, y); queue.push(vi);
    }
    const limit = queue.length * 8 + 64;
    for (let q = 0; q < queue.length && queue.length < limit; q++) {
      const vi = queue[q], vx = vi % S1, vy = (vi / S1) | 0, h = val.get(vi);
      for (let dd = 0; dd < 4; dd++) {
        const nx = vx + (dd === 0 ? 1 : dd === 2 ? -1 : 0), ny = vy + (dd === 1 ? 1 : dd === 3 ? -1 : 0);
        if (nx < 0 || ny < 0 || nx > N || ny > N) continue;
        const ni = ny * S1 + nx;
        if (acc.has(ni)) continue;
        const had = val.has(ni), cur = had ? val.get(ni) : hv[ni];
        let y;
        if (cur - h > TERRAFORM_MAX_STEP) y = h + TERRAFORM_MAX_STEP;
        else if (h - cur > TERRAFORM_MAX_STEP) y = h - TERRAFORM_MAX_STEP;
        else continue;
        if (!had && isVertexLocked(world, nx, ny)) continue;
        val.set(ni, y); queue.push(ni);
      }
    }
    for (const [vi, y] of val) if (Math.abs(y - hv[vi]) > 1e-6) { out.vis.push(vi); out.vys.push(y); }
    let earthCost = 0;
    if (out.vis.length) {
      const r = sim.api.world.setVertexHeights(out.vis, out.vys, { dryRun: true, force: true });
      if (!r.ok) return bad(r.error || ERR.INVALID);
      out.volume = r.volume; earthCost = r.cost;
    }
    let clearCost = 0;
    for (let k = 0; k < out.clear.length; k++) {
      const r = sim.exec({ type: 'bulldoze', tx: out.clear[k] % N, ty: (out.clear[k] / N) | 0, dryRun: true });
      if (!r.ok) return bad(r.error || ERR.OCCUPIED);
      clearCost += r.cost || 0;
    }
    out.cost = out.owner === OWNER.TOWN ? 0 : sim.money.price(base) + earthCost + clearCost;
    out.buildCost = out.cost - clearCost;
    out.startNode = sId; out.endNode = eId;
    out.ok = true;
    return out;
  }

  function apply(netId, p) {
    const n = p.xs.length, nodes = net.nodes, ids = [], created = [];
    let x0 = N, y0 = N, x1 = 0, y1 = 0;
    for (let i = 0; i < n; i++) {
      const tx = Math.floor(p.xs[i] / TILE), ty = Math.floor(p.zs[i] / TILE);
      if (tx < x0) x0 = tx; if (ty < y0) y0 = ty; if (tx > x1) x1 = tx; if (ty > y1) y1 = ty;
      if (p.kind[i] === K_EXIST) { ids.push(p.sel[i]); continue; }
      const lvl = p.kind[i] === K_BRIDGE ? LVL.BRIDGE : p.kind[i] === K_TUNNEL ? LVL.TUNNEL : LVL.GROUND;
      const node = G.newNode(netId, tx, ty, p.g[i], lvl, p.owner, p.xs[i], p.zs[i]);
      node.free = true;
      ids.push(node.id);
      if (lvl === LVL.GROUND) { G.claimGround(node); created.push(node.id); }
    }
    for (let i = 0; i < n - 1; i++) {
      if (ids[i] === ids[i + 1] || G.edgeBetween(ids[i], ids[i + 1])) continue;
      const ka = p.kind[i], kb = p.kind[i + 1];
      const lvl = ka === K_BRIDGE || kb === K_BRIDGE ? LVL.BRIDGE : ka === K_TUNNEL || kb === K_TUNNEL ? LVL.TUNNEL : LVL.GROUND;
      G.newEdge({
        net: netId, a: ids[i], b: ids[i + 1], type: p.type.id, lvl, bridge: ka === K_BRIDGE ? p.bt[i] : p.bt[i + 1],
        lanes: p.lanes, oneWay: p.oneWay, busLane: p.busLane, tram: p.tram, elec: p.elec, owner: p.owner,
      });
    }
    for (let k = 0; k < p.cross.length; k++) {
      const c = p.cross[k], mine = nodes[ids[c.i]], other = nodes[c.other];
      if (mine && other && !mine.crossing && !other.crossing) { mine.crossing = other.id; other.crossing = mine.id; }
    }
    if (p.vis.length) {
      ctx.selfTerrain = true;
      sim.api.world.setVertexHeights(p.vis, p.vys, { force: true });
      ctx.selfTerrain = false;
      G.refreshHeights(x0 - 3, y0 - 3, x1 + 3, y1 + 3);
    }
    // The way keeps its planned grade even where the benched ground is a little off.
    for (let i = 0; i < n; i++) if (p.kind[i] === K_GROUND) nodes[ids[i]].y = p.g[i];
    for (let i = 0; i < n; i++) G.touchNode(ids[i]);
    for (let i = 0; i < n; i++) {
      const nd = nodes[ids[i]];
      for (let k = 0; nd && k < nd.edges.length; k++) { const e = net.edges[nd.edges[k]]; G.touchNode(e.a === nd.id ? e.b : e.a); }
    }
    for (let k = 0; k < created.length; k++) if (nodes[created[k]] && ctx.hookNewNode) ctx.hookNewNode(nodes[created[k]]);
    for (let i = 0; i < n; i++) if (p.kind[i] === K_EXIST && ctx.inherit) ctx.inherit(ids[i]);
    ctx.changed(netId, x0, y0, x1, y1);
    return ids;
  }

  function layCommand(netId, cmd) {
    const p = plan(netId, cmd);
    if (!p.ok) return fail(p.error, p.message, { preview: p.preview });
    const info = {
      cost: p.cost, preview: p.preview, length: p.length, cleared: p.clear.length, bridges: p.bridges, tunnels: p.tunnels, earthwork: p.volume,
      startNode: p.startNode, endNode: p.endNode, endHeading: p.endHeading,
      end: [p.xs[p.xs.length - 1], p.zs[p.zs.length - 1]],
    };
    if (cmd.dryRun) return ok(info);
    if (p.owner !== OWNER.TOWN && !sim.money.canAfford(p.cost)) return fail(ERR.NO_MONEY, null, info);
    // Houses in the way go first (each demolition pays for itself and upsets its town).
    for (let k = 0; k < p.clear.length; k++) sim.exec({ type: 'bulldoze', tx: p.clear[k] % N, ty: (p.clear[k] / N) | 0 });
    const ids = apply(netId, p);
    if (p.buildCost) sim.money.spend(LEDGER.CONSTRUCTION, p.buildCost);
    info.startNode = ids[0]; info.endNode = ids[ids.length - 1]; info.nodes = ids;
    return ok(info);
  }

  /**
   * 'road.parallel' / 'rail.parallel': a second way beside an existing one, between the points of
   * that way nearest to `from` and `to`, `spacing` metres to the side of the cursor (`side` +1 / -1,
   * or the side `to` lies on).
   */
  function parallelCommand(netId, cmd) {
    const from = pt(cmd.from), to = pt(cmd.to);
    if (!from || !to) return fail(ERR.BAD_ARGS);
    const nodes = net.nodes, isRoad = netId === NET.ROAD;
    const a = G.nearestNode(netId, from[0], from[1], 40), b = G.nearestNode(netId, to[0], to[1], 60);
    if (!a || !b || a === b) return fail(ERR.INVALID, 'Start and end beside an existing ' + (isRoad ? 'road' : 'track'));
    const api = sim.api.network, mode = isRoad ? 0 : 2;
    const path = api.findPath(mode, a, b) || api.findPath(mode, b, a);
    if (!path || path.nodes.length < 2) return fail(ERR.INVALID, 'The two points are not on one continuous ' + (isRoad ? 'road' : 'track'));
    const list = Array.from(path.nodes);
    if (list[0] !== a) list.reverse();
    const type = B.findType(isRoad ? ROAD_TYPES : RAIL_TYPES, isRoad ? cmd.roadType : cmd.railType);
    const spacing = Number.isFinite(cmd.spacing) ? Math.max(4, Math.min(40, cmd.spacing)) : isRoad ? (type ? type.width + 3 : 12) : 5;
    // Which side: the cursor's, judged at the last piece.
    let side = cmd.side === 1 || cmd.side === -1 ? cmd.side : 0;
    if (!side) {
      const p = nodes[list[list.length - 2]], q = nodes[list[list.length - 1]];
      side = (q.x - p.x) * (to[1] - q.z) - (q.z - p.z) * (to[0] - q.x) >= 0 ? 1 : -1;
    }
    const points = [];
    for (let i = 0; i < list.length; i++) {
      const p = nodes[list[Math.max(0, i - 1)]], q = nodes[list[Math.min(list.length - 1, i + 1)]], c = nodes[list[i]];
      const dx = q.x - p.x, dz = q.z - p.z, l = Math.hypot(dx, dz) || 1;
      const x = c.x - dz / l * spacing * side, z = c.z + dx / l * spacing * side;
      const last = points[points.length - 1];
      if (!last || Math.hypot(x - last[0], z - last[1]) >= 3) points.push([x, z]);
    }
    if (points.length < 2) return fail(ERR.INVALID, 'Too short');
    const sub = Object.assign({}, cmd, { points, from: undefined, to: undefined });
    return layCommand(netId, sub);
  }

  return { layCommand, parallelCommand, plan };
}
