// Earthworks: the one place that changes terrain heights after generation. Used by the terraform
// commands and by sim.api.world.setVertexHeights / flattenRect (network and economy).
//
// A change is first solved into a scratch "work set" (new heights for some vertices), then priced,
// and only then committed, so a dry run and a real run share every step but the last.
//
// Rules the solver keeps:
//   - Adjacent vertices never end up more than TERRAFORM_MAX_STEP apart: free neighbours are
//     dragged along (two Dijkstra passes, one pulling down, one pushing up).
//   - A vertex touching an occupied tile is locked. Brush targets are clamped beforehand so that
//     the slope down (or up) to every locked vertex in the way stays legal.
//   - Water: a tile dries when all four corners reach its surface. A dry tile floods when one of
//     its corners drops below the surface of a water tile sharing that corner. The sea spreads into
//     anything below sea level; a lake or river only spreads into a basin the new ground closes
//     (every corner it reaches is either dug by this change or above the surface). If the water
//     would run off downhill instead, it does not spread at all: the lowered shore vertices of that
//     water stop at its surface ("floors"). A floor is always reachable, because a shore vertex
//     stood at or above the surface before the change.

import {
  ERR, EARTHWORK_COST, GROUND, HEIGHT_STEP, LEDGER, MAX_HEIGHT, MIN_HEIGHT, NAV_MIN_DEPTH, OCC, TERRAFORM_MAX_STEP,
  TFLAG, TILE, WATER,
  ok, fail, isVertexLocked, markVertexDirty, markTileDirty, updateHeightRange, MinHeap,
} from '../core/index.js';
import { markShore } from './cover.js';

const STEP = TERRAFORM_MAX_STEP;
const EPS = 1e-6;
const TARGET = 1, DRAGGED = 2;
const PLAN_DRY = 0, PLAN_KEEP = 255;      // tKind values besides the WATER kinds (= flood with that kind)
const MAX_WORK = 60000;                   // vertices one change may touch
const MAX_ROUNDS = 8;                     // clamp / floor refinement rounds of a brush command
export const MAX_BRUSH_RADIUS = 8;

const NX = [1, 0, -1, 0], NY = [0, 1, 0, -1];

export function snapHeight(y) {
  y = Math.round(y / HEIGHT_STEP) * HEIGHT_STEP;
  return y < MIN_HEIGHT ? MIN_HEIGHT : y > MAX_HEIGHT ? MAX_HEIGHT : y;
}

/** @param {object} sim */
export function createEarthworks(sim) {
  const state = sim.state, world = state.world;
  const N = world.size, S = N + 1, nv = S * S, nt = N * N;

  // Scratch, allocated on first use (install must not build caches).
  let stamp = null;           // Uint32 per vertex: === gen when the vertex is in the work set
  let val = null;             // Float32 per vertex: its new height
  let role = null;            // Uint8 per vertex: TARGET | DRAGGED
  let cStamp = null;          // Uint32 per vertex: === cgen when already recorded as a conflict
  let tStamp = null;          // Uint32 per tile: === tgen when the tile has a water plan
  let tKind = null;           // Uint8 per tile: PLAN_DRY, PLAN_KEEP or the WATER kind to flood with
  let tLevel = null;          // Float32 per tile: surface of a planned flood
  let pStamp = null;          // Uint32 per tile: preview de-duplication
  let gen = 0, cgen = 0, tgen = 0, pgen = 0;
  const work = [];            // vertices of the work set
  const plan = [];            // tiles with a water plan
  const queue = [];
  const heap = new MinHeap(256);
  const fixV = [];            // locked vertices that limit the brush
  const floorV = [], floorL = [];
  const leakLevels = [];      // surfaces of lakes / rivers whose flood would run off this round
  const bV = [], bD = [], bT = [];   // brush: vertex, desired height, clamped target
  const evt = { x0: 0, y0: 0, x1: 0, y1: 0 };
  let overflow = false, newConflicts = 0;

  function ensure() {
    if (stamp) return;
    stamp = new Uint32Array(nv); val = new Float32Array(nv); role = new Uint8Array(nv); cStamp = new Uint32Array(nv);
    tStamp = new Uint32Array(nt); tKind = new Uint8Array(nt); tLevel = new Float32Array(nt); pStamp = new Uint32Array(nt);
  }

  function begin() {
    ensure();
    if (++gen >= 0xfffffff0) { stamp.fill(0); gen = 1; }
    work.length = 0;
    overflow = false;
  }

  // Brush commands also keep their hands off ground that carries a bridge deck or covers a tunnel;
  // network's own earthworks (setVertexHeights / flattenRect) only respect occupied tiles.
  let lockFlags = 0;
  function locked(vx, vy) {
    if (isVertexLocked(world, vx, vy)) return true;
    if (lockFlags === 0) return false;
    const tf = world.tflags;
    for (let dy = -1; dy <= 0; dy++) {
      const ty = vy + dy;
      if (ty < 0 || ty >= N) continue;
      for (let dx = -1; dx <= 0; dx++) {
        const tx = vx + dx;
        if (tx >= 0 && tx < N && (tf[ty * N + tx] & lockFlags) !== 0) return true;
      }
    }
    return false;
  }

  function addTarget(v, y) {
    if (stamp[v] !== gen) { stamp[v] = gen; work.push(v); }
    role[v] = TARGET;
    val[v] = y;
  }

  /**
   * One Dijkstra pass from the targets. sign +1 lowers whatever stands more than STEP above a solved
   * vertex, sign -1 raises whatever lies more than STEP below one. Locked vertices are never moved;
   * with `record` they are collected so the brush can be clamped against them.
   */
  function relax(sign, record) {
    const h = world.heightV;
    heap.clear();
    for (let k = 0, n = work.length; k < n; k++) {
      const v = work[k];
      if (role[v] === TARGET) heap.push(sign * val[v], v);
    }
    while (heap.size > 0) {
      const v = heap.pop();
      if (heap.topKey !== sign * val[v]) continue;              // superseded entry
      const vx = v % S, vy = (v / S) | 0, lim = val[v] + sign * STEP;
      for (let d = 0; d < 4; d++) {
        const nx = vx + NX[d], ny = vy + NY[d];
        if (nx < 0 || ny < 0 || nx > N || ny > N) continue;
        const n = ny * S + nx, inSet = stamp[n] === gen;
        if (sign * ((inSet ? val[n] : h[n]) - lim) <= EPS) continue;
        if (inSet && role[n] === TARGET) continue;
        if (locked(nx, ny)) {
          if (record && cStamp[n] !== cgen) { cStamp[n] = cgen; fixV.push(n); newConflicts++; }
          continue;
        }
        if (!inSet) {
          if (work.length >= MAX_WORK) { overflow = true; continue; }
          stamp[n] = gen; role[n] = DRAGGED; work.push(n);
        }
        val[n] = lim;
        heap.push(sign * lim, n);
      }
    }
  }

  function newHeight(v) { return stamp[v] === gen ? val[v] : world.heightV[v]; }

  /** Surface and kind of a tile as it will be after the plan so far; kind 0 = dry. */
  let srcLevel = 0;
  function sourceKind(ti) {
    if (tStamp[ti] === tgen) {
      const k = tKind[ti];
      if (k === PLAN_DRY) return 0;
      if (k !== PLAN_KEEP) { srcLevel = tLevel[ti]; return k; }
    }
    const k = world.water[ti];
    if (k !== WATER.NONE) srcLevel = world.waterY[ti];
    return k;
  }

  function addFloor(v, level) {
    for (let i = 0; i < floorV.length; i++) {
      if (floorV[i] === v) { if (floorL[i] >= level) return 0; floorL[i] = level; return 1; }
    }
    floorV.push(v); floorL.push(level);
    return 1;
  }

  /**
   * Decide which tiles dry out and which flood for the current work set (nothing is written to the
   * world). Records a floor on every lowered shore vertex of a lake or river whose flood would run
   * off; the plan of a round that recorded floors is not final. @returns {number} floors recorded
   */
  function planWater() {
    const water = world.water, waterY = world.waterY, occ = world.occ;
    if (++tgen >= 0xfffffff0) { tStamp.fill(0); tgen = 1; }
    plan.length = 0;
    leakLevels.length = 0;
    let added = 0;

    // Tiles whose every corner now reaches the surface dry out...
    for (let k = 0, n = work.length; k < n; k++) {
      const v = work[k], vx = v % S, vy = (v / S) | 0;
      for (let c = 0; c < 4; c++) {
        const tx = vx - (c & 1), ty = vy - (c >> 1);
        if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
        const ti = ty * N + tx;
        if (water[ti] === WATER.NONE || tStamp[ti] === tgen) continue;
        const i = ty * S + tx, level = waterY[ti] - EPS;
        if (newHeight(i) >= level && newHeight(i + 1) >= level && newHeight(i + S) >= level && newHeight(i + S + 1) >= level) {
          tStamp[ti] = tgen; tKind[ti] = PLAN_DRY; plan.push(ti);
        }
      }
    }
    // ...unless a neighbour that stays wet would then stand above one of their corners.
    for (let again = true; again;) {
      again = false;
      for (let p = 0; p < plan.length; p++) {
        const ti = plan[p];
        if (tKind[ti] !== PLAN_DRY) continue;
        const tx = ti % N, ty = (ti / N) | 0;
        let holds = true;
        for (let c = 0; c < 4 && holds; c++) {
          const vx = tx + (c & 1), vy = ty + (c >> 1), y = newHeight(vy * S + vx);
          for (let e = 0; e < 4; e++) {
            const ox = vx - (e & 1), oy = vy - (e >> 1);
            if (ox < 0 || oy < 0 || ox >= N || oy >= N) continue;
            const oi = oy * N + ox;
            if (oi === ti || water[oi] === WATER.NONE || (tStamp[oi] === tgen && tKind[oi] === PLAN_DRY)) continue;
            if (waterY[oi] > y + EPS) { holds = false; break; }
          }
        }
        if (!holds) { tKind[ti] = PLAN_KEEP; again = true; }
      }
    }

    // Floods spread from every changed vertex that now lies under a neighbouring surface.
    queue.length = 0;
    for (let k = 0, n = work.length; k < n; k++) queue.push(work[k]);
    for (let q = 0; q < queue.length; q++) {
      const v = queue[q], vx = v % S, vy = (v / S) | 0, y = newHeight(v);
      let level = -Infinity, kind = 0;
      for (let c = 0; c < 4; c++) {
        const tx = vx - (c & 1), ty = vy - (c >> 1);
        if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
        const k = sourceKind(ty * N + tx);
        if (k !== 0 && srcLevel > y + EPS && srcLevel > level) { level = srcLevel; kind = k; }
      }
      if (kind === 0) continue;
      for (let c = 0; c < 4; c++) {
        const tx = vx - (c & 1), ty = vy - (c >> 1);
        if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
        const ti = ty * N + tx;
        if (water[ti] !== WATER.NONE || tStamp[ti] === tgen || occ[ti] !== OCC.NONE) continue;
        const i = ty * S + tx;
        if (kind !== WATER.SEA) {
          // An untouched corner below the surface would let the water run off downhill.
          let leak = false;
          for (let e = 0; e < 4; e++) {
            const u = i + (e & 1) + (e >> 1) * S;
            if (stamp[u] !== gen && world.heightV[u] < level - EPS) { leak = true; break; }
          }
          if (leak) { if (!leakLevels.includes(level)) leakLevels.push(level); continue; }
        }
        tStamp[ti] = tgen; tKind[ti] = kind; tLevel[ti] = level; plan.push(ti);
        for (let e = 0; e < 4; e++) {
          const u = i + (e & 1) + (e >> 1) * S;
          if (u !== v && newHeight(u) < level - EPS) queue.push(u);
        }
      }
    }

    // Water that would run off keeps its old shore: lowered vertices between it and dry land stop
    // at its surface.
    if (leakLevels.length > 0) {
      for (let k = 0, n = work.length; k < n; k++) {
        const v = work[k], vx = v % S, vy = (v / S) | 0, y = newHeight(v);
        let dry = false, lvl = -Infinity;
        for (let c = 0; c < 4; c++) {
          const tx = vx - (c & 1), ty = vy - (c >> 1);
          if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
          const ti = ty * N + tx, kind = water[ti];
          if (kind === WATER.NONE) { dry = true; continue; }
          const wy = waterY[ti];
          if (kind !== WATER.SEA && wy > y + EPS && wy > lvl && leakLevels.includes(wy)) lvl = wy;
        }
        if (dry && lvl > -Infinity) added += addFloor(v, lvl);
      }
    }
    return added;
  }

  /**
   * Low-level changes (setVertexHeights, flattenRect) honour floors by raising the affected work
   * vertices to them directly. @returns {boolean} the water plan is final
   */
  function settleDirect(reRelax) {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      floorV.length = floorL.length = 0;
      if (planWater() === 0) return true;
      for (let f = 0; f < floorV.length; f++) {
        const v = floorV[f];
        if (stamp[v] === gen && val[v] < floorL[f]) { val[v] = floorL[f]; role[v] = TARGET; }
      }
      if (reRelax) { relax(1, false); relax(-1, false); }
    }
    return false;
  }

  function volume() {
    const h = world.heightV;
    let sum = 0;
    for (let k = 0, n = work.length; k < n; k++) { const v = work[k]; sum += Math.abs(val[v] - h[v]); }
    return sum * TILE * TILE;
  }

  /** Write the work set and the water plan into the world. @returns {boolean} anything changed */
  function commit() {
    const h = world.heightV, water = world.water, waterY = world.waterY, nav = world.nav;
    let x0 = N, y0 = N, x1 = 0, y1 = 0, changed = 0;
    let lo = world.heightMin, hi = world.heightMax, rescan = false;
    for (let k = 0, n = work.length; k < n; k++) {
      const v = work[k], y = val[v], old = h[v];
      if (Math.abs(y - old) < EPS) continue;
      if (old <= lo || old >= hi) rescan = true;
      h[v] = y;
      if (y < lo) lo = y;
      if (y > hi) hi = y;
      const vx = v % S, vy = (v / S) | 0;
      markVertexDirty(state, vx, vy);
      if (vx < x0) x0 = vx;
      if (vy < y0) y0 = vy;
      if (vx > x1) x1 = vx;
      if (vy > y1) y1 = vy;
      changed++;
    }
    if (changed === 0) return false;
    if (rescan) updateHeightRange(world); else { world.heightMin = lo; world.heightMax = hi; }

    let wet = false, trees = false;
    for (let p = 0; p < plan.length; p++) {
      const ti = plan[p], kind = tKind[ti];
      if (tStamp[ti] !== tgen || kind === PLAN_KEEP) continue;
      const tx = ti % N, ty = (ti / N) | 0;
      if (kind === PLAN_DRY) {
        water[ti] = WATER.NONE; waterY[ti] = 0; world.ground[ti] = GROUND.DIRT;
      } else {
        water[ti] = kind; waterY[ti] = tLevel[ti]; world.ground[ti] = kind === WATER.RIVER ? GROUND.DIRT : GROUND.SAND;
        if (world.forest[ti] !== 0) { world.forest[ti] = 0; markTileDirty(state, 'forest', tx, ty); trees = true; }
      }
      markTileDirty(state, 'terrain', tx, ty);
      if (tx < x0) x0 = tx;
      if (ty < y0) y0 = ty;
      if (tx + 1 > x1) x1 = tx + 1;
      if (ty + 1 > y1) y1 = ty + 1;
      wet = true;
    }

    // Tiles touching a changed vertex.
    const tx0 = Math.max(0, x0 - 1), ty0 = Math.max(0, y0 - 1), tx1 = Math.min(N - 1, x1), ty1 = Math.min(N - 1, y1);
    let sailing = false;
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const ti = ty * N + tx, i = ty * S + tx;
        const deep = water[ti] !== WATER.NONE
          && waterY[ti] - (h[i] + h[i + 1] + h[i + S] + h[i + S + 1]) * 0.25 >= NAV_MIN_DEPTH ? 1 : 0;
        if (nav[ti] !== deep) { nav[ti] = deep; sailing = true; }
      }
    }
    if (wet) markShore(world, tx0 - 1, ty0 - 1, tx1 + 1, ty1 + 1);
    state.ver.terrain++;
    if (sailing) state.ver.nav++;
    if (trees) state.ver.forest++;
    evt.x0 = tx0; evt.y0 = ty0; evt.x1 = tx1; evt.y1 = ty1;
    sim.emit('terrain:changed', evt);
    return true;
  }

  // ------------------------------------------------------------------------------ sim.api.world
  function setVertexHeights(vis, ys, opts) {
    const dryRun = !!(opts && opts.dryRun), force = !!(opts && opts.force);
    const h = world.heightV;
    begin();
    for (let k = 0, n = vis.length; k < n; k++) {
      const v = vis[k] | 0;
      if (v < 0 || v >= nv) continue;
      const y = snapHeight(ys[k]);
      if (stamp[v] === gen) { val[v] = y; continue; }
      if (Math.abs(y - h[v]) < EPS) continue;
      if (!force && locked(v % S, (v / S) | 0)) return { ok: false, error: ERR.OCCUPIED, volume: 0, cost: 0 };
      addTarget(v, y);
    }
    if (work.length > 0) settleDirect(false);
    const vol = volume();
    if (!dryRun && vol > 0) commit();
    return { ok: true, volume: vol, cost: sim.money.price(vol * EARTHWORK_COST) };
  }

  function flattenRect(tx, ty, w, hgt, y, opts) {
    const dryRun = !!(opts && opts.dryRun), force = !!(opts && opts.force);
    tx |= 0; ty |= 0; w |= 0; hgt |= 0;
    if (w < 1 || hgt < 1 || tx < 0 || ty < 0 || tx + w > N || ty + hgt > N) {
      return { ok: false, error: ERR.OUT_OF_BOUNDS, y: 0, volume: 0, cost: 0 };
    }
    const h = world.heightV;
    if (y === undefined || y === null || !Number.isFinite(y)) {
      let sum = 0;
      for (let vy = ty; vy <= ty + hgt; vy++) for (let vx = tx; vx <= tx + w; vx++) sum += h[vy * S + vx];
      y = sum / ((w + 1) * (hgt + 1));
      // A default platform never ends up awash: it clears every water surface it touches.
      for (let oy = Math.max(0, ty - 1); oy <= Math.min(N - 1, ty + hgt); oy++) {
        for (let ox = Math.max(0, tx - 1); ox <= Math.min(N - 1, tx + w); ox++) {
          const oi = oy * N + ox;
          if (world.water[oi] !== WATER.NONE && world.waterY[oi] + 0.5 > y) y = world.waterY[oi] + 0.5;
        }
      }
    }
    const target = snapHeight(y);
    begin();
    for (let vy = ty; vy <= ty + hgt; vy++) {
      for (let vx = tx; vx <= tx + w; vx++) {
        const v = vy * S + vx;
        if (!force && Math.abs(target - h[v]) >= EPS && locked(vx, vy)) {
          return { ok: false, error: ERR.OCCUPIED, y: target, volume: 0, cost: 0 };
        }
        addTarget(v, target);
      }
    }
    relax(1, false);
    relax(-1, false);
    settleDirect(true);
    const vol = volume();
    if (!dryRun && vol > 0) commit();
    return { ok: true, y: target, volume: vol, cost: sim.money.price(vol * EARTHWORK_COST) };
  }

  // ------------------------------------------------------------------------------ brush commands
  function previewTiles() {
    const h = world.heightV, tiles = [];
    if (++pgen >= 0xfffffff0) { pStamp.fill(0); pgen = 1; }
    for (let k = 0, n = work.length; k < n; k++) {
      const v = work[k];
      if (Math.abs(val[v] - h[v]) < EPS) continue;
      const vx = v % S, vy = (v / S) | 0;
      for (let c = 0; c < 4; c++) {
        const tx = vx - (c & 1), ty = vy - (c >> 1);
        if (tx < 0 || ty < 0 || tx >= N || ty >= N) continue;
        const ti = ty * N + tx;
        if (pStamp[ti] !== pgen) { pStamp[ti] = pgen; tiles.push(ti); }
      }
    }
    return tiles;
  }

  /**
   * terraform.raise / lower / level / smooth.
   * @param {'raise'|'lower'|'level'|'smooth'} kind @param {object} cmd
   */
  function brush(kind, cmd) {
    lockFlags = TFLAG.BRIDGE_ABOVE | TFLAG.TUNNEL_BELOW;
    try { return brushSolve(kind, cmd); } finally { lockFlags = 0; }
  }

  function brushSolve(kind, cmd) {
    const radius = cmd.radius === undefined ? 0 : cmd.radius;
    if (!Number.isFinite(cmd.vx) || !Number.isFinite(cmd.vy) || !Number.isInteger(radius)) return fail(ERR.BAD_ARGS);
    if (radius < 0 || radius > MAX_BRUSH_RADIUS) return fail(ERR.BAD_ARGS);
    const cx = Math.round(cmd.vx), cy = Math.round(cmd.vy);
    if (cx < 0 || cy < 0 || cx > N || cy > N) return fail(ERR.OUT_OF_BOUNDS);
    const h = world.heightV;
    let amount = 0, level = 0;
    if (kind === 'raise' || kind === 'lower') {
      amount = cmd.amount === undefined ? 1 : cmd.amount;
      if (!Number.isFinite(amount) || amount <= 0) return fail(ERR.BAD_ARGS);
      amount = Math.max(HEIGHT_STEP, Math.round(amount / HEIGHT_STEP) * HEIGHT_STEP);
      if (kind === 'lower') amount = -amount;
    } else if (kind === 'level') {
      level = cmd.height === undefined ? h[cy * S + cx] : cmd.height;
      if (!Number.isFinite(level)) return fail(ERR.BAD_ARGS);
      level = snapHeight(level);
    }

    ensure();
    bV.length = bD.length = bT.length = 0;
    let wanted = 0;
    const r2 = radius * (radius + 1);
    for (let dy = -radius; dy <= radius; dy++) {
      const vy = cy + dy;
      if (vy < 0 || vy > N) continue;
      for (let dx = -radius; dx <= radius; dx++) {
        const vx = cx + dx;
        if (vx < 0 || vx > N || dx * dx + dy * dy > r2) continue;
        const v = vy * S + vx;
        let want;
        if (kind === 'level') want = level;
        else if (kind === 'smooth') {
          let sum = 0, cnt = 0;
          if (vx > 0) { sum += h[v - 1]; cnt++; }
          if (vx < N) { sum += h[v + 1]; cnt++; }
          if (vy > 0) { sum += h[v - S]; cnt++; }
          if (vy < N) { sum += h[v + S]; cnt++; }
          want = snapHeight((h[v] + sum / cnt) * 0.5);
        } else want = snapHeight(h[v] + amount);
        if (locked(vx, vy)) continue;
        if (Math.abs(want - h[v]) >= EPS) wanted++;
        bV.push(v); bD.push(want);
      }
    }
    if (bV.length === 0) return fail(ERR.OCCUPIED);
    if (wanted === 0) return fail(ERR.NOTHING);

    // Solve, then refine: every round may add locked vertices to respect or banks that must hold.
    if (++cgen >= 0xfffffff0) { cStamp.fill(0); cgen = 1; }
    fixV.length = floorV.length = floorL.length = 0;
    let settled = false;
    for (let round = 0; round < MAX_ROUNDS && !settled; round++) {
      for (let k = 0; k < bV.length; k++) {
        const v = bV[k], vx = v % S, vy = (v / S) | 0;
        let y = bD[k];
        for (let f = 0; f < fixV.length; f++) {
          const u = fixV[f], reach = STEP * (Math.abs(u % S - vx) + Math.abs(((u / S) | 0) - vy)), hu = h[u];
          if (y > hu + reach) y = hu + reach; else if (y < hu - reach) y = hu - reach;
        }
        for (let f = 0; f < floorV.length; f++) {
          const u = floorV[f], min = floorL[f] - STEP * (Math.abs(u % S - vx) + Math.abs(((u / S) | 0) - vy));
          if (y < min) y = min;
        }
        bT[k] = snapHeight(y);
      }
      begin();
      for (let k = 0; k < bV.length; k++) addTarget(bV[k], bT[k]);
      newConflicts = 0;
      relax(1, true);
      relax(-1, true);
      if (overflow) return fail(ERR.LIMIT, 'Too much earth to move at once');
      settled = planWater() + newConflicts === 0;
    }
    if (!settled) return fail(ERR.INVALID, 'The ground here cannot be shaped like that');

    const vol = volume();
    if (vol === 0) {
      // Held in place by what stands next to it, or by water that would otherwise run away.
      if (fixV.length > 0) return fail(ERR.OCCUPIED);
      return floorV.length > 0 ? fail(ERR.INVALID, 'The water here would drain away') : fail(ERR.NOTHING);
    }
    const cost = sim.money.price(vol * EARTHWORK_COST);
    const preview = { tiles: previewTiles(), bad: [], segs: [], boxes: [] };
    if (cmd.dryRun) return ok({ cost, volume: vol, preview });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, volume: vol, preview });
    commit();
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    return ok({ cost, volume: vol, preview });
  }

  return { setVertexHeights, flattenRect, brush };
}
