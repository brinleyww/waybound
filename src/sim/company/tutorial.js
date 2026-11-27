// Tutorial: the ordered steps and what completes each one. A step finishes when its state
// condition holds (checked by the company.watch system), when its event arrives, or when the player
// presses Next ('tutorial.next' always advances, so no step can trap anyone).

import { CARGO_COUNT, OWNER, STATION_CARGO } from '../core/index.js';

function playerStations(state, kind) {
  const list = state.net.stations;
  let n = 0;
  for (let i = 1; i < list.length; i++) {
    const s = list[i];
    if (s && s.owner !== OWNER.TOWN && (kind === undefined || s.kind === kind)) n++;
  }
  return n;
}
function freightStation(state) {
  const list = state.net.stations;
  for (let i = 1; i < list.length; i++) {
    const s = list[i];
    if (s && s.owner !== OWNER.TOWN && (s.cargo === STATION_CARGO.CARGO || s.cargo === STATION_CARGO.BOTH)) return true;
  }
  return false;
}
function anyDepot(state) {
  const list = state.net.depots;
  for (let i = 1; i < list.length; i++) if (list[i]) return true;
  return false;
}
function lineWith(state, stops, vehicles) {
  const list = state.lines;
  for (let i = 1; i < list.length; i++) {
    const l = list[i];
    if (l && l.stops.length >= stops && l.vehicles.length >= vehicles && (vehicles === 0 || l.valid)) return true;
  }
  return false;
}
function anyDelivery(state) {
  const d = state.econ.delivered;
  for (let c = 0; c < CARGO_COUNT; c++) if (d[c] > 0) return true;
  return false;
}

/**
 * @typedef {Object} StepRule
 * @property {(state:object) => boolean} [state]              done when true
 * @property {string} [event]                                 done when this sim event arrives ...
 * @property {(payload:object, state:object) => boolean} [match]   ... and this accepts it (default: any)
 */

const TABLE = [
  {
    id: 'welcome', title: 'Welcome to Waybound', focus: '',
    text: 'You run a transport company. Drag with the right mouse button (or two fingers) to move the map, scroll or pinch to zoom, and hold the middle button to turn and tilt. Press Next when you have had a look around.',
    rule: {},
  },
  {
    id: 'speed', title: 'Time is yours', focus: 'hud.speed',
    text: 'The clock runs at the top of the screen. Pause with Space and switch between normal, double and quadruple speed with 1, 2 and 3. You can build while paused. Change the speed once to continue.',
    rule: { event: 'game:speed' },
  },
  {
    id: 'road', title: 'Lay a road', focus: 'menu.road',
    text: 'Pick two towns that lie close together. Open the road menu, choose a road and drag from the edge of one town to the other. The price is shown before you let go; bridges and cuttings are added where the ground needs them.',
    rule: {
      event: 'command:done',
      match: (p) => p.cmd.type === 'road.build' && p.cmd.owner !== OWNER.TOWN,
      state: (s) => playerStations(s) >= 2,
    },
  },
  {
    id: 'stops', title: 'Two stops', focus: 'menu.road',
    text: 'Passengers only use a stop that is near their door. Open the Road menu, pick Bus stop (under Stops and depot) and place one on a straight piece of street in each town. The highlighted area is the catchment: cover as many houses as you can.',
    rule: { state: (s) => playerStations(s) >= 2 },
  },
  {
    id: 'depot', title: 'A home for vehicles', focus: 'menu.road',
    text: 'Vehicles are bought and serviced at a depot. In the Road menu pick Road depot and build it beside your road, with its gate facing the carriageway.',
    rule: { state: anyDepot },
  },
  {
    id: 'line', title: 'Draw a line', focus: 'window.lines',
    text: 'A line is the list of stops its vehicles visit in order. Open the line manager, create a line and add both of your stops to it.',
    rule: { state: (s) => lineWith(s, 2, 0) },
  },
  {
    id: 'vehicle', title: 'First vehicle', focus: 'window.depot',
    text: 'Click the depot to open its shop, buy a passenger vehicle and assign it to your line. Two or three vehicles on a line keep the wait short, and people give up when the wait is long.',
    rule: { state: (s) => lineWith(s, 2, 1) },
  },
  {
    id: 'income', title: 'First fares', focus: 'hud.money',
    text: 'Fares are paid when passengers arrive: more for distance, more again for speed. Let the game run until your first passengers are delivered and watch the balance at the top.',
    rule: { state: anyDelivery },
  },
  {
    id: 'freight', title: 'Industry needs wheels', focus: 'menu.road',
    text: 'Mines, farms and factories form chains: raw materials go to processors and finished goods to the towns that ask for them. Open the Road menu, pick Truck station and place it beside a road so that its catchment covers an industry (or build a freight station from the Rail menu).',
    rule: { state: freightStation },
  },
  {
    id: 'rail', title: 'Rails carry more', focus: 'menu.rail',
    text: 'One train moves what twenty carts cannot. Build a train station, drag track from the end of its platform to a second station, add an engine shed and compose a train from a locomotive and wagons. This step also completes when you press Next.',
    rule: { state: (s) => playerStations(s, 'train_station') >= 1 },
  },
  {
    id: 'finance', title: 'Mind the books', focus: 'hud.money',
    text: 'At the end of every month upkeep and loan interest are charged and the ledger closes. Click your balance to open the finance window; you can take or repay loans there. Let a month end to see your first report.',
    rule: { event: 'company:month' },
  },
  {
    id: 'onward', title: 'The map is yours', focus: '',
    text: 'New vehicles appear as the years pass and old ones wear out: watch the news feed. Data layers show catchments, cargo flows and emissions. Good service makes towns grow, and growing towns ask for more. Press Next to finish.',
    rule: {},
  },
];

/** @type {ReadonlyArray<import('./index.js').TutorialStep>} */
export const TUTORIAL_STEPS = Object.freeze(TABLE.map((s) => Object.freeze({ id: s.id, title: s.title, text: s.text, focus: s.focus })));

/** @type {ReadonlyArray<StepRule>} completion rules aligned with TUTORIAL_STEPS by index */
export const TUTORIAL_RULES = Object.freeze(TABLE.map((s) => Object.freeze(s.rule)));

/** Sim events any step waits for (install() subscribes to each once). */
export const TUTORIAL_EVENTS = Object.freeze(Array.from(new Set(TABLE.map((s) => s.rule.event).filter(Boolean))));
