// Tool controllers: one small state machine per tool id. A controller never touches the DOM and never
// mutates the sim directly; it turns the hover position and its own drag state into a command, and
// the manager (index.js) dry-runs that command for the ghost and runs it for real on commit.
//
// Controller shape (everything except id / defaults is optional):
//   id, dragging, confirmTap      confirmTap: on touch the first tap previews, the second commits
//   defaults(sim) -> opts
//   enter(), leave()
//   hoverChanged(tileChanged, vertexChanged)   ctx.hover was refreshed
//   down(info), up(info)          info = { x, y, moved, touch, shift }
//   cancel() -> boolean           true when it dropped a drag / anchor
//   rotate(), wheel(ev) -> boolean, tick(dt)
//   command() -> cmd|null         the command for the current hover and drag state
//   preview() -> {cmd, result}|null   own dry-run logic instead of command() (auto rotation)
//   cursorGhost() -> Preview|null     ghost while there is no command yet
//   fallbackGhost(cmd) -> Preview     ghost when the dry-run result carries no preview
//   afterPreview(cmd, result)         extra overlays (catchment)

import {
  MODE, NET, SIGNAL, STATION_CARGO, STATION_TYPES, AIRPORT_SIZES, DEPOT_TYPES, ERR, OCC, TILE,
  route8, expandPath8, dir8Of, dirTurn, clamp,
} from '../sim/core/index.js';

const TERRAFORM_OPS = ['raise', 'lower', 'level', 'smooth'];
const ROADSIDE = { bus_stop: true, tram_stop: true };
const BULLDOZE_CONFIRM = 12;      // things removed by one drag before the player is asked
const SIGNAL_REACH = 14;          // metres from the cursor to the nearest track edge
const FALLBACK_TILE_CAP = 4096;

function preview(tiles, bad, boxes) { return { tiles, bad: bad || [], segs: [], boxes: boxes || [] }; }

function pathTiles(sim, waypoints) {
  const flat = expandPath8(waypoints), n = sim.state.world.size, out = [];
  if (!flat) return out;
  for (let i = 0; i < flat.length; i += 2) {
    const x = flat[i], y = flat[i + 1];
    if (x >= 0 && y >= 0 && x < n && y < n) out.push(y * n + x);
  }
  return out;
}

function rectTiles(sim, x0, y0, x1, y1) {
  const n = sim.state.world.size, out = [];
  if (x0 > x1) { const t = x0; x0 = x1; x1 = t; }
  if (y0 > y1) { const t = y0; y0 = y1; y1 = t; }
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(n - 1, x1); y1 = Math.min(n - 1, y1);
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > FALLBACK_TILE_CAP) {
    // Too many tiles for a ghost: outline only.
    for (let x = x0; x <= x1; x++) { out.push(y0 * n + x); if (y1 !== y0) out.push(y1 * n + x); }
    for (let y = y0 + 1; y < y1; y++) { out.push(y * n + x0); if (x1 !== x0) out.push(y * n + x1); }
    return out;
  }
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.push(y * n + x);
  return out;
}

// ------------------------------------------------------------------ road / rail / upgrade drags

/**
 * How badly a new rail leg meets the track already on a tile: 0 straight, 1 a 45 degree switch,
 * 8 a turn trains cannot take. `arriving` = the leg ends on the tile (else it starts there).
 */
function railJoinTurn(net, size, tx, ty, dir, arriving) {
  const node = net.nodes[net.tileRail[ty * size + tx]];
  if (!node || !node.edges || node.edges.length === 0) return 0;
  let best = 4;
  for (let i = 0; i < node.edges.length; i++) {
    const e = net.edges[node.edges[i]];
    if (!e) continue;
    const away = e.a === node.id ? e.dir : (e.dir + 4) & 7;
    const turn = arriving ? dirTurn(dir, away) : dirTurn((away + 4) & 7, dir);
    if (turn < best) best = turn;
  }
  return best <= 1 ? best : 8;
}

function railBendScore(sim, path) {
  if (path.length < 2) return 0;
  const net = sim.state.net, n = sim.state.world.size;
  const a = path[0], a1 = path[1], b = path[path.length - 1], b0 = path[path.length - 2];
  return railJoinTurn(net, n, a[0], a[1], dir8Of(a1[0] - a[0], a1[1] - a[1]), false)
    + railJoinTurn(net, n, b[0], b[1], dir8Of(b[0] - b0[0], b[1] - b0[1]), true);
}

/** Waypoints that follow the existing network between two tiles (for the upgrade tool), or null. */
function alongNetwork(sim, rail, ax, ay, bx, by) {
  const api = sim.api.network;
  const netId = rail ? NET.RAIL : NET.ROAD, mode = rail ? MODE.RAIL : MODE.ROAD;
  const na = api.nodeAt(netId, ax, ay), nb = api.nodeAt(netId, bx, by);
  if (!na || !nb || na === nb) return null;
  let p = api.findPath(mode, na, nb), reversed = false;
  if (!p) { p = api.findPath(mode, nb, na); reversed = true; }
  if (!p || !p.nodes || p.nodes.length < 2) return null;
  const nodes = sim.state.net.nodes, count = p.nodes.length, out = [];
  let lastDir = -2;
  for (let i = 0; i < count; i++) {
    const nd = nodes[p.nodes[reversed ? count - 1 - i : i]];
    if (!nd) return null;
    if (out.length === 0) { out.push([nd.tx, nd.ty]); continue; }
    const q = out[out.length - 1];
    if (q[0] === nd.tx && q[1] === nd.ty) continue;
    const d = dir8Of(nd.tx - q[0], nd.ty - q[1]);
    if (d < 0) return null;
    if (d === lastDir && out.length >= 2) { q[0] = nd.tx; q[1] = nd.ty; } else { out.push([nd.tx, nd.ty]); lastDir = d; }
  }
  return out.length >= 2 ? out : null;
}

/**
 * Drag tools that take a waypoint path. Press, drag and release builds; a click without a drag
 * drops an anchor and the next click builds from it (and chains on from the end point).
 * @param {object} ctx @param {'road'|'rail'|'upgrade'} id
 */
export function createPathTool(ctx, id) {
  let has = false, ax = 0, ay = 0;   // anchor tile
  let armed = false;                 // the anchor came from a click: wait for the next click
  let pressed = false;
  let flip = false;                  // bend the two-leg route the other way

  function drop() {
    has = false; armed = false; pressed = false;
    tool.dragging = false;
    ctx.invalidate();
  }

  function waypoints() {
    const h = ctx.hover, o = ctx.opts, sim = ctx.sim;
    const rail = id === 'rail' || (id === 'upgrade' && o.target === 'rail');
    if (id === 'upgrade') {
      const p = alongNetwork(sim, rail, ax, ay, h.tx, h.ty);
      if (p) return p;
    }
    if (!rail) return route8(ax, ay, h.tx, h.ty, flip);
    // Rail: prefer the bend that lines up with the track already at either end.
    const straightFirst = route8(ax, ay, h.tx, h.ty, false);
    if (straightFirst.length < 3) return straightFirst;
    const diagFirst = route8(ax, ay, h.tx, h.ty, true);
    const preferDiag = railBendScore(sim, diagFirst) < railBendScore(sim, straightFirst);
    return preferDiag !== flip ? diagFirst : straightFirst;
  }

  const tool = {
    id,
    dragging: false,
    defaults() {
      if (id === 'road') return { roadType: 'country', oneWay: false, busLane: false, tram: 0, bridge: 'auto' };
      if (id === 'rail') return { railType: 'rail', elec: false, bridge: 'auto' };
      return { target: 'road' };
    },
    enter() { has = false; armed = false; pressed = false; flip = false; tool.dragging = false; },
    leave() { has = false; armed = false; pressed = false; tool.dragging = false; },
    hoverChanged(tileChanged) { if (tileChanged) ctx.invalidate(); },

    down() {
      const h = ctx.hover;
      pressed = true;
      if (!has) {
        has = true; armed = false;
        ax = h.tx; ay = h.ty;
        tool.dragging = true;
        ctx.invalidate();
      }
    },

    up() {
      if (!pressed) return;
      pressed = false;
      if (!has) return;
      const h = ctx.hover;
      if (!h.valid) { if (!armed) drop(); return; }
      if (h.tx === ax && h.ty === ay) { armed = true; return; }
      const cmd = tool.command();
      const r = cmd ? ctx.commit(cmd, 'build') : null;
      if (armed) {
        if (r && r.ok) { ax = h.tx; ay = h.ty; }
        ctx.invalidate();
      } else {
        drop();
      }
    },

    cancel() {
      if (!has) return false;
      drop();
      return true;
    },

    rotate() { flip = !flip; ctx.invalidate(); },

    command() {
      const h = ctx.hover, o = ctx.opts;
      if (!has || !h.valid || (h.tx === ax && h.ty === ay)) return null;
      const path = waypoints();
      if (id === 'road') {
        return { type: 'road.build', path, roadType: o.roadType, oneWay: !!o.oneWay, busLane: !!o.busLane, tram: o.tram | 0, bridge: o.bridge || 'auto' };
      }
      if (id === 'rail') {
        return { type: 'rail.build', path, railType: o.railType, elec: !!o.elec, bridge: o.bridge || 'auto' };
      }
      if (o.target === 'rail') {
        const c = { type: 'rail.upgrade', path };
        if (o.railType != null) c.railType = o.railType;
        if (o.elec != null) c.elec = !!o.elec;
        return c;
      }
      const c = { type: 'road.upgrade', path };
      if (o.roadType != null) c.roadType = o.roadType;
      if (o.oneWay != null) c.oneWay = !!o.oneWay;
      if (o.busLane != null) c.busLane = !!o.busLane;
      if (o.tram != null) c.tram = o.tram | 0;
      return c;
    },

    cursorGhost() {
      const h = ctx.hover;
      return preview([h.ty * ctx.sim.state.world.size + h.tx]);
    },
    fallbackGhost(cmd) { return preview(pathTiles(ctx.sim, cmd.path)); },
  };
  return tool;
}

// ------------------------------------------------------------------ free-form roads and track

/** Clicks each drawing mode needs: straight line, three-point curve, four-point curve, chained arcs, join two ends. */
export const LAY_MODES = Object.freeze({ continuous: 2, straight: 2, curve: 3, complex: 4, connect: 2, parallel: 2 });

/**
 * Road and track at any angle. Every click (or the two ends of a drag) adds a point; when the mode
 * has its points the curve is built. Continuous and straight carry on from the end point.
 * @param {object} ctx @param {'road'|'rail'} id
 */
export function createLayTool(ctx, id) {
  const pts = [];
  let pressed = false, lastX = NaN, lastZ = NaN;
  const mode = () => (LAY_MODES[ctx.opts.mode] ? ctx.opts.mode : 'continuous');
  const far = (p, h) => Math.hypot(p[0] - h.x, p[1] - h.z) >= 4;
  const ang = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0]);
  function drop() { pts.length = 0; pressed = false; tool.dragging = false; ctx.invalidate(); }

  function make(to) {
    const o = ctx.opts, m = mode();
    const c = id === 'road'
      ? { type: 'road.lay', roadType: o.roadType, oneWay: !!o.oneWay, busLane: !!o.busLane, tram: o.tram | 0, bridge: o.bridge || 'auto' }
      : { type: 'rail.lay', railType: o.railType, elec: !!o.elec, bridge: o.bridge || 'auto' };
    c.from = pts[0]; c.to = to;
    if (o.steep) c.steep = true;
    if (o.clear) c.clear = true;
    if (id === 'rail' && (o.signals === 'oneway' || o.signals === 'block')) { c.signals = o.signals; c.signalSpacing = o.signalSpacing | 0 || 320; }
    if (m === 'parallel') c.type = id === 'road' ? 'road.parallel' : 'rail.parallel';
    else if (m === 'straight') c.straight = true;
    else if (m === 'connect') c.connect = true;
    else if (m === 'curve' || m === 'complex') {
      if (pts.length < 2) c.straight = true;                       // guide line to the first control point
      else if (m === 'curve' || pts.length < 3) { c.heading = ang(pts[0], pts[1]); c.endHeading = ang(pts[1], to); }
      else c.controls = [pts[1], pts[2]];
    }
    return c;
  }

  const tool = {
    id,
    dragging: false,
    defaults() {
      return id === 'road'
        ? { roadType: 'country', oneWay: false, busLane: false, tram: 0, bridge: 'auto', mode: 'continuous' }
        : { railType: 'rail', elec: false, bridge: 'auto', mode: 'continuous' };
    },
    enter() { pts.length = 0; pressed = false; tool.dragging = false; },
    leave() { pts.length = 0; pressed = false; tool.dragging = false; },
    hoverChanged(tileChanged) {
      const h = ctx.hover;
      if (!pts.length) { if (tileChanged) ctx.invalidate(); return; }
      if (Math.abs(h.x - lastX) + Math.abs(h.z - lastZ) < 0.5) return;
      lastX = h.x; lastZ = h.z;
      ctx.invalidate();
    },
    optionChanged() { drop(); },

    down() {
      const h = ctx.hover;
      pressed = true;
      if (!pts.length && h.valid) { pts.push([h.x, h.z]); tool.dragging = true; ctx.invalidate(); }
    },

    up() {
      if (!pressed) return;
      pressed = false;
      const h = ctx.hover;
      if (!pts.length || !h.valid || !far(pts[pts.length - 1], h)) return;
      const m = mode();
      if (pts.length < LAY_MODES[m] - 1) { pts.push([h.x, h.z]); ctx.invalidate(); return; }
      const r = ctx.commit(make([h.x, h.z]), 'build');
      if (r && r.ok) {
        pts.length = 0;
        if (m === 'continuous' || m === 'straight') pts.push(r.end ? [r.end[0], r.end[1]] : [h.x, h.z]);
        else tool.dragging = false;
      }
      ctx.invalidate();
    },

    cancel() {
      if (!pts.length) return false;
      drop();
      return true;
    },
    rotate() {},

    command() {
      const h = ctx.hover;
      if (!pts.length || !h.valid || !far(pts[pts.length - 1], h)) return null;
      return make([h.x, h.z]);
    },
    /** Points placed so far, for the UI hint. */
    points() { return pts.length; },

    cursorGhost() {
      const h = ctx.hover;
      return preview([h.ty * ctx.sim.state.world.size + h.tx]);
    },
    fallbackGhost() { return preview([]); },
  };
  return tool;
}

// ------------------------------------------------------------------ stations and depots

/**
 * Click-to-place tools. The ghost is centred on the cursor; roadside stops snap to the nearest road
 * tile. Until the player rotates by hand the tool turns the building toward a road, track or water.
 * @param {object} ctx @param {'station'|'depot'} id
 */
export function createPlaceTool(ctx, id) {
  let manualRot = false;
  let fw = 1, fh = 1, ox = 0, oy = 0;       // footprint and NW tile of the last located placement
  let cTx = -1, cTy = -1, cW = 0, cH = 0, cR = 0, catchOn = false;

  function stationKind() {
    const k = ctx.opts.kind;
    return STATION_TYPES[k] ? k : 'bus_stop';
  }

  function locate(rot) {
    const h = ctx.hover, o = ctx.opts, sim = ctx.sim;
    const key = id === 'depot' ? (DEPOT_TYPES[o.mode | 0] || DEPOT_TYPES[0]).key : stationKind();
    const f = sim.api.network.footprint(key, o, rot);
    fw = f && f.w > 0 ? f.w | 0 : 1;
    fh = f && f.h > 0 ? f.h | 0 : 1;
    ox = h.tx - ((fw - 1) >> 1);
    oy = h.ty - ((fh - 1) >> 1);
    if (id === 'station' && ROADSIDE[key]) snapToRoad();
  }

  function snapToRoad() {
    const h = ctx.hover, w = ctx.sim.state.world, n = w.size, tn = ctx.sim.state.net.tileNode;
    let best = Infinity;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const x = h.tx + dx, y = h.ty + dy;
        if (x < 0 || y < 0 || x >= n || y >= n || tn[y * n + x] === 0) continue;
        const ex = (x + 0.5) * TILE - h.x, ez = (y + 0.5) * TILE - h.z, d = ex * ex + ez * ez;
        if (d < best) { best = d; ox = x; oy = y; }
      }
    }
  }

  /** Train stations and road, tram and rail depots stand at any angle. */
  function angled() {
    if (id === 'depot') { const m = ctx.opts.mode | 0; return m === MODE.ROAD || m === MODE.TRAM || m === MODE.RAIL; }
    const k = stationKind();
    return k === 'train_station' || k === 'truck_station' || k === 'airport';
  }
  /** Angle in radians: the player's (T turns by 15 degrees), or lined up with the nearest road or track. */
  function autoAngle() {
    const h = ctx.hover, api = ctx.sim.api.network, nodes = ctx.sim.state.net.nodes, edges = ctx.sim.state.net.edges;
    if (id === 'depot') {
      const netId = (ctx.opts.mode | 0) === MODE.RAIL ? NET.RAIL : NET.ROAD;
      const n = api.nearestNode ? nodes[api.nearestNode(netId, h.x, h.z, 40)] : null;
      return n && Math.hypot(n.x - h.x, n.z - h.z) > 1 ? Math.atan2(n.z - h.z, n.x - h.x) : 0;
    }
    if (stationKind() === 'airport') return 0;
    if (stationKind() === 'truck_station') {
      const n = api.nearestNode ? nodes[api.nearestNode(NET.ROAD, h.x, h.z, 60)] : null;
      return n && Math.hypot(n.x - h.x, n.z - h.z) > 1 ? Math.atan2(n.z - h.z, n.x - h.x) : 0;
    }
    const near = api.nearestEdge ? api.nearestEdge(NET.RAIL, h.x, h.z, 90) : null, e = near && edges[near.edge];
    return e ? Math.atan2(nodes[e.b].z - nodes[e.a].z, nodes[e.b].x - nodes[e.a].x) : 0;
  }
  function angle() { return manualRot ? (ctx.opts.angle | 0) * Math.PI / 180 : autoAngle(); }

  function build(rot) {
    const o = ctx.opts;
    locate(rot);
    if (id === 'depot') {
      const c = { type: 'depot.build', mode: o.mode | 0, tx: ox, ty: oy, rot };
      if (angled()) { c.x = ctx.hover.x; c.z = ctx.hover.z; c.angle = angle(); }
      return c;
    }
    const kind = stationKind(), def = STATION_TYPES[kind];
    const c = { type: 'station.build', kind, tx: ox, ty: oy, rot };
    if (ROADSIDE[kind]) { c.x = ctx.hover.x; c.z = ctx.hover.z; }
    const cargo = def.cargo.includes(o.cargo) ? o.cargo : def.cargo[0];
    if (kind === 'train_station') {
      c.cargo = cargo;
      c.platforms = clamp(o.platforms | 0 || 1, def.platforms[0], def.platforms[1]);
      c.length = def.lengths.includes(o.length) ? o.length : def.lengths[0];
      c.terminus = !!o.terminus;
      c.x = ctx.hover.x; c.z = ctx.hover.z; c.angle = angle();
    } else if (kind === 'truck_station') {
      c.bays = clamp(o.bays | 0 || def.bays[0], def.bays[0], def.bays[1]);
      c.x = ctx.hover.x; c.z = ctx.hover.z; c.angle = angle();
    } else if (kind === 'harbour') {
      c.cargo = cargo;
      c.docks = clamp(o.docks | 0 || 1, def.docks[0], def.docks[1]);
    } else if (kind === 'airport') {
      c.cargo = cargo;
      c.size = clamp(o.size | 0, 0, AIRPORT_SIZES.length - 1);
      c.x = ctx.hover.x; c.z = ctx.hover.z; c.angle = angle();
    }
    return c;
  }

  /** Depots: the first rotation (starting from the current one) whose exit faces a road or track tile. */
  function facingRot(rot) {
    if (id !== 'depot') return rot;
    const mode = ctx.opts.mode | 0;
    if (mode !== MODE.ROAD && mode !== MODE.TRAM && mode !== MODE.RAIL) return rot;
    const net = ctx.sim.state.net, n = ctx.sim.state.world.size;
    const grid = mode === MODE.RAIL ? net.tileRail : net.tileNode;
    for (let k = 0; k < 4; k++) {
      const r = (rot + k) & 3;
      locate(r);
      const fx = r === 0 ? ox + fw : r === 2 ? ox - 1 : ox + ((fw - 1) >> 1);
      const fy = r === 1 ? oy + fh : r === 3 ? oy - 1 : oy + ((fh - 1) >> 1);
      if (fx >= 0 && fy >= 0 && fx < n && fy < n && grid[fy * n + fx] !== 0) return r;
    }
    return rot;
  }

  const tool = {
    id,
    dragging: false,
    confirmTap: true,
    defaults() {
      if (id === 'depot') return { mode: MODE.ROAD, rot: 0 };
      return { kind: 'bus_stop', rot: 0, cargo: STATION_CARGO.PAX, platforms: 1, length: 5, terminus: false, bays: 2, docks: 1, size: 0 };
    },
    enter() { manualRot = false; },
    leave() { tool.afterPreview(null); },
    hoverChanged(tileChanged) {
      // Roadside stops snap by distance inside the tile, so they follow every move.
      if (tileChanged || angled() || (id === 'station' && ROADSIDE[stationKind()])) ctx.invalidate();
    },

    rotate() {
      if (angled()) {
        const base = manualRot ? ctx.opts.angle | 0 : Math.round(autoAngle() * 180 / Math.PI / 15) * 15;
        manualRot = true;
        ctx.setOption('angle', (((base + 15) % 360) + 360) % 360);
        return;
      }
      manualRot = true;
      ctx.setOption('rot', ((ctx.opts.rot | 0) + 1) & 3);
    },

    preview() {
      if (!ctx.hover.valid) return null;
      if (angled()) { const c = build(ctx.opts.rot & 3); return { cmd: c, result: ctx.dry(c) }; }
      const want = ctx.opts.rot & 3;
      let rot = manualRot ? want : facingRot(want);
      let cmd = build(rot), result = ctx.dry(cmd);
      if (!result.ok && !manualRot && (result.error === ERR.NEED_ROAD || result.error === ERR.NEED_WATER || result.error === ERR.NEED_RAIL)) {
        let found = false;
        for (let k = 1; k < 4 && !found; k++) {
          const r2 = (rot + k) & 3, c2 = build(r2), res2 = ctx.dry(c2);
          if (res2.ok) { rot = r2; cmd = c2; result = res2; found = true; }
        }
        if (!found) cmd = build(rot);
      }
      if (rot !== want) ctx.setOption('rot', rot, true);
      return { cmd, result };
    },

    command() { return ctx.hover.valid ? build(ctx.opts.rot & 3) : null; },

    up(info) {
      if (info.moved || !ctx.hover.valid) return;
      const p = tool.preview(); // settles the automatic rotation for exactly this spot
      if (p) ctx.commit(p.cmd, 'build');
    },

    fallbackGhost() { return preview(rectTiles(ctx.sim, ox, oy, ox + fw - 1, oy + fh - 1)); },

    afterPreview(cmd) {
      const ent = ctx.app.entities;
      if (id !== 'station' || !cmd) {
        if (catchOn) { catchOn = false; cTx = -1; ent.setCatchment(null); }
        return;
      }
      const def = STATION_TYPES[cmd.kind];
      const radius = cmd.kind === 'airport' ? AIRPORT_SIZES[cmd.size | 0].radius : def.radius;
      if (catchOn && cTx === ox && cTy === oy && cW === fw && cH === fh && cR === radius) return;
      catchOn = true; cTx = ox; cTy = oy; cW = fw; cH = fh; cR = radius;
      ent.setCatchment({ tx: ox, ty: oy, w: fw, h: fh, radius });
    },
  };
  return tool;
}

// ------------------------------------------------------------------ signals

/**
 * Signals go on the nearest track edge. The side of the track under the cursor picks the direction:
 * a signal stands to the right of the trains that obey it.
 */
export function createSignalTool(ctx) {
  let gx = 0, gy = 0, gz = 0, gHeading = 0;

  const tool = {
    id: 'signal',
    dragging: false,
    confirmTap: true,
    defaults() { return { kind: 'block', remove: false }; },
    hoverChanged() { ctx.invalidate(); },

    command() {
      const h = ctx.hover, o = ctx.opts, sim = ctx.sim;
      if (!h.valid) return null;
      const near = sim.api.network.nearestEdge(NET.RAIL, h.x, h.z, SIGNAL_REACH);
      if (!near) return null;
      const net = sim.state.net, e = net.edges[near.edge];
      if (!e) return null;
      const a = net.nodes[e.a], b = net.nodes[e.b];
      if (!a || !b) return null;
      const axw = (a.tx + 0.5) * TILE, azw = (a.ty + 0.5) * TILE;
      const dx = (b.tx - a.tx) * TILE, dz = (b.ty - a.ty) * TILE;
      const len = Math.sqrt(dx * dx + dz * dz) || 1;
      const px = axw + dx * near.t, pz = azw + dz * near.t;
      // Right-hand side of travel a -> b is (-dz, dx).
      const ab = (h.x - px) * -dz + (h.z - pz) * dx >= 0;
      const s = ab ? 1 : -1;
      gx = axw + dx * 0.5 + (-dz / len) * 3 * s;
      gz = azw + dz * 0.5 + (dx / len) * 3 * s;
      gy = (a.y + b.y) * 0.5;
      gHeading = Math.atan2(dz * s, dx * s);
      if (o.remove) return { type: 'signal.remove', edge: near.edge, ab };
      return { type: 'signal.build', edge: near.edge, ab, kind: o.kind === 'oneway' ? SIGNAL.ONEWAY : SIGNAL.BLOCK };
    },

    up(info) {
      if (info.moved) return;
      const cmd = tool.command();
      if (cmd) ctx.commit(cmd, 'build');
    },

    fallbackGhost() { return preview([], [], [gx, gy, gz, 1.2, 5, 1.2, gHeading]); },
  };
  return tool;
}

// ------------------------------------------------------------------ terraform

/** Brush tool: press applies once, holding repeats, dragging paints. Level keeps the height of the first vertex. */
export function createTerraformTool(ctx) {
  let active = false, repeat = 0, levelY = 0;

  function command() {
    const h = ctx.hover, o = ctx.opts;
    if (!h.valid) return null;
    const op = TERRAFORM_OPS.includes(o.op) ? o.op : 'raise';
    const c = { type: 'terraform.' + op, vx: h.vx, vy: h.vy, radius: clamp(o.radius | 0, 0, 8) };
    if (op === 'raise' || op === 'lower') c.amount = o.amount > 0 ? +o.amount : 1;
    else if (op === 'level' && active) c.height = levelY;
    return c;
  }

  function apply(first) {
    const c = command();
    if (!c) return;
    const r = ctx.commit(c, 'terraform', !first);
    if (!r.ok && r.error === ERR.NO_MONEY) stop();
  }

  function stop() { active = false; tool.dragging = false; }

  const tool = {
    id: 'terraform',
    dragging: false,
    defaults() { return { op: 'raise', radius: 1, amount: 1 }; },
    enter: stop,
    leave: stop,

    hoverChanged(_tileChanged, vertexChanged) {
      if (!vertexChanged) return;
      ctx.invalidate();
      if (active) apply(false);
    },

    down() {
      const h = ctx.hover, w = ctx.sim.state.world;
      active = true;
      tool.dragging = true;
      levelY = w.heightV[h.vy * (w.size + 1) + h.vx];
      repeat = 0.4;
      apply(true);
    },
    up: stop,
    cancel() {
      if (!active) return false;
      stop();
      return true;
    },

    tick(dt) {
      if (!active || ctx.opts.op === 'level') return;
      repeat -= dt;
      if (repeat <= 0) { repeat = 0.15; apply(false); }
    },

    wheel(ev) {
      if (!ev.shiftKey) return false;
      tool.resize(ev.deltaY > 0 ? -1 : 1);
      return true;
    },
    resize(step) { ctx.setOption('radius', clamp((ctx.opts.radius | 0) + step, 0, 8)); },

    command,

    fallbackGhost(cmd) {
      const n = ctx.sim.state.world.size, r = cmd.radius, out = [];
      for (let ty = cmd.vy - r - 1; ty <= cmd.vy + r; ty++) {
        for (let tx = cmd.vx - r - 1; tx <= cmd.vx + r; tx++) {
          if (tx >= 0 && ty >= 0 && tx < n && ty < n) out.push(ty * n + tx);
        }
      }
      return preview(out);
    },
  };
  return tool;
}

// ------------------------------------------------------------------ bulldoze

/**
 * Click removes what is on a tile; press and drag removes everything in the rectangle. With Shift
 * held at the press (or the option `along`), a drag from one road or track tile to another removes
 * only that stretch of road or track, whatever its shape.
 */
export function createBulldozeTool(ctx) {
  let has = false, ax = 0, ay = 0, along = false;

  function drop() { has = false; along = false; tool.dragging = false; ctx.invalidate(); }

  /** `net.remove` for the stretch between the anchor and the cursor, or null when no road or track joins them. */
  function alongCommand() {
    const h = ctx.hover, sim = ctx.sim, net = sim.state.net, n = sim.state.world.size;
    const a = ay * n + ax, b = h.ty * n + h.tx;
    if (a === b) return null;
    for (let rail = 1; rail >= 0; rail--) {
      const grid = rail ? net.tileRail : net.tileNode;
      if (grid[a] === 0 || grid[b] === 0) continue;
      const path = alongNetwork(sim, rail === 1, ax, ay, h.tx, h.ty);
      if (path) return { type: 'net.remove', net: rail ? NET.RAIL : NET.ROAD, path };
    }
    return null;
  }

  const tool = {
    id: 'bulldoze',
    dragging: false,
    confirmTap: true,
    defaults() { return { along: false }; },
    enter() { has = false; along = false; tool.dragging = false; },
    leave() { has = false; along = false; tool.dragging = false; },
    hoverChanged(tileChanged) { if (tileChanged) ctx.invalidate(); },

    down(info) {
      has = true;
      along = !!(info && info.shift) || !!ctx.opts.along;
      ax = ctx.hover.tx; ay = ctx.hover.ty;
      tool.dragging = true;
    },

    up() {
      if (!has) return;
      const cmd = tool.command();
      drop();
      if (!cmd) return;
      if (cmd.tx2 !== undefined && (cmd.tx2 !== cmd.tx || cmd.ty2 !== cmd.ty)) {
        const d = ctx.dry(cmd);
        if (d.ok && d.removed >= BULLDOZE_CONFIRM) {
          const asked = ctx.sim;
          ctx.confirm('Demolish ' + d.removed + ' things in this area?', { okText: 'Demolish' })
            .then((yes) => { if (yes && ctx.sim === asked) ctx.commit(cmd, 'bulldoze'); });
          return;
        }
      }
      ctx.commit(cmd, 'bulldoze');
    },

    cancel() {
      if (!has) return false;
      drop();
      return true;
    },

    command() {
      const h = ctx.hover;
      if (!h.valid) return null;
      if (!has) return { type: 'bulldoze', tx: h.tx, ty: h.ty };
      return (along && alongCommand()) || { type: 'bulldoze', tx: ax, ty: ay, tx2: h.tx, ty2: h.ty };
    },

    fallbackGhost(cmd) {
      if (cmd.path) return preview(pathTiles(ctx.sim, cmd.path));
      const x1 = cmd.tx2 === undefined ? cmd.tx : cmd.tx2, y1 = cmd.ty2 === undefined ? cmd.ty : cmd.ty2;
      return preview(rectTiles(ctx.sim, cmd.tx, cmd.ty, x1, y1));
    },
  };
  return tool;
}

// ------------------------------------------------------------------ select

/** What stands on a tile, as an EntityRef, for clicks the entity renderer did not resolve. */
export function groundRef(sim, tx, ty) {
  const api = sim.api.network, w = sim.state.world, ti = ty * w.size + tx;
  let id = api.stationAt(tx, ty);
  if (id) return { kind: 'station', id };
  id = api.depotAt(tx, ty);
  if (id) return { kind: 'depot', id };
  const occ = w.occ[ti];
  if (occ === OCC.INDUSTRY) return { kind: 'industry', id: w.occId[ti] };
  if (occ === OCC.BUILDING) {
    const town = sim.state.buildings.town[w.occId[ti]];
    if (town) return { kind: 'town', id: town };
  }
  return null;
}

/** Click picks an entity (vehicle > station > depot > industry > building's town), else the ground. */
export function createSelectTool(ctx) {
  let clock = 0, lastX = -1, lastY = -1, pointing = false;

  const tool = {
    id: 'select',
    dragging: false,
    defaults() { return {}; },
    leave() { pointing = false; },

    up(info) {
      if (info.moved) return;
      const hit = ctx.app.entities.pick(info.x, info.y);
      let ref = null;
      if (hit) ref = hit.kind === 'building' ? (hit.town ? { kind: 'town', id: hit.town } : null) : { kind: hit.kind, id: hit.id };
      if (!ref && ctx.hover.valid) ref = groundRef(ctx.sim, ctx.hover.tx, ctx.hover.ty);
      ctx.app.bus.emit('select', ref);
    },

    /** Pointer cursor over selectable things, checked a few times per second while the mouse moves. */
    tick(dt) {
      clock += dt;
      if (clock < 0.12) return;
      clock = 0;
      const p = ctx.pointer;
      if (!p.has || p.touch || (p.x === lastX && p.y === lastY)) return;
      lastX = p.x; lastY = p.y;
      const over = !!ctx.app.entities.pick(p.x, p.y) || (ctx.hover.valid && !!groundRef(ctx.sim, ctx.hover.tx, ctx.hover.ty));
      if (over !== pointing) { pointing = over; ctx.setCursor(over ? 'pointer' : ''); }
    },
  };
  return tool;
}
