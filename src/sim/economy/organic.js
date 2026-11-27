// Organic town streets: instead of a square grid a town grows a web of gently curving streets.
// town.tips holds road nodes a new street may start from. A dead end carries on in a soft arc or
// forks; a node in the middle of a street throws a side street; an end that comes near another
// street joins it, which closes the blocks. Streets are laid with 'road.lay' (owner TOWN), and the
// tiles beside them become lots exactly as with the grid.

import { OCC, OWNER, NET, LVL, WATER, TILE, MAP_EDGE_MARGIN, ROAD_TYPES, ROAD_TYPE, rngFloat, rngInt } from '../core/index.js';
import { TOWN_MAX_RADIUS } from './data.js';

const SEG_MIN = 56, SEG_SPAN = 48;     // street piece length (m)
const SPACING = 30;                    // clear distance kept between separate streets (m)
const JOIN_REACH = 30;                 // an end this close to another street joins it (m)
const MAX_EARTH = 900;                 // m3 of earthworks a town accepts for one piece

export function createOrganic(ctx) {
  const { sim, state } = ctx;
  const world = state.world, rng = state.rng, cal = state.calendar, N = world.size;

  /** Can this sim grow organic streets (the real network module is installed)? */
  function available() {
    const api = sim.api.network;
    return !!(api && api.nearestNode && sim.commands && sim.commands.has('road.lay'));
  }

  function addLots(town, tx, ty) {
    const lots = town.lots, m = MAP_EDGE_MARGIN;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if ((dx !== 0) === (dy !== 0)) continue;          // the four side neighbours
        const x = tx + dx, y = ty + dy;
        if (x < m || y < m || x >= N - m || y >= N - m) continue;
        const ti = y * N + x;
        if (world.occ[ti] !== OCC.NONE || world.water[ti] !== WATER.NONE || lots.indexOf(ti) >= 0) continue;
        lots.push(ti);
      }
    }
  }

  function lay(town, from, to, wide, extra) {
    const medium = wide && cal.year >= ROAD_TYPES[ROAD_TYPE.STREET_M].yearFrom;
    const cmd = Object.assign({ type: 'road.lay', from, to, roadType: medium ? 'street_m' : 'street_s', owner: OWNER.TOWN }, extra);
    cmd.dryRun = true;
    const dry = sim.exec(cmd);
    if (!dry.ok || dry.bridges || dry.tunnels || dry.earthwork > MAX_EARTH) return null;
    cmd.dryRun = false;
    const r = sim.exec(cmd);
    if (!r.ok) return null;
    const nodes = state.net.nodes, ids = r.nodes;
    town.streets += ids.length;
    for (let i = 0; i < ids.length; i++) {
      const n = nodes[ids[i]];
      if (!n) continue;
      addLots(town, n.tx, n.ty);
      if (i > 2 && i < ids.length - 3 && i % 6 === 3) town.tips.push(n.id);
    }
    const end = nodes[ids[ids.length - 1]], start = nodes[ids[0]];
    if (end && end.edges.length === 1) town.tips.push(end.id);
    if (start && start.edges.length === 1) town.tips.push(start.id);
    return r;
  }

  /** The first street: through the centre, slightly bent, with a cross street. */
  function seed(town, wide) {
    const cx = (town.tx + 0.5) * TILE, cz = (town.ty + 0.5) * TILE;
    for (let attempt = 0; attempt < 6; attempt++) {
      const th = rngFloat(rng) * Math.PI, half = 56 + rngFloat(rng) * 24;
      const a = [cx - Math.cos(th) * half, cz - Math.sin(th) * half], b = [cx + Math.cos(th) * half, cz + Math.sin(th) * half];
      const bend = (rngFloat(rng) - 0.5) * 0.5;
      if (!lay(town, a, [cx, cz], wide, { heading: th + bend, endHeading: th })) continue;
      lay(town, [cx, cz], b, wide, {});
      const cross = th + Math.PI / 2 + (rngFloat(rng) - 0.5) * 0.5, len = 48 + rngFloat(rng) * 24;
      lay(town, [cx, cz], [cx + Math.cos(cross) * len, cz + Math.sin(cross) * len], wide, {});
      lay(town, [cx, cz], [cx - Math.cos(cross) * len, cz - Math.sin(cross) * len], wide, {});
      return true;
    }
    return false;
  }

  /** Refill the tips from the town's own streets (the player or terrain may have changed things). */
  function rescan(town) {
    const nodes = state.net.nodes, reach = (Math.min(TOWN_MAX_RADIUS, town.radius + 6)) * TILE;
    const cx = (town.tx + 0.5) * TILE, cz = (town.ty + 0.5) * TILE, found = [];
    for (let id = 1; id < nodes.length; id++) {
      const n = nodes[id];
      if (!n || n.net !== NET.ROAD || n.owner !== OWNER.TOWN || n.lvl !== LVL.GROUND || n.edges.length > 2) continue;
      if (Math.abs(n.x - cx) > reach || Math.abs(n.z - cz) > reach) continue;
      found.push(id);
    }
    for (let k = 0; k < 16 && found.length; k++) {
      const q = rngInt(rng, found.length);
      town.tips.push(found[q]);
      found[q] = found[found.length - 1]; found.pop();
    }
  }

  /** Is there a junction within `hops` nodes of n along its streets? */
  function nearJunction(n, hops) {
    const nodes = state.net.nodes, edges = state.net.edges;
    for (let k = 0; k < n.edges.length; k++) {
      let prev = n, e = edges[n.edges[k]];
      for (let h = 0; h < hops && e; h++) {
        const cur = nodes[e.a === prev.id ? e.b : e.a];
        if (!cur) break;
        if (cur.edges.length > 2) return true;
        if (cur.edges.length < 2) break;
        const next = edges[cur.edges[0] === e.id ? cur.edges[1] : cur.edges[0]];
        prev = cur; e = next;
      }
    }
    return false;
  }

  /** Build one more piece of street, nearest the centre first. @returns {boolean} */
  function expand(town, wide, maxRadiusTiles, founding) {
    const api = sim.api.network, nodes = state.net.nodes, edges = state.net.edges;
    if (!town.tips) town.tips = [];
    const tips = town.tips;
    const cx = (town.tx + 0.5) * TILE, cz = (town.ty + 0.5) * TILE;
    if (town.streets === 0 && tips.length === 0) return seed(town, wide);
    if (tips.length === 0) {
      if (!founding) { if (town.rescan === cal.year) return false; town.rescan = cal.year; }
      rescan(town);
    }
    const limit = Math.min(TOWN_MAX_RADIUS, maxRadiusTiles || TOWN_MAX_RADIUS) * TILE;
    for (let attempt = 0; attempt < 12 && tips.length > 0; attempt++) {
      let best = 0, bs = Infinity;
      for (let q = 0; q < tips.length; q++) {
        const n = nodes[tips[q]];
        const s = n ? Math.hypot(n.x - cx, n.z - cz) / TILE + rngFloat(rng) * 5 : -1;
        if (s < bs) { bs = s; best = q; }
      }
      const n = nodes[tips[best]];
      tips[best] = tips[tips.length - 1]; tips.pop();
      if (!n || n.net !== NET.ROAD || n.lvl !== LVL.GROUND || n.station || n.depot || n.crossing || n.edges.length === 0 || n.edges.length > 2) continue;
      const e0 = edges[n.edges[0]], o = nodes[e0.a === n.id ? e0.b : e0.a];
      const away = Math.atan2(n.z - o.z, n.x - o.x);
      let h;
      const extra = {};
      if (n.edges.length === 1) {
        if (rngFloat(rng) < 0.75) h = away + (rngFloat(rng) - 0.5) * 0.5;
        else { h = away + (rngFloat(rng) < 0.5 ? 1 : -1) * (1.2 + rngFloat(rng) * 0.7); tips.push(n.id); extra.straight = true; }
      } else {
        h = away + (rngFloat(rng) < 0.5 ? 1 : -1) * Math.PI / 2 + (rngFloat(rng) - 0.5) * 0.5;
        if (rngFloat(rng) < 0.35) tips.push(n.id);
      }
      const len = SEG_MIN + rngFloat(rng) * SEG_SPAN;
      let x1 = n.x + Math.cos(h) * len, z1 = n.z + Math.sin(h) * len;
      if (Math.hypot(x1 - cx, z1 - cz) > limit) continue;
      if (nearJunction(n, 3)) continue;
      // Close a block when the end comes near another street.
      const m = nodes[api.nearestNode(NET.ROAD, x1, z1, JOIN_REACH)];
      if (m) {
        if (m.id === n.id || m.lvl !== LVL.GROUND || m.station || m.depot || m.edges.length > 2 || Math.hypot(m.x - n.x, m.z - n.z) < 36 || nearJunction(m, 3)) continue;
        x1 = m.x; z1 = m.z;
      }
      // Keep clear of the streets already there: no near-parallel runs, no slivers of land.
      let crowded = false;
      for (let k = 1; k <= 4 && !crowded; k++) {
        const t = k / 5, sx = n.x + (x1 - n.x) * t, sz = n.z + (z1 - n.z) * t;
        const c = nodes[api.nearestNode(NET.ROAD, sx, sz, SPACING)];
        if (c && Math.hypot(c.x - n.x, c.z - n.z) > SPACING + 4 && (!m || Math.hypot(c.x - m.x, c.z - m.z) > SPACING + 4)) crowded = true;
      }
      if (crowded) continue;
      if (lay(town, [n.x, n.z], [x1, z1], wide && n.edges.length === 1 && Math.hypot(n.x - cx, n.z - cz) < 160, extra)) return true;
    }
    return false;
  }

  return { available, expand, addLots };
}
