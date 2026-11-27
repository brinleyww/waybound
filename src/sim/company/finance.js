// Company bookkeeping that needs no sim handle: state defaults, ledger arithmetic and the amortised
// asset scan behind the company value. Everything works on the plain state.

import {
  LEDGER, LEDGER_COUNT, MODE_COUNT, NET, LVL, OWNER, TRAM, STATION_CARGO,
  ROAD_TYPES, RAIL_TYPES, BRIDGE_TYPES, TUNNEL, STATION_TYPES, AIRPORT_SIZES, DEPOT_TYPES,
  BUS_LANE_COST, TRAM_TRACK_COST, TRAM_WIRE_COST, CATENARY_COST, SIGNAL_COST, AIRPORT_CARGO_TERMINAL_COST,
} from '../core/index.js';

export const MAX_MONTH_HISTORY = 36;

/** Bits of company.assets.traits. */
export const TRAIT = Object.freeze({ ELECTRIC: 1, HIGH_SPEED: 2 });

function padLedger(arr) {
  if (!Array.isArray(arr)) return new Array(LEDGER_COUNT).fill(0);
  while (arr.length < LEDGER_COUNT) arr.push(0);
  for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) arr[i] = 0;
  return arr;
}

/**
 * Add the fields this module keeps beyond the ones core's createState() makes, and repair what an
 * older build may have left out. Only ever ADDS: a complete state passes through unchanged, so a
 * saved game and the game it was saved from stay identical.
 */
export function ensureCompanyState(state) {
  const c = state.company;
  if (!c.assets) {
    c.assets = {
      infra: 0,           // base-price build value of player infrastructure (last finished scan)
      vehicles: 0,        // resale value of the fleet (last finished scan)
      fleet: 0,           // vehicles assigned to a line
      modes: new Array(MODE_COUNT).fill(0), // ... per MODE
      traits: 0,          // TRAIT bits seen in service
      accInfra: 0, accVehicles: 0, accFleet: 0, accModes: new Array(MODE_COUNT).fill(0), accTraits: 0,
      phase: 0,           // 0 edges, 1 stations, 2 depots, 3 vehicles
      cursor: 1,
    };
  }
  if (!c.stats) {
    c.stats = {
      modelYear: state.calendar.year, // vehicle availability has been announced up to this year
      profitStreak: 0,                // consecutive years with an operating profit
      bestProfit: 0,                  // best yearly operating profit so far
      loanCleared: false,             // a loan was once repaid in full
      overdrawn: false,               // the overdraft warning for the current dip was posted
      creditWarned: false,            // the "credit limit reached" notice was posted
    };
  }
  const L = c.ledger;
  L.month = padLedger(L.month); L.year = padLedger(L.year);
  L.lastMonth = padLedger(L.lastMonth); L.lastYear = padLedger(L.lastYear);
  if (!Array.isArray(L.monthHistory)) L.monthHistory = [];
  if (!Array.isArray(L.yearHistory)) L.yearHistory = [];
  for (let i = 0; i < L.monthHistory.length; i++) L.monthHistory[i].totals = padLedger(L.monthHistory[i].totals);
  for (let i = 0; i < L.yearHistory.length; i++) L.yearHistory[i].totals = padLedger(L.yearHistory[i].totals);

  if (!Array.isArray(state.news)) state.news = [];
  if (!state.achievements || typeof state.achievements !== 'object') state.achievements = {};
  if (state.campaign === undefined) state.campaign = null;
  if (state.campaign && state.campaign.scriptAt === undefined) state.campaign.scriptAt = 0;
  if (!state.tutorial || typeof state.tutorial !== 'object') state.tutorial = { active: false, step: 0, done: false };
  return state;
}

// ---------------------------------------------------------------------------- ledger arithmetic

/** Sum of every category: the cash flow of the period (loan principal excluded by construction). */
export function ledgerTotal(totals) {
  let s = 0;
  for (let i = 0; i < totals.length; i++) s += totals[i];
  return s;
}

/** Transport income of all modes. */
export function ledgerIncome(totals) {
  let s = 0;
  for (let m = 0; m < MODE_COUNT; m++) s += totals[LEDGER.INCOME_ROAD + m];
  return s;
}

/**
 * Operating result: transport income minus vehicle running costs and infrastructure upkeep, the same
 * sum the finance window shows. Construction and vehicle purchases are investments, interest is the
 * price of borrowing and "other" holds one-off grants: none of them say how well the lines run.
 */
export function operatingProfit(totals) {
  let s = 0;
  for (let m = 0; m < MODE_COUNT; m++) {
    s += totals[LEDGER.INCOME_ROAD + m] + totals[LEDGER.RUN_ROAD + m] + totals[LEDGER.MAINT_ROAD + m];
  }
  return s;
}

/**
 * Grouped view of one ledger column for the finance window (allocates: UI rate only).
 * Expenses are negative numbers, as in the ledger.
 */
export function ledgerSummary(totals) {
  let income = 0, running = 0, maintenance = 0;
  for (let m = 0; m < MODE_COUNT; m++) {
    income += totals[LEDGER.INCOME_ROAD + m];
    running += totals[LEDGER.RUN_ROAD + m];
    maintenance += totals[LEDGER.MAINT_ROAD + m];
  }
  const construction = totals[LEDGER.CONSTRUCTION], vehicles = totals[LEDGER.VEHICLES];
  const interest = totals[LEDGER.INTEREST], other = totals[LEDGER.OTHER];
  const operating = income + running + maintenance;
  return { income, running, maintenance, construction, vehicles, interest, other, operating, total: operating + interest + other + construction + vehicles };
}

// ---------------------------------------------------------------------------- asset values (base prices)

/** What one unit edge cost to build, in base prices. */
export function edgeBaseValue(e) {
  let v;
  if (e.net === NET.RAIL) {
    v = (RAIL_TYPES[e.type] || RAIL_TYPES[0]).cost;
    if (e.elec) v += CATENARY_COST;
    if (e.sigAB) v += SIGNAL_COST;
    if (e.sigBA) v += SIGNAL_COST;
    if (e.lvl === LVL.TUNNEL) v += TUNNEL.costRail;
  } else {
    v = (ROAD_TYPES[e.type] || ROAD_TYPES[0]).cost;
    if (e.busLane) v += BUS_LANE_COST;
    if (e.tram >= TRAM.TRACK) v += TRAM_TRACK_COST;
    if (e.tram >= TRAM.ELECTRIC) v += TRAM_WIRE_COST;
    if (e.lvl === LVL.TUNNEL) v += TUNNEL.costRoad;
  }
  if (e.bridge >= 0 && BRIDGE_TYPES[e.bridge]) v += BRIDGE_TYPES[e.bridge].cost;
  return v;
}

/** What a station cost to build, in base prices (from the STATION_TYPES / AIRPORT_SIZES tables). */
export function stationBaseValue(s) {
  const t = STATION_TYPES[s.kind];
  if (!t) return 0;
  const size = s.size > 0 ? s.size : 1;
  if (s.kind === 'truck_station') return t.cost + t.costPerBay * size;
  if (s.kind === 'train_station') return t.cost + t.costPerTile * size * (s.lenTiles > 0 ? s.lenTiles : 0);
  if (s.kind === 'harbour') return t.cost + t.costPerDock * size;
  if (s.kind === 'airport') {
    const a = AIRPORT_SIZES[s.size] || AIRPORT_SIZES[0];
    return a.cost * (s.cargo === STATION_CARGO.BOTH ? 1 + AIRPORT_CARGO_TERMINAL_COST : 1);
  }
  return t.cost;
}

export function depotBaseValue(d) {
  const t = DEPOT_TYPES[d.mode];
  return t ? t.cost : 0;
}

/** Table slots one scan call may visit so that a whole pass finishes within about 32 calls. */
export function scanBudget(state) {
  const n = state.net.edges.length + state.net.stations.length + state.net.depots.length + state.vehicles.length;
  return n < 8192 ? 256 : (n >> 5) + 1;
}

/**
 * Advance the rolling scan over edges, stations, depots and vehicles by at most `budget` table
 * slots. The cursor and the partial sums live in state.company.assets, so a loaded game resumes the
 * pass exactly where the saved one stood. Allocation-free.
 * @param {(key:string) => object|null} [modelByKey] vehicle catalogue lookup (for electric / high-speed traits)
 * @returns {boolean} true when a pass finished and the totals were refreshed
 */
export function scanAssets(state, budget, modelByKey) {
  const a = state.company.assets, net = state.net;
  let left = budget;
  while (left > 0) {
    const phase = a.phase;
    const table = phase === 0 ? net.edges : phase === 1 ? net.stations : phase === 2 ? net.depots : state.vehicles;
    const start = a.cursor;
    const end = Math.min(table.length, start + left);
    if (phase === 0) {
      for (let i = start; i < end; i++) {
        const e = table[i];
        if (e && e.owner === OWNER.PLAYER) a.accInfra += edgeBaseValue(e);
      }
    } else if (phase === 1) {
      for (let i = start; i < end; i++) {
        const s = table[i];
        if (s && s.owner !== OWNER.TOWN) a.accInfra += stationBaseValue(s);
      }
    } else if (phase === 2) {
      for (let i = start; i < end; i++) {
        const d = table[i];
        if (d) a.accInfra += depotBaseValue(d);
      }
    } else {
      for (let i = start; i < end; i++) {
        const v = table[i];
        if (!v) continue;
        if (v.value > 0) a.accVehicles += v.value;
        if (!(v.line > 0)) continue;
        a.accFleet++;
        if (v.mode >= 0 && v.mode < MODE_COUNT) a.accModes[v.mode]++;
        const units = v.units;
        if (modelByKey && units) {
          for (let u = 0; u < units.length; u++) {
            const m = modelByKey(units[u]);
            if (!m) continue;
            if (m.electric) a.accTraits |= TRAIT.ELECTRIC;
            if (m.hs) a.accTraits |= TRAIT.HIGH_SPEED;
          }
        }
      }
    }
    if (end > start) left -= end - start;
    if (end < table.length) { a.cursor = end; break; }
    a.cursor = 1;
    a.phase = phase + 1;
    if (a.phase > 3) {
      a.infra = a.accInfra; a.vehicles = a.accVehicles; a.fleet = a.accFleet; a.traits = a.accTraits;
      for (let m = 0; m < MODE_COUNT; m++) { a.modes[m] = a.accModes[m]; a.accModes[m] = 0; }
      a.accInfra = 0; a.accVehicles = 0; a.accFleet = 0; a.accTraits = 0;
      a.phase = 0;
      return true;
    }
  }
  return false;
}

/** Run the scan to the end of a pass at once (new game, tests, an explicit "value now" request). */
export function scanAssetsNow(state, modelByKey) {
  const a = state.company.assets;
  a.phase = 0; a.cursor = 1; a.accInfra = 0; a.accVehicles = 0; a.accFleet = 0; a.accTraits = 0;
  for (let m = 0; m < MODE_COUNT; m++) a.accModes[m] = 0;
  while (!scanAssets(state, 1 << 20, modelByKey)) { /* until the pass completes */ }
}
