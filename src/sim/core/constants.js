// Waybound shared enums and constant tables. Pure data. The single source of truth for every
// numeric enum that crosses a module boundary. See SPEC.md for semantics.
// RULE: never renumber an existing enum value (saves store them). Append only.

// ----------------------------------------------------------------------------- space & time
export const TILE = 16;                 // metres per tile edge
export const CHUNK = 16;                // tiles per chunk edge (render + dirty tracking granularity)
export const CHUNK_M = TILE * CHUNK;    // 256 m
export const SEA_LEVEL = 0;             // world y of the sea surface (metres)
export const HEIGHT_STEP = 0.25;        // terrain vertex heights are multiples of this (m)
export const MAX_HEIGHT = 320;          // highest terrain vertex worldgen may produce (m)
export const MIN_HEIGHT = -40;          // deepest sea bed (m)
export const MAP_EDGE_MARGIN = 2;       // tiles next to the map border where nothing can be built
export const MAP_SIZES = Object.freeze({ small: 192, medium: 256, large: 384 });

export const TICK_HZ = 10;              // fixed sim steps per sim-second
export const DT = 1 / TICK_HZ;          // seconds per tick
export const DEFAULT_DAY_TICKS = 20;    // ticks per calendar day at normal day length (2 s per day at 1x)
export const DAY_TICKS_OPTIONS = Object.freeze([10, 20, 40, 80]);
export const SPEEDS = Object.freeze([0, 1, 2, 4]);
export const MAX_STEPS_PER_FRAME = 6;   // sim catch-up cap per sim.tick(dt) call
export const TICK_BUDGET_MS = 10;       // wall-clock budget per sim.tick(dt) call
export const MONTH_DAYS = Object.freeze([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);
export const MONTH_NAMES = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
export const DAYS_PER_YEAR = 365;
export const MIN_YEAR = 1850;
export const MAX_START_YEAR = 2000;
export const END_YEAR = 2050;           // last year with scripted content; the game keeps running after it
export const MOTION_SCALE = 2;          // vehicles integrate motion with DT * MOTION_SCALE (time compression)

// ----------------------------------------------------------------------------- world enums
export const CLIMATE = Object.freeze({ TEMPERATE: 0, ARID: 1, TROPICAL: 2 });
export const CLIMATE_KEYS = Object.freeze(['temperate', 'arid', 'tropical']);
export const CLIMATE_BIT = Object.freeze({ TEMPERATE: 1, ARID: 2, TROPICAL: 4, ALL: 7 });

export const GROUND = Object.freeze({ GRASS: 0, DIRT: 1, SAND: 2, ROCK: 3, SNOW: 4, FARMLAND: 5, PAVED: 6, SCRUB: 7, JUNGLE: 8 });
export const WATER = Object.freeze({ NONE: 0, SEA: 1, LAKE: 2, RIVER: 3 });
export const NAV_MIN_DEPTH = 2;         // metres of water needed for ships

/** What occupies a tile at ground level (state.world.occ). occId holds the id noted on the right. */
export const OCC = Object.freeze({
  NONE: 0,
  ROAD: 1,        // occId = road node id
  RAIL: 2,        // occId = rail node id
  CROSSING: 3,    // road + rail at grade; occId = road node id (rail node via node.crossing)
  STATION: 4,     // occId = station id (tiles that are not also road/rail tiles)
  DEPOT: 5,       // occId = depot id
  BUILDING: 6,    // occId = building index (state.buildings)
  INDUSTRY: 7,    // occId = industry id
  OBJECT: 8,      // occId = free (rocks, monuments, scenario blockers)
});
/** Bit flags in state.world.tflags. */
export const TFLAG = Object.freeze({ BRIDGE_ABOVE: 1, TUNNEL_BELOW: 2, NO_BUILD: 4, SHORE: 8 });

export const ZONE = Object.freeze({ RES: 0, COM: 1, IND: 2 });
export const ZONE_KEYS = Object.freeze(['residential', 'commercial', 'industrial']);
export const MAX_BUILDING_LEVEL = 5;
export const MAX_INDUSTRY_LEVEL = 4;
export const INDUSTRY_LEVEL_MULT = Object.freeze([0, 1, 2, 3.5, 5]); // output multiplier by level (index = level)

export const OWNER = Object.freeze({ TOWN: 0, PLAYER: 1 });

// ----------------------------------------------------------------------------- transport enums
export const MODE = Object.freeze({ ROAD: 0, TRAM: 1, RAIL: 2, WATER: 3, AIR: 4 });
export const MODE_KEYS = Object.freeze(['road', 'tram', 'rail', 'water', 'air']);
export const MODE_NAMES = Object.freeze(['Road', 'Tram', 'Rail', 'Water', 'Air']);
export const MODE_COUNT = 5;
/** Which graph a node/edge belongs to. Trams run on NET.ROAD edges with edge.tram > 0. */
export const NET = Object.freeze({ ROAD: 0, RAIL: 1 });
/** Vertical placement of a node/edge. */
export const LVL = Object.freeze({ GROUND: 0, BRIDGE: 1, TUNNEL: 2 });

export const CARGO_CLASS = Object.freeze({ PAX: 0, GENERAL: 1, BULK: 2, LIQUID: 3, FLAT: 4, PERISHABLE: 5 });
export const CARGO_CLASS_KEYS = Object.freeze(['pax', 'general', 'bulk', 'liquid', 'flat', 'perishable']);
export const CARGO_CLASS_NAMES = Object.freeze(['Passengers', 'General goods', 'Bulk', 'Liquids', 'Flat loads', 'Perishables']);
export const CARGO_CLASS_COUNT = 6;

export const SIGNAL = Object.freeze({ NONE: 0, BLOCK: 1, ONEWAY: 2 });
export const SIGNAL_COST = 3000;

/** Per-stop loading rule of a line. */
export const LOAD = Object.freeze({ AVAILABLE: 0, FULL_ANY: 1, FULL_ALL: 2, NONE: 3 });
/** Per-stop unloading rule. AUTO = only cargo routed to get off here; ALL = force everything off (transfer). */
export const UNLOAD = Object.freeze({ AUTO: 0, ALL: 1, NONE: 2 });
export const MAX_FULL_LOAD_WAIT_DAYS = 60; // a "full load" stop releases the vehicle after this long

export const VSTATE = Object.freeze({
  IN_DEPOT: 0, MOVING: 1, AT_STOP: 2, WAITING: 3, TO_DEPOT: 4, BROKEN: 5, NO_PATH: 6,
});
export const VSTATE_NAMES = Object.freeze(['In depot', 'En route', 'At stop', 'Waiting', 'Heading to depot', 'Broken down', 'No route']);
export const AIRPHASE = Object.freeze({ GATE: 0, TAXI_OUT: 1, TAKEOFF: 2, CLIMB: 3, CRUISE: 4, DESCEND: 5, LANDING: 6, TAXI_IN: 7, HOLD: 8 });

export const STATION_CARGO = Object.freeze({ PAX: 0, CARGO: 1, BOTH: 2 });
export const TRANSFER_DIST_TILES = 8;   // stations whose footprints are within this many tiles are walk-linked
export const WALK_SPEED = 1.4;          // m/s for walk links and first/last mile

// ----------------------------------------------------------------------------- infrastructure tables
// Money is in whole "crowns" (¢ display symbol is the UI's choice). Costs are 1850 base prices; apply
// sim.money.price(base) (difficulty x inflation) before charging or showing.
// speed in km/h. maint = crowns per tile per year. maxRise = max height change per tile step (m).
export const ROAD_TYPES = Object.freeze([
  { id: 0, key: 'dirt',          name: 'Dirt track',    yearFrom: 1850, speed: 30,  lanes: 1, width: 6,  cost: 600,   maint: 30,  maxRise: 2.0, urban: false, oneWay: false, tramOk: false },
  { id: 1, key: 'country',       name: 'Gravel road',   yearFrom: 1850, speed: 50,  lanes: 1, width: 8,  cost: 1400,  maint: 70,  maxRise: 2.0, urban: false, oneWay: false, tramOk: true },
  { id: 2, key: 'country_paved', name: 'Rural highway', yearFrom: 1925, speed: 90,  lanes: 1, width: 9,  cost: 3200,  maint: 120, maxRise: 1.6, urban: false, oneWay: false, tramOk: true },
  { id: 3, key: 'street_s',      name: 'Small street',  yearFrom: 1850, speed: 40,  lanes: 1, width: 10, cost: 2200,  maint: 90,  maxRise: 1.6, urban: true,  oneWay: false, tramOk: true },
  { id: 4, key: 'street_m',      name: 'Medium street', yearFrom: 1880, speed: 50,  lanes: 2, width: 14, cost: 4200,  maint: 150, maxRise: 1.6, urban: true,  oneWay: false, tramOk: true },
  { id: 5, key: 'street_l',      name: 'Large avenue',  yearFrom: 1920, speed: 60,  lanes: 3, width: 16, cost: 7000,  maint: 230, maxRise: 1.4, urban: true,  oneWay: false, tramOk: true },
  { id: 6, key: 'highway',       name: 'Motorway',      yearFrom: 1935, speed: 130, lanes: 2, width: 11, cost: 12000, maint: 380, maxRise: 1.0, urban: false, oneWay: true,  tramOk: false },
]);
export const ROAD_TYPE = Object.freeze({ DIRT: 0, COUNTRY: 1, COUNTRY_PAVED: 2, STREET_S: 3, STREET_M: 4, STREET_L: 5, HIGHWAY: 6 });
export const LANE_WIDTH = 3;            // metres; right-hand traffic
export const BUS_LANE_COST = 600;       // per tile, needs lanes >= 2, from 1960
export const BUS_LANE_YEAR = 1960;
export const TRAM_TRACK_COST = 1800;    // per tile, from 1860
export const TRAM_TRACK_YEAR = 1860;
export const TRAM_WIRE_COST = 1200;     // per tile, from 1890
export const TRAM_WIRE_YEAR = 1890;
export const TRAM = Object.freeze({ NONE: 0, TRACK: 1, ELECTRIC: 2 });

export const RAIL_TYPES = Object.freeze([
  { id: 0, key: 'rail',    name: 'Standard track',   yearFrom: 1850, speed: 160, cost: 3500,  maint: 160, maxRise: 0.5, curveSpeed: 80 },
  { id: 1, key: 'rail_hs', name: 'High-speed track', yearFrom: 1975, speed: 330, cost: 14000, maint: 520, maxRise: 0.35, curveSpeed: 160 },
]);
export const RAIL_TYPE = Object.freeze({ STANDARD: 0, HIGH_SPEED: 1 });
export const CATENARY_COST = 2500;      // per tile
export const CATENARY_MAINT = 60;
export const CATENARY_YEAR = 1900;

/** modes: bit 1 = road, bit 2 = rail. maxHeight = max deck height above ground/water (m). maxSpan in tiles. */
export const BRIDGE_TYPES = Object.freeze([
  { id: 0, key: 'timber',   name: 'Timber trestle',   yearFrom: 1850, yearTo: 1930, speed: 40,  cost: 9000,  maint: 300, maxHeight: 12, maxSpan: 14,  modes: 3 },
  { id: 1, key: 'stone',    name: 'Stone arch',       yearFrom: 1850, yearTo: 9999, speed: 90,  cost: 16000, maint: 220, maxHeight: 22, maxSpan: 24,  modes: 3 },
  { id: 2, key: 'iron',     name: 'Iron truss',       yearFrom: 1870, yearTo: 1960, speed: 110, cost: 22000, maint: 420, maxHeight: 32, maxSpan: 48,  modes: 3 },
  { id: 3, key: 'steel',    name: 'Steel girder',     yearFrom: 1910, yearTo: 9999, speed: 160, cost: 30000, maint: 480, maxHeight: 45, maxSpan: 90,  modes: 3 },
  { id: 4, key: 'concrete', name: 'Concrete viaduct', yearFrom: 1950, yearTo: 9999, speed: 250, cost: 38000, maint: 400, maxHeight: 55, maxSpan: 140, modes: 3 },
  { id: 5, key: 'cable',    name: 'Cable-stayed span', yearFrom: 1980, yearTo: 9999, speed: 330, cost: 60000, maint: 640, maxHeight: 90, maxSpan: 220, modes: 3 },
]);
export const TUNNEL = Object.freeze({ yearFrom: 1850, costRoad: 26000, costRail: 32000, maint: 500, maxLenEarly: 24, maxLen: 80, earlyUntil: 1900 });
/** Auto bridge/tunnel thresholds when dragging: grade line vs terrain (m). */
export const BRIDGE_MIN_CLEARANCE = 4;  // terrain this far below the grade line (or water) => bridge
export const TUNNEL_MIN_COVER = 7;      // terrain this far above the grade line => tunnel
export const EARTHWORK_COST = 2;        // crowns per m3 moved (terraform and auto-adjust); 1 vertex x 1 m = 256 m3
export const TERRAFORM_MAX_STEP = 4;    // max height difference between adjacent vertices terraform may create (m)
export const BUILD_MAX_SLOPE = 3;       // max corner spread of a tile for isBuildable (m)
export const FOREST_CLEAR_COST = 80;    // per tile at density 255, scaled linearly

// Stations. radius = catchment in tiles (Chebyshev from the footprint). capacity = units per cargo type.
export const STATION_TYPES = Object.freeze({
  bus_stop:      { key: 'bus_stop',      name: 'Bus stop',      mode: MODE.ROAD,  yearFrom: 1850, cost: 6000,   maint: 300,  radius: 6,  capacity: 80,  cargo: [0] },
  tram_stop:     { key: 'tram_stop',     name: 'Tram stop',     mode: MODE.TRAM,  yearFrom: 1860, cost: 7500,   maint: 350,  radius: 6,  capacity: 110, cargo: [0] },
  truck_station: { key: 'truck_station', name: 'Truck station', mode: MODE.ROAD,  yearFrom: 1850, cost: 20000,  maint: 800,  radius: 7,  capacity: 120, cargo: [1], bays: [2, 6], costPerBay: 9000 },
  train_station: { key: 'train_station', name: 'Train station', mode: MODE.RAIL,  yearFrom: 1850, cost: 40000,  maint: 1500, radius: 9,  capacity: 40,  cargo: [0, 1], platforms: [1, 8], lengths: [5, 10, 15, 20, 25, 30], costPerTile: 3000 },
  harbour:       { key: 'harbour',       name: 'Harbour',       mode: MODE.WATER, yearFrom: 1850, cost: 90000,  maint: 2500, radius: 9,  capacity: 400, cargo: [0, 1], docks: [1, 3], costPerDock: 30000 },
  airport:       { key: 'airport',       name: 'Airport',       mode: MODE.AIR,   yearFrom: 1920, cost: 400000, maint: 9000, radius: 12, capacity: 300, cargo: [0, 2] },
});
export const STATION_KEYS = Object.freeze(Object.keys(STATION_TYPES));
/** Airport sizes (station.size). w x h footprint in tiles at rot 0 (runway along +x). */
export const AIRPORT_SIZES = Object.freeze([
  { size: 0, key: 'airfield',      name: 'Airfield',      yearFrom: 1920, w: 24, h: 6,  runway: 22, gates: 2, cost: 400000,  maint: 9000,  radius: 12, capacity: 300 },
  { size: 1, key: 'airport_small', name: 'Small airport', yearFrom: 1950, w: 36, h: 8,  runway: 34, gates: 4, cost: 1600000, maint: 26000, radius: 14, capacity: 700 },
  { size: 2, key: 'airport_large', name: 'Large airport', yearFrom: 1975, w: 52, h: 12, runway: 50, gates: 8, cost: 5200000, maint: 70000, radius: 16, capacity: 1600 },
]);
export const AIRPORT_CARGO_TERMINAL_COST = 0.25; // fraction of airport cost added for cargo: BOTH

export const DEPOT_TYPES = Object.freeze([
  { mode: MODE.ROAD,  key: 'road_depot', name: 'Road depot', yearFrom: 1850, cost: 15000, maint: 600,  w: 1, h: 1 },
  { mode: MODE.TRAM,  key: 'tram_depot', name: 'Tram depot', yearFrom: 1860, cost: 18000, maint: 700,  w: 1, h: 1 },
  { mode: MODE.RAIL,  key: 'rail_depot', name: 'Engine shed', yearFrom: 1850, cost: 30000, maint: 1200, w: 2, h: 1 },
  { mode: MODE.WATER, key: 'shipyard',   name: 'Shipyard',   yearFrom: 1850, cost: 40000, maint: 1500, w: 2, h: 2 },
  { mode: MODE.AIR,   key: 'hangar',     name: 'Hangar',     yearFrom: 1920, cost: 80000, maint: 3000, w: 2, h: 2 },
]);
export const REFUND_FACTOR = 0.5;       // fraction of the (current) build price returned by bulldozing player assets

// ----------------------------------------------------------------------------- vehicles
export const VKIND = Object.freeze({ BUS: 'bus', TRUCK: 'truck', TRAM: 'tram', LOCO: 'loco', WAGON: 'wagon', MU: 'mu', SHIP: 'ship', PLANE: 'plane' });
export const TRACTION = Object.freeze({ HORSE: 'horse', STEAM: 'steam', DIESEL: 'diesel', ELECTRIC: 'electric', SAIL: 'sail', JET: 'jet', NONE: 'none' });
/**
 * Body styles the entity renderer must be able to draw (model.body). The renderer varies proportions
 * and detail by model.era (0: 1850-1899, 1: 1900-1939, 2: 1940-1969, 3: 1970-1999, 4: 2000+).
 */
export const BODY = Object.freeze([
  'horse_coach', 'horse_cart', 'bus', 'coachbus',
  'truck_box', 'truck_bulk', 'truck_tank', 'truck_flat', 'truck_reefer',
  'tram', 'tram_articulated',
  'loco_steam', 'loco_steam_tender', 'loco_diesel', 'loco_electric',
  'mu_diesel', 'mu_electric', 'hst_head', 'hst_car',
  'coach', 'wagon_box', 'wagon_open', 'wagon_hopper', 'wagon_tank', 'wagon_flat', 'wagon_stake', 'wagon_reefer',
  'boat_river', 'steamer', 'cargo_ship', 'tanker_ship', 'ferry', 'hydrofoil',
  'plane_biplane', 'plane_prop', 'plane_prop_large', 'plane_jet', 'plane_jet_large', 'plane_cargo',
]);
export function eraOf(year) { return year < 1900 ? 0 : year < 1940 ? 1 : year < 1970 ? 2 : year < 2000 ? 3 : 4; }
export const MAX_TRAIN_UNITS = 24;
export const MAX_VEHICLES = 1000;
export const COUPLING_GAP = 0.6;        // metres between consist units

// ----------------------------------------------------------------------------- company & economy
/** Ledger categories. INCOME_x, RUN_x, MAINT_x are contiguous per MODE: LEDGER.INCOME_ROAD + mode. */
export const LEDGER = Object.freeze({
  INCOME_ROAD: 0, INCOME_TRAM: 1, INCOME_RAIL: 2, INCOME_WATER: 3, INCOME_AIR: 4,
  RUN_ROAD: 5, RUN_TRAM: 6, RUN_RAIL: 7, RUN_WATER: 8, RUN_AIR: 9,
  MAINT_ROAD: 10, MAINT_TRAM: 11, MAINT_RAIL: 12, MAINT_WATER: 13, MAINT_AIR: 14,
  CONSTRUCTION: 15, VEHICLES: 16, INTEREST: 17, OTHER: 18,
});
export const LEDGER_COUNT = 19;
export const LEDGER_NAMES = Object.freeze([
  'Road income', 'Tram income', 'Rail income', 'Water income', 'Air income',
  'Road vehicle running', 'Tram running', 'Train running', 'Ship running', 'Aircraft running',
  'Road upkeep', 'Tram upkeep', 'Rail upkeep', 'Harbour upkeep', 'Airport upkeep',
  'Construction', 'Vehicle purchases', 'Loan interest', 'Other',
]);

export const DIFFICULTY = Object.freeze({
  easy:   { key: 'easy',   name: 'Easy',   startMoney: 3000000, maxLoan: 8000000, loanStep: 250000, interest: 0.04, income: 1.2, cost: 0.85, running: 0.85, townGrowth: 1.2, breakdowns: 0.5 },
  medium: { key: 'medium', name: 'Medium', startMoney: 2000000, maxLoan: 5000000, loanStep: 250000, interest: 0.06, income: 1.0, cost: 1.0,  running: 1.0,  townGrowth: 1.0, breakdowns: 1.0 },
  hard:   { key: 'hard',   name: 'Hard',   startMoney: 1200000, maxLoan: 3000000, loanStep: 250000, interest: 0.09, income: 0.85, cost: 1.2, running: 1.15, townGrowth: 0.85, breakdowns: 1.5 },
});
export const DIFFICULTY_KEYS = Object.freeze(['easy', 'medium', 'hard']);
export const INFLATION_PER_YEAR = 0.012; // price index growth per year, applied to costs and income alike
// Delivery payment (SPEC 7.5): pay = n * CARGO.value * distKm * speedFactor * PAY_SCALE (then sim.money.income).
export const PAY_SCALE = 7;             // global income tuning knob (economy owner balances with it)
export const PAY_SPEED_MIN = 0.5;       // speedFactor = clamp(0.5 + 0.5 * vEff / refSpeed, MIN, MAX)
export const PAY_SPEED_MAX = 1.5;
export const PAY_MIN_DIST_KM = 0.15;    // deliveries shorter than this are paid as this distance
export const BANKRUPT_MONTHS = 6;       // consecutive month ends with money < 0 and no loan headroom => bankrupt

export const NEWS = Object.freeze({
  INFO: 'info', WARNING: 'warning', VEHICLE_NEW: 'vehicle_new', VEHICLE_OLD: 'vehicle_old', INDUSTRY: 'industry',
  TOWN: 'town', LINE: 'line', FINANCE: 'finance', ACHIEVEMENT: 'achievement', MISSION: 'mission',
});
export const MAX_NEWS = 120;

/** Data-layer ids shared by ui (picker), render-core (terrain overlay) and render-entities (3D overlays). */
export const LAYERS = Object.freeze(['none', 'height', 'slope', 'landuse', 'catchment', 'emissions', 'flows', 'lines']);
export const QUALITY_TIERS = Object.freeze(['low', 'medium', 'high']);

/** Command failure codes (result.error). */
export const ERR = Object.freeze({
  UNKNOWN_COMMAND: 'unknown_command', BAD_ARGS: 'bad_args', EXCEPTION: 'exception',
  NO_MONEY: 'no_money', OUT_OF_BOUNDS: 'out_of_bounds', OCCUPIED: 'occupied', WATER: 'water',
  NEED_WATER: 'need_water', TOO_STEEP: 'too_steep', TOO_HIGH: 'too_high', TOO_LONG: 'too_long',
  NOT_AVAILABLE: 'not_available', NOT_FOUND: 'not_found', IN_USE: 'in_use', NO_PATH: 'no_path',
  NOT_CONNECTED: 'not_connected', NEED_ROAD: 'need_road', NEED_RAIL: 'need_rail', NEED_AIRPORT: 'need_airport',
  NEED_ELECTRIC: 'need_electric', WRONG_MODE: 'wrong_mode', LIMIT: 'limit', NOT_OWNER: 'not_owner',
  INVALID: 'invalid', NOTHING: 'nothing',
});
export const ERR_TEXT = Object.freeze({
  unknown_command: 'Unknown command', bad_args: 'Invalid parameters', exception: 'Internal error',
  no_money: 'Not enough money', out_of_bounds: 'Outside the map', occupied: 'Something is in the way',
  water: 'Cannot build on water', need_water: 'Must touch navigable water', too_steep: 'Terrain too steep',
  too_high: 'Too high for this bridge type', too_long: 'Too long', not_available: 'Not available yet',
  not_found: 'Not found', in_use: 'In use', no_path: 'No route between these stops',
  not_connected: 'Not connected', need_road: 'Needs an adjacent road', need_rail: 'Needs track',
  need_airport: 'Needs an airport nearby', need_electric: 'Needs electrified track',
  wrong_mode: 'Wrong vehicle type for this', limit: 'Limit reached', not_owner: 'Not owned by your company',
  invalid: 'Not possible here', nothing: 'Nothing to do',
});
