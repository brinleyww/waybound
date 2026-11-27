// Per-chunk mesh bookkeeping shared by the network, site and building layers: which chunks are stale,
// rebuilding them nearest-first within a budget, and distance LOD / visibility of the built meshes.

import { CHUNK_M } from '../../sim/core/index.js';

/**
 * @param {object} o
 * @param {string} o.name
 * @param {object} o.group                         THREE.Group the chunk objects are added to
 * @param {number} o.cps                           chunks per side
 * @param {Uint32Array[]} o.sources                live per-chunk version arrays; a chunk is stale when any differs from the built copy
 * @param {(ci:number) => object|null} o.build     build the chunk's object (null when the chunk is empty)
 * @param {(obj:object) => void} o.dispose
 * @param {(obj:object, ci:number, dist:number, visible:boolean, settings:object) => void} o.lod   per frame, per built chunk
 * @param {(ci:number) => boolean} [o.empty]      cheap test: the chunk certainly has nothing to draw
 */
export function createChunkLayer(o) {
  const n = o.cps * o.cps;
  const built = o.sources.map(() => new Uint32Array(n));   // 0 = never built (live versions start at 1)
  const objects = new Array(n).fill(null);
  /** Chunk indices that currently have an object, for the per-frame LOD pass. */
  const active = [];
  let epoch = 0;
  const builtEpoch = new Int32Array(n).fill(-1);

  const layer = {
    name: o.name,
    objects,
    active,
    rebuilds: 0,
    /** Chunks waiting for a (re)build after the last update. */
    pending: n,
    /** Distance of the nearest chunk still waiting (Infinity when none). */
    nearestPending: 0,

    /** Force every chunk to rebuild (a global input of the builder changed). */
    invalidateAll() { epoch++; },

    isStale(ci) {
      if (builtEpoch[ci] !== epoch) return true;
      for (let s = 0; s < built.length; s++) if (built[s][ci] !== o.sources[s][ci]) return true;
      return false;
    },

    rebuild(ci) {
      const old = objects[ci];
      if (old) { o.group.remove(old); o.dispose(old); }
      for (let s = 0; s < built.length; s++) built[s][ci] = o.sources[s][ci];
      builtEpoch[ci] = epoch;
      const obj = o.build(ci);
      objects[ci] = obj;
      const k = active.indexOf(ci);
      if (obj) {
        o.group.add(obj);
        if (k < 0) active.push(ci);
        layer.rebuilds++;
      } else if (k >= 0) {
        active[k] = active[active.length - 1]; active.pop();
      }
      return !!obj;
    },

    /**
     * Rebuild stale chunks nearest-first. Stops after `maxBuilds` non-empty builds or `maxMs` milliseconds
     * (at least one stale chunk is always handled). Then runs the LOD pass.
     * @param {(ci:number) => number} distOf @param {(ci:number) => boolean} visibleOf
     */
    update(distOf, visibleOf, settings, maxBuilds, maxMs) {
      const t0 = performance.now();
      let builds = 0, pending = 0, nearest = Infinity;
      for (;;) {
        let best = -1, bestD = Infinity;
        pending = 0;
        for (let ci = 0; ci < n; ci++) {
          if (!layer.isStale(ci)) continue;
          // Chunks known to be empty are settled on the spot: no build, no budget.
          if (o.empty && o.empty(ci)) { layer.rebuild(ci); continue; }
          pending++;
          const d = distOf(ci);
          if (d < bestD) { bestD = d; best = ci; }
        }
        nearest = bestD;
        if (best < 0) break;
        if (builds >= maxBuilds || performance.now() - t0 > maxMs) break;
        if (layer.rebuild(best)) builds++;
      }
      layer.pending = pending;
      layer.nearestPending = pending ? nearest : Infinity;
      for (let i = 0; i < active.length; i++) {
        const ci = active[i];
        o.lod(objects[ci], ci, distOf(ci), visibleOf(ci), settings);
      }
      return builds;
    },

    dispose() {
      for (let ci = 0; ci < n; ci++) {
        const obj = objects[ci];
        if (obj) { o.group.remove(obj); o.dispose(obj); objects[ci] = null; }
      }
      active.length = 0;
    },
  };
  return layer;
}

/** Centre of a chunk in world metres (x or z). */
export function chunkCenter(c) { return (c + 0.5) * CHUNK_M; }
