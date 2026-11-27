// World generation, part 4: industries. They are placed as supply chains around towns, so the
// map never holds a factory without a source for each input or a mine nobody can buy from:
//   1. every town first gets, within reach, one complete chain ending in a good towns consume;
//   2. the rest of the budget goes to further chains and to single industries whose partners
//      already stand near the chosen town.
// A chain is placed all or nothing, and existing industries near the town are reused.

import {
  BUILD_MAX_SLOPE, CARGO, INDUSTRY_TYPES, INDUSTRY_COUNT, CLIMATE, HEIGHT_STEP, TERRAFORM_MAX_STEP,
  industryAvailable, townGoods, rngFork, rngFloat, rngInt, tileSlope, hash2,
} from '../core/index.js';

export const SITE_GAP = 4;              // free tiles between two industry footprints
export const SITE_EDGE = 4;             // free tiles between a footprint and the map edge
export const TOWN_CLEAR = 10;           // tiles around a town centre kept free for the town
export const NEAR_TOWN_MAX = 30;        // a 'near_town' industry stands at most this far from its town
export const CHAIN_REACH = 60;          // a town's chain lies within this many tiles of its centre
const REACH = CHAIN_REACH - 4;          // what generation aims for (footprint centre to town centre)
const MAX_SPREAD = 5;                   // metres between the highest and lowest vertex of a footprint

/** Footprint of an industry type at a rotation (odd rotations swap width and depth). */
export function footprintOf(type, rot) {
  const d = INDUSTRY_TYPES[type];
  return rot & 1 ? { w: d.h, h: d.w } : { w: d.w, h: d.h };
}

/** Free tiles between two inclusive tile rects (0 = touching, negative = overlapping). */
export function rectGap(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1) {
  const dx = Math.max(bx0 - ax1, ax0 - bx1) - 1, dy = Math.max(by0 - ay1, ay0 - by1) - 1;
  return Math.max(dx, dy);
}

/** Tiles a town of this relative size keeps to itself (less on maps too small to spare them). */
export function townClearance(size, mapSize = 256) {
  return Math.min(TOWN_CLEAR + Math.round(4 * size), Math.max(TOWN_CLEAR, mapSize >> 2));
}

/**
 * The height a footprint is levelled to, or NaN when the ground is too uneven for a platform.
 * The height stays within TERRAFORM_MAX_STEP of every vertex bordering the footprint, so levelling
 * moves the footprint's own vertices and nothing around them.
 */
export function platformHeight(world, tx, ty, w, h) {
  const N = world.size, S = N + 1, hv = world.heightV;
  let sum = 0, lo = Infinity, hi = -Infinity;
  for (let y = ty; y <= ty + h; y++) {
    for (let x = tx; x <= tx + w; x++) { const e = hv[y * S + x]; sum += e; if (e < lo) lo = e; if (e > hi) hi = e; }
  }
  if (hi - lo > MAX_SPREAD) return NaN;
  let rlo = Infinity, rhi = -Infinity;
  for (let x = tx; x <= tx + w; x++) {
    if (ty > 0) { const e = hv[(ty - 1) * S + x]; if (e < rlo) rlo = e; if (e > rhi) rhi = e; }
    if (ty + h < N) { const e = hv[(ty + h + 1) * S + x]; if (e < rlo) rlo = e; if (e > rhi) rhi = e; }
  }
  for (let y = ty; y <= ty + h; y++) {
    if (tx > 0) { const e = hv[y * S + tx - 1]; if (e < rlo) rlo = e; if (e > rhi) rhi = e; }
    if (tx + w < N) { const e = hv[y * S + tx + w + 1]; if (e < rlo) rlo = e; if (e > rhi) rhi = e; }
  }
  if (rhi - rlo > 2 * TERRAFORM_MAX_STEP) return NaN;
  let y = Math.round(sum / ((w + 1) * (h + 1)) / HEIGHT_STEP) * HEIGHT_STEP;
  if (y > rlo + TERRAFORM_MAX_STEP) y = rlo + TERRAFORM_MAX_STEP;
  if (y < rhi - TERRAFORM_MAX_STEP) y = rhi - TERRAFORM_MAX_STEP;
  return y;
}

const RELAXED_SPREAD = 2 * TERRAFORM_MAX_STEP;   // fallback platforms may cut and fill this much...
const CONE_RINGS = 2;                             // ...shaping at most this many vertex rings around them

/**
 * Earthworks around a platform at height y: vertex ring d (4-neighbour steps from the footprint)
 * is clamped into y +- d * TERRAFORM_MAX_STEP, ring by ring until a ring needs no change. Clamping
 * into bands whose bounds differ by one step between neighbours keeps every step legal.
 * @returns {boolean} the work stays within `rings` rings (nothing is written unless `apply`)
 */
function coneLevel(world, tx, ty, w, h, y, apply, rings = CONE_RINGS) {
  const N = world.size, S = N + 1, hv = world.heightV;
  for (let d = 1; d <= rings + 1; d++) {
    const lo = y - d * TERRAFORM_MAX_STEP, hi = y + d * TERRAFORM_MAX_STEP;
    let changed = false;
    for (let vy = Math.max(0, ty - d); vy <= Math.min(N, ty + h + d); vy++) {
      const ey = vy < ty ? ty - vy : vy > ty + h ? vy - ty - h : 0;
      for (let vx = Math.max(0, tx - d); vx <= Math.min(N, tx + w + d); vx++) {
        const ex = vx < tx ? tx - vx : vx > tx + w ? vx - tx - w : 0;
        if (ex + ey !== d) continue;
        const e = hv[vy * S + vx];
        if (e >= lo && e <= hi) continue;
        if (d > rings) return false;
        changed = true;
        if (apply) hv[vy * S + vx] = e < lo ? lo : hi;
      }
    }
    if (!changed) return true;
  }
  return true;
}

function meanHeight(world, tx, ty, w, h) {
  const S = world.size + 1, hv = world.heightV;
  let sum = 0;
  for (let y = ty; y <= ty + h; y++) for (let x = tx; x <= tx + w; x++) sum += hv[y * S + x];
  return Math.round(sum / ((w + 1) * (h + 1)) / HEIGHT_STEP) * HEIGHT_STEP;
}

/**
 * Fallback for cramped towns: a platform on rougher ground (the footprint may span up to
 * RELAXED_SPREAD), levelled with a short cone of earthworks. @returns {number} height or NaN
 */
export function relaxedPlatformHeight(world, tx, ty, w, h) {
  const N = world.size, S = N + 1, hv = world.heightV;
  let lo = Infinity, hi = -Infinity;
  for (let y = ty; y <= ty + h; y++) {
    for (let x = tx; x <= tx + w; x++) { const e = hv[y * S + x]; if (e < lo) lo = e; if (e > hi) hi = e; }
  }
  if (hi - lo > RELAXED_SPREAD || tx < CONE_RINGS || ty < CONE_RINGS || tx + w > N - CONE_RINGS || ty + h > N - CONE_RINGS) return NaN;
  const y = meanHeight(world, tx, ty, w, h);
  return y > 0.5 && coneLevel(world, tx, ty, w, h, y, false) ? y : NaN;
}

/**
 * Level every industry site (generation only). Sites stand at least SITE_GAP tiles apart and three
 * tiles from water, so no site's earthworks reach another site or the water.
 */
export function levelSites(world) {
  const S = world.size + 1, hv = world.heightV;
  for (const s of world.industrySites) {
    const f = footprintOf(s.type, s.rot);
    let y = platformHeight(world, s.tx, s.ty, f.w, f.h);
    if (Number.isNaN(y)) {
      y = relaxedPlatformHeight(world, s.tx, s.ty, f.w, f.h);
      // A neighbouring site's earthworks may have shifted the ground a little since it was chosen.
      if (Number.isNaN(y)) y = Math.max(0.5, meanHeight(world, s.tx, s.ty, f.w, f.h));
      coneLevel(world, s.tx, s.ty, f.w, f.h, y, true, 4 * CONE_RINGS);
    }
    for (let vy = s.ty; vy <= s.ty + f.h; vy++) for (let vx = s.tx; vx <= s.tx + f.w; vx++) hv[vy * S + vx] = y;
  }
}

/**
 * The industry types a chain ending in `final` needs: the type itself plus, recursively, one
 * producer for each required input (and sometimes one for an optional input).
 */
function buildRecipe(ctx, final, out = []) {
  if (out.includes(final)) return out;
  out.push(final);
  const def = INDUSTRY_TYPES[final];
  for (const inp of def.inputs) {
    const makers = ctx.makers[inp.cargo];
    if (makers.length) buildRecipe(ctx, makers[rngInt(ctx.rng, makers.length)], out);
  }
  for (const inp of def.optional) {
    const makers = ctx.makers[inp.cargo];
    if (makers.length && rngFloat(ctx.rng) < 0.5) buildRecipe(ctx, makers[rngInt(ctx.rng, makers.length)], out);
  }
  return out;
}

/** True when a town has, within reach, this type and everything its required inputs need. */
function chainNear(ctx, t, type, depth = 0) {
  if (ctx.near[t][type] === 0 || depth > 6) return false;
  for (const inp of INDUSTRY_TYPES[type].inputs) {
    let found = false;
    for (const m of ctx.makers[inp.cargo]) if (chainNear(ctx, t, m, depth + 1)) { found = true; break; }
    if (!found) return false;
  }
  return true;
}

function townSupplied(ctx, t) {
  for (const f of ctx.finals) if (chainNear(ctx, t, f)) return true;
  return false;
}

/** How well a spot suits a type's placement preference, roughly 0..1. */
function siteScore(ctx, def, cx, cy) {
  const { g } = ctx, { N, world } = g;
  let trees = 0, lo = Infinity, hi = -Infinity, wet = 0, n = 0;
  for (let k = 0; k < 9; k++) {
    const x = Math.round(cx + ((k % 3) - 1) * 5), y = Math.round(cy + (((k / 3) | 0) - 1) * 5);
    if (x < 0 || y < 0 || x >= N || y >= N) continue;
    const ti = y * N + x, e = world.heightV[y * (N + 1) + x];
    trees += world.forest[ti];
    wet += g.moist[ti];
    if (e < lo) lo = e;
    if (e > hi) hi = e;
    n++;
  }
  trees /= 255 * n; wet /= 255 * n;
  const relief = hi - lo;
  switch (def.site) {
    case 'forest': return trees * 1.4;
    case 'hills': return Math.min(1, relief / 28) + Math.min(0.5, lo / 240);
    case 'flat': return 1 - Math.min(1, relief / 14) - 0.5 * trees + (world.climate === CLIMATE.ARID ? 0.7 * wet : 0.2 * wet);
    case 'near_town': return 0.6 - Math.min(0.6, relief / 20) - 0.2 * trees;
    default: return 0.3 - 0.3 * trees;
  }
}

/** True when a w x h footprint at tx,ty keeps its distance from every site in the list. */
function clearOf(list, tx, ty, w, h) {
  const x1 = tx + w - 1, y1 = ty + h - 1;
  for (let i = 0; i < list.length; i++) {
    const s = list[i], f = footprintOf(s.type, s.rot);
    if (rectGap(tx, ty, x1, y1, s.tx, s.ty, s.tx + f.w - 1, s.ty + f.h - 1) < SITE_GAP) return false;
  }
  return true;
}

/** Can a w x h footprint stand with its NW tile at tx,ty, given the sites committed so far? */
function footprintFree(ctx, tx, ty, w, h) {
  const { g, sites, relaxed } = ctx, { N, world } = g, blocked = relaxed ? ctx.blockedWet : ctx.blocked;
  if (tx < SITE_EDGE || ty < SITE_EDGE || tx + w > N - SITE_EDGE || ty + h > N - SITE_EDGE) return false;
  for (let y = ty; y < ty + h; y++) for (let x = tx; x < tx + w; x++) if (blocked[y * N + x]) return false;
  if (!clearOf(sites, tx, ty, w, h)) return false;
  return !Number.isNaN(platformHeight(world, tx, ty, w, h)) || (relaxed && !Number.isNaN(relaxedPlatformHeight(world, tx, ty, w, h)));
}

/**
 * Fallback when random probing found nothing: try every position around the town. `pending` =
 * sites of the chain being placed. A search that finds no room even without them is remembered,
 * since later sites only take room away.
 */
function scanSpot(ctx, type, t, pending) {
  const { g } = ctx, { N } = g, def = INDUSTRY_TYPES[type], town = g.world.townSites[t];
  const blocked = ctx.relaxed ? ctx.blockedWet : ctx.blocked;
  const memo = t * 64 + def.w * 8 + def.h + (def.site === 'near_town' ? 32768 : 0) + (ctx.relaxed ? 65536 : 0);
  if (ctx.noRoom.has(memo)) return null;
  const rMax = def.site === 'near_town' ? NEAR_TOWN_MAX - 3 : REACH - 4;
  const R = Math.ceil(rMax);
  let best = null, bestScore = -Infinity, room = false;
  for (let rot = 0; rot < (def.w === def.h ? 1 : 2); rot++) {
    const f = footprintOf(type, rot);
    for (let ty = Math.max(SITE_EDGE, town.ty - R); ty <= Math.min(N - SITE_EDGE - f.h, town.ty + R); ty++) {
      for (let tx = Math.max(SITE_EDGE, town.tx - R); tx <= Math.min(N - SITE_EDGE - f.w, town.tx + R); tx++) {
        if (blocked[ty * N + tx]) continue;
        const cx = tx + f.w / 2, cy = ty + f.h / 2;
        const r = Math.hypot(cx - town.tx - 0.5, cy - town.ty - 0.5);
        if (r > rMax || !footprintFree(ctx, tx, ty, f.w, f.h)) continue;
        room = true;
        if (!clearOf(pending, tx, ty, f.w, f.h)) continue;
        const score = siteScore(ctx, def, cx, cy) + 0.25 * hash2(g.opt.seed, tx, ty) / 4294967296 - 0.004 * r;
        if (score > bestScore) {
          const turn = hash2(g.opt.seed, ty, tx);
          bestScore = score;
          best = { type, tx, ty, rot: def.w === def.h ? turn & 3 : rot + 2 * (turn & 1) };
        }
      }
    }
  }
  if (!room) ctx.noRoom.add(memo);
  return best;
}

/** Best of a number of random spots around a town for one industry type, or null. */
function findSpot(ctx, type, t, pending) {
  const { g, rng } = ctx, def = INDUSTRY_TYPES[type], town = g.world.townSites[t];
  const nearTown = def.site === 'near_town';
  const rMin = nearTown ? townClearance(town.size, g.N) + 1 : 15;
  const rMax = nearTown ? NEAR_TOWN_MAX - 3 : REACH - 4;
  let best = null, bestScore = -Infinity;
  for (let k = 0; k < 110; k++) {
    const a = rngFloat(rng) * Math.PI * 2;
    const r = Math.sqrt(rMin * rMin + rngFloat(rng) * (rMax * rMax - rMin * rMin));
    const rot = rngInt(rng, 4), jitter = rngFloat(rng);
    const f = footprintOf(type, rot);
    const cx = town.tx + 0.5 + Math.cos(a) * r, cy = town.ty + 0.5 + Math.sin(a) * r;
    const tx = Math.round(cx - f.w / 2), ty = Math.round(cy - f.h / 2);
    if (!footprintFree(ctx, tx, ty, f.w, f.h) || !clearOf(pending, tx, ty, f.w, f.h)) continue;
    const score = siteScore(ctx, def, cx, cy) + 0.25 * jitter - 0.004 * r;
    if (score > bestScore) { bestScore = score; best = { type, tx, ty, rot }; }
  }
  return best || scanSpot(ctx, type, t, pending);
}

function commit(ctx, site) {
  const { g, near, nearCount, count } = ctx, towns = g.world.townSites;
  const f = footprintOf(site.type, site.rot);
  const cx = site.tx + f.w / 2, cy = site.ty + f.h / 2;
  ctx.sites.push(site);
  count[site.type]++;
  for (let t = 0; t < towns.length; t++) {
    if (Math.hypot(towns[t].tx + 0.5 - cx, towns[t].ty + 0.5 - cy) <= REACH) { near[t][site.type]++; nearCount[t]++; }
  }
}

/** Place every listed type around town t, or none of them. */
function placeAll(ctx, t, types) {
  const pending = [];
  for (const type of types) {
    const spot = findSpot(ctx, type, t, pending);
    if (!spot) return false;
    pending.push(spot);
  }
  for (const s of pending) commit(ctx, s);
  return true;
}

function weightedPick(rng, items, weights) {
  let total = 0;
  for (let i = 0; i < items.length; i++) total += weights[i];
  if (!(total > 0)) return -1;
  let x = rngFloat(rng) * total;
  for (let i = 0; i < items.length; i++) { x -= weights[i]; if (x < 0) return items[i]; }
  return items[items.length - 1];
}

/** Industries wanted on the map: 2 per town at density 0.5 (SPEC 3.3), 0.6 to 3.4 across the range. */
export function industryBudget(townCount, density) {
  return townCount > 0 ? Math.max(1, Math.round(townCount * (0.6 + 2.8 * density))) : 0;
}

/** Fill world.industrySites: [{type, tx, ty, rot}]. Needs world.townSites, g.distW, g.moist. */
export function* genIndustries(g) {
  const { N, nt, world, opt } = g;
  const sites = world.industrySites = [];
  const towns = world.townSites;
  const climate = world.climate, year = opt.startYear;
  const avail = [];
  for (const d of INDUSTRY_TYPES) if (industryAvailable(d.id, climate, year)) avail.push(d.id);
  if (towns.length === 0 || avail.length === 0) { yield 1; return; }

  const rng = rngFork(g.rng, 61);
  const goods = townGoods(climate, year);
  const makers = CARGO.map(() => []), users = CARGO.map(() => []);
  for (const id of avail) {
    const d = INDUSTRY_TYPES[id];
    for (const o of d.outputs) makers[o.cargo].push(id);
    for (const i of d.inputs) users[i.cargo].push(id);
    for (const i of d.optional) users[i.cargo].push(id);
  }
  const finals = avail.filter((id) => INDUSTRY_TYPES[id].outputs.some((o) => goods.includes(o.cargo)));

  // Tiles no footprint may use: wet or next to water, or inside a town's own ground (blockedWet);
  // in the normal passes also steep tiles (blocked).
  const blocked = new Uint8Array(nt), blockedWet = new Uint8Array(nt);
  for (let ty = 0; ty < N; ty++) {
    for (let tx = 0; tx < N; tx++) {
      const ti = ty * N + tx;
      if (g.distW[ti] <= 2) blockedWet[ti] = 1;
      if (blockedWet[ti] || tileSlope(world, tx, ty) > BUILD_MAX_SLOPE) blocked[ti] = 1;
    }
  }
  for (const t of towns) {
    const r = townClearance(t.size, N) - 1;
    for (let y = Math.max(0, t.ty - r); y <= Math.min(N - 1, t.ty + r); y++) {
      for (let x = Math.max(0, t.tx - r); x <= Math.min(N - 1, t.tx + r); x++) blocked[y * N + x] = blockedWet[y * N + x] = 1;
    }
  }
  yield 0.1;

  const ctx = {
    g, rng, sites, blocked, blockedWet, relaxed: false, makers, users, finals,
    near: towns.map(() => new Uint8Array(INDUSTRY_COUNT)),   // per town: industries of each type within reach
    nearCount: new Int32Array(towns.length),
    count: new Int32Array(INDUSTRY_COUNT),
    noRoom: new Set(),
  };
  const missingFor = (t, recipe) => recipe.filter((type) => ctx.near[t][type] === 0);

  // 1. A complete chain for every town, shortest missing part first, rarer goods preferred. A town
  //    boxed in by water and steep ground gets a second try on rougher ground.
  const supplyTown = (t) => {
    const options = finals.map((f) => {
      const missing = missingFor(t, buildRecipe(ctx, f));
      return { missing, cost: missing.length + 1.5 * ctx.count[f] / (1 + INDUSTRY_TYPES[f].weight) + 2 * rngFloat(rng) };
    });
    options.sort((a, b) => a.cost - b.cost);
    for (const o of options) if (o.missing.length > 0 && placeAll(ctx, t, o.missing)) return;
  };
  for (let t = 0; t < towns.length; t++) {
    if (!townSupplied(ctx, t)) supplyTown(t);
    yield 0.1 + 0.45 * (t + 1) / towns.length;
  }
  ctx.relaxed = true;
  for (let t = 0; t < towns.length; t++) if (!townSupplied(ctx, t)) supplyTown(t);
  ctx.relaxed = false;
  yield 0.6;

  // 2. Spend what is left of the budget.
  const budget = industryBudget(towns.length, opt.industryDensity);
  const townIds = towns.map((_, i) => i);
  for (let guard = budget * 8; sites.length < budget && guard > 0; guard--) {
    const t = weightedPick(rng, townIds, townIds.map((i) => 1 / (1 + ctx.nearCount[i])));
    let placed = false;
    if (rngFloat(rng) < 0.5 && finals.length) {
      const f = weightedPick(rng, finals, finals.map((id) => INDUSTRY_TYPES[id].weight / (1 + ctx.count[id])));
      const missing = missingFor(t, buildRecipe(ctx, f));
      if (missing.length > 0 && sites.length + missing.length <= budget + 1) placed = placeAll(ctx, t, missing);
    }
    if (!placed) {
      // One more of something that already has its suppliers and its customers near this town.
      const fits = avail.filter((id) => {
        const d = INDUSTRY_TYPES[id];
        for (const i of d.inputs) if (!makers[i.cargo].some((m) => ctx.near[t][m] > 0)) return false;
        for (const o of d.outputs) {
          if (!goods.includes(o.cargo) && !users[o.cargo].some((u) => ctx.near[t][u] > 0)) return false;
        }
        return true;
      });
      const pick = weightedPick(rng, fits, fits.map((id) => INDUSTRY_TYPES[id].weight / (1 + 1.5 * ctx.count[id])));
      if (pick >= 0) placeAll(ctx, t, [pick]);
    }
    if ((guard & 7) === 0) yield 0.6 + 0.4 * Math.min(1, sites.length / budget);
  }
  yield 1;
}
