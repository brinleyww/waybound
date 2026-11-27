// render/entities - everything the player builds or that lives on the map, drawn over render-core's world.
// OWNER: render-entities. Contract: SPEC.md sections 9 (renderer <-> sim reading rules), 10.2 (this API), 13.
//
//   chunks.js      per-chunk rebuild bookkeeping (nearest first, budgeted) and LOD hooks
//   network.js     merged road / rail / bridge / tunnel / signal geometry per chunk
//   sites.js       stations, depots and industries merged per chunk (models in stations.js, industries.js,
//                  shared parts in siteparts.js)
//   buildings.js   instanced town buildings per chunk
//   vehicles.js    pooled instanced vehicles per body style and era (models in vmodels.js), smoke puffs
//   piles.js       instanced cargo piles at stations
//   labels.js      name labels from atlas pages
//   overlays.js    ghosts, highlight, catchment, line ribbons, cargo flows
//   geom.js / materials.js   geometry builder and the shared materials

import * as THREE from 'three';
import { TILE, CHUNK, OCC } from '../../sim/core/index.js';
import { createMaterials } from './materials.js';
import { createChunkLayer } from './chunks.js';
import { createNetworkBuilder } from './network.js';
import { createSiteBuilder } from './sites.js';
import { createBuildingBuilder } from './buildings.js';
import { createVehicleLayer } from './vehicles.js';
import { createPiles } from './piles.js';
import { createLabels } from './labels.js';
import { createOverlays } from './overlays.js';

/**
 * @typedef {Object} EntityRef
 * @property {'vehicle'|'station'|'depot'|'industry'|'town'|'building'|'tile'} kind
 * @property {number} id            entity id; building: building index; tile: tile index
 *
 * @typedef {Object} EntityHit
 * @property {'vehicle'|'station'|'depot'|'industry'|'town'|'building'} kind
 * @property {number} id            for 'building' hits also see `town`
 * @property {number} town          building hits: the owning town id (the select tool opens the town window)
 * @property {number} x @property {number} y @property {number} z   world position of the hit
 *
 * @typedef {Object} EntityRenderer
 * @property {(sim:object) => void} attach
 * @property {() => void} detach     dispose all of it
 * @property {(dt:number, alpha:number) => void} update
 * @property {boolean} ready         every chunk near the camera has been built at least once
 * @property {number} buildProgress  0..1 during the initial build
 * @property {(preview:object|null, valid?:boolean) => void} setGhost
 * @property {(ref:EntityRef|null) => void} setHighlight      selection ring / outline; null clears
 * @property {(lines:number[]|'all'|null) => void} setLineOverlay
 * @property {(spec:number|{tx:number,ty:number,w:number,h:number,radius:number}|null) => void} setCatchment
 * @property {(clientX:number, clientY:number) => EntityHit|null} pick
 * @property {(vehicleId:number, out:{x:number,y:number,z:number,heading:number}) => boolean} vehiclePos
 * @property {{instances:number, vehicles:number, chunkMeshes:number, rebuilds:number}} stats
 */

/** Chunks this close to the camera must exist before the renderer reports ready. */
const READY_DIST = 1100;
/** Large stations (airports, long platforms) are only pickable up to this height above their base. */
const FLAT_SITE_PICK_H = 12;

/**
 * @param {object} app   application context; uses app.core (RenderCore) and app.bus
 * @returns {EntityRenderer}
 */
export function createEntityRenderer(app) {
  const core = app.core;
  const bus = app.bus;
  const root = new THREE.Group(); root.name = 'entities-root';
  const overlayRoot = new THREE.Group(); overlayRoot.name = 'entities-overlay';
  let mats = null;
  let sim = null, state = null, N = 0, cps = 0;
  let netB = null, siteB = null, bldB = null;
  let netL = null, siteL = null, bldL = null;
  let vehicles = null, piles = null, labels = null, overlays = null;
  let pickH = null;
  let pendingMax = 0;
  let year = -1;
  const offs = [];

  const stats = { instances: 0, vehicles: 0, chunkMeshes: 0, rebuilds: 0, triangles: 0, labels: 0, pools: 0 };
  const rayScratch = { ox: 0, oy: 0, oz: 0, dx: 0, dy: -1, dz: 0 };
  const groundScratch = { x: 0, y: 0, z: 0, tx: 0, ty: 0, vx: 0, vy: 0, water: false };
  const vhit = { x: 0, y: 0, z: 0, t: 0 };

  function ensureGroups() {
    if (core && core.groups) {
      if (root.parent !== core.groups.entities && core.groups.entities) core.groups.entities.add(root);
      if (overlayRoot.parent !== core.groups.overlay && core.groups.overlay) core.groups.overlay.add(overlayRoot);
    }
    if (!mats) mats = createMaterials();
  }

  // ------------------------------------------------------------------ LOD hooks
  function netLod(mesh, ci, dist, visible, s) {
    mesh.visible = visible;
    if (!visible) return;
    const g = mesh.geometry;
    const full = dist < s.detailDistance;
    g.setDrawRange(0, full ? Infinity : g.userData.baseCount);
    if (mesh.receiveShadow !== s.shadows) mesh.receiveShadow = s.shadows;
    const cast = s.shadows && dist < s.shadowDistance * 1.5;
    if (mesh.castShadow !== cast) mesh.castShadow = cast;
  }
  function siteLod(mesh, ci, dist, visible, s) {
    // Sites can reach well beyond their chunk (airports, long platforms): three.js culls them by their own
    // bounding sphere, this only applies distance.
    const show = dist < core.view.drawDistance + 600;
    mesh.visible = show;
    if (!show) return;
    const g = mesh.geometry;
    g.setDrawRange(0, dist < s.detailDistance ? Infinity : g.userData.baseCount);
    if (mesh.receiveShadow !== s.shadows) mesh.receiveShadow = s.shadows;
    const cast = s.shadows && dist < s.shadowDistance * 2;
    if (mesh.castShadow !== cast) mesh.castShadow = cast;
  }
  const distOf = (ci) => core.view.chunkDist[ci];
  const visOf = (ci) => core.view.chunkVisible[ci] === 1;

  function chunkHasNet(ci) {
    const cx = ci % cps, cy = (ci / cps) | 0, tn = state.net.tileNode, tr = state.net.tileRail, tf = state.world.tflags;
    const x0 = cx * CHUNK, y0 = cy * CHUNK, x1 = Math.min(N, x0 + CHUNK), y1 = Math.min(N, y0 + CHUNK);
    for (let ty = y0; ty < y1; ty++) for (let ti = ty * N + x0, e = ty * N + x1; ti < e; ti++) if (tn[ti] || tr[ti] || (tf[ti] & 3)) return true;
    return false;
  }
  function chunkHasBuildings(ci) {
    const cx = ci % cps, cy = (ci / cps) | 0, occ = state.world.occ;
    const x0 = cx * CHUNK, y0 = cy * CHUNK, x1 = Math.min(N, x0 + CHUNK), y1 = Math.min(N, y0 + CHUNK);
    for (let ty = y0; ty < y1; ty++) for (let ti = ty * N + x0, e = ty * N + x1; ti < e; ti++) if (occ[ti] === OCC.BUILDING) return true;
    return false;
  }

  // ------------------------------------------------------------------ attach / detach
  function attach(s) {
    if (sim) detach();
    ensureGroups();
    sim = s; state = s.state; N = state.world.size; cps = Math.ceil(N / CHUNK);
    pickH = new Float32Array(N * N);
    netB = createNetworkBuilder({ sim, material: mats.net });
    siteB = createSiteBuilder({ state, material: mats.site });
    bldB = createBuildingBuilder({ state, mats, pickH });
    year = state.calendar.year;
    netB.setEra(year);
    siteB.refresh();
    netL = createChunkLayer({ name: 'network', group: root, cps, sources: [state.dirty.net, state.dirty.terrain], build: netB.build, dispose: netB.dispose, lod: netLod, empty: (ci) => !chunkHasNet(ci) });
    siteL = createChunkLayer({ name: 'sites', group: root, cps, sources: [siteB.version, state.dirty.net, state.dirty.terrain], build: siteB.build, dispose: siteB.dispose, lod: siteLod, empty: siteB.isEmpty });
    bldL = createChunkLayer({ name: 'buildings', group: root, cps, sources: [state.dirty.buildings, state.dirty.terrain], build: bldB.build, dispose: bldB.dispose, lod: bldB.lod, empty: (ci) => !chunkHasBuildings(ci) });
    vehicles = createVehicleLayer({ core, mats, group: root });
    vehicles.attach(sim);
    piles = createPiles({ state, mats, group: root, pileSpots: siteB.pileSpots });
    labels = createLabels({ state, group: overlayRoot });
    overlays = createOverlays({ state, mats, group: overlayRoot });
    overlays.setLayer(core.layers ? core.layers.current : 'none');
    pendingMax = 0;
    api.ready = false; api.buildProgress = 0;
    if (bus) {
      offs.push(bus.on('layer:changed', (e) => { if (overlays) overlays.setLayer(e && e.id); }));
      offs.push(bus.on('select', (ref) => { if (overlays) overlays.setHighlight(ref && ref.kind ? ref : null); }));
    }
    offs.push(sim.on('station:added', () => piles && piles.touch()));
    offs.push(sim.on('station:removed', () => piles && piles.touch()));
  }

  function detach() {
    for (const off of offs) { try { off(); } catch (e) { /* listener already gone */ } }
    offs.length = 0;
    if (!sim) return;
    netL.dispose(); siteL.dispose(); bldL.dispose();
    vehicles.dispose(); piles.dispose(); labels.dispose(); overlays.dispose();
    netB = siteB = bldB = netL = siteL = bldL = vehicles = piles = labels = overlays = null;
    pickH = null;
    sim = null; state = null;
    api.ready = false; api.buildProgress = 0;
    stats.instances = 0; stats.vehicles = 0; stats.chunkMeshes = 0; stats.rebuilds = 0; stats.triangles = 0; stats.labels = 0; stats.pools = 0;
  }

  // ------------------------------------------------------------------ per frame
  function update(dt, alpha) {
    if (!sim || !core || core.view.cps !== cps) return;
    const s = core.quality.settings;
    if (state.calendar.year !== year) { year = state.calendar.year; if (netB.setEra(year)) netL.invalidateAll(); }
    siteB.refresh();
    const loading = !core.ready || !api.ready;
    const maxBuilds = loading ? 1e9 : s.chunkBuildsPerFrame;
    const ms = loading ? 6 : 2.5;
    netL.update(distOf, visOf, s, maxBuilds, ms);
    siteL.update(distOf, visOf, s, maxBuilds, ms);
    bldL.update(distOf, visOf, s, maxBuilds, ms);

    const drawnVehicles = vehicles.update(dt, alpha, s);
    piles.update(dt, s, core.view);
    labels.update(core.renderer, s, true);
    overlays.update(dt, sim.api.vehicles, vehiclePos, vehicleLen);

    const pending = netL.pending + siteL.pending + bldL.pending;
    if (pending > pendingMax) pendingMax = pending;
    if (!api.ready) {
      const near = Math.min(netL.nearestPending, siteL.nearestPending, bldL.nearestPending);
      api.buildProgress = pendingMax > 0 ? 1 - pending / pendingMax : 1;
      if (pending === 0 || near > READY_DIST) { api.ready = true; api.buildProgress = 1; }
    }

    let inst = 0;
    for (let k = 0; k < bldL.active.length; k++) { const m = bldL.objects[bldL.active[k]]; if (m && m.visible) inst += m.count; }
    stats.instances = inst + drawnVehicles + piles.instances;
    stats.vehicles = drawnVehicles;
    stats.chunkMeshes = netL.active.length + siteL.active.length + bldL.active.length;
    stats.rebuilds = netL.rebuilds + siteL.rebuilds + bldL.rebuilds;
    stats.triangles = vehicles.triangles;
    stats.labels = labels.count;
    stats.pools = vehicles.pools;
  }

  function vehiclePos(id, out) { return vehicles ? vehicles.vehiclePos(id, out) : false; }
  function vehicleLen(id) {
    const v = state && state.vehicles[id];
    if (!v || !v.units || !v.units.length) return 10;
    const api = sim.api.vehicles, m = api && api.modelByKey ? api.modelByKey(v.units[0]) : null;
    return m && m.lenM > 0 ? m.lenM : 10;
  }

  // ------------------------------------------------------------------ picking
  /** Occupant of a tile as a pick candidate: fills cand and returns true when there is one. */
  const cand = { kind: '', id: 0, town: 0, base: 0, top: 0 };
  function tileCandidate(tx, ty) {
    const ti = ty * N + tx, o = state.world.occ[ti], net = sim.api.network;
    cand.town = 0;
    if (o === OCC.STATION || o === OCC.ROAD || o === OCC.RAIL || o === OCC.CROSSING) {
      const id = o === OCC.STATION ? state.world.occId[ti] : net && net.stationAt ? net.stationAt(tx, ty) : 0;
      const st = id ? state.net.stations[id] : null;
      if (st) {
        let h = siteB.heights.station[id] || 6;
        if (st.w * st.h > 6 && h > FLAT_SITE_PICK_H) h = FLAT_SITE_PICK_H;
        cand.kind = 'station'; cand.id = id; cand.base = st.y - 0.5; cand.top = st.y + h;
        return true;
      }
      return false;
    }
    if (o === OCC.DEPOT) {
      const d = state.net.depots[state.world.occId[ti]];
      if (!d) return false;
      cand.kind = 'depot'; cand.id = d.id; cand.base = d.y - 0.5; cand.top = d.y + (siteB.heights.depot[d.id] || 8);
      return true;
    }
    if (o === OCC.INDUSTRY) {
      const it = state.industries[state.world.occId[ti]];
      if (!it) return false;
      cand.kind = 'industry'; cand.id = it.id; cand.base = it.y - 3; cand.top = it.y + (siteB.heights.industry[it.id] || 12);
      return true;
    }
    if (o === OCC.BUILDING) {
      const i = state.world.occId[ti], b = state.buildings;
      if (i < 0 || i >= b.count || !b.level[i]) return false;
      const w = state.world, s = N + 1, hv = w.heightV, vi = ty * s + tx;
      const lo = Math.min(hv[vi], hv[vi + 1], hv[vi + s], hv[vi + s + 1]);
      cand.kind = 'building'; cand.id = i; cand.town = b.town[i]; cand.base = lo - 0.5; cand.top = lo + (pickH[ti] || 6);
      return true;
    }
    return false;
  }

  function pick(clientX, clientY) {
    if (!sim || !core || !core.pick) return null;
    const r = core.pick.ray(clientX, clientY, rayScratch);
    const vid = vehicles.pick(r, vhit);
    if (vid) return { kind: 'vehicle', id: vid, town: 0, x: vhit.x, y: vhit.y, z: vhit.z };

    // Walk the tiles under the ray (2D DDA) from the eye to just past the ground hit.
    const gh = core.pick.ground(clientX, clientY, groundScratch);
    const W = N * TILE;
    let tEnd = 8000;
    if (gh) { const dx = gh.x - r.ox, dy = gh.y - r.oy, dz = gh.z - r.oz; tEnd = Math.sqrt(dx * dx + dy * dy + dz * dz) + 24; }
    // Clip the ray to the map square.
    let t0 = 0, t1 = tEnd;
    if (Math.abs(r.dx) < 1e-9) { if (r.ox < 0 || r.ox > W) return null; }
    else { let a = (0 - r.ox) / r.dx, b = (W - r.ox) / r.dx; if (a > b) { const t = a; a = b; b = t; } t0 = Math.max(t0, a); t1 = Math.min(t1, b); }
    if (Math.abs(r.dz) < 1e-9) { if (r.oz < 0 || r.oz > W) return null; }
    else { let a = (0 - r.oz) / r.dz, b = (W - r.oz) / r.dz; if (a > b) { const t = a; a = b; b = t; } t0 = Math.max(t0, a); t1 = Math.min(t1, b); }
    if (t0 >= t1) return null;
    const sx = r.ox + r.dx * (t0 + 1e-4), sz = r.oz + r.dz * (t0 + 1e-4);
    let tx = Math.min(N - 1, Math.max(0, Math.floor(sx / TILE))), ty = Math.min(N - 1, Math.max(0, Math.floor(sz / TILE)));
    const stepX = r.dx > 0 ? 1 : -1, stepZ = r.dz > 0 ? 1 : -1;
    const dtx = Math.abs(r.dx) < 1e-9 ? Infinity : TILE / Math.abs(r.dx), dtz = Math.abs(r.dz) < 1e-9 ? Infinity : TILE / Math.abs(r.dz);
    let nx = Math.abs(r.dx) < 1e-9 ? Infinity : ((stepX > 0 ? (tx + 1) * TILE : tx * TILE) - r.ox) / r.dx;
    let nz = Math.abs(r.dz) < 1e-9 ? Infinity : ((stepZ > 0 ? (ty + 1) * TILE : ty * TILE) - r.oz) / r.dz;
    let tIn = t0;
    for (let guard = 0; guard < N * 3; guard++) {
      const tOut = Math.min(nx, nz, t1);
      if (tileCandidate(tx, ty)) {
        const yIn = r.oy + r.dy * tIn, yOut = r.oy + r.dy * tOut;
        const ylo = Math.min(yIn, yOut), yhi = Math.max(yIn, yOut);
        if (ylo <= cand.top && yhi >= cand.base) {
          // Where the ray enters the column (clamped into the tile span).
          let t = tIn;
          if (r.dy < 0 && yIn > cand.top) t = Math.min(tOut, tIn + (yIn - cand.top) / -r.dy);
          return { kind: cand.kind, id: cand.id, town: cand.town, x: r.ox + r.dx * t, y: r.oy + r.dy * t, z: r.oz + r.dz * t };
        }
      }
      if (tOut >= t1) break;
      tIn = tOut;
      if (nx < nz) { tx += stepX; nx += dtx; if (tx < 0 || tx >= N) break; }
      else { ty += stepZ; nz += dtz; if (ty < 0 || ty >= N) break; }
    }
    return null;
  }

  /** @type {EntityRenderer} */
  const api = {
    attach, detach, update,
    ready: false, buildProgress: 0,
    setGhost(preview, valid) { if (overlays) overlays.setGhost(preview || null, valid); },
    setHighlight(ref) { if (overlays) overlays.setHighlight(ref || null); },
    setLineOverlay(lines) { if (overlays) overlays.setLineOverlay(lines === undefined ? null : lines); },
    setCatchment(spec) { if (overlays) overlays.setCatchment(spec === undefined ? null : spec); },
    pick,
    vehiclePos,
    stats,
    /** Free the shared materials as well (the renderer itself is going away). */
    dispose() {
      detach();
      if (root.parent) root.parent.remove(root);
      if (overlayRoot.parent) overlayRoot.parent.remove(overlayRoot);
      if (mats) { mats.dispose(); mats = null; }
    },
  };
  return api;
}
