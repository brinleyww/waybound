// Stations, depots and industries merged into one mesh per chunk. Each site belongs to the chunk of its
// footprint centre. The sim has no dirty layer for sites, so this module keeps its own per-chunk version:
// whenever ver.stations / ver.depots / ver.industries move, every chunk's content signature is recomputed
// and chunks whose signature changed get their version bumped.

import * as THREE from 'three';
import { CHUNK } from '../../sim/core/index.js';
import { Geo } from './geom.js';
import { createParts } from './siteparts.js';
import { createStationModels } from './stations.js';
import { createIndustryModels } from './industries.js';

/**
 * @param {{state:object, material:object}} ctx
 */
export function createSiteBuilder(ctx) {
  const state = ctx.state, world = state.world, N = world.size;
  const cps = Math.ceil(N / CHUNK), n = cps * cps;
  const g = new Geo({ uv: true, cap: 16384 });
  const P = createParts(g, world);
  const stations = createStationModels(g, P, state);
  const industries = createIndustryModels(g, P, state);

  /** Live per-chunk content version (the chunk layer compares against it). */
  const version = new Uint32Array(n).fill(1);
  const sig = new Uint32Array(n);
  let seenS = -1, seenD = -1, seenI = -1;
  /** Chunk -> lists of ids, rebuilt with the signatures. */
  let lists = [];

  /** Height above the base of each site (picking). */
  const heights = { station: [], depot: [], industry: [] };

  function chunkOf(tx, ty, w, h) {
    const cx = Math.min(cps - 1, Math.max(0, ((tx + w / 2) / CHUNK) | 0));
    const cy = Math.min(cps - 1, Math.max(0, ((ty + h / 2) / CHUNK) | 0));
    return cy * cps + cx;
  }
  function mix(h, v) { h = Math.imul(h ^ (v | 0), 0x9e3779b1); return (h ^ (h >>> 15)) >>> 0; }

  function refresh() {
    const ver = state.ver;
    if (ver.stations === seenS && ver.depots === seenD && ver.industries === seenI) return;
    seenS = ver.stations; seenD = ver.depots; seenI = ver.industries;
    const next = new Uint32Array(n);
    lists = new Array(n);
    const add = (ci, kind, id, h) => {
      let l = lists[ci];
      if (!l) l = lists[ci] = [];
      l.push(kind, id);
      next[ci] = mix(next[ci] || 0x811c9dc5, h);
    };
    const st = state.net.stations;
    for (let id = 1; id < st.length; id++) {
      const s = st[id];
      if (!s) continue;
      let h = mix(id, s.tx); h = mix(h, s.ty); h = mix(h, s.w * 64 + s.h); h = mix(h, s.rot + 4 * s.cargo); h = mix(h, s.size);
      h = mix(h, s.terminals.length); h = mix(h, s.year);
      if (s.free) {
        // Any-angle sites: their pose, and whether their doors are connected (arrows show where to join).
        h = mix(h, Math.round(s.angle * 1000)); h = mix(h, Math.round(s.ox)); h = mix(h, Math.round(s.oz));
        const nodes = state.net.nodes;
        for (const t of s.terminals) for (const nid of [t.nodes[0], t.nodes[t.nodes.length - 1], t.node]) { const n = nodes[nid]; if (n) h = mix(h, n.edges.length); }
        if (s.access && nodes[s.access]) h = mix(h, nodes[s.access].edges.length);
      } h = mix(h, s.lenTiles + (s.terminus ? 1000 : 0)); h = mix(h, s.kind.length * 31 + s.kind.charCodeAt(0));
      add(chunkOf(s.tx, s.ty, s.w, s.h), 0, id, h);
    }
    const dp = state.net.depots;
    for (let id = 1; id < dp.length; id++) {
      const d = dp[id];
      if (!d) continue;
      let h = mix(id + 7919, d.tx); h = mix(h, d.ty); h = mix(h, d.mode * 8 + d.rot); h = mix(h, d.year);
      if (d.free) { h = mix(h, Math.round(d.angle * 1000)); h = mix(h, Math.round(d.ox)); const n = state.net.nodes[d.node]; h = mix(h, n ? n.edges.length : -1); }
      add(chunkOf(d.tx, d.ty, d.w, d.h), 1, id, h);
    }
    const ind = state.industries;
    for (let id = 1; id < ind.length; id++) {
      const it = ind[id];
      if (!it) continue;
      let h = mix(id + 104729, it.tx); h = mix(h, it.ty); h = mix(h, it.type * 8 + it.rot); h = mix(h, it.level); h = mix(h, it.year);
      add(chunkOf(it.tx, it.ty, it.w, it.h), 2, id, h);
    }
    for (let ci = 0; ci < n; ci++) if (next[ci] !== sig[ci]) { sig[ci] = next[ci]; version[ci]++; }
  }

  function build(ci) {
    const l = lists[ci];
    if (!l || l.length === 0) return null;
    g.reset();
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < l.length; k += 2) {
      const kind = l[k], id = l[k + 1];
      if (kind === 0) {
        const s = state.net.stations[id];
        if (!s) continue;
        const h = stations.station(s);
        heights.station[id] = h;
        if (s.y < lo) lo = s.y; if (s.y + h > hi) hi = s.y + h;
      } else if (kind === 1) {
        const d = state.net.depots[id];
        if (!d) continue;
        const h = stations.depot(d);
        heights.depot[id] = h;
        if (d.y < lo) lo = d.y; if (d.y + h > hi) hi = d.y + h;
      } else {
        const it = state.industries[id];
        if (!it) continue;
        const h = industries.industry(it);
        heights.industry[id] = h;
        if (it.y < lo) lo = it.y; if (it.y + h > hi) hi = it.y + h;
      }
    }
    g.identity();
    if (g.ni + g.ni2 === 0) return null;
    const mesh = new THREE.Mesh(g.toGeometry(), ctx.material);
    mesh.matrixAutoUpdate = false;
    mesh.userData.detail = true;
    return mesh;
  }

  return {
    version,
    heights,
    refresh,
    build,
    isEmpty(ci) { const l = lists[ci]; return !l || l.length === 0; },
    pileSpots: stations.pileSpots,
    dispose(mesh) { mesh.geometry.dispose(); },
  };
}
