// Station catchments and transfer neighbours. Every footprint is a full rectangle, so a catchment
// (tiles within `radius`, Chebyshev, of any footprint tile) is the footprint grown by the radius.
// All of it is derived from state.net.stations and rebuilt lazily when state.ver.stations moves.

import { TILE, TRANSFER_DIST_TILES } from '../core/index.js';

const CELL_SHIFT = 3;   // lookup buckets of 8 x 8 tiles

export function createCatchment(ctx) {
  const { state, net } = ctx;
  const N = state.world.size, cells = ((N - 1) >> CELL_SHIFT) + 1;
  const EMPTY_I32 = new Int32Array(0);
  const EMPTY = Object.freeze([]);
  let ver = -1, gridVer = -1;
  /** @type {number[][]} station ids per bucket, ascending */
  let buckets = null;
  let grid = null;
  const tilesCache = new Map(), neighbours = new Map();
  const covering = [];

  function sync() {
    if (ver === state.ver.stations && buckets) return;
    ver = state.ver.stations;
    tilesCache.clear(); neighbours.clear();
    if (!buckets) { buckets = new Array(cells * cells); for (let i = 0; i < buckets.length; i++) buckets[i] = []; }
    else for (let i = 0; i < buckets.length; i++) buckets[i].length = 0;
    const stations = net.stations;
    for (let id = 1; id < stations.length; id++) {
      const s = stations[id];
      if (!s) continue;
      const x0 = Math.max(0, s.tx - s.radius) >> CELL_SHIFT, y0 = Math.max(0, s.ty - s.radius) >> CELL_SHIFT;
      const x1 = Math.min(N - 1, s.tx + s.w - 1 + s.radius) >> CELL_SHIFT, y1 = Math.min(N - 1, s.ty + s.h - 1 + s.radius) >> CELL_SHIFT;
      for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) buckets[cy * cells + cx].push(id);
    }
  }

  /** Ids of the stations whose catchment covers the tile. Reused array: valid until the next call. */
  function stationsCovering(tx, ty) {
    sync();
    covering.length = 0;
    if (tx < 0 || ty < 0 || tx >= N || ty >= N) return covering;
    const list = buckets[(ty >> CELL_SHIFT) * cells + (tx >> CELL_SHIFT)], stations = net.stations;
    for (let i = 0; i < list.length; i++) {
      const s = stations[list[i]], r = s.radius;
      if (tx >= s.tx - r && tx < s.tx + s.w + r && ty >= s.ty - r && ty < s.ty + s.h + r) covering.push(s.id);
    }
    return covering;
  }

  function catchmentTiles(id) {
    sync();
    let t = tilesCache.get(id);
    if (t) return t;
    const s = net.stations[id];
    if (!s) return EMPTY_I32;
    const x0 = Math.max(0, s.tx - s.radius), y0 = Math.max(0, s.ty - s.radius);
    const x1 = Math.min(N - 1, s.tx + s.w - 1 + s.radius), y1 = Math.min(N - 1, s.ty + s.h - 1 + s.radius);
    t = new Int32Array((x1 - x0 + 1) * (y1 - y0 + 1));
    let k = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) t[k++] = y * N + x;
    tilesCache.set(id, t);
    return t;
  }

  /** Per tile: how many stations cover it (capped at 255). */
  function catchmentGrid() {
    if (grid && gridVer === state.ver.stations) return grid;
    gridVer = state.ver.stations;
    if (!grid) grid = new Uint8Array(N * N); else grid.fill(0);
    const stations = net.stations;
    for (let id = 1; id < stations.length; id++) {
      const s = stations[id];
      if (!s) continue;
      const x0 = Math.max(0, s.tx - s.radius), y0 = Math.max(0, s.ty - s.radius);
      const x1 = Math.min(N - 1, s.tx + s.w - 1 + s.radius), y1 = Math.min(N - 1, s.ty + s.h - 1 + s.radius);
      for (let y = y0; y <= y1; y++) {
        for (let i = y * N + x0, end = y * N + x1; i <= end; i++) if (grid[i] < 255) grid[i]++;
      }
    }
    return grid;
  }

  /** Other stations whose footprint lies within TRANSFER_DIST_TILES; dist = metres centre to centre. */
  function transferNeighbors(id) {
    sync();
    let list = neighbours.get(id);
    if (list) return list;
    const a = net.stations[id];
    if (!a) return EMPTY;
    list = [];
    const stations = net.stations;
    for (let j = 1; j < stations.length; j++) {
      const b = stations[j];
      if (!b || j === id) continue;
      const gx = Math.max(0, a.tx - (b.tx + b.w - 1), b.tx - (a.tx + a.w - 1));
      const gy = Math.max(0, a.ty - (b.ty + b.h - 1), b.ty - (a.ty + a.h - 1));
      if (Math.max(gx, gy) > TRANSFER_DIST_TILES) continue;
      list.push(Object.freeze({ station: j, dist: Math.max(TILE, Math.hypot(b.x - a.x, b.z - a.z)) }));
    }
    Object.freeze(list);
    neighbours.set(id, list);
    return list;
  }

  return { stationsCovering, catchmentTiles, catchmentGrid, transferNeighbors };
}
