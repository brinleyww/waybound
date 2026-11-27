// sim/network - roads, track, signals, bridges, tunnels, stations, depots, catchments and
// pathfinding. OWNER: network.
// Contract: SPEC.md sections 3.4 (state.net), 5 (network model), 6.3 (commands), 8.2 (sim.api.network).
//
//   graph.js      node / edge tables, tile lookup, speed limits, upkeep totals, per-chunk edge index
//   build.js      road.build / rail.build (grade line, cut and fill, bridges, tunnels, crossings),
//                 upgrades, net.remove and the bulldozers of road, rail and bridge tiles
//   stations.js   stations of every mode, depots and their automatic joins to the open network
//   signals.js    signal.build / signal.remove and block labelling
//   path.js       A* for road, tram, rail and water with version-keyed caches
//   catchment.js  catchment lookups and transfer neighbours
//
// Everything outside state.net that this module keeps (chunk index, path caches, block labels,
// catchment buckets) is derived from the state and rebuilt lazily, so a loaded game behaves
// exactly like the game that was saved.

import { TILE, NET, OCC, SIGNAL, SIGNAL_COST, clamp } from '../core/index.js';
import { createGraph } from './graph.js';
import { createBuilder } from './build.js';
import { createLayer } from './lay.js';
import { createStations } from './stations.js';
import { createSignals } from './signals.js';
import { createPathfinder } from './path.js';
import { createCatchment } from './catchment.js';

export { PART } from './util.js';

/**
 * @typedef {Object} Node           state.net.nodes[id]
 * @property {number} id
 * @property {number} net           NET.ROAD | NET.RAIL
 * @property {number} tx            tile x (node sits at the tile centre)
 * @property {number} ty
 * @property {number} y             deck / rail-top height in metres (ground nodes: terrain at the tile centre)
 * @property {number} lvl           LVL.GROUND | LVL.BRIDGE | LVL.TUNNEL
 * @property {number[]} edges       ids of incident edges (max 8)
 * @property {number} station       station id this node belongs to (stop, bay or platform node), else 0
 * @property {number} term          terminal index inside that station, else -1
 * @property {number} depot         depot id whose exit this node is, else 0
 * @property {number} crossing      id of the other network's ground node on the same tile (level crossing), else 0
 * @property {number} owner         OWNER
 *
 * @typedef {Object} Edge           state.net.edges[id]; always joins two 8-adjacent tiles (unit step)
 * @property {number} id
 * @property {number} net           NET.ROAD | NET.RAIL
 * @property {number} a             node id
 * @property {number} b             node id
 * @property {number} dir           DIR8 from a to b
 * @property {number} len           3D length in metres (16 or 22.63 flat)
 * @property {number} type          ROAD_TYPES id or RAIL_TYPES id
 * @property {number} lvl           LVL of the span (BRIDGE/TUNNEL when either end is elevated/underground)
 * @property {number} bridge        BRIDGE_TYPES id, or -1
 * @property {number} speed         effective limit in m/s (type, bridge, curve at either end)
 * @property {number} lanes         road: lanes per direction (oneWay: total lanes a->b)
 * @property {boolean} oneWay       road: traffic only a -> b
 * @property {boolean} busLane      road: outermost lane reserved for buses/trams
 * @property {number} tram          road: TRAM.NONE | TRACK | ELECTRIC
 * @property {boolean} elec         rail: catenary
 * @property {number} sigAB         rail: SIGNAL seen by trains travelling a -> b (at the edge midpoint)
 * @property {number} sigBA         rail: SIGNAL seen by trains travelling b -> a. A ONEWAY signal in one
 *                                  direction forbids travel in the other direction on this edge.
 * @property {number} owner         OWNER
 * @property {number} year          year built / last upgraded
 * @property {number} part          PART (util.js): 0 ordinary, 1 inside a station (platform track, truck yard),
 *                                  2 free automatic join of a depot / truck station. Parts 1 and 2 cost and
 *                                  refund nothing by themselves and cannot carry signals.
 *
 * @typedef {Object} Terminal       a stopping place inside a station
 * @property {number} idx           index in station.terminals
 * @property {number} node          road/tram stop node or bay node; rail: platform node at the B end; else 0
 * @property {number[]} nodes       rail: platform nodes in order from end A to end B (>= 2); else []
 * @property {number} tile          water: navigable berth tile index; else -1
 * @property {number} x             stop position (world m): centre of stop/bay/berth/gate, middle of a platform
 * @property {number} y
 * @property {number} z
 * @property {number} heading       radians; rail: direction A -> B; gate/berth: nose direction when parked
 * @property {number} lenM          usable length in metres (platform length; bay/berth/gate: max vehicle length)
 *
 * @typedef {Object} Station        state.net.stations[id]
 * @property {number} id
 * @property {string} name
 * @property {string} kind          key of STATION_TYPES
 * @property {number} mode          MODE served (bus_stop/truck_station: ROAD, tram_stop: TRAM, ...)
 * @property {number} cargo         STATION_CARGO: what it accepts
 * @property {number} tx            NW tile of the footprint
 * @property {number} ty
 * @property {number} w             footprint in tiles after rotation
 * @property {number} h
 * @property {number} rot           0..3 (DIR4); 0 = platforms/runway along +x
 * @property {number[]} tiles       tile indices of the footprint
 * @property {number} x             centre (world m)
 * @property {number} y
 * @property {number} z
 * @property {number} radius        catchment radius in tiles (Chebyshev distance from the footprint)
 * @property {number} capacity      units of each cargo type it can hold before overflow spoils
 * @property {Terminal[]} terminals
 * @property {number} size          train: platform count; truck: bays; harbour: docks; airport: AIRPORT_SIZES index; else 1
 * @property {number} lenTiles      train: platform length in tiles; else 0
 * @property {boolean} terminus     train: one platform end is a buffer stop (end B for rot 0/1, end A for rot 2/3)
 * @property {{ax:number,az:number,bx:number,bz:number,y:number,len:number}|null} runway  airport: touchdown end A -> rollout end B
 * @property {number} town          id of the nearest town within 20 tiles, else 0 (naming, ratings)
 * @property {number} year          year built
 * @property {number} owner         OWNER
 * @property {number} maint         yearly upkeep (base price) this station adds to net.maint[mode]
 * @property {number} access        truck station: driveway node joined to the road in front, else 0
 * @property {number} driveRow      truck station: frame row (0 | 1) of the driveway
 *
 * @typedef {Object} Depot          state.net.depots[id]
 * @property {number} id
 * @property {string} name
 * @property {number} mode          MODE
 * @property {number} tx
 * @property {number} ty
 * @property {number} w
 * @property {number} h
 * @property {number} rot           0..3; the exit faces DIR4 rot
 * @property {number[]} tiles
 * @property {number} node          road/tram/rail: node vehicles appear on / drive to; else 0
 * @property {number} tile          shipyard: navigable tile ships appear on; else -1
 * @property {number} station       hangar: airport station id it serves; else 0
 * @property {number} x             world position of the exit point
 * @property {number} y
 * @property {number} z
 * @property {number} heading
 * @property {number} year
 * @property {number} maint         yearly upkeep (base price) this depot adds to net.maint[mode]
 *
 * @typedef {Object} Path           immutable, shared, cached: never mutate
 * @property {Int32Array} nodes     n+1 node ids, nodes[0] = from, nodes[n] = to
 * @property {Int32Array} edges     n edge ids, edges[i] joins nodes[i] and nodes[i+1]
 * @property {Float32Array} cum     n+1 cumulative metres, cum[0] = 0
 * @property {number} total         cum[n]
 * @property {number} time          estimated seconds at edge speed limits
 * @property {number} ver           state.ver.road / state.ver.rail the path was computed for
 *
 * @typedef {Object} WaterPath      immutable, shared, cached
 * @property {Int32Array} tiles     tile indices from start to goal (8-connected, all navigable)
 * @property {Float32Array} cum     cumulative metres
 * @property {number} total
 * @property {number} ver           state.ver.nav
 *
 * @typedef {Object} AirRoute       immutable, shared, cached (by state.ver.stations)
 * @property {number} from          airport station id
 * @property {number} to
 * @property {Float32Array} points  6 points x,y,z: start of the take-off roll (runway end A of `from`), lift-off
 *                                  (end B), top of climb, start of descent, touchdown (end A of `to`), end of the
 *                                  roll-out (end B)
 * @property {Float32Array} cum     cumulative metres at each point
 * @property {number} total         cum[5]
 * @property {number} dist          straight distance between the two airports (m)
 * @property {number} alt           cruise height above the higher runway (m)
 * @property {number} ver           state.ver.stations
 *
 * @typedef {Object} Preview        ghost geometry returned by build commands (dryRun or failed)
 * @property {number[]} tiles       tile indices of the footprint / affected ground
 * @property {number[]} bad         tile indices that make the action invalid
 * @property {number[]} segs        flat, 8 numbers per segment: ax,ay,az, bx,by,bz, width (m), kind
 *                                  (kind: 0 road, 1 rail, 2 bridge, 3 tunnel)
 * @property {number[]} boxes       flat, 7 numbers per box: cx,cy,cz (centre of the base), sx,sy,sz (size), heading
 */

/**
 * @typedef {Object} NetworkApi
 * @property {() => void} init                          new game only, after world.generate
 * @property {(id:number) => Node|null} node
 * @property {(id:number) => Edge|null} edge
 * @property {(id:number) => Station|null} station
 * @property {(id:number) => Depot|null} depot
 * @property {(net:number, tx:number, ty:number, lvl?:number) => number} nodeAt
 *   node id of that network on the tile at that level (default LVL.GROUND), or 0
 * @property {(tx:number, ty:number) => number[]} nodesAt        every node on the tile (both nets, all levels)
 * @property {(a:number, b:number) => number} edgeBetween        edge id joining two nodes, or 0
 * @property {(edgeId:number, nodeId:number) => number} otherEnd
 * @property {(nodeId:number, out?:{x:number,y:number,z:number}) => {x:number,y:number,z:number}} nodePos
 *   world position of a node: ((tx+.5)*16, y, (ty+.5)*16)
 * @property {(chunkIndex:number) => number[]} chunkEdges
 *   ids of the edges whose node `a` lies in the chunk (each edge listed in exactly one chunk). Read-only.
 * @property {(mode:number, fromNode:number, toNode:number, opts?:{electric?:boolean, bus?:boolean, hs?:boolean, fromDir?:number}) => Path|null} findPath
 *   mode: MODE.ROAD (road graph, honours oneWay; bus:true may use bus lanes), MODE.TRAM (road edges with
 *   tram >= TRACK, or == ELECTRIC when electric:true), MODE.RAIL (rail graph: turns <= 45 degrees per
 *   node, no travel against a ONEWAY signal, elec edges only when electric:true; fromDir = DIR8 the
 *   train currently faces at fromNode (cannot reverse on the spot), omit for "any"). Cost = travel
 *   time. Cached per (mode, from, to, flags) and invalidated by state.ver.road / state.ver.rail.
 * @property {(fromTile:number, toTile:number) => WaterPath|null} findWaterPath
 *   A* over world.nav, 8-connected without corner cutting; cached, invalidated by state.ver.nav.
 * @property {(tx:number, ty:number) => number} stationAt        station id whose footprint (or stop node) covers the tile, or 0
 * @property {(tx:number, ty:number) => number} depotAt
 * @property {(tx:number, ty:number) => number[]} stationsCovering
 *   ids of stations whose catchment covers the tile. Read-only array, valid until the next call.
 * @property {(stationId:number) => Int32Array} catchmentTiles   tile indices inside the catchment (cached by ver.stations)
 * @property {() => Uint8Array} catchmentGrid                    per tile: number of stations covering it (capped 255), cached
 * @property {(stationId:number) => {station:number, dist:number}[]} transferNeighbors
 *   other stations whose footprint is within TRANSFER_DIST_TILES (dist in metres, centre to centre). Cached.
 * @property {() => number[]} maintenanceTotals                  yearly upkeep per MODE in base prices (same as state.net.maint)
 * @property {(net:number, x:number, z:number, maxDist:number) => {edge:number, t:number, dist:number, dir:number}|null} nearestEdge
 *   closest edge of a network to a world point within maxDist metres (t = 0..1 along a->b, dir = DIR8 of
 *   travel a->b). Used by the signal and upgrade tools.
 * @property {(kind:string, opts?:object, rot?:number) => {w:number, h:number}} footprint
 *   footprint in tiles, after rotation, of what 'station.build' / 'depot.build' would place: kind = a
 *   STATION_TYPES key (opts as in the command: platforms, length, bays, docks, size) or a DEPOT_TYPES key.
 *   Tools use it to centre the ghost on the cursor (commands take the NW tile).
 * @property {(edgeId:number) => number} blockOf
 *   rail block id of an edge (blocks = maximal sets of connected rail edges not separated by a signal);
 *   recomputed lazily when state.ver.rail changes. 0 for non-rail. An edge with a signal straddles two
 *   blocks and reports the one its signal guards (the block entered when passing sigAB; with only sigBA,
 *   the block at end a).
 *
 * Additions to the contract (see SPEC.md section 17.2):
 * @property {(nodeId:number) => number} blockOfNode             rail block id of a rail node, else 0
 * @property {(fromStation:number, toStation:number) => AirRoute|null} airRoute
 *   flight between two airports: take-off and landing run A -> B on each runway, straight cruise
 * @property {(edgeId:number, fromNode:number, opts?:{bus?:boolean}) => number} lanesFrom
 *   lanes a road vehicle may use when it enters the edge at fromNode: 0 against a one-way; the outermost
 *   lane of a bus-lane edge only counts for bus:true
 * @property {() => {hits:number, misses:number, road:number, rail:number, water:number}} pathStats
 *   cache counters since the start (hits, misses) and cached entries per kind
 */

const CLIMB_RUN = 6;              // metres flown per metre climbed or descended
const MIN_CRUISE = 150, MAX_CRUISE = 1800;

/** @param {object} sim */
export function install(sim) {
  const state = sim.state;
  const net = state.net, world = state.world, N = world.size;
  const G = createGraph(sim);

  const evt = { net: 0, x0: 0, y0: 0, x1: 0, y1: 0 };
  /** A network changed inside the tile rectangle: bump its version and tell the listeners. */
  function changed(netId, x0, y0, x1, y1) {
    if (netId === NET.ROAD) state.ver.road++; else state.ver.rail++;
    evt.net = netId;
    evt.x0 = clamp(x0, 0, N - 1); evt.y0 = clamp(y0, 0, N - 1);
    evt.x1 = clamp(x1, 0, N - 1); evt.y1 = clamp(y1, 0, N - 1);
    sim.emit('net:changed', evt);
  }

  // stations.js fills in platformEndOpen, hookNewNode, inherit and removeStation.
  const ctx = {
    sim, state, net, G, changed, selfTerrain: false,
    platformEndOpen: null, hookNewNode: null, inherit: null, removeStation: null,
  };
  const B = createBuilder(ctx);
  const ST = createStations(ctx, B);
  const L = createLayer(ctx, B);
  const SG = createSignals(ctx);
  const P = createPathfinder(ctx);
  const C = createCatchment(ctx);

  // ------------------------------------------------------------------ queries
  const tileNodes = [];
  function nodesAt(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= N || ty >= N) { tileNodes.length = 0; return tileNodes; }
    return G.nodesAtTile(ty * N + tx, tileNodes);
  }

  function stationAt(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= N || ty >= N) return 0;
    const ti = ty * N + tx;
    if (world.occ[ti] === OCC.STATION) return world.occId[ti];
    const a = net.nodes[net.tileNode[ti]];
    if (a && a.station) return a.station;
    const b = net.nodes[net.tileRail[ti]];
    return b && b.station ? b.station : 0;
  }

  function depotAt(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= N || ty >= N) return 0;
    const ti = ty * N + tx;
    return world.occ[ti] === OCC.DEPOT ? world.occId[ti] : 0;
  }

  const scan = [];
  function nearestEdge(netId, x, z, maxDist) {
    const nodes = net.nodes, edges = net.edges;
    const r = Math.ceil(maxDist / TILE) + 1;
    const cx = Math.floor(x / TILE), cy = Math.floor(z / TILE);
    const x0 = Math.max(0, cx - r), y0 = Math.max(0, cy - r), x1 = Math.min(N - 1, cx + r), y1 = Math.min(N - 1, cy + r);
    let best = 0, bestD = maxDist * maxDist, bestT = 0;
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const list = G.nodesAtTile(ty * N + tx, scan);
        for (let i = 0; i < list.length; i++) {
          const a = nodes[list[i]];
          if (a.net !== netId) continue;
          const ax = a.x, az = a.z;
          for (let k = 0; k < a.edges.length; k++) {
            const e = edges[a.edges[k]];
            if (e.a !== a.id) continue;
            const b = nodes[e.b], dx = b.x - a.x, dz = b.z - a.z;
            const t = clamp(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz), 0, 1);
            const px = ax + dx * t - x, pz = az + dz * t - z, d = px * px + pz * pz;
            if (d <= bestD && (d < bestD || best === 0 || e.id < best)) { bestD = d; best = e.id; bestT = t; }
          }
        }
      }
    }
    return best ? { edge: best, t: bestT, dist: Math.sqrt(bestD), dir: edges[best].dir } : null;
  }

  function lanesFrom(edgeId, fromNode, opts) {
    const e = net.edges[edgeId];
    if (!e || e.net !== NET.ROAD || (e.a !== fromNode && e.b !== fromNode)) return 0;
    if (e.oneWay && e.a !== fromNode) return 0;
    return e.busLane && !(opts && opts.bus) ? e.lanes - 1 : e.lanes;
  }

  const airRoutes = new Map();
  let airVer = -1;
  function airRoute(from, to) {
    from |= 0; to |= 0;
    if (airVer !== state.ver.stations) { airVer = state.ver.stations; airRoutes.clear(); }
    const key = from * 65536 + to;
    let route = airRoutes.get(key);
    if (route !== undefined) return route;
    const a = net.stations[from], b = net.stations[to];
    if (!a || !b || from === to || !a.runway || !b.runway) route = null;
    else {
      const ra = a.runway, rb = b.runway;
      const dist = Math.hypot(b.x - a.x, b.z - a.z);
      const alt = clamp(dist * 0.08, MIN_CRUISE, MAX_CRUISE);
      const top = Math.max(ra.y, rb.y) + alt;
      const ua = (ra.bx - ra.ax) / ra.len, wa = (ra.bz - ra.az) / ra.len;
      const ub = (rb.bx - rb.ax) / rb.len, wb = (rb.bz - rb.az) / rb.len;
      const climb = (top - ra.y) * CLIMB_RUN, descent = (top - rb.y) * CLIMB_RUN;
      const points = Float32Array.of(
        ra.ax, ra.y, ra.az,
        ra.bx, ra.y, ra.bz,
        ra.bx + ua * climb, top, ra.bz + wa * climb,
        rb.ax - ub * descent, top, rb.az - wb * descent,
        rb.ax, rb.y, rb.az,
        rb.bx, rb.y, rb.bz,
      );
      const cum = new Float32Array(6);
      for (let i = 1; i < 6; i++) {
        const o = i * 3;
        cum[i] = cum[i - 1] + Math.hypot(points[o] - points[o - 3], points[o + 1] - points[o - 2], points[o + 2] - points[o - 1]);
      }
      route = Object.freeze({ from, to, points, cum, total: cum[5], dist, alt, ver: airVer });
    }
    airRoutes.set(key, route);
    return route;
  }

  /** @type {NetworkApi} */
  const api = {
    init() { G.rebuild(); },
    node: (id) => net.nodes[id] || null,
    edge: (id) => net.edges[id] || null,
    station: (id) => net.stations[id] || null,
    depot: (id) => net.depots[id] || null,
    nodeAt: (netId, tx, ty, lvl) => G.nodeAt(netId, tx, ty, lvl),
    nodesAt,
    edgeBetween: (a, b) => G.edgeBetween(a, b),
    otherEnd(edgeId, nodeId) { const e = net.edges[edgeId]; return e ? (e.a === nodeId ? e.b : e.a) : 0; },
    nodePos(nodeId, out = { x: 0, y: 0, z: 0 }) {
      const n = net.nodes[nodeId];
      if (n) { out.x = n.x; out.y = n.y; out.z = n.z; }
      return out;
    },
    chunkEdges: (ci) => G.chunkEdges(ci),
    /** Nearest node of a network within maxDist metres of a world point, or 0. */
    nearestNode: (netId, x, z, maxDist) => G.nearestNode(netId, x, z, maxDist),
    /** Every node on a tile (slot owners, extras, bridge and tunnel nodes). */
    nodesAtTile: (ti, out) => G.nodesAtTile(ti, out || []),
    findPath: P.findPath,
    findWaterPath: P.findWaterPath,
    stationAt,
    depotAt,
    stationsCovering: C.stationsCovering,
    catchmentTiles: C.catchmentTiles,
    catchmentGrid: C.catchmentGrid,
    transferNeighbors: C.transferNeighbors,
    maintenanceTotals: () => net.maint,
    nearestEdge,
    footprint: ST.footprint,
    blockOf: SG.blockOf,
    blockOfNode: SG.blockOfNode,
    airRoute,
    lanesFrom,
    pathStats: P.stats,
  };
  sim.api.network = api;

  // ------------------------------------------------------------------ commands (SPEC 6.3)
  const reg = sim.commands;
  reg.register('road.build', (_s, cmd) => B.buildCommand(NET.ROAD, cmd));
  reg.register('rail.build', (_s, cmd) => B.buildCommand(NET.RAIL, cmd));
  /**
   * Auto signals (cmd.signals 'oneway' | 'block', every cmd.signalSpacing metres, default 320):
   * one-way signals face the direction the track was drawn (double track), block signals both ways.
   */
  function withSignals(cmd, r) {
    if (!r.ok || (cmd.signals !== 'oneway' && cmd.signals !== 'block')) return r;
    const spacing = Number.isFinite(cmd.signalSpacing) ? Math.max(80, cmd.signalSpacing) : 320;
    const each = cmd.signals === 'block' ? 2 : 1, kind = cmd.signals === 'block' ? SIGNAL.BLOCK : SIGNAL.ONEWAY;
    if (cmd.dryRun) {
      r.signals = Math.floor((r.length + spacing * 0.5) / spacing) * each;
      r.cost += r.signals * sim.money.price(SIGNAL_COST);
      return r;
    }
    let acc = spacing * 0.5, placed = 0;
    for (let i = 0; i + 1 < r.nodes.length; i++) {
      const e = net.edges[G.edgeBetween(r.nodes[i], r.nodes[i + 1])];
      if (!e) continue;
      acc += e.len;
      if (acc < spacing || e.part) continue;
      const ab = e.a === r.nodes[i];
      const s1 = SG.build({ edge: e.id, ab, kind });
      if (s1.ok) { placed++; r.cost += s1.cost || 0; acc = 0; }
      if (each === 2) { const s2 = SG.build({ edge: e.id, ab: !ab, kind }); if (s2.ok) { placed++; r.cost += s2.cost || 0; } }
    }
    r.signals = placed;
    return r;
  }
  reg.register('road.lay', (_s, cmd) => L.layCommand(NET.ROAD, cmd));
  reg.register('rail.lay', (_s, cmd) => withSignals(cmd, L.layCommand(NET.RAIL, cmd)));
  reg.register('road.parallel', (_s, cmd) => L.parallelCommand(NET.ROAD, cmd));
  reg.register('rail.parallel', (_s, cmd) => withSignals(cmd, L.parallelCommand(NET.RAIL, cmd)));
  reg.register('road.upgrade', (_s, cmd) => B.upgradeCommand(NET.ROAD, cmd));
  reg.register('rail.upgrade', (_s, cmd) => B.upgradeCommand(NET.RAIL, cmd));
  reg.register('net.remove', (_s, cmd) => B.removeCommand(cmd));
  reg.register('signal.build', (_s, cmd) => SG.build(cmd));
  reg.register('signal.remove', (_s, cmd) => SG.remove(cmd));
  reg.register('station.build', (_s, cmd) => ST.buildStation(cmd));
  reg.register('station.extend', (_s, cmd) => ST.extendStation(cmd));
  reg.register('station.rename', (_s, cmd) => ST.renameStation(cmd));
  reg.register('station.remove', (_s, cmd) => ST.removeStationCommand(cmd));
  reg.register('depot.build', (_s, cmd) => ST.buildDepot(cmd));
  reg.register('depot.remove', (_s, cmd) => ST.removeDepotCommand(cmd));

  reg.registerBulldozer(OCC.ROAD, (_s, tx, ty, dry, cmd) => B.bulldozeGround(tx, ty, dry, cmd, true, false));
  reg.registerBulldozer(OCC.RAIL, (_s, tx, ty, dry, cmd) => B.bulldozeGround(tx, ty, dry, cmd, false, true));
  reg.registerBulldozer(OCC.CROSSING, (_s, tx, ty, dry, cmd) => B.bulldozeGround(tx, ty, dry, cmd, true, true));
  reg.registerBulldozer(OCC.STATION, (_s, tx, ty, dry) => ST.removeStation(world.occId[ty * N + tx], dry));
  reg.registerBulldozer(OCC.DEPOT, (_s, tx, ty, dry) => ST.removeDepot(world.occId[ty * N + tx], dry));
  reg.registerBulldozer('elevated', (_s, tx, ty, dry, cmd) => B.bulldozeElevated(tx, ty, dry, cmd));

  // Ground moved under roads or track by someone else's earthworks: keep the nodes on it.
  sim.on('terrain:changed', (r) => {
    if (ctx.selfTerrain || !r) return;
    const moved = G.refreshHeights(r.x0, r.y0, r.x1, r.y1);
    if (moved & 1) changed(NET.ROAD, r.x0, r.y0, r.x1, r.y1);
    if (moved & 2) changed(NET.RAIL, r.x0, r.y0, r.x1, r.y1);
  });

  sim.onStart(() => { G.rebuild(); });
}
