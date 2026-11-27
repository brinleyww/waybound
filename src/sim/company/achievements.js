// Achievements: the list shown in the UI and one condition per entry, evaluated from the state.
// Conditions are cheap (most are O(1) thanks to the fleet summary of the asset scan) and never allocate.

import { CARGO, CARGO_COUNT, CARGO_ID, MODE, MODE_COUNT, MAX_INDUSTRY_LEVEL } from '../core/index.js';
import { TRAIT } from './finance.js';
import { largestLinkedGroup } from './missions.js';

function freight(state) {
  const d = state.econ.delivered;
  let n = 0;
  for (let c = 1; c < CARGO_COUNT; c++) n += d[c];
  return n;
}
function cargoKinds(state) {
  const d = state.econ.delivered;
  let n = 0;
  for (let c = 0; c < CARGO_COUNT; c++) if (d[c] > 0) n++;
  return n;
}
function townGoodDelivered(state) {
  const d = state.econ.delivered;
  for (let c = 1; c < CARGO_COUNT; c++) if (d[c] > 0 && CARGO[c].townZone >= 0) return true;
  return false;
}
function runningLine(state) {
  const lines = state.lines;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i];
    if (l && l.valid && l.vehicles.length > 0) return true;
  }
  return false;
}
function biggestTown(state) {
  const towns = state.towns;
  let best = 0;
  for (let i = 1; i < towns.length; i++) if (towns[i] && towns[i].pop > best) best = towns[i].pop;
  return best;
}
function townCount(state) {
  const towns = state.towns;
  let n = 0;
  for (let i = 1; i < towns.length; i++) if (towns[i]) n++;
  return n;
}
function industryAtTop(state) {
  const list = state.industries;
  for (let i = 1; i < list.length; i++) if (list[i] && list[i].level >= MAX_INDUSTRY_LEVEL) return true;
  return false;
}
function allModes(state) {
  const m = state.company.assets.modes;
  for (let i = 0; i < MODE_COUNT; i++) if (!(m[i] > 0)) return false;
  return true;
}

const PAX = CARGO_ID.PAX;

/**
 * id -> title, text, condition(state), earned?. Money thresholds are in start-year crowns and scale
 * with the price index so they mean the same in 1850 and 2030. Entries marked EARNED are about money
 * the company made, so a sandbox game (unlimited money, cheat.money) never unlocks them.
 */
const EARNED = true;
const TABLE = [
  ['first_line', 'Open for business', 'Run your first line.', (s) => runningLine(s)],
  ['first_delivery', 'Signed for', 'Deliver your first passenger or load.', (s) => cargoKinds(s) > 0],
  ['pax_1k', 'Regular service', 'Carry 1,000 passengers.', (s) => s.econ.delivered[PAX] >= 1000],
  ['pax_25k', 'People mover', 'Carry 25,000 passengers.', (s) => s.econ.delivered[PAX] >= 25000],
  ['pax_250k', 'Mass transit', 'Carry 250,000 passengers.', (s) => s.econ.delivered[PAX] >= 250000],
  ['freight_1k', 'Heavy lifting', 'Deliver 1,000 units of freight.', (s) => freight(s) >= 1000],
  ['freight_50k', 'Backbone of industry', 'Deliver 50,000 units of freight.', (s) => freight(s) >= 50000],
  ['town_goods', 'Stocked shelves', 'Deliver a finished good to a town.', (s) => townGoodDelivered(s)],
  ['variety', 'General carrier', 'Deliver 8 different kinds of cargo.', (s) => cargoKinds(s) >= 8],
  ['first_tram', 'Ring the bell', 'Put a tram into service.', (s) => s.company.assets.modes[MODE.TRAM] > 0],
  ['first_train', 'Full head of steam', 'Put a train into service.', (s) => s.company.assets.modes[MODE.RAIL] > 0],
  ['first_ship', 'Sea legs', 'Put a ship into service.', (s) => s.company.assets.modes[MODE.WATER] > 0],
  ['first_plane', 'Wheels up', 'Put an aircraft into service.', (s) => s.company.assets.modes[MODE.AIR] > 0],
  ['all_modes', 'Five ways to travel', 'Run road vehicles, trams, trains, ships and aircraft at the same time.', (s) => allModes(s)],
  ['fleet_25', 'Growing fleet', 'Have 25 vehicles in service.', (s) => s.company.assets.fleet >= 25],
  ['fleet_100', 'Fleet commander', 'Have 100 vehicles in service.', (s) => s.company.assets.fleet >= 100],
  ['electric', 'Under the wire', 'Run an electric train or tram.', (s) => (s.company.assets.traits & TRAIT.ELECTRIC) !== 0],
  ['high_speed', 'Blink and miss it', 'Run a high-speed train.', (s) => (s.company.assets.traits & TRAIT.HIGH_SPEED) !== 0],
  ['rail_500', 'Iron road', 'Own 500 tiles of railway track.', (s) => s.net.counts.railTiles >= 500],
  ['bridges_10', 'Spanning the gap', 'Build 10 bridges.', (s) => s.net.counts.bridges >= 10],
  ['tunnels_5', 'Light at the end', 'Build 5 tunnels.', (s) => s.net.counts.tunnels >= 5],
  ['metropolis', 'Metropolis', 'Grow a town to 10,000 residents.', (s) => biggestTown(s) >= 10000],
  ['linked_all', 'Nobody left behind', 'Join every town on the map into one passenger network.', (s) => { const n = townCount(s); return n >= 2 && largestLinkedGroup(s) >= n; }],
  ['industry_max', 'Boom times', 'Help an industry reach its highest level.', (s) => industryAtTop(s)],
  ['profit_year', 'In the black', 'Close a year with an operating profit.', (s) => s.company.stats.profitStreak >= 1, EARNED],
  ['profit_5', 'Steady hands', 'Close five profitable years in a row.', (s) => s.company.stats.profitStreak >= 5, EARNED],
  ['bank_10m', 'Deep pockets', 'Hold 10 million crowns (at start-year prices) in the bank.', (s) => s.company.money >= 10e6 * s.company.inflation, EARNED],
  ['value_100m', 'Tycoon', 'Reach a company value of 100 million crowns (at start-year prices).', (s) => s.company.value >= 100e6 * s.company.inflation, EARNED],
  ['debt_free', 'Debt free', 'Repay a loan in full.', (s) => s.company.stats.loanCleared && s.company.loan === 0, EARNED],
  ['century', 'A century of service', 'Keep the company running for 100 years.', (s) => s.calendar.year - s.company.founded >= 100 && !s.company.bankrupt],
  ['gold_medal', 'Gold standard', 'Win a campaign mission with a gold medal.', (s) => !!s.campaign && s.campaign.status === 'won' && s.campaign.medal === 'gold'],
];

/** @type {ReadonlyArray<import('./index.js').Achievement>} */
export const ACHIEVEMENTS = Object.freeze(TABLE.map((r) => Object.freeze({ id: r[0], title: r[1], text: r[2] })));

/** Conditions aligned with ACHIEVEMENTS by index: fn(state) -> boolean. */
export const ACHIEVEMENT_CHECKS = Object.freeze(TABLE.map((r) => (r[4] ? (s) => !s.options.sandbox && r[3](s) : r[3])));

const index = new Map(ACHIEVEMENTS.map((a, i) => [a.id, i]));
export function achievementIndex(id) { const i = index.get(id); return i === undefined ? -1 : i; }
