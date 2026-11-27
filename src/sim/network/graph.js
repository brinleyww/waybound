// Node / edge tables of the road and rail graphs: creation, removal, tile lookup, lengths, speed
// limits, upkeep totals and the per-chunk edge index. Every other file of the module mutates the
// graph only through these functions, so the derived data can never drift from the state.

import {
  TILE, CHUNK, NET, LVL, OCC, TFLAG, OWNER, MODE, ROAD_TYPES, RAIL_TYPES, BRIDGE_TYPES, TUNNEL, TRAM,
  SIGNAL_COST, BUS_LANE_COST, TRAM_TRACK_COST, TRAM_WIRE_COST, CATENARY_COST, CATENARY_MAINT, REFUND_FACTOR,
  allocId, setOcc, clearOcc, heightAt, markTileDirty, chunksPerSide, dir8Of, dirTurn, kmh, SQRT2,
} from '../core/index.js';
import { PART, TRAM_TRACK_MAINT, TRAM_WIRE_MAINT, BUS_LANE_MAINT, SIGNAL_MAINT, YARD_SPEED_KMH } from './util.js';

export function createGraph(sim) {
  const state = sim.state, net = state.net;
  const N = state.world.size;
  const cps = chunksPerSide(N);
  /** @type {number[][]|null} edge ids per chunk (by the chunk of node a); derived, rebuilt from the state */
  let chunks = null;

  function rebuild() {
    if (!net.extra) net.extra = {};
    for (let id = 1; id < net.nodes.length; id++) {
      const n = net.nodes[id];
      if (n && n.x === undefined) { n.x = (n.tx + 0.5) * TILE; n.z = (n.ty + 0.5) * TILE; }
    }
    for (let id = 1; id < net.edges.length; id++) {
      const e = net.edges[id];
      if (e && e.h === undefined) { e.h = e.dir * 32; e.hl = e.dir & 1 ? TILE * SQRT2 : TILE; e.free = false; }
    }
    chunks = new Array(cps * cps);
    for (let i = 0; i < chunks.length; i++) chunks[i] = [];
    const edges = net.edges, nodes = net.nodes;
    for (let id = 1; id < edges.length; id++) {
      const e = edges[id];
      if (e) chunks[chunkOf(nodes[e.a])].push(id);
    }
  }
  function ensure() { if (!chunks) rebuild(); }
  function chunkOf(n) { return ((n.ty / CHUNK) | 0) * cps + ((n.tx / CHUNK) | 0); }
  function chunkEdges(ci) { ensure(); return chunks[ci] || EMPTY; }
  const EMPTY = Object.freeze([]);

  // ------------------------------------------------------------------ lookup
  function ground(netId, ti) { return netId === NET.ROAD ? net.tileNode[ti] : net.tileRail[ti]; }

  /** Every node on a tile, ground nodes first. Fills and returns `out`. */
  function nodesAtTile(ti, out) {
    out.length = 0;
    if (net.tileNode[ti]) out.push(net.tileNode[ti]);
    if (net.tileRail[ti]) out.push(net.tileRail[ti]);
    const el = net.elevated[ti];
    if (el) for (let i = 0; i < el.length; i++) out.push(el[i]);
    const ex = net.extra[ti];
    if (ex) for (let i = 0; i < ex.length; i++) out.push(ex[i]);
    return out;
  }

  /** Nearest node of a network to a world point within maxDist metres (any level unless lvl given), or 0. */
  function nearestNode(netId, x, z, maxDist, lvl) {
    const r = Math.ceil(maxDist / TILE), cx = Math.floor(x / TILE), cy = Math.floor(z / TILE);
    let best = 0, bd = maxDist * maxDist;
    for (let ty = cy - r; ty <= cy + r; ty++) {
      if (ty < 0 || ty >= N) continue;
      for (let tx = cx - r; tx <= cx + r; tx++) {
        if (tx < 0 || tx >= N) continue;
        const list = nodesAtTile(ty * N + tx, nnTmp);
        for (let i = 0; i < list.length; i++) {
          const n = net.nodes[list[i]];
          if (!n || n.net !== netId || (lvl !== undefined && n.lvl !== lvl)) continue;
          const d = (n.x - x) * (n.x - x) + (n.z - z) * (n.z - z);
          if (d <= bd) { bd = d; best = n.id; }
        }
      }
    }
    return best;
  }
  const nnTmp = [];

  /** Heading of an edge as it leaves nodeId, in 1/256 turns (0 = +x, 64 = +z). */
  function headFrom(e, nodeId) { return e.a === nodeId ? e.h : (e.h + 128) & 255; }
  /** Horizontal length in tiles: the factor every per-tile price is scaled by. */
  function unitF(e) { return e.free ? e.hl / TILE : e.dir & 1 ? SQRT2 : 1; }

  function nodeAt(netId, tx, ty, lvl) {
    if (tx < 0 || ty < 0 || tx >= N || ty >= N) return 0;
    const ti = ty * N + tx;
    if (!lvl) return ground(netId, ti);
    const el = net.elevated[ti];
    if (el) for (let i = 0; i < el.length; i++) { const n = net.nodes[el[i]]; if (n.net === netId && n.lvl === lvl) return n.id; }
    return 0;
  }

  function edgeBetween(a, b) {
    const n = net.nodes[a];
    if (!n || a === b) return 0;
    const list = n.edges, edges = net.edges;
    for (let i = 0; i < list.length; i++) { const e = edges[list[i]]; if (e.a === b || e.b === b) return e.id; }
    return 0;
  }

  const tmpNodes = [];
  /** Edge of `netId` joining a node on tile A with a node on tile B (ground first), or 0. */
  function edgeBetweenTiles(netId, tiA, tiB) {
    const list = nodesAtTile(tiA, tmpNodes), nodes = net.nodes, edges = net.edges;
    const bx = tiB % N, by = (tiB / N) | 0;
    for (let i = 0; i < list.length; i++) {
      const p = nodes[list[i]];
      if (p.net !== netId) continue;
      for (let k = 0; k < p.edges.length; k++) {
        const e = edges[p.edges[k]], q = nodes[e.a === p.id ? e.b : e.a];
        if (q.tx === bx && q.ty === by) return e.id;
      }
    }
    return 0;
  }

  /** DIR8 of an edge as it leaves `nodeId`. */
  function dirFrom(e, nodeId) { return e.a === nodeId ? e.dir : (e.dir + 4) & 7; }

  // ------------------------------------------------------------------ money
  /** Base (unpriced) build cost of an edge with these attributes. Works on edges and on specs. */
  function edgeBase(e) {
    if (e.part) return 0;
    let c;
    if (e.net === NET.ROAD) {
      c = ROAD_TYPES[e.type].cost;
      if (e.busLane) c += BUS_LANE_COST;
      if (e.tram >= TRAM.TRACK) c += TRAM_TRACK_COST;
      if (e.tram === TRAM.ELECTRIC) c += TRAM_WIRE_COST;
    } else {
      c = RAIL_TYPES[e.type].cost;
      if (e.elec) c += CATENARY_COST;
    }
    if (e.lvl === LVL.BRIDGE) c += BRIDGE_TYPES[e.bridge].cost;
    else if (e.lvl === LVL.TUNNEL) c += e.net === NET.ROAD ? TUNNEL.costRoad : TUNNEL.costRail;
    c *= unitF(e);
    if (e.net === NET.RAIL) c += SIGNAL_COST * ((e.sigAB ? 1 : 0) + (e.sigBA ? 1 : 0));
    return c;
  }

  /** What removing the edge costs today: a refund (negative) for player assets, a fee for town roads. */
  function removeCost(e) {
    if (e.part) return 0;
    if (e.owner === OWNER.PLAYER) return -Math.round(sim.money.price(edgeBase(e)) * REFUND_FACTOR);
    return Math.round(sim.money.price(ROAD_TYPES[e.type].cost * unitF(e)) * 0.5);
  }

  /**
   * Add (sign +1) or take away (-1) the edge's yearly upkeep from net.maint. Call with -1 before
   * and +1 after any change of a priced attribute. Amounts are whole numbers so the totals stay exact.
   */
  function applyMaint(e, sign) {
    if (e.part) return;
    const f = unitF(e), maint = net.maint;
    if (e.net === NET.ROAD) {
      if (e.owner === OWNER.PLAYER) {
        let m = ROAD_TYPES[e.type].maint;
        if (e.lvl === LVL.BRIDGE) m += BRIDGE_TYPES[e.bridge].maint; else if (e.lvl === LVL.TUNNEL) m += TUNNEL.maint;
        maint[MODE.ROAD] += sign * Math.round(m * f);
      }
      if (e.busLane) maint[MODE.ROAD] += sign * Math.round(BUS_LANE_MAINT * f);
      if (e.tram >= TRAM.TRACK) {
        maint[MODE.TRAM] += sign * Math.round((TRAM_TRACK_MAINT + (e.tram === TRAM.ELECTRIC ? TRAM_WIRE_MAINT : 0)) * f);
      }
    } else {
      let m = RAIL_TYPES[e.type].maint;
      if (e.lvl === LVL.BRIDGE) m += BRIDGE_TYPES[e.bridge].maint; else if (e.lvl === LVL.TUNNEL) m += TUNNEL.maint;
      if (e.elec) m += CATENARY_MAINT;
      maint[MODE.RAIL] += sign * (Math.round(m * f) + SIGNAL_MAINT * ((e.sigAB ? 1 : 0) + (e.sigBA ? 1 : 0)));
    }
  }

  // ------------------------------------------------------------------ nodes
  function newNode(netId, tx, ty, y, lvl, owner, x, z) {
    const id = net.freeNodes.length ? net.freeNodes.pop() : allocId(state, 'node');
    if (x === undefined) { x = (tx + 0.5) * TILE; z = (ty + 0.5) * TILE; }
    const n = { id, net: netId, tx, ty, y, lvl, edges: [], station: 0, term: -1, depot: 0, crossing: 0, owner, x, z };
    while (net.nodes.length <= id) net.nodes.push(null);
    net.nodes[id] = n;
    const ti = ty * N + tx, world = state.world;
    if (lvl === LVL.GROUND) {
      // The first ground node of a tile owns its slot; further free-form nodes on the tile are extras.
      if (ground(netId, ti)) (net.extra[ti] || (net.extra[ti] = [])).push(id);
      else if (netId === NET.ROAD) net.tileNode[ti] = id; else net.tileRail[ti] = id;
    } else {
      (net.elevated[ti] || (net.elevated[ti] = [])).push(id);
      // counts.bridges / tunnels count structures: a span of k deck nodes has k + 1 edges, so every
      // elevated node takes one away and every elevated edge (newEdge) adds one.
      if (lvl === LVL.BRIDGE) { world.tflags[ti] |= TFLAG.BRIDGE_ABOVE; net.counts.bridges--; }
      else { world.tflags[ti] |= TFLAG.TUNNEL_BELOW; net.counts.tunnels--; }
    }
    if (netId === NET.ROAD) net.counts.roadTiles++; else net.counts.railTiles++;
    markTileDirty(state, 'net', tx, ty);
    return n;
  }

  /**
   * Give a new ground node its tile: plain road / rail occupancy, or a level crossing when the
   * other network already has a ground node there.
   */
  function claimGround(n) {
    const ti = n.ty * N + n.tx;
    if (ground(n.net, ti) !== n.id) return;      // an extra: the slot owner already holds the tile
    const otherId = n.net === NET.ROAD ? net.tileRail[ti] : net.tileNode[ti];
    if (otherId && n.free) return;                 // free-form ways cross only where they really intersect
    if (otherId) {
      const o = net.nodes[otherId];
      n.crossing = otherId; o.crossing = n.id;
      setOcc(state, n.tx, n.ty, OCC.CROSSING, n.net === NET.ROAD ? n.id : otherId);
    } else {
      setOcc(state, n.tx, n.ty, n.net === NET.ROAD ? OCC.ROAD : OCC.RAIL, n.id);
    }
  }

  function delNode(id) {
    const n = net.nodes[id];
    if (!n) return;
    const ti = n.ty * N + n.tx, world = state.world;
    const ex = net.extra[ti];
    if (n.lvl === LVL.GROUND && ground(n.net, ti) !== id) {
      if (ex) { const k = ex.indexOf(id); if (k >= 0) ex.splice(k, 1); if (!ex.length) delete net.extra[ti]; }
      if (n.crossing) { const o = net.nodes[n.crossing]; if (o && o.crossing === id) o.crossing = 0; }
    } else if (n.lvl === LVL.GROUND) {
      if (n.net === NET.ROAD) net.tileNode[ti] = 0; else net.tileRail[ti] = 0;
      // Hand the slot to another node of this network on the tile, if any.
      let heir = null;
      if (ex) for (let i = 0; i < ex.length; i++) { const m = net.nodes[ex[i]]; if (m && m.net === n.net) { heir = m; ex.splice(i, 1); break; } }
      if (ex && !ex.length) delete net.extra[ti];
      if (heir) { if (n.net === NET.ROAD) net.tileNode[ti] = heir.id; else net.tileRail[ti] = heir.id; }
      if (n.crossing) {
        const o = net.nodes[n.crossing];
        if (o && o.crossing === id) o.crossing = 0;
        if (heir && o) { heir.crossing = o.id; o.crossing = heir.id; setOcc(state, n.tx, n.ty, OCC.CROSSING, n.net === NET.ROAD ? heir.id : o.id); }
        else if (heir) setOcc(state, n.tx, n.ty, n.net === NET.ROAD ? OCC.ROAD : OCC.RAIL, heir.id);
        else if (o) setOcc(state, o.tx, o.ty, o.net === NET.ROAD ? OCC.ROAD : OCC.RAIL, o.id);
      } else if (heir) {
        const occ = world.occ[ti];
        if ((occ === OCC.ROAD || occ === OCC.RAIL) && world.occId[ti] === id) setOcc(state, n.tx, n.ty, occ, heir.id);
      } else {
        const occ = world.occ[ti];
        if ((occ === OCC.ROAD || occ === OCC.RAIL) && world.occId[ti] === id) clearOcc(state, n.tx, n.ty);
      }
    } else if (false) {
      if (n.crossing) {
        const o = net.nodes[n.crossing];
        if (o) { o.crossing = 0; setOcc(state, o.tx, o.ty, o.net === NET.ROAD ? OCC.ROAD : OCC.RAIL, o.id); }
      } else {
        const occ = world.occ[ti];
        if ((occ === OCC.ROAD || occ === OCC.RAIL) && world.occId[ti] === id) clearOcc(state, n.tx, n.ty);
      }
    } else {
      const el = net.elevated[ti];
      if (el) {
        const k = el.indexOf(id);
        if (k >= 0) el.splice(k, 1);
        let flags = 0;
        for (let i = 0; i < el.length; i++) flags |= net.nodes[el[i]].lvl === LVL.BRIDGE ? TFLAG.BRIDGE_ABOVE : TFLAG.TUNNEL_BELOW;
        world.tflags[ti] = (world.tflags[ti] & ~(TFLAG.BRIDGE_ABOVE | TFLAG.TUNNEL_BELOW)) | flags;
        if (el.length === 0) delete net.elevated[ti];
      }
      if (n.lvl === LVL.BRIDGE) net.counts.bridges++; else net.counts.tunnels++;
    }
    if (n.net === NET.ROAD) net.counts.roadTiles--; else net.counts.railTiles--;
    net.nodes[id] = null;
    net.freeNodes.push(id);
    markTileDirty(state, 'net', n.tx, n.ty);
  }

  /** Delete a node that lost its last edge, unless a station or depot owns it. */
  function gcNode(id) {
    const n = net.nodes[id];
    if (n && n.edges.length === 0 && !n.station && !n.depot) { delNode(id); return true; }
    return false;
  }

  // ------------------------------------------------------------------ edges
  /**
   * @param {{net:number,a:number,b:number,type:number,lvl?:number,bridge?:number,lanes?:number,oneWay?:boolean,
   *          busLane?:boolean,tram?:number,elec?:boolean,owner?:number,part?:number}} s
   */
  function newEdge(s) {
    ensure();
    const nodes = net.nodes, a = nodes[s.a], b = nodes[s.b];
    const id = net.freeEdges.length ? net.freeEdges.pop() : allocId(state, 'edge');
    const e = {
      id, net: s.net, a: s.a, b: s.b, dir: 0, h: 0, hl: 0, free: false, len: 0, type: s.type,
      lvl: s.lvl || LVL.GROUND, bridge: s.lvl === LVL.BRIDGE ? s.bridge : -1, speed: 0,
      lanes: s.lanes || 1, oneWay: !!s.oneWay, busLane: !!s.busLane, tram: s.tram || 0, elec: !!s.elec,
      sigAB: 0, sigBA: 0, owner: s.owner === undefined ? OWNER.PLAYER : s.owner, year: state.calendar.year,
      part: s.part || PART.NONE,
    };
    {
      const dx = b.x - a.x, dz = b.z - a.z, ang = Math.atan2(dz, dx);
      const cx = (a.tx + 0.5) * TILE, cz = (a.ty + 0.5) * TILE, ex = (b.tx + 0.5) * TILE, ez = (b.ty + 0.5) * TILE;
      const grid = a.x === cx && a.z === cz && b.x === ex && b.z === ez && Math.abs(b.tx - a.tx) <= 1 && Math.abs(b.ty - a.ty) <= 1 && (a.tx !== b.tx || a.ty !== b.ty);
      e.free = !grid;
      e.dir = grid ? dir8Of(b.tx - a.tx, b.ty - a.ty) : Math.round(ang / (Math.PI / 4)) & 7;
      e.h = grid ? e.dir * 32 : Math.round(ang / (Math.PI * 2) * 256) & 255;
      e.hl = grid ? (e.dir & 1 ? TILE * SQRT2 : TILE) : Math.sqrt(dx * dx + dz * dz);
    }
    while (net.edges.length <= id) net.edges.push(null);
    net.edges[id] = e;
    a.edges.push(id); b.edges.push(id);
    chunks[chunkOf(a)].push(id);
    if (e.lvl === LVL.BRIDGE) net.counts.bridges++; else if (e.lvl === LVL.TUNNEL) net.counts.tunnels++;
    setLen(e);
    applyMaint(e, 1);
    markTileDirty(state, 'net', a.tx, a.ty);
    markTileDirty(state, 'net', b.tx, b.ty);
    return e;
  }

  function delEdge(id) {
    ensure();
    const e = net.edges[id];
    if (!e) return;
    applyMaint(e, -1);
    net.counts.signals -= (e.sigAB ? 1 : 0) + (e.sigBA ? 1 : 0);
    if (e.lvl === LVL.BRIDGE) net.counts.bridges--; else if (e.lvl === LVL.TUNNEL) net.counts.tunnels--;
    const a = net.nodes[e.a], b = net.nodes[e.b];
    let k = a.edges.indexOf(id); if (k >= 0) a.edges.splice(k, 1);
    k = b.edges.indexOf(id); if (k >= 0) b.edges.splice(k, 1);
    const list = chunks[chunkOf(a)];
    k = list.indexOf(id); if (k >= 0) { list[k] = list[list.length - 1]; list.pop(); }
    net.edges[id] = null;
    net.freeEdges.push(id);
    markTileDirty(state, 'net', a.tx, a.ty);
    markTileDirty(state, 'net', b.tx, b.ty);
  }

  /** Swap the ends of an edge (one-way roads are stored a -> b in the direction of travel). */
  function flipEdge(e) {
    ensure();
    const oldA = net.nodes[e.a], newA = net.nodes[e.b];
    const from = chunks[chunkOf(oldA)], k = from.indexOf(e.id);
    if (k >= 0) { from[k] = from[from.length - 1]; from.pop(); }
    chunks[chunkOf(newA)].push(e.id);
    const t = e.a; e.a = e.b; e.b = t;
    e.dir = (e.dir + 4) & 7;
    e.h = (e.h + 128) & 255;
    const s = e.sigAB; e.sigAB = e.sigBA; e.sigBA = s;
  }

  function setLen(e) {
    const a = net.nodes[e.a], b = net.nodes[e.b];
    const h = e.hl, dy = b.y - a.y;
    e.len = Math.sqrt(h * h + dy * dy);
  }

  /** At this end, can a train only continue through a 45 degree turn? */
  function curveAt(e, nodeId) {
    const n = net.nodes[nodeId], edges = net.edges;
    const dIn = (dirFrom(e, nodeId) + 4) & 7;
    let turn = false;
    for (let i = 0; i < n.edges.length; i++) {
      const f = edges[n.edges[i]];
      if (f === e) continue;
      const t = dirTurn(dIn, dirFrom(f, nodeId));
      if (t === 0) return false;
      if (t === 1) turn = true;
    }
    return turn;
  }

  /** Smallest deflection (radians) a train needs to continue past this end of the edge; 0 at a dead end. */
  function bendAt(e, nodeId) {
    const n = net.nodes[nodeId], edges = net.edges;
    const hIn = (headFrom(e, nodeId) + 128) & 255;
    let best = -1;
    for (let i = 0; i < n.edges.length; i++) {
      const f = edges[n.edges[i]];
      if (f === e) continue;
      let t = (headFrom(f, nodeId) - hIn) & 255;
      if (t > 128) t = 256 - t;
      if (best < 0 || t < best) best = t;
    }
    return best <= 0 ? 0 : best * (Math.PI / 128);
  }

  function setSpeed(e) {
    let v;
    if (e.net === NET.ROAD) {
      v = ROAD_TYPES[e.type].speed;
      if (e.part === PART.STATION && v > YARD_SPEED_KMH) v = YARD_SPEED_KMH;
    } else {
      const t = RAIL_TYPES[e.type];
      v = t.speed;
      if (e.free) {
        // Free-form track: the limit follows the curve radius (chord length over deflection).
        const bend = Math.max(bendAt(e, e.a), bendAt(e, e.b));
        if (bend > 0.03) { const c = Math.max(25, 3.6 * Math.sqrt(1.6 * e.hl / bend)); if (c < v) v = c; }
      } else if (v > t.curveSpeed && (curveAt(e, e.a) || curveAt(e, e.b))) v = t.curveSpeed;
    }
    if (e.lvl === LVL.BRIDGE && BRIDGE_TYPES[e.bridge].speed < v) v = BRIDGE_TYPES[e.bridge].speed;
    e.speed = kmh(v);
  }

  /** Recompute length and speed limit of every edge at a node (after its edges or height changed). */
  function touchNode(id) {
    const n = net.nodes[id];
    if (!n) return;
    for (let i = 0; i < n.edges.length; i++) { const e = net.edges[n.edges[i]]; setLen(e); setSpeed(e); }
  }

  // ------------------------------------------------------------------ terrain coupling
  /** Is the ground of this tile fixed by a structure (so that earthworks must leave its corners alone)? */
  function tileLocked(ti) {
    const occ = state.world.occ[ti];
    if (occ === OCC.NONE) return false;
    if (occ !== OCC.ROAD && occ !== OCC.RAIL && occ !== OCC.CROSSING) return true;
    const r = net.tileRail[ti];
    return r !== 0 && net.nodes[r].station !== 0;   // platform track is levelled with its station
  }

  function refreshNode(n) {
    const y = heightAt(state.world, n.x, n.z);
    if (y === n.y) return false;
    n.y = y;
    touchNode(n.id);
    markTileDirty(state, 'net', n.tx, n.ty);
    return true;
  }

  /**
   * Put the ground nodes of a tile rectangle (inclusive) back on the terrain after it moved.
   * @returns {number} bit 1: a road node moved, bit 2: a rail node moved
   */
  function refreshHeights(x0, y0, x1, y1) {
    if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0; if (x1 >= N) x1 = N - 1; if (y1 >= N) y1 = N - 1;
    let moved = 0;
    const nodes = net.nodes;
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > nodes.length) {
      for (let id = 1; id < nodes.length; id++) {
        const n = nodes[id];
        if (n && n.lvl === LVL.GROUND && n.tx >= x0 && n.tx <= x1 && n.ty >= y0 && n.ty <= y1 && refreshNode(n)) moved |= 1 << n.net;
      }
      return moved;
    }
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const ti = ty * N + tx, a = net.tileNode[ti], b = net.tileRail[ti];
        if (a && refreshNode(nodes[a])) moved |= 1;
        if (b && refreshNode(nodes[b])) moved |= 2;
        const ex = net.extra[ti];
        if (ex) for (let i = 0; i < ex.length; i++) if (refreshNode(nodes[ex[i]])) moved |= 1 << nodes[ex[i]].net;
      }
    }
    return moved;
  }

  return {
    N, rebuild, ensure, chunkEdges, ground, nodesAtTile, nodeAt, edgeBetween, edgeBetweenTiles, dirFrom, headFrom, nearestNode, unitF,
    edgeBase, removeCost, applyMaint, newNode, claimGround, delNode, gcNode, newEdge, delEdge, flipEdge,
    setLen, setSpeed, touchNode, tileLocked, refreshHeights,
  };
}
