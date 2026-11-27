// The complete game state. createState() returns every sub-tree with safe defaults so that any
// module can read any part of the state from the first tick, before the owning module has run.
// Ownership (who may write) is noted per sub-tree; everything is readable by everyone.
// The state is plain JSON data plus typed arrays (see serialize.js). No class instances, no Maps,
// no functions, no cycles, no undefined/NaN/Infinity values.

import {
  MAP_SIZES, CLIMATE, CLIMATE_KEYS, DIFFICULTY, DEFAULT_DAY_TICKS, DAY_TICKS_OPTIONS, MIN_YEAR, MAX_START_YEAR,
  LEDGER_COUNT, OCC,
} from './constants.js';
import { CARGO_COUNT } from './cargo.js';
import { rngCreate } from './rng.js';
import { createWorldGrid, createDirty, setOcc, clearOcc, markTileDirty } from './grid.js';
import { hashString } from '../../shared/noise.js';
import { ID_KINDS } from './ids.js';

export const SAVE_VERSION = 1;
/** Pollution / emissions grid cell size in tiles (state.econ.pollution). */
export const POLLUTION_CELL = 8;

/**
 * @typedef {Object} GameOptions
 * @property {number} seed            uint32 (strings are hashed)
 * @property {number} size            tiles per side: 192 | 256 | 384 (tests may use any multiple of 16 >= 32)
 * @property {number} climate         CLIMATE
 * @property {number} hilliness       0..1
 * @property {number} water           0..1 amount of sea/lakes/rivers
 * @property {number} townCount       6..24
 * @property {number} industryDensity 0..1
 * @property {number} startYear       1850..2000
 * @property {'easy'|'medium'|'hard'} difficulty
 * @property {boolean} sandbox        unlimited money, no bankruptcy
 * @property {number} dayTicks        ticks per calendar day: 10 | 20 | 40 | 80
 * @property {string|null} mission    campaign mission id or null for free play
 * @property {boolean} tutorial       start with the tutorial active
 */

/**
 * Fill defaults and coerce user/UI input into canonical GameOptions. Accepts size as a number or
 * 'small'|'medium'|'large', climate as a number or key, seed as a number or string.
 * @param {Partial<GameOptions>|object} [o]
 * @returns {GameOptions}
 */
export function normalizeOptions(o = {}) {
  let seed = o.seed;
  if (typeof seed === 'string') seed = /^\d+$/.test(seed) ? Number(seed) >>> 0 : hashString(seed);
  if (!Number.isFinite(seed)) seed = 1;
  seed = seed >>> 0;

  let size = o.size;
  if (typeof size === 'string') size = MAP_SIZES[size] || MAP_SIZES.medium;
  if (!Number.isFinite(size)) size = MAP_SIZES.medium;
  size = Math.max(32, Math.min(512, Math.round(size / 16) * 16));

  let climate = o.climate;
  if (typeof climate === 'string') climate = Math.max(0, CLIMATE_KEYS.indexOf(climate));
  if (!(climate >= 0 && climate <= 2)) climate = CLIMATE.TEMPERATE;

  const num = (v, d, lo, hi) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
  const defTowns = size <= 192 ? 8 : size <= 256 ? 12 : 18;
  const dayTicks = DAY_TICKS_OPTIONS.includes(o.dayTicks) ? o.dayTicks : DEFAULT_DAY_TICKS;
  return {
    seed,
    size,
    climate: climate | 0,
    hilliness: num(o.hilliness, 0.5, 0, 1),
    water: num(o.water, 0.5, 0, 1),
    townCount: Math.round(num(o.townCount, defTowns, size < 192 ? 1 : 6, 24)),
    industryDensity: num(o.industryDensity, 0.5, 0, 1),
    startYear: Math.round(num(o.startYear, MIN_YEAR, MIN_YEAR, MAX_START_YEAR)),
    difficulty: DIFFICULTY[o.difficulty] ? o.difficulty : 'medium',
    sandbox: !!o.sandbox,
    dayTicks,
    mission: typeof o.mission === 'string' ? o.mission : null,
    tutorial: !!o.tutorial,
  };
}

/** Structure-of-arrays store for town buildings (one building = one tile). OWNER: economy. */
export function createBuildings(cap = 2048) {
  return {
    count: 0,                       // high-water mark: valid indices are 0..count-1 (level 0 = free slot)
    alive: 0,                       // number of live buildings
    cap,
    tx: new Uint16Array(cap),
    ty: new Uint16Array(cap),
    zone: new Uint8Array(cap),      // ZONE
    level: new Uint8Array(cap),     // 1..MAX_BUILDING_LEVEL; 0 = slot unused
    town: new Uint8Array(cap),      // town id
    style: new Uint8Array(cap),     // 0..255 visual variant seed
    rot: new Uint8Array(cap),       // 0..3 side facing its street (DIR4: 0=E,1=S,2=W,3=N)
    pop: new Uint16Array(cap),      // residents (RES) or jobs/visitors capacity (COM, IND)
    year: new Uint16Array(cap),     // year built or last upgraded (era style)
    free: [],                       // recycled indices
  };
}

function growBuildings(b) {
  const cap = b.cap * 2;
  for (const k of ['tx', 'ty', 'zone', 'level', 'town', 'style', 'rot', 'pop', 'year']) {
    const next = new b[k].constructor(cap);
    next.set(b[k]);
    b[k] = next;
  }
  b.cap = cap;
}

/**
 * Add a town building: writes the SoA row, claims the tile (OCC.BUILDING, occId = index), marks the
 * 'buildings' dirty layer and bumps state.ver.buildings. Does not validate the tile.
 * @param {object} state
 * @param {{tx:number,ty:number,zone:number,level?:number,town:number,style?:number,rot?:number,pop?:number,year?:number}} d
 * @returns {number} building index
 */
export function buildingAdd(state, d) {
  const b = state.buildings;
  let i;
  if (b.free.length) i = b.free.pop();
  else { if (b.count === b.cap) growBuildings(b); i = b.count++; }
  b.tx[i] = d.tx; b.ty[i] = d.ty; b.zone[i] = d.zone | 0; b.level[i] = d.level || 1; b.town[i] = d.town | 0;
  b.style[i] = d.style | 0; b.rot[i] = d.rot | 0; b.pop[i] = d.pop | 0; b.year[i] = d.year || state.calendar.year;
  b.alive++;
  setOcc(state, d.tx, d.ty, OCC.BUILDING, i);
  markTileDirty(state, 'buildings', d.tx, d.ty);
  state.ver.buildings++;
  return i;
}

/** Remove a building: frees the slot and the tile, marks dirty. */
export function buildingRemove(state, i) {
  const b = state.buildings;
  if (i < 0 || i >= b.count || b.level[i] === 0) return false;
  const tx = b.tx[i], ty = b.ty[i];
  b.level[i] = 0; b.pop[i] = 0;
  b.alive--;
  b.free.push(i);
  clearOcc(state, tx, ty);
  markTileDirty(state, 'buildings', tx, ty);
  state.ver.buildings++;
  return true;
}

/** Call after changing level/zone/pop/style of an existing building so renderers refresh. */
export function buildingTouch(state, i) {
  const b = state.buildings;
  markTileDirty(state, 'buildings', b.tx[i], b.ty[i]);
  state.ver.buildings++;
}

function zeros(n) { return new Array(n).fill(0); }

/**
 * Create a fresh state for the given options. The world grid is allocated flat and empty; worldgen
 * fills it. See SPEC.md section 3 for the meaning of every field.
 * @param {Partial<GameOptions>} [opts]
 */
export function createState(opts) {
  const options = normalizeOptions(opts);
  const N = options.size;
  const diff = DIFFICULTY[options.difficulty];
  const cells = Math.ceil(N / POLLUTION_CELL);
  const ids = {};
  for (const k of ID_KINDS) ids[k] = 1;

  const world = createWorldGrid(N);
  world.climate = options.climate;

  return {
    version: SAVE_VERSION,
    options,                                  // OWNER: core (immutable after creation)
    seed: options.seed,
    rng: rngCreate(options.seed),             // OWNER: shared; every draw mutates it
    ids,                                      // OWNER: core/ids.js

    // Global version counters. Bump the one you own whenever the described thing changes; readers
    // cache against them. Never decrement.
    ver: {
      terrain: 1,      // world: any vertex height / ground / water change
      nav: 1,          // world: navigable-water grid changed
      forest: 1,       // world/core: forest density changed anywhere
      road: 1,         // network: road graph topology or attributes (incl. tram, bus lane)
      rail: 1,         // network: rail graph topology, electrification or signals
      stations: 1,     // network: station added/removed/extended/renamed
      depots: 1,       // network: depot added/removed
      lines: 1,        // vehicles: any line's stops, vehicle set, classMask or validity changed
      vehicles: 1,     // vehicles: a vehicle was added/removed or its consist changed
      buildings: 1,    // economy/core: town building added/removed/changed
      industries: 1,   // economy: industry added/removed/level changed
      towns: 1,        // economy: town list or names changed
      routes: 1,       // economy: cargo routing tables rebuilt
    },
    dirty: createDirty(N),                    // per-chunk versions: terrain, net, buildings, forest

    calendar: {                               // OWNER: core (sim.js) + game.setSpeed / game.pause commands
      tick: 0,                                // ticks since the game started
      ticksPerDay: options.dayTicks,
      day: 0,                                 // days since 1 Jan of options.startYear
      year: options.startYear,
      month: 0,                               // 0..11
      dom: 1,                                 // day of month 1..31
      speed: 1,                               // 1 | 2 | 4 (multiplier while not paused)
      paused: false,
    },

    world,                                    // OWNER: world (occ/occId/forest via core helpers by anyone)

    net: {                                    // OWNER: network
      nodes: [null],                          // Node table (index = id)
      edges: [null],                          // Edge table
      freeNodes: [],                          // recycled ids
      freeEdges: [],
      tileNode: new Int32Array(N * N),        // ground-level road node id per tile (0 = none)
      tileRail: new Int32Array(N * N),        // ground-level rail node id per tile
      extra: {},                              // { [tileIndex]: nodeId[] } further free-form ground nodes on a tile
      elevated: {},                           // { [tileIndex]: nodeId[] } bridge/tunnel nodes at that tile
      stations: [null],                       // Station table
      depots: [null],                         // Depot table
      maint: zeros(5),                        // yearly infrastructure upkeep per MODE (base prices)
      counts: { roadTiles: 0, railTiles: 0, signals: 0, bridges: 0, tunnels: 0 },
    },

    towns: [null],                            // OWNER: economy. Town table
    buildings: createBuildings(),             // OWNER: economy (through buildingAdd/Remove/Touch)
    industries: [null],                       // OWNER: economy. Industry table
    econ: {                                   // OWNER: economy
      stations: [null],                       // StationEcon per station id (waiting cargo, rating)
      delivered: zeros(CARGO_COUNT),          // lifetime units delivered to a final destination, per cargo
      deliveredYear: zeros(CARGO_COUNT),      // same, current calendar year
      deliveredLastYear: zeros(CARGO_COUNT),
      pollution: new Float32Array(cells * cells), // emissions field, cell = POLLUTION_CELL tiles
      pollutionCells: cells,
      flows: [],                              // [{from, to, line, cargo, n}] last month's station-to-station flows
      links: [],                              // [{a, b}] pairs of town ids connected by a working passenger service
      routeLinesVer: 0,                       // state.ver.lines value the routing tables were built for
    },

    lines: [null],                            // OWNER: vehicles. Line table
    vehicles: [null],                         // OWNER: vehicles. Vehicle table
    fleet: {                                  // OWNER: vehicles (private dynamic occupancy, serialised)
      railRes: [],                            // index = rail node id -> reserving vehicle id (0 = free)
      termOcc: {},                            // { 'stationId:terminalIdx': vehicleId }
      runway: {},                             // { [stationId]: vehicleId using the runway }
    },

    company: {                                // OWNER: company (money/ledger only through sim.money.*)
      name: 'Waybound Transport',
      color: 0x2f6fb5,
      money: diff.startMoney,
      loan: 0,
      maxLoan: diff.maxLoan,
      interest: diff.interest,                // yearly rate on the loan
      inflation: 1,                           // price index (1 at game start)
      value: diff.startMoney,                 // company value, refreshed monthly
      founded: options.startYear,
      bankrupt: false,
      negativeMonths: 0,
      moneyVer: 0,                            // bumped on every money change (UI polling)
      ledger: {
        month: zeros(LEDGER_COUNT),           // running totals of the current month (+income, -expense)
        year: zeros(LEDGER_COUNT),            // running totals of the current year
        lastMonth: zeros(LEDGER_COUNT),
        lastYear: zeros(LEDGER_COUNT),
        monthHistory: [],                     // [{year, month, totals[19], money, loan}] newest last, max 36
        yearHistory: [],                      // [{year, totals[19], money, loan, value}] newest last
      },
    },

    news: [],                                 // OWNER: company. [{id,tick,year,month,dom,kind,text,ref,x,z,read}] newest last
    achievements: {},                         // OWNER: company. { [achievementId]: {year, tick} } unlocked
    campaign: null,                           // OWNER: company. null in free play, else see SPEC
    tutorial: { active: options.tutorial, step: 0, done: false }, // OWNER: company
  };
}

