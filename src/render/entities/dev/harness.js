// render-entities harness: see harness.html for the URL options. window.__h is the automation handle.

import { createRenderCore } from '../../core/index.js';
import { createEntityRenderer } from '../index.js';
import { Events } from '../../../sim/core/events.js';
import { TILE, BODY, MODE, NET, TRACTION, CARGO, route8, heightAt, eraOf, markTileDirty } from '../../../sim/core/index.js';
import { newGame } from '../../../sim/index.js';
import { RFLAG, RENDER_STRIDE } from '../../../sim/vehicles/index.js';
import { Geo } from '../geom.js';
import { buildVehicleModel } from '../vmodels.js';

const q = new URLSearchParams(location.search);
const canvas = document.getElementById('view'), hud = document.getElementById('hud');
const app = { bus: new Events(), settings: { quality: q.get('quality') || 'high' }, sim: null };
const h = window.__h = { ready: false, error: null, app, frames: 0, log: [] };
const log = (...a) => { h.log.push(a.join(' ')); };

const CAT = {
  road: ['horse_coach', 'horse_cart', 'bus', 'coachbus', 'truck_box', 'truck_bulk', 'truck_tank', 'truck_flat', 'truck_reefer'],
  tram: ['tram', 'tram_articulated'],
  railv: ['loco_steam', 'loco_steam_tender', 'loco_diesel', 'loco_electric', 'mu_diesel', 'mu_electric', 'hst_head', 'hst_car', 'coach', 'wagon_box', 'wagon_open', 'wagon_hopper', 'wagon_tank', 'wagon_flat', 'wagon_stake', 'wagon_reefer'],
  water: ['boat_river', 'steamer', 'cargo_ship', 'tanker_ship', 'ferry', 'hydrofoil'],
  air: ['plane_biplane', 'plane_prop', 'plane_prop_large', 'plane_jet', 'plane_jet_large', 'plane_cargo'],
};
const MODE_OF = {};
for (const b of CAT.road) MODE_OF[b] = MODE.ROAD;
for (const b of CAT.tram) MODE_OF[b] = MODE.TRAM;
for (const b of CAT.railv) MODE_OF[b] = MODE.RAIL;
for (const b of CAT.water) MODE_OF[b] = MODE.WATER;
for (const b of CAT.air) MODE_OF[b] = MODE.AIR;
const LIVERIES = [0x2f5f8f, 0x8a2a22, 0x2f6b4a, 0xc2a23a, 0x6b4fa8, 0xd0802a, 0x3a3d41, 0xe8e4da];
const LINE_COLORS = [0xe23b2e, 0x2a8fd0, 0x35c25a, 0xf2c14e, 0xb05cd6];

try {
  const core = app.core = h.core = createRenderCore(app, { canvas });
  const ent = app.entities = h.entities = createEntityRenderer(app);
  const sim = app.sim = h.sim = newGame({ seed: Number(q.get('seed')) || 7, options: { size: Number(q.get('size')) || 128, climate: Number(q.get('climate')) || 0, startYear: Number(q.get('year')) || 1950, sandbox: true, townCount: 6, hilliness: Number(q.get('hills') || 0.15), water: Number(q.get('water') || 0.35) } });
  const st = sim.state, N = st.world.size;

  // ------------------------------------------------------------------ build a little network
  const towns = st.towns.filter(Boolean).sort((a, b) => b.pop - a.pop);
  const A = towns[0];
  let B = towns[1] || towns[0];
  for (const t of towns) if (t !== A && Math.hypot(t.tx - A.tx, t.ty - A.ty) < Math.hypot(B.tx - A.tx, B.ty - A.ty)) B = t;
  const ex = (cmd) => { const r = sim.exec(cmd); if (!r.ok) log('fail', cmd.type, r.error, r.message || ''); return r; };
  const dry = (cmd) => cmd.type !== 'nope' && sim.exec(Object.assign({}, cmd, { dryRun: true })).ok;
  /** Try cmd(tx, ty, rot) at tiles spiralling out from (cx, cy); build the first that works. */
  function tryAround(cx, cy, maxR, rots, make) {
    for (let r = 0; r <= maxR; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const tx = cx + dx, ty = cy + dy;
        if (tx < 2 || ty < 2 || tx >= N - 2 || ty >= N - 2) continue;
        for (const rot of rots) { const c = make(tx, ty, rot); if (dry(c)) return ex(c); }
      }
    }
    return null;
  }
  /** First of several start / end variants whose dry run passes. */
  function linkBuild(base, ax, ay, bx, by, spread) {
    for (let k = 0; k < 120; k++) {
      const a0 = k * 2.39996, r = (k % 12) * spread / 12;
      const sx = Math.round(ax + Math.cos(a0) * r), sy = Math.round(ay + Math.sin(a0) * r);
      const tx = Math.round(bx + Math.cos(a0 * 1.7) * r), ty = Math.round(by + Math.sin(a0 * 1.7) * r);
      for (const diag of [false, true]) {
        const c = Object.assign({ path: route8(sx, sy, tx, ty, diag) }, base);
        if (dry(c)) return ex(c);
      }
    }
    log('no link for', base.type);
    return { ok: false };
  }
  let road = { ok: false };
  for (let k = 0; k < 8 && !road.ok; k++) for (let len = 22; len >= 10 && !road.ok; len -= 4) { const dx = [1, 1, 0, -1, -1, -1, 0, 1][k], dy = [0, 1, 1, 1, 0, -1, -1, -1][k]; const c = { type: 'road.build', path: [[A.tx, A.ty], [A.tx + dx * len, A.ty + dy * len]], roadType: 'country', bridge: 'auto' }; if (dry(c)) road = ex(c); }
  h.towns = [A.id, B.id];
  const railOut = (x0, y, dx, len) => ({ type: 'rail.build', path: [[x0, y], [x0 + dx * len, y]], railType: 'rail', elec: st.calendar.year >= 1900, bridge: 'auto' });
  const ts1 = tryAround(A.tx + 14, A.ty + 12, 40, [0], (tx, ty, rot) => (dry(railOut(tx + 10, ty, 1, 18)) && dry(railOut(tx - 1, ty, -1, 12)) ? { type: 'station.build', kind: 'train_station', tx, ty, rot, platforms: 3, length: 10, cargo: 2 } : { type: 'nope' }));
  const s1o = ts1 && ts1.ok ? st.net.stations[ts1.station] : null;
  h.stations = {};
  let railPath = null;
  if (s1o) {
    h.stations.train1 = s1o.id;
    const t0 = s1o.terminals[0];
    const nA = st.net.nodes[t0.nodes[0]], nB = st.net.nodes[t0.nodes[t0.nodes.length - 1]];
    // Track out of both platform ends, as far as the land allows.
    let endB = null, endA = null;
    for (let len = 40; len >= 6 && !endB; len -= 2) for (const dy of [0, len >> 1, -(len >> 1)]) { const c = { type: 'rail.build', path: dy ? [[nB.tx, nB.ty], [nB.tx + (len >> 1), nB.ty], [nB.tx + (len >> 1) + Math.abs(dy), nB.ty + dy]] : [[nB.tx, nB.ty], [nB.tx + len, nB.ty]], railType: 'rail', elec: st.calendar.year >= 1900, bridge: 'auto' }; if (dry(c)) { const r = ex(c); if (r.ok) { endB = r.endNode; break; } } }
    for (let len = 30; len >= 6 && !endA; len -= 2) { const c = { type: 'rail.build', path: [[nA.tx, nA.ty], [nA.tx - len, nA.ty]], railType: 'rail', elec: st.calendar.year >= 1900, bridge: 'auto' }; if (dry(c)) { const r = ex(c); if (r.ok) endA = r.endNode; } }
    if (endA && endB) {
      const p = sim.api.network.findPath(MODE.RAIL, endA, endB, {});
      if (p) {
        railPath = p;
        const k = p.edges.length - 6;
        ex({ type: 'signal.build', edge: p.edges[k], ab: true, kind: 1 });
        ex({ type: 'signal.build', edge: p.edges[k - 3], ab: false, kind: 2 });
      } else log('no rail path');
    } else log('rail ends', endA, endB);
  }
  // Roadside stops and road facilities along the road between the towns.
  const roadTiles = road && road.ok && road.preview ? road.preview.tiles : [];
  let busDone = false, truckDone = false, depotDone = false, tramDepot = false;
  for (let i = 4; i < roadTiles.length && !(busDone && truckDone && depotDone); i += 3) {
    const t = roadTiles[i], tx = t % N, ty = (t / N) | 0;
    if (!busDone && dry({ type: 'station.build', kind: 'bus_stop', tx, ty })) { const r = ex({ type: 'station.build', kind: 'bus_stop', tx, ty }); busDone = r.ok; if (r.ok) h.stations.bus = r.station; continue; }
    if (!truckDone) { const r = tryAround(tx, ty, 3, [0, 1, 2, 3], (x, y, rot) => ({ type: 'station.build', kind: 'truck_station', tx: x, ty: y, rot, bays: 3 })); if (r && r.ok) { truckDone = true; h.stations.truck = r.station; continue; } }
    if (!depotDone) { const r = tryAround(tx, ty, 2, [0, 1, 2, 3], (x, y, rot) => ({ type: 'depot.build', mode: MODE.ROAD, tx: x, ty: y, rot })); if (r && r.ok) depotDone = true; }
  }
  // Tram track on a town street plus a tram stop and depot.
  const tramRoad = linkBuild({ type: 'road.build', roadType: 'street_m', tram: 2 }, A.tx - 14, A.ty - 10, A.tx - 2, A.ty - 10, 8);
  if (tramRoad.ok) {
    for (const t of (tramRoad.preview && tramRoad.preview.tiles) || []) { const tx = t % N, ty = (t / N) | 0; if (dry({ type: 'station.build', kind: 'tram_stop', tx, ty })) { const r = ex({ type: 'station.build', kind: 'tram_stop', tx, ty }); if (r.ok) { h.stations.tram = r.station; break; } } }
    const t = ((tramRoad.preview && tramRoad.preview.tiles) || [])[2];
    if (t !== undefined) { const r = tryAround(t % N, (t / N) | 0, 3, [0, 1, 2, 3], (x, y, rot) => ({ type: 'depot.build', mode: MODE.TRAM, tx: x, ty: y, rot })); tramDepot = !!(r && r.ok); }
  }
  if (railPath) {
    const n = st.net.nodes[railPath.nodes[(railPath.nodes.length * 0.3) | 0]];
    tryAround(n.tx, n.ty, 3, [0, 1, 2, 3], (x, y, rot) => ({ type: 'depot.build', mode: MODE.RAIL, tx: x, ty: y, rot }));
  }
  // Harbour and shipyard at the nearest navigable water, airport on open land.
  let wx = -1, wy = -1;
  for (let r = 0; r < N && wx < 0; r += 2) for (let k = 0; k < 64 && wx < 0; k++) { const a = k / 64 * Math.PI * 2, x = Math.round(A.tx + Math.cos(a) * r), y = Math.round(A.ty + Math.sin(a) * r); if (x > 3 && y > 3 && x < N - 4 && y < N - 4 && st.world.nav[y * N + x]) { wx = x; wy = y; } }
  if (wx >= 0) {
    const hb = tryAround(wx, wy, 10, [0, 1, 2, 3], (x, y, rot) => ({ type: 'station.build', kind: 'harbour', tx: x, ty: y, rot, docks: 2, cargo: 2 }));
    if (hb && hb.ok) h.stations.harbour = hb.station;
    tryAround(wx, wy, 12, [0, 1, 2, 3], (x, y, rot) => ({ type: 'depot.build', mode: MODE.WATER, tx: x, ty: y, rot }));
    h.water = { tx: wx, ty: wy };
  }
  if (st.calendar.year >= 1920) {
    const size = st.calendar.year >= 1975 ? 1 : 0;
    const ap = tryAround(B.tx - 20, B.ty - 14, 26, [0, 1], (x, y, rot) => ({ type: 'station.build', kind: 'airport', tx: x, ty: y, rot, size, cargo: 2 }));
    if (ap && ap.ok) {
      h.stations.airport = ap.station;
      const a = st.net.stations[ap.station];
      tryAround(a.tx + a.w + 1, a.ty, 3, [0, 1, 2, 3], (x, y, rot) => ({ type: 'depot.build', mode: MODE.AIR, tx: x, ty: y, rot }));
    }
  }
  log('built', JSON.stringify(h.stations), 'tramDepot', tramDepot);

  // Waiting freight for the cargo piles, fake lines for the ribbons, flows for the flow layer.
  const econ = st.econ;
  for (const key of ['train1', 'truck', 'harbour', 'airport']) {
    const id = h.stations[key];
    if (!id) continue;
    const se = econ.stations[id] || (econ.stations[id] = { waiting: [], count: 0, byCargo: new Array(CARGO.length).fill(0), rating: 0.5, lastVisit: 0, in: 0, out: 0, lost: 0, lastIn: 0, lastOut: 0, lastLost: 0 });
    const put = (c, n) => { se.byCargo[c] += n; se.count += n; };
    put(2, 90); put(1, 50); put(4, 30); put(12, 40); put(6, 20); put(19, 25); put(5, 35);
  }
  const stIds = Object.values(h.stations);
  const polyCache = {};
  function polyFor(lineId) {
    if (polyCache[lineId]) return polyCache[lineId];
    const line = st.lines[lineId];
    const pts = [];
    if (line && line.mode === MODE.RAIL && railPath) {
      for (const pass of [railPath.nodes, Array.from(railPath.nodes).reverse()]) for (const id of pass) { const nd = st.net.nodes[id]; pts.push((nd.tx + 0.5) * TILE, nd.y, (nd.ty + 0.5) * TILE); }
    } else if (line) {
      for (const sp of line.stops.concat(line.stops.slice(0, 1))) { const s = st.net.stations[sp.station]; if (s) pts.push(s.x, s.y, s.z); }
    }
    return (polyCache[lineId] = new Float32Array(pts));
  }
  if (h.stations.train1 && h.stations.train2) {
    st.lines[1] = { id: 1, name: 'Harness rail', color: LINE_COLORS[0], mode: MODE.RAIL, stops: [{ station: h.stations.train1, terminal: -1, load: 0, unload: 0 }, { station: h.stations.train2, terminal: -1, load: 0, unload: 0 }], vehicles: [], valid: true, classMask: 7 };
  }
  if (stIds.length >= 3) st.lines[2] = { id: 2, name: 'Harness road', color: LINE_COLORS[1], mode: MODE.ROAD, stops: stIds.slice(0, 3).map((s) => ({ station: s, terminal: -1, load: 0, unload: 0 })), vehicles: [], valid: true, classMask: 1 };
  st.ver.lines++;
  econ.flows = [];
  for (let i = 0; i < stIds.length; i++) for (let j = 0; j < stIds.length; j++) if (i !== j && (i + j) % 2 === 0) econ.flows.push({ from: stIds[i], to: stIds[j], line: 1, cargo: [0, 2, 12, 19, 21][(i * 3 + j) % 5], n: 20 + ((i * 37 + j * 11) % 300) });

  // ------------------------------------------------------------------ fake vehicle feed
  const models = [];
  const geo = new Geo({ tint: true });
  for (const body of BODY) {
    for (let era = 0; era < 5; era++) {
      geo.reset();
      const info = buildVehicleModel(geo, body, era);
      models.push({ idx: models.length, key: body + '_' + era, name: body, body, era, mode: MODE_OF[body], lenM: info.L, color: LIVERIES[(models.length * 3) % LIVERIES.length], traction: /steam|steamer|boat_river|cargo|tanker|ferry/.test(body) && era <= 2 ? TRACTION.STEAM : TRACTION.DIESEL, kind: 'x' });
    }
  }
  const R = { count: 0, cap: 0, cur: null, prev: null, model: null, veh: null, color: null, flags: null, ver: 1 };
  const parts = [];      // {vid, model, x, y, z, h, pitch, line}
  const showOrigins = {};
  const used = new Uint8Array(N * N);
  function findFlat(cx, cy, w, hgt, wantWater) {
    let best = null, bestS = Infinity;
    for (let y = 4; y < N - hgt - 4; y += 3) for (let x = 4; x < N - w - 4; x += 3) {
      let s = 0, wet = 0;
      for (let k = 0; k < 40; k++) {
        const tx = x + ((k * 7) % w), ty = y + ((k * 13) % hgt), ti = ty * N + tx;
        wet += st.world.water[ti] ? 1 : 0;
        if (st.world.occ[ti]) s += 3;
        if (used[ti]) s += 1000;
        s += Math.abs(heightAt(st.world, (tx + 0.5) * TILE, (ty + 0.5) * TILE) - heightAt(st.world, (x + 0.5) * TILE, (y + 0.5) * TILE));
      }
      if (wantWater ? wet < 30 : wet > 0) continue;
      s += Math.hypot(x - cx, y - cy) * 0.05;
      if (s < bestS) { bestS = s; best = { tx: x, ty: y }; }
    }
    return best;
  }
  let vid = 1;
  for (const cat of ['road', 'tram', 'railv', 'water', 'air']) {
    const bodies = CAT[cat];
    const water = cat === 'water';
    const rowGap = water ? 30 : cat === 'air' ? 60 : 9, colGap = water ? 110 : cat === 'air' ? 75 : cat === 'railv' ? 32 : 20;
    const w = Math.ceil(colGap * 5 / TILE) + 2, hh = Math.ceil(rowGap * bodies.length / TILE) + 2;
    const o = findFlat(A.tx + 30, A.ty, w, hh, water);
    if (!o) { log('no place for', cat); continue; }
    // Clear the trees off the showroom (harness only) and keep later showrooms away from it.
    for (let y = o.ty - 2; y < o.ty + hh + 2; y++) for (let x = o.tx - 2; x < o.tx + w + 2; x++) { if (x < 0 || y < 0 || x >= N || y >= N) continue; const ti = y * N + x; used[ti] = 1; if (st.world.forest[ti]) { st.world.forest[ti] = 0; markTileDirty(st, 'forest', x, y); } }
    st.ver.forest++;
    showOrigins[cat] = { x: (o.tx + 0.5) * TILE + colGap * 2.5, z: (o.ty + 0.5) * TILE + rowGap * bodies.length / 2, dist: Math.max(colGap * 5, rowGap * bodies.length) * 0.9 };
    bodies.forEach((body, row) => {
      for (let era = 0; era < 5; era++) {
        const m = models.find((mm) => mm.body === body && mm.era === era);
        const x = (o.tx + 0.5) * TILE + era * colGap, z = (o.ty + 0.5) * TILE + row * rowGap;
        const y = water ? 0 : heightAt(st.world, x, z) + (cat === 'air' && era >= 3 && row % 2 ? 40 : 0);
        parts.push({ vid: vid++, model: m.idx, x, y, z, h: 0, pitch: 0, line: LINE_COLORS[row % LINE_COLORS.length], smoke: true });
      }
    });
  }
  // A moving train (loco + wagons) on the built track and a bus on the road.
  const movers = [];
  if (railPath) {
    const loco = models.find((m) => m.body === 'loco_steam_tender' && m.era === eraOf(st.calendar.year)) || models.find((m) => m.body === 'loco_diesel');
    const wagons = ['wagon_box', 'wagon_open', 'wagon_tank', 'coach'].map((b) => models.find((m) => m.body === b && m.era === Math.min(4, eraOf(st.calendar.year))));
    const units = [loco, ...wagons];
    const id = vid++;
    let off = 0;
    for (const u of units) { parts.push({ vid: id, model: u.idx, x: 0, y: 0, z: 0, h: 0, pitch: 0, line: LINE_COLORS[0], smoke: u === loco, path: railPath, back: off + u.lenM / 2 }); off += u.lenM + 0.6; }
    movers.push({ path: railPath, s: 40, v: 18 });
    h.trainVehicle = id;
  }
  R.cap = parts.length; R.count = parts.length;
  R.cur = new Float32Array(R.cap * RENDER_STRIDE); R.prev = new Float32Array(R.cap * RENDER_STRIDE);
  R.model = new Uint16Array(R.cap); R.veh = new Int32Array(R.cap); R.color = new Uint32Array(R.cap); R.flags = new Uint8Array(R.cap);
  const starts = {};
  parts.forEach((p, i) => {
    R.model[i] = p.model; R.veh[i] = p.vid; R.color[i] = p.line;
    R.flags[i] = RFLAG.VISIBLE | RFLAG.LOADED | (p.smoke ? RFLAG.SMOKE | RFLAG.MOVING : 0) | ((i % 3) === 2 ? 0 : 0);
    if (i % 4 === 3 && !p.path) R.flags[i] &= ~RFLAG.LOADED;
    const o = i * RENDER_STRIDE;
    R.cur[o] = p.x; R.cur[o + 1] = p.y; R.cur[o + 2] = p.z; R.cur[o + 3] = p.h;
    if (!(p.vid in starts)) starts[p.vid] = i;
  });
  R.prev.set(R.cur);
  /** Position at arc length s along a path (rail node centres). */
  function along(path, s, out) {
    const cum = path.cum, nodes = path.nodes;
    if (s < 0) s = 0; if (s > path.total) s = path.total;
    let k = 0; while (k < cum.length - 2 && cum[k + 1] < s) k++;
    const a = st.net.nodes[nodes[k]], b = st.net.nodes[nodes[k + 1]];
    const t = (s - cum[k]) / Math.max(1e-6, cum[k + 1] - cum[k]);
    const ax = (a.tx + 0.5) * TILE, az = (a.ty + 0.5) * TILE, bx = (b.tx + 0.5) * TILE, bz = (b.ty + 0.5) * TILE;
    out.x = ax + (bx - ax) * t; out.z = az + (bz - az) * t; out.y = a.y + (b.y - a.y) * t;
    out.h = Math.atan2(bz - az, bx - ax);
    out.pitch = Math.atan2(b.y - a.y, Math.hypot(bx - ax, bz - az));
    return out;
  }
  const tmp = { x: 0, y: 0, z: 0, h: 0, pitch: 0 };
  function stepVehicles(dt) {
    R.prev.set(R.cur);
    for (const m of movers) { m.s += m.v * dt; if (m.s > m.path.total - 5) m.s = 40; }
    parts.forEach((p, i) => {
      if (!p.path) return;
      const m = movers[0];
      along(p.path, m.s - p.back, tmp);
      const o = i * RENDER_STRIDE;
      R.cur[o] = tmp.x; R.cur[o + 1] = tmp.y; R.cur[o + 2] = tmp.z; R.cur[o + 3] = tmp.h; R.cur[o + 4] = tmp.pitch;
    });
  }
  const realVehicles = sim.api.vehicles;
  sim.api.vehicles = Object.assign({}, realVehicles, {
    models, render: R,
    modelByKey: (k) => models.find((m) => m.key === k) || null,
    partStart: (id) => (id in starts ? starts[id] : -1),
    linePolyline: (id) => polyFor(id),
  });

  // ------------------------------------------------------------------ attach and frame the view
  core.attach(sim);
  ent.attach(sim);
  const show = q.get('show') || 'town';
  function look(x, z, dist, yaw = 0.6, pitch = 0.75) { core.rig.setState({ x, z, dist, yaw, pitch }); }
  h.look = look;
  h.showOrigins = showOrigins;
  const sx = (id) => st.net.stations[id];
  if (showOrigins[show]) { const o = showOrigins[show]; look(o.x, o.z, o.dist, 0.5, 0.65); }
  else if (show === 'stations' && h.stations.train1) { const s = sx(h.stations.train1); look(s.x, s.z, 260, 0.9, 0.6); }
  else if (show === 'rail' && railPath) { const n = st.net.nodes[railPath.nodes[(railPath.nodes.length / 2) | 0]]; look((n.tx + 0.5) * TILE, (n.ty + 0.5) * TILE, 300, 0.7, 0.6); }
  else if (show === 'harbour' && h.stations.harbour) { const s = sx(h.stations.harbour); look(s.x, s.z, 200, 0.8, 0.7); }
  else if (show === 'airport' && h.stations.airport) { const s = sx(h.stations.airport); look(s.x, s.z, 600, 0.5, 0.75); }
  else if (show === 'truck' && h.stations.truck) { const s = sx(h.stations.truck); look(s.x, s.z, 140, 0.8, 0.7); }
  else if (show === 'tramstop' && h.stations.tram) { const s = sx(h.stations.tram); look(s.x, s.z, 120, 0.8, 0.7); }
  else if (show === 'lines') { core.layers.set('lines'); look((A.tx + B.tx) / 2 * TILE, (A.ty + B.ty) / 2 * TILE, 1300, 0.4, 1.1); }
  else if (show === 'flows') { core.layers.set('flows'); look((A.tx + B.tx) / 2 * TILE, (A.ty + B.ty) / 2 * TILE, 1400, 0.4, 1.0); }
  else if (show === 'catchment' && h.stations.train1) { const s = sx(h.stations.train1); ent.setCatchment(s.id); look(s.x, s.z, 500, 0.6, 1.0); }
  else if (show === 'ghost') {
    const cx = A.tx - 10, cy = A.ty - 12;
    const r1 = sim.exec({ type: 'rail.build', path: route8(cx, cy, cx + 22, cy + 9), railType: 'rail', dryRun: true });
    const r2 = sim.exec({ type: 'station.build', kind: 'train_station', tx: cx + 3, ty: cy - 6, rot: 0, platforms: 2, length: 10, dryRun: true });
    const merged = { tiles: [...(r1.preview ? r1.preview.tiles : []), ...(r2.preview ? r2.preview.tiles : [])], bad: [...(r1.preview ? r1.preview.bad : []), ...(r2.preview ? r2.preview.bad : [])], segs: r1.preview ? r1.preview.segs : [], boxes: r2.preview ? r2.preview.boxes : [] };
    ent.setGhost(merged, r1.ok && r2.ok);
    h.ghost = { rail: r1.ok, station: r2.ok, tiles: merged.tiles.length, segs: merged.segs.length / 8, boxes: merged.boxes.length / 7 };
    look((cx + 11) * TILE, (cy + 2) * TILE, 380, 0.6, 0.85);
  } else if (show === 'select' && h.trainVehicle) {
    ent.setHighlight({ kind: 'vehicle', id: h.trainVehicle });
    look((A.tx + 0.5) * TILE, (A.ty + 0.5) * TILE, 300);
  } else look((A.tx + 0.5) * TILE, (A.ty + 0.5) * TILE, 380, 0.6, 0.7);
  if (q.get('cam')) { const c = q.get('cam').split(',').map(Number); core.rig.setState({ x: c[0], z: c[1], dist: c[2], yaw: c[3], pitch: c[4] }); }

  // ------------------------------------------------------------------ automation helpers
  h.stats = () => Object.assign({ ready: h.ready, frames: h.frames, entities: Object.assign({}, ent.stats), entReady: ent.ready }, core.stats);
  h.pick = (x, y) => ent.pick(x, y);
  /** Pick at the screen position of a world point. */
  h.pickWorld = (x, y, z) => { const p = core.project(x, y, z); const r = canvas.getBoundingClientRect(); return ent.pick(r.left + p.x, r.top + p.y); };
  h.pickStation = (key) => { const s = sx(h.stations[key]); return s ? h.pickWorld(s.x, s.y + 2, s.z) : null; };
  h.frameMs = [];
  canvas.addEventListener('pointermove', (e) => { h.hover = ent.pick(e.clientX, e.clientY); });

  let last = performance.now(), hudT = 0;
  function frame(t) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.25, Math.max(0, (t - last) / 1000)); last = t;
    stepVehicles(dt);
    core.update(dt);
    const t0 = performance.now();
    ent.update(dt, 1);
    const t1 = performance.now();
    core.render();
    h.frames++;
    if (h.frameMs.length > 300) h.frameMs.shift();
    h.frameMs.push(t1 - t0);
    if (core.ready && ent.ready && h.frames > 10) h.ready = true;
    hudT += dt;
    if (hudT > 0.5) {
      hudT = 0;
      const s = core.stats, e = ent.stats;
      hud.textContent = `${s.fps.toFixed(0)} fps  ${s.drawCalls} calls  ${(s.triangles / 1000).toFixed(0)}k tris  ${s.tier}\nentities: ${e.chunkMeshes} chunk meshes, ${e.instances} inst, ${e.vehicles} veh, ${e.pools} pools, ${e.labels} labels\nupdate ${(t1 - t0).toFixed(2)} ms  hover ${h.hover ? h.hover.kind + ' ' + h.hover.id : '-'}`;
    }
  }
  requestAnimationFrame(frame);
} catch (e) {
  h.error = String((e && e.stack) || e);
  console.error(e);
}