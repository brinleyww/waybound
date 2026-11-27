// Campaign: the mission list, objective evaluation from the state, medals and the cross-game
// profile helpers. Pure data and pure functions (the install() in index.js drives them).

import { CARGO_ID, CLIMATE, MODE } from '../core/index.js';
import { operatingProfit } from './finance.js';

const C = CARGO_ID;

function freeze(m) {
  Object.freeze(m.options);
  for (const o of m.objectives) Object.freeze(o);
  Object.freeze(m.objectives);
  Object.freeze(m.medals);
  if (m.start) Object.freeze(m.start);
  for (const s of m.script) Object.freeze(s);
  Object.freeze(m.script);
  return Object.freeze(m);
}

/**
 * Campaign missions in play order. See the Mission typedef in index.js.
 * Objectives never name towns: the map comes from the seed, so they count and measure instead.
 * Targets are sized against the economy's own limits: towns start with at most about 2,500 residents
 * and a well served town grows roughly 6-9% a year, so the population goals ask for a town that was
 * looked after for most of the medal window, not for a size no town can reach in time.
 * @type {ReadonlyArray<import('./index.js').Mission>}
 */
export const MISSIONS = Object.freeze([
  {
    id: 'm1_first_coaches', order: 1, title: 'First Coaches', year: 1850,
    brief: 'Hollowmere Vale, 1850. A handful of market towns sit a short ride apart with nothing between them but cart ruts and bad weather.\n\n'
      + 'The district council has lent you a little capital and a great deal of goodwill. Lay a road between two neighbouring towns, set a coach stop in each, build a stable yard and put a few coaches on the run.\n\n'
      + 'Keep an eye on the purse: horses eat whether or not anyone rides.',
    options: { seed: 18500, size: 192, climate: CLIMATE.TEMPERATE, startYear: 1850, difficulty: 'easy', townCount: 6, hilliness: 0.3, water: 0.35, industryDensity: 0.5 },
    start: null,
    objectives: [
      { id: 'pax', text: 'Carry 300 passengers', type: 'deliver', cargo: C.PAX, amount: 300 },
      { id: 'link', text: 'Join 2 towns with a passenger service', type: 'connect', amount: 2 },
    ],
    medals: { gold: 1852, silver: 1854, bronze: 1857 },
    deadline: 1865,
    script: [
      { year: 1850, month: 2, news: 'Tip: coaches earn more the further and the faster they carry people. Two towns about a hundred tiles apart make a fine first run.' },
      { year: 1851, month: 0, news: 'The district council is pleased to see wheels turning and adds a small founding grant.', grant: 40000 },
    ],
    requires: null,
  },
  {
    id: 'm2_timber_run', order: 2, title: 'The Timber Run', year: 1866,
    brief: 'The hills above Brackenmoor are thick with timber and the towns below are building as fast as boards can be had.\n\n'
      + 'Haul logs from the lumber camps to a sawmill, then carry the planks on to the workshops that want them. Freight pays by weight and distance, and a loaded cart on the way out is worth nothing if it rolls home empty: look for a mill close to the camp.\n\n'
      + 'The sawyers will only sign a long contract with a carrier that turns a profit.',
    options: { seed: 18661, size: 192, climate: CLIMATE.TEMPERATE, startYear: 1866, difficulty: 'easy', townCount: 7, hilliness: 0.55, water: 0.3, industryDensity: 0.65 },
    start: null,
    objectives: [
      { id: 'logs', text: 'Deliver 500 t of logs to a sawmill', type: 'deliver', cargo: C.LOGS, amount: 500 },
      { id: 'planks', text: 'Deliver 300 t of planks', type: 'deliver', cargo: C.PLANKS, amount: 300 },
      { id: 'profit', text: 'Close a year with an operating profit of 20,000 cr', type: 'profit', amount: 20000 },
    ],
    medals: { gold: 1870, silver: 1873, bronze: 1877 },
    deadline: 1886,
    script: [
      { year: 1866, month: 1, news: 'Tip: an industry only hands freight to a station whose catchment covers it. Open the catchment layer before you place a truck station.' },
      { year: 1868, month: 5, news: 'Builders in the valley towns are paying well for planks this summer.' },
    ],
    requires: 'm1_first_coaches',
  },
  {
    id: 'm3_coal_and_steel', order: 3, title: 'Coal and Steel', year: 1884,
    brief: 'The Ashmere coalfield has pits, the Redcombe hills have ore, and the new steel mill between them has cold furnaces.\n\n'
      + 'This is work for railways. Lay track from the mines to the mill, compose trains of hopper wagons behind the strongest engine you can afford, and keep the mill fed with both ore and coal: it rolls steel only when it has the two together.\n\n'
      + 'Then find the steel a buyer. Gradients matter now: a heavy train on a steep bank crawls.',
    options: { seed: 18842, size: 192, climate: CLIMATE.TEMPERATE, startYear: 1884, difficulty: 'medium', townCount: 8, hilliness: 0.7, water: 0.3, industryDensity: 0.7 },
    start: null,
    objectives: [
      { id: 'coal', text: 'Deliver 800 t of coal', type: 'deliver', cargo: C.COAL, amount: 800 },
      { id: 'ore', text: 'Deliver 800 t of iron ore', type: 'deliver', cargo: C.IRON_ORE, amount: 800 },
      { id: 'steel', text: 'Deliver 400 t of steel', type: 'deliver', cargo: C.STEEL, amount: 400 },
      { id: 'rail', text: 'Run 2 railway lines', type: 'lines', mode: MODE.RAIL, amount: 2 },
    ],
    medals: { gold: 1889, silver: 1893, bronze: 1898 },
    deadline: 1906,
    script: [
      { year: 1884, month: 1, news: 'Tip: with no signals a train reserves its whole path to the next station. Add block signals along a busy line and a second train can follow the first.' },
      { year: 1886, month: 0, news: 'The mill owners advance part of the first steel contract to help with track laying.', grant: 150000 },
    ],
    requires: 'm2_timber_run',
  },
  {
    id: 'm4_desert_glass', order: 4, title: 'Glass from the Dunes', year: 1908,
    brief: 'Out on the Sarrow flats the sand is so clean the glassmakers call it white gold, and the oasis towns are tired of paper windows.\n\n'
      + 'Carry sand from the pits to the glassworks and glass on to the shops of a town that asks for it. Water is scarce and so are towns: distances are long, so choose between a patient road haul and the cost of a railway across open desert.\n\n'
      + 'A town that is well supplied and well served grows. Make one of them a proper city.',
    options: { seed: 19083, size: 192, climate: CLIMATE.ARID, startYear: 1908, difficulty: 'medium', townCount: 8, hilliness: 0.4, water: 0.2, industryDensity: 0.6 },
    start: null,
    objectives: [
      { id: 'sand', text: 'Deliver 600 t of sand to a glassworks', type: 'deliver', cargo: C.SAND, amount: 600 },
      { id: 'glass', text: 'Deliver 400 t of glass to towns', type: 'deliver', cargo: C.GLASS, amount: 400 },
      { id: 'city', text: 'Grow a town to 3,000 residents', type: 'population', amount: 3000 },
    ],
    medals: { gold: 1914, silver: 1918, bronze: 1923 },
    deadline: 1932,
    script: [
      { year: 1908, month: 1, news: 'Tip: open a town to see which goods it asks for. Only a station that covers enough of its shops can deliver them.' },
      { year: 1911, month: 3, news: 'Motor lorries are replacing horse teams on the desert tracks. Check the depot for new models each year.' },
    ],
    requires: 'm3_coal_and_steel',
  },
  {
    id: 'm5_black_gold', order: 5, title: 'Black Gold', year: 1932,
    brief: 'Oil has been struck in the Dunmarrow basin and every lorry, tractor and furnace in the country wants what comes out of the ground.\n\n'
      + 'You take over a carrier that borrowed heavily to buy the concession. Pipe is not an option: move crude to the refineries in tank wagons or tankers and deliver the fuel to the industrial quarters of the towns.\n\n'
      + 'The bank wants to see a company worth owning. Pay down the debt or outgrow it.',
    options: { seed: 19324, size: 192, climate: CLIMATE.TEMPERATE, startYear: 1932, difficulty: 'medium', townCount: 9, hilliness: 0.45, water: 0.45, industryDensity: 0.7 },
    start: { money: 1600000, loan: 1500000 },
    objectives: [
      { id: 'crude', text: 'Deliver 1,000 kl of crude oil', type: 'deliver', cargo: C.CRUDE, amount: 1000 },
      { id: 'fuel', text: 'Deliver 600 kl of fuel to towns', type: 'deliver', cargo: C.FUEL, amount: 600 },
      { id: 'value', text: 'Reach a company value of 3,000,000 cr', type: 'value', amount: 3000000 },
    ],
    medals: { gold: 1938, silver: 1942, bronze: 1947 },
    deadline: 1956,
    script: [
      { year: 1932, month: 1, news: 'The bank reminds you that interest on the concession loan is charged every month.' },
      { year: 1934, month: 6, news: 'A hot summer and a road-building boom: fuel deliveries are in strong demand.' },
    ],
    requires: 'm4_desert_glass',
  },
  {
    id: 'm6_island_harvest', order: 6, title: 'Island Harvest', year: 1954,
    brief: 'The Corallin islands grow more fruit than their own people could eat in a lifetime, and most of it rots on the quay.\n\n'
      + 'Here the sea is the road. Build harbours where the water is deep enough, launch cargo ships and ferries from a shipyard, and bring the fruit to the canneries before it spoils. Perishables pay handsomely for speed and nothing at all when they are late.\n\n'
      + 'The islanders would also like to visit each other without rowing.',
    options: { seed: 19545, size: 192, climate: CLIMATE.TROPICAL, startYear: 1954, difficulty: 'medium', townCount: 8, hilliness: 0.5, water: 0.85, industryDensity: 0.65 },
    start: null,
    objectives: [
      { id: 'fruit', text: 'Deliver 800 t of fruit to a cannery', type: 'deliver', cargo: C.FRUIT, amount: 800 },
      { id: 'food', text: 'Deliver 500 crates of food to towns', type: 'deliver', cargo: C.FOOD, amount: 500 },
      { id: 'link', text: 'Join 4 towns with passenger services', type: 'connect', amount: 4 },
    ],
    medals: { gold: 1959, silver: 1963, bronze: 1968 },
    deadline: 1976,
    script: [
      { year: 1954, month: 1, news: 'Tip: a harbour must touch navigable water and a shipyard needs it too. The height layer shows where the shore drops away.' },
      { year: 1956, month: 0, news: 'The island assembly subsidises the first ferry link between two towns.', grant: 250000 },
    ],
    requires: 'm5_black_gold',
  },
  {
    id: 'm7_jet_age', order: 7, title: 'The Jet Age', year: 1972,
    brief: 'The Vellmark coast has a dozen towns, good roads, tired railways and one question on every traveller\'s lips: how long will it take?\n\n'
      + 'Build a network people can cross in an afternoon. Feed stations with buses and trams, tie the towns together with fast trains, and open at least one air route between the two ends of the map. Passengers change between your lines wherever stations stand close together.\n\n'
      + 'Crowded platforms lose customers. Watch the waiting counts.',
    options: { seed: 19726, size: 256, climate: CLIMATE.TEMPERATE, startYear: 1972, difficulty: 'medium', townCount: 12, hilliness: 0.45, water: 0.5, industryDensity: 0.5 },
    start: null,
    objectives: [
      { id: 'pax', text: 'Carry 30,000 passengers', type: 'deliver', cargo: C.PAX, amount: 30000 },
      { id: 'link', text: 'Join 8 towns into one passenger network', type: 'connect', amount: 8 },
      { id: 'air', text: 'Run an air route', type: 'lines', mode: MODE.AIR, amount: 1 },
    ],
    medals: { gold: 1978, silver: 1982, bronze: 1987 },
    deadline: 1996,
    script: [
      { year: 1972, month: 1, news: 'Tip: an airport needs a long flat site. Level the ground first, and build a hangar within a few tiles of the apron.' },
      { year: 1975, month: 0, news: 'High-speed track and the first high-speed train sets are now on offer.' },
    ],
    requires: 'm6_island_harvest',
  },
  {
    id: 'm8_fast_line', order: 8, title: 'The Fast Line', year: 1996,
    brief: 'Two centuries of transport come down to this. The Ostrel plain is crowded, the roads are full and the air above the cities is the colour of weak tea.\n\n'
      + 'Money is tight, costs are high and every loan is expensive. Build a high-speed spine, electrify what feeds it and move people in numbers the map has never seen. Clean, frequent service lets a city grow; smoke and traffic hold it back.\n\n'
      + 'Finish with a company that earns its keep and a city worth the name.',
    options: { seed: 19967, size: 256, climate: CLIMATE.TEMPERATE, startYear: 1996, difficulty: 'hard', townCount: 14, hilliness: 0.35, water: 0.4, industryDensity: 0.55 },
    start: null,
    objectives: [
      { id: 'pax', text: 'Carry 60,000 passengers', type: 'deliver', cargo: C.PAX, amount: 60000 },
      { id: 'profit', text: 'Close a year with an operating profit of 1,500,000 cr', type: 'profit', amount: 1500000 },
      { id: 'city', text: 'Grow a town to 4,500 residents', type: 'population', amount: 4500 },
    ],
    medals: { gold: 2004, silver: 2010, bronze: 2016 },
    deadline: 2026,
    script: [
      { year: 1996, month: 1, news: 'Tip: the emissions layer shows where engines foul the air. Electric traction keeps towns growing.' },
      { year: 2000, month: 0, news: 'A new century. The transport ministry rewards operators that kept their towns moving.', grant: 400000 },
    ],
    requires: 'm7_jet_age',
  },
].map(freeze));

const byId = new Map(MISSIONS.map((m) => [m.id, m]));
/** @param {string} id @returns {import('./index.js').Mission|null} */
export function missionById(id) { return byId.get(id) || null; }

/** GameOptions to start a mission with: `newGame({ options: missionOptions(id) })`. Null for unknown ids. */
export function missionOptions(id) {
  const m = byId.get(id);
  return m ? Object.assign({}, m.options, { mission: m.id, sandbox: false, tutorial: false }) : null;
}

export const MEDALS = Object.freeze(['', 'bronze', 'silver', 'gold']);
export function medalRank(medal) { const i = MEDALS.indexOf(medal); return i < 0 ? 0 : i; }

/** Medal for finishing in `year` ('' = won after the bronze year). */
export function medalForYear(def, year) {
  if (year <= def.medals.gold) return 'gold';
  if (year <= def.medals.silver) return 'silver';
  if (year <= def.medals.bronze) return 'bronze';
  return '';
}

/** Fresh state.campaign for a mission. */
export function createCampaignState(def) {
  return {
    mission: def.id,
    objectives: def.objectives.map((o) => ({ id: o.id, done: false, value: 0, target: objectiveTarget(o) })),
    status: 'active',
    medal: '',
    doneYear: 0,
    scriptAt: 0,
  };
}

export function objectiveTarget(o) {
  if (o.type === 'connect' && o.towns && o.towns.length) return o.towns.length;
  return o.amount || 0;
}

// Union-find scratch over town ids (<= 255 by contract).
const parent = new Uint8Array(256);
const members = new Uint16Array(256);
const wanted = new Uint8Array(256);

function find(i) {
  while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
  return i;
}

/**
 * Size of the largest group of towns joined (directly or through other towns) by working passenger
 * services, from state.econ.links. A town with no link counts for nothing. Allocation-free.
 * @param {object} state @param {string[]} [names] when given, only these towns are counted
 */
export function largestLinkedGroup(state, names) {
  const towns = state.towns, links = state.econ.links;
  const n = Math.min(towns.length, 256);
  if (!links.length || n < 2) return 0;
  for (let i = 0; i < n; i++) { parent[i] = i; members[i] = 0; }
  const filtered = !!(names && names.length);
  if (filtered) {
    for (let i = 1; i < n; i++) {
      const t = towns[i];
      wanted[i] = t && names.indexOf(t.name) >= 0 ? 1 : 0;
    }
  }
  let any = false;
  for (let i = 0; i < links.length; i++) {
    const a = links[i].a, b = links[i].b;
    if (!(a > 0 && b > 0 && a < n && b < n) || a === b || !towns[a] || !towns[b]) continue;
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
    any = true;
  }
  if (!any) return 0;
  let best = 0;
  for (let i = 1; i < n; i++) {
    if (!towns[i] || (filtered && !wanted[i])) continue;
    const r = find(i);
    // A lone town is its own root with no partner: it only counts once a second town joins its group.
    const c = ++members[r];
    if (c > best) best = c;
  }
  return best >= 2 ? best : 0;
}

function populationValue(state, o) {
  const towns = state.towns;
  if (o.towns && o.towns.length) {
    // Named towns must all reach the target: report the smallest of them.
    let min = -1;
    for (let i = 1; i < towns.length; i++) {
      const t = towns[i];
      if (t && o.towns.indexOf(t.name) >= 0 && (min < 0 || t.pop < min)) min = t.pop;
    }
    return min < 0 ? 0 : min;
  }
  let best = 0, total = 0;
  for (let i = 1; i < towns.length; i++) {
    const t = towns[i];
    if (!t) continue;
    total += t.pop;
    if (t.pop > best) best = t.pop;
  }
  return o.scope === 'total' ? total : best;
}

function linesValue(state, o) {
  const lines = state.lines;
  let n = 0;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i];
    if (l && l.valid && l.vehicles.length > 0 && (o.mode === undefined || l.mode === o.mode)) n++;
  }
  return n;
}

/**
 * Current progress value of an objective, read from the state alone:
 *   deliver     units of `cargo` delivered to final destinations (state.econ.delivered)
 *   connect     towns in the largest passenger-linked group (or of the named `towns`)
 *   population  residents of the largest town (`scope: 'total'` = all towns; named `towns` = the smallest of them)
 *   profit      operating profit of the last completed year
 *   money       cash in hand
 *   value       company value
 *   lines       valid lines with at least one vehicle (of `mode` when given)
 */
export function objectiveValue(o, state) {
  switch (o.type) {
    case 'deliver': return Math.floor(state.econ.delivered[o.cargo] || 0);
    case 'connect': return largestLinkedGroup(state, o.towns);
    case 'population': return populationValue(state, o);
    case 'profit': return Math.round(operatingProfit(state.company.ledger.lastYear));
    case 'money': return Math.round(state.company.money);
    case 'value': return Math.round(state.company.value);
    case 'lines': return linesValue(state, o);
    default: return 0;
  }
}

// ---------------------------------------------------------------------------- cross-game profile

/**
 * The campaign profile kept by the storage adapter (SPEC 10.8 `waybound.profile`):
 *   { medals: { [missionId]: ''|'bronze'|'silver'|'gold' }, achievements: { [id]: year } }
 * A mission id present in `medals` has been won ('' = without a medal).
 */
export function emptyProfile() { return { medals: {}, achievements: {} }; }

/**
 * Fold a game's results into the profile: best medal per won mission, first year per achievement.
 * Returns a new object and never mutates its arguments.
 */
export function mergeProfile(profile, state) {
  const out = emptyProfile();
  if (profile && profile.medals) Object.assign(out.medals, profile.medals);
  if (profile && profile.achievements) Object.assign(out.achievements, profile.achievements);
  const camp = state && state.campaign;
  if (camp && camp.status === 'won' && byId.has(camp.mission)) {
    const old = out.medals[camp.mission];
    if (old === undefined || medalRank(camp.medal) > medalRank(old)) out.medals[camp.mission] = camp.medal;
  }
  const ach = (state && state.achievements) || {};
  for (const id of Object.keys(ach)) {
    if (out.achievements[id] === undefined) out.achievements[id] = ach[id].year;
  }
  return out;
}

/** Can the mission be started with this profile? (`requires` must have been won.) */
export function missionUnlocked(def, profile) {
  if (!def.requires) return true;
  return !!(profile && profile.medals && profile.medals[def.requires] !== undefined);
}
