// Catchment coverage (SPEC 7.1): which town buildings and industries each station serves.
// Everything here is a cache derived from the state alone. It is rebuilt in full whenever stations
// change (a player action) or an industry opens or closes (state.econ.indListVer), and updated
// incrementally for the economy's own building edits, so it is always exact and a loaded game sees
// the same numbers as the game that was saved.

import {
  OCC, ZONE, STATION_CARGO, CARGO, CARGO_ID, INDUSTRY_TYPES, buildingAdd, buildingRemove, buildingTouch,
} from '../core/index.js';

/** A town accepts a good at a station covering at least this many buildings of the consuming zone. */
export const MIN_ZONE_BUILDINGS = 4;

export function createCoverage(ctx) {
  const { sim, state } = ctx;
  const world = state.world, b = state.buildings, ver = state.ver;

  const c = {
    stationsVer: -1, buildingsVer: -1, industriesVer: -1,
    /** per station id: {id, pax, freight, towns[], res[], com[], ind[], nRes[], nCom[], nInd[], inds[]} */
    st: [],
    bPax: new Uint8Array(0),          // per building: number of passenger stations covering it
    townRes: new Float64Array(256),   // residents of each town covered by at least one passenger station
    townJobs: new Float64Array(256),
    townPax: [],                      // per town id: passenger stations covering some of its buildings
    townFreight: [],                  // per town id: freight stations covering some of its buildings
    indSt: [],                        // per industry id: freight stations covering it
    revDirty: true,
    ver: 0,                           // bumps when anything a routing candidate list depends on changed
  };

  function makeEntry(s) {
    return {
      id: s.id,
      pax: s.cargo === STATION_CARGO.PAX || s.cargo === STATION_CARGO.BOTH,
      freight: s.cargo === STATION_CARGO.CARGO || s.cargo === STATION_CARGO.BOTH,
      towns: [], res: [], com: [], ind: [], nRes: [], nCom: [], nInd: [], inds: [],
    };
  }

  function addUnion(town, zone, pop) {
    if (zone === ZONE.RES) c.townRes[town] += pop; else c.townJobs[town] += pop;
  }

  function addB(e, i, sign) {
    const t = b.town[i], z = b.zone[i], p = b.pop[i];
    let k = e.towns.indexOf(t);
    if (k < 0) {
      k = e.towns.length;
      e.towns.push(t); e.res.push(0); e.com.push(0); e.ind.push(0); e.nRes.push(0); e.nCom.push(0); e.nInd.push(0);
      c.revDirty = true;
    }
    const counts = z === ZONE.RES ? e.nRes : z === ZONE.COM ? e.nCom : e.nInd;
    const sums = z === ZONE.RES ? e.res : z === ZONE.COM ? e.com : e.ind;
    const before = counts[k];
    counts[k] += sign; sums[k] += sign * p;
    if ((before >= MIN_ZONE_BUILDINGS) !== (counts[k] >= MIN_ZONE_BUILDINGS) || (before === 0) !== (counts[k] === 0)) {
      c.revDirty = true;
    }
    if (e.pax) {
      if (sign > 0) { if (c.bPax[i]++ === 0) addUnion(t, z, p); }
      else if (c.bPax[i] > 0 && --c.bPax[i] === 0) addUnion(t, z, -p);
    }
  }

  function rebuild() {
    const net = sim.api.network, stations = state.net.stations;
    c.st.length = 0;
    if (c.bPax.length < b.cap) c.bPax = new Uint8Array(b.cap); else c.bPax.fill(0);
    c.townRes.fill(0); c.townJobs.fill(0);
    for (let id = 1; id < stations.length; id++) {
      const s = stations[id];
      if (!s) continue;
      const e = makeEntry(s);
      c.st[id] = e;
      const tiles = net.catchmentTiles(id);
      for (let q = 0; q < tiles.length; q++) {
        const ti = tiles[q], occ = world.occ[ti];
        if (occ === OCC.BUILDING) {
          const i = world.occId[ti];
          if (b.level[i] !== 0) addB(e, i, 1);
        } else if (occ === OCC.INDUSTRY) {
          const iid = world.occId[ti];
          if (state.industries[iid] && e.inds.indexOf(iid) < 0) e.inds.push(iid);
        }
      }
    }
    c.stationsVer = ver.stations; c.buildingsVer = ver.buildings; c.industriesVer = state.econ.indListVer;
    c.revDirty = true;
  }

  function synced() {
    return c.buildingsVer === ver.buildings && c.stationsVer === ver.stations && c.industriesVer === state.econ.indListVer;
  }

  function rev() {
    c.revDirty = false;
    c.townPax.length = 0; c.townFreight.length = 0; c.indSt.length = 0;
    for (let id = 1; id < c.st.length; id++) {
      const e = c.st[id];
      if (!e) continue;
      for (let k = 0; k < e.towns.length; k++) {
        if (e.nRes[k] + e.nCom[k] + e.nInd[k] <= 0) continue;
        const t = e.towns[k];
        if (e.pax) (c.townPax[t] || (c.townPax[t] = [])).push(id);
        if (e.freight) (c.townFreight[t] || (c.townFreight[t] = [])).push(id);
      }
      if (e.freight) for (let k = 0; k < e.inds.length; k++) (c.indSt[e.inds[k]] || (c.indSt[e.inds[k]] = [])).push(id);
    }
    c.ver++;
  }

  /** Bring every cache up to date with the state. Cheap when nothing changed. */
  function ensure() {
    if (!synced()) rebuild();
    if (c.revDirty) rev();
  }

  function apply(i, sign) {
    const ids = sim.api.network.stationsCovering(b.tx[i], b.ty[i]);
    for (let k = 0; k < ids.length; k++) {
      const e = c.st[ids[k]];
      if (e) addB(e, i, sign);
    }
  }

  /** buildingAdd that keeps the coverage cache exact. @returns {number} building index */
  function addBuilding(d) {
    const live = synced();
    const i = buildingAdd(state, d);
    if (live) {
      if (c.bPax.length < b.cap) { const next = new Uint8Array(b.cap); next.set(c.bPax); c.bPax = next; }
      c.bPax[i] = 0;
      apply(i, 1);
      c.buildingsVer = ver.buildings;
    }
    return i;
  }

  function removeBuilding(i) {
    const live = synced();
    if (live) apply(i, -1);
    const done = buildingRemove(state, i);
    if (live) c.buildingsVer = ver.buildings;
    return done;
  }

  /** Change level and population of a building in place. */
  function changeBuilding(i, level, pop, year) {
    const live = synced();
    if (live) apply(i, -1);
    b.level[i] = level; b.pop[i] = pop; b.year[i] = year;
    buildingTouch(state, i);
    if (live) { apply(i, 1); c.buildingsVer = ver.buildings; }
  }

  /** Index of a town inside a station entry, or -1. */
  function townSlot(e, town) { return e.towns.indexOf(town); }

  /** Buildings of the zone that consumes `zone` goods covered by station entry slot k. */
  function zoneCount(e, k, zone) { return zone === ZONE.RES ? e.nRes[k] : zone === ZONE.COM ? e.nCom[k] : e.nInd[k]; }

  /** SPEC 8.3 stationCargo: what the catchment can sink and source (allocates; UI rate). */
  function stationCargo(stationId) {
    ensure();
    const out = { acceptsTown: [], accepts: [], supplies: [] };
    const e = c.st[stationId];
    if (!e) return out;
    const push = (arr, v) => { if (arr.indexOf(v) < 0) arr.push(v); };
    if (e.pax) {
      let res = 0, any = 0;
      for (let k = 0; k < e.towns.length; k++) { res += e.nRes[k]; any += e.nRes[k] + e.nCom[k]; }
      if (res > 0) push(out.supplies, CARGO_ID.PAX);
      if (any > 0) push(out.accepts, CARGO_ID.PAX);
    }
    if (e.freight) {
      for (let k = 0; k < e.inds.length; k++) {
        const ind = state.industries[e.inds[k]];
        if (!ind) continue;
        const def = INDUSTRY_TYPES[ind.type];
        for (const q of def.inputs) push(out.accepts, q.cargo);
        for (const q of def.optional) push(out.accepts, q.cargo);
        for (const q of def.outputs) push(out.supplies, q.cargo);
      }
      for (let k = 0; k < e.towns.length; k++) {
        const town = state.towns[e.towns[k]];
        if (!town) continue;
        for (const d of town.demand) {
          if (zoneCount(e, k, CARGO[d.cargo].townZone) >= MIN_ZONE_BUILDINGS) { push(out.acceptsTown, d.cargo); push(out.accepts, d.cargo); }
        }
      }
    }
    out.acceptsTown.sort((x, y) => x - y); out.accepts.sort((x, y) => x - y); out.supplies.sort((x, y) => x - y);
    return out;
  }

  c.ensure = ensure;
  c.addBuilding = addBuilding;
  c.removeBuilding = removeBuilding;
  c.changeBuilding = changeBuilding;
  c.townSlot = townSlot;
  c.zoneCount = zoneCount;
  c.stationCargo = stationCargo;
  return c;
}
