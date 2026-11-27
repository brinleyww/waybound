// Company module: money, loans, ledger, value, bankruptcy, inflation, news, achievements, campaign,
// tutorial, save container and autosave policy. Only core, the testkit and the company module are
// imported; everything other modules would do is played by small fakes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createSim, createState, normalizeOptions, stateHash, encodeState, allocId, rngInt, rngFloat,
  LEDGER, LEDGER_COUNT, DIFFICULTY, MAX_NEWS, NEWS, ERR, MODE, NET, LVL, OWNER, TRAM, STATION_CARGO,
  BANKRUPT_MONTHS, INFLATION_PER_YEAR, REFUND_FACTOR, MAP_SIZES, SAVE_VERSION, MIN_YEAR, MAX_START_YEAR,
  CARGO, CARGO_COUNT, CARGO_ID, ROAD_TYPES, RAIL_TYPES, BRIDGE_TYPES, STATION_TYPES, DEPOT_TYPES, AIRPORT_SIZES,
  CATENARY_COST, SIGNAL_COST, TRAM_TRACK_COST, cargoAvailable, industryAvailable, producersOf, consumersOf,
} from '../src/sim/core/index.js';
import { createTestSim, makeFlatWorld } from '../src/sim/core/testkit.js';
import * as company from '../src/sim/company/index.js';

const {
  install, MISSIONS, ACHIEVEMENTS, TUTORIAL_STEPS, formatMoney, formatMoneyShort, formatDate, saveGame, loadGame,
  peekSave, shouldAutosave, createAutosaver, autosaveName, missionById, missionOptions, medalForYear, mergeProfile,
  missionUnlocked, emptyProfile, objectiveValue, largestLinkedGroup, migrateState, validateState, ledgerSummary,
  operatingProfit, ledgerTotal, edgeBaseValue, stationBaseValue, depotBaseValue, exportFileName, SAVE_SLOTS, saveKey,
  dateOfDay, dayOfDate, formatDay, formatDays, encodeGameState,
} = company;

// ---------------------------------------------------------------------------- fakes

const FAKE_MODELS = [
  { idx: 0, key: 'alpha', name: 'Alpha Coach', mode: MODE.ROAD, yearFrom: 1850, yearTo: 1851, electric: false, hs: false },
  { idx: 1, key: 'beta', name: 'Beta Coach', mode: MODE.ROAD, yearFrom: 1852, yearTo: 9999, electric: false, hs: false },
  { idx: 2, key: 'volt', name: 'Volt Engine', mode: MODE.RAIL, yearFrom: 1850, yearTo: 9999, electric: true, hs: false },
  { idx: 3, key: 'dart', name: 'Dart Set', mode: MODE.RAIL, yearFrom: 1850, yearTo: 9999, electric: true, hs: true },
];

function fakeVehiclesApi() {
  const byKey = new Map(FAKE_MODELS.map((m) => [m.key, m]));
  return { models: FAKE_MODELS, modelByKey: (k) => byKey.get(k) || null };
}

function addTown(state, name, pop) {
  const id = allocId(state, 'town');
  state.towns[id] = { id, name, tx: 5 + id, ty: 5, pop };
  return id;
}
function addLine(state, mode, vehicles = 1, valid = true) {
  const id = allocId(state, 'line');
  state.lines[id] = { id, name: 'L' + id, mode, stops: [{ station: 1 }, { station: 2 }], vehicles: new Array(vehicles).fill(0).map((_, i) => i + 1), valid };
  return id;
}
function addVehicle(state, mode, value, line = 1, units = ['alpha']) {
  const id = allocId(state, 'vehicle');
  state.vehicles[id] = { id, mode, units, line, value };
  return id;
}
function addEdge(state, extra) {
  const id = allocId(state, 'edge');
  state.net.edges[id] = Object.assign({ id, net: NET.ROAD, type: 0, lvl: LVL.GROUND, bridge: -1, busLane: false, tram: 0, elec: false, sigAB: 0, sigBA: 0, owner: OWNER.PLAYER }, extra);
  return id;
}
function addStation(state, kind, extra) {
  const id = allocId(state, 'station');
  state.net.stations[id] = Object.assign({ id, kind, size: 1, lenTiles: 0, cargo: STATION_CARGO.PAX, owner: OWNER.PLAYER }, extra);
  return id;
}
function addDepot(state, mode) {
  const id = allocId(state, 'depot');
  state.net.depots[id] = { id, mode };
  return id;
}

/**
 * Stand-in for the other four modules: every day it books income and running costs, delivers cargo,
 * and now and then adds assets. Draws from state.rng only, so it is as deterministic as the real ones.
 */
function installBusyWorld(sim) {
  const state = sim.state;
  sim.api.vehicles = fakeVehiclesApi();
  sim.registerSystem({
    name: 'fake.activity', order: 300,
    update() {
      const cal = state.calendar;
      if (cal.tick % cal.ticksPerDay !== 0) return;
      const rng = state.rng;
      sim.money.earn(LEDGER.INCOME_ROAD + rngInt(rng, 5), 200 + rngInt(rng, 900));
      sim.money.spend(LEDGER.RUN_ROAD + rngInt(rng, 5), sim.money.running(50 + rngFloat(rng) * 300));
      state.econ.delivered[rngInt(rng, CARGO_COUNT)] += rngInt(rng, 12);
      if (cal.day % 9 === 0) {
        addEdge(state, { type: rngInt(rng, 4), elec: false });
        state.net.maint[MODE.ROAD] += 70;
      }
      if (cal.day % 40 === 0) {
        addVehicle(state, rngInt(rng, 5), 5000 + rngInt(rng, 9000), 1, [rngInt(rng, 2) ? 'alpha' : 'volt']);
        sim.money.spend(LEDGER.VEHICLES, sim.money.price(9000));
      }
      if (cal.day % 60 === 0 && state.towns.length < 6) {
        const id = addTown(state, 'Town' + state.towns.length, 500 + rngInt(rng, 2000));
        if (id > 1) state.econ.links.push({ a: id - 1, b: id });
      }
      for (let i = 1; i < state.towns.length; i++) state.towns[i].pop += rngInt(rng, 3);
    },
  });
  sim.on('calendar:month', () => sim.money.spend(LEDGER.RUN_RAIL, 123.5));
}

function makeSim(options = {}, extraInstall = []) {
  const sim = createTestSim({ size: 32, options, install: [...extraInstall, install] });
  sim.start();
  return sim;
}

function busySim(options = {}) {
  const sim = createTestSim({ size: 32, options, install: [installBusyWorld, install] });
  addLine(sim.state, MODE.ROAD);
  sim.api.company.init();
  sim.start();
  return sim;
}

function resume(state) {
  const sim = createSim({ state, strict: true });
  installBusyWorld(sim);
  install(sim);
  sim.start();
  return sim;
}

function collect(sim, name) {
  const list = [];
  sim.on(name, (p) => list.push(p && typeof p === 'object' ? { ...p } : p));
  return list;
}

function runUntil(sim, pred, maxTicks = 200000) {
  for (let i = 0; i < maxTicks; i++) { if (pred()) return i; sim.step(); }
  assert.fail('condition not reached in ' + maxTicks + ' ticks');
}
function runToYear(sim, year) { return runUntil(sim, () => sim.state.calendar.year >= year); }
function runMonths(sim, n) {
  let seen = 0;
  const off = sim.on('calendar:month', () => seen++);
  runUntil(sim, () => seen >= n);
  off();
}

// ---------------------------------------------------------------------------- contract surface

test('exports: the contracted static names exist with the right shapes', () => {
  for (const name of ['install', 'MISSIONS', 'ACHIEVEMENTS', 'TUTORIAL_STEPS', 'saveGame', 'loadGame', 'peekSave', 'formatMoney', 'formatDate', 'shouldAutosave']) {
    assert.ok(company[name] !== undefined, 'missing export ' + name);
  }
  assert.ok(Object.isFrozen(MISSIONS) && Object.isFrozen(ACHIEVEMENTS) && Object.isFrozen(TUTORIAL_STEPS));
});

test('install: runtime api, commands and the watch system are registered', () => {
  const sim = makeSim();
  const api = sim.api.company;
  for (const fn of ['init', 'dateText', 'dayText', 'value', 'loanInfo', 'post', 'mission', 'tutorial', 'achievements', 'inflationAt', 'unreadNews', 'monthsToBankruptcy', 'assets']) {
    assert.equal(typeof api[fn], 'function', 'api.' + fn);
  }
  for (const c of ['loan.take', 'loan.repay', 'company.rename', 'news.markRead', 'tutorial.next', 'tutorial.skip', 'cheat.money']) {
    assert.ok(sim.commands.has(c), 'command ' + c);
  }
  const sys = sim.systems.find((s) => s.name === 'company.watch');
  assert.ok(sys);
  assert.equal(sys.order, 600);
  assert.equal(sys.interval, 5);
  assert.equal(api.dateText(), '1 Jan 1850');
  assert.equal(api.mission(), null);
  assert.equal(api.tutorial(), null);
  assert.equal(api.inflationAt(1850), 1);
  assert.ok(Math.abs(api.inflationAt(1860) - Math.pow(1 + INFLATION_PER_YEAR, 10)) < 1e-12);
});

test('source: the module is pure sim code (no DOM, clock, timers, Math.random or three.js)', () => {
  const dir = fileURLToPath(new URL('../src/sim/company/', import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith('.js'));
  assert.ok(files.includes('index.js'));
  for (const f of files) {
    const code = readFileSync(dir + f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const bad of [/\bDate\b/, /Math\.random/, /(?<!')\bdocument\./, /(?<!')\bwindow\./, /setTimeout|setInterval\(/, /localStorage\./, /from 'three/, /performance\.now/]) {
      assert.ok(!bad.test(code), f + ' must not use ' + bad);
    }
    for (const m of code.matchAll(/from '([^']+)'/g)) {
      assert.ok(m[1].startsWith('./') || m[1] === '../core/index.js', f + ' imports ' + m[1]);
    }
  }
});

// ---------------------------------------------------------------------------- formatting

test('formatMoney / formatMoneyShort / formatDate', () => {
  assert.equal(formatMoney(0), '0 cr');
  assert.equal(formatMoney(999), '999 cr');
  assert.equal(formatMoney(1000), '1,000 cr');
  assert.equal(formatMoney(1234567.4), '1,234,567 cr');
  assert.equal(formatMoney(-50), '-50 cr');
  assert.equal(formatMoney(-1234567), '-1,234,567 cr');
  assert.equal(formatMoney(-0.2), '0 cr');
  assert.equal(formatMoney(NaN), '0 cr');
  assert.equal(formatMoneyShort(950), '950 cr');
  assert.equal(formatMoneyShort(12500), '12.5k cr');
  assert.equal(formatMoneyShort(250000), '250k cr');
  assert.equal(formatMoneyShort(3400000), '3.4M cr');
  assert.equal(formatMoneyShort(-2000000), '-2M cr');
  assert.equal(formatMoneyShort(1.5e9), '1.5B cr');
  assert.equal(formatDate({ year: 1854, month: 2, dom: 12 }), '12 Mar 1854');
});

test('calendar helpers: day numbers and dates agree with the kernel calendar', () => {
  assert.deepEqual(dateOfDay(1850, 0), { year: 1850, month: 0, dom: 1 });
  assert.deepEqual(dateOfDay(1850, 58), { year: 1850, month: 1, dom: 28 });
  assert.deepEqual(dateOfDay(1850, 59), { year: 1850, month: 2, dom: 1 }, 'no leap years');
  assert.deepEqual(dateOfDay(1850, 364), { year: 1850, month: 11, dom: 31 });
  assert.deepEqual(dateOfDay(1850, 365), { year: 1851, month: 0, dom: 1 });
  assert.deepEqual(dateOfDay(1850, -4), { year: 1850, month: 0, dom: 1 });
  assert.deepEqual(dateOfDay(1850, NaN), { year: 1850, month: 0, dom: 1 });
  const out = { year: 0, month: 0, dom: 0 };
  assert.equal(dateOfDay(1900, 400, out), out, 'a given object is reused');
  assert.equal(dayOfDate(1900, 1903, 2, 1), 3 * 365 + 59);
  assert.equal(formatDay(1900, 3 * 365 + 59), '1 Mar 1903');

  // Walk two and a bit years with the real kernel: every day number maps to the kernel's own date.
  const sim = makeSim({ startYear: 1931 });
  const cal = sim.state.calendar;
  for (let i = 0; i < 800; i++) {
    const d = dateOfDay(1931, cal.day, out);
    assert.deepEqual([d.year, d.month, d.dom], [cal.year, cal.month, cal.dom]);
    assert.equal(dayOfDate(1931, cal.year, cal.month, cal.dom), cal.day);
    sim.runDays(1);
  }
  assert.equal(sim.api.company.dayText(cal.day), sim.api.company.dateText());
  assert.equal(sim.api.company.dayText(0), '1 Jan 1931');

  assert.equal(formatDays(0), '0 days');
  assert.equal(formatDays(1), '1 day');
  assert.equal(formatDays(30), '30 days');
  assert.equal(formatDays(31), '1 month');
  assert.equal(formatDays(364), '11 months');
  assert.equal(formatDays(365), '1 year');
  assert.equal(formatDays(400), '1 year 1 month');
  assert.equal(formatDays(800), '2 years 2 months');
  assert.equal(formatDays(-5), '0 days');
});

// ---------------------------------------------------------------------------- loans

test('loan.take / loan.repay: steps, limit, dry run, events, no ledger entry', () => {
  const sim = makeSim({ sandbox: false, difficulty: 'medium' });
  const c = sim.state.company, d = DIFFICULTY.medium;
  const loans = collect(sim, 'company:loan');
  const money0 = c.money;

  assert.deepEqual(sim.api.company.loanInfo(), { loan: 0, maxLoan: d.maxLoan, step: d.loanStep, interest: d.interest });
  assert.equal(sim.exec({ type: 'loan.take', amount: 1000 }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'loan.take', amount: -d.loanStep }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'loan.take' }).error, ERR.BAD_ARGS);

  const dry = sim.exec({ type: 'loan.take', amount: d.loanStep, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.loan, d.loanStep);
  assert.equal(c.loan, 0);
  assert.equal(loans.length, 0);

  const r = sim.exec({ type: 'loan.take', amount: 2 * d.loanStep });
  assert.equal(r.ok, true);
  assert.equal(r.loan, 2 * d.loanStep);
  assert.equal(c.money, money0 + 2 * d.loanStep);
  assert.deepEqual(loans, [{ loan: 2 * d.loanStep }]);
  assert.equal(ledgerTotal(c.ledger.month), 0, 'loan principal is not a ledger entry');

  assert.equal(sim.exec({ type: 'loan.take', amount: d.maxLoan }).error, ERR.LIMIT);
  assert.equal(sim.exec({ type: 'loan.take', amount: d.maxLoan - 2 * d.loanStep }).ok, true);
  assert.equal(c.loan, d.maxLoan);
  assert.ok(sim.state.news.some((n) => n.kind === NEWS.WARNING && /credit limit/i.test(n.text)));

  // Repay more than is owed: capped at the loan.
  const back = sim.exec({ type: 'loan.repay', amount: d.maxLoan + 4 * d.loanStep });
  assert.equal(back.ok, true);
  assert.equal(back.loan, 0);
  assert.equal(c.money, money0);
  assert.equal(sim.exec({ type: 'loan.repay', amount: d.loanStep }).error, ERR.NOTHING);
  assert.ok(sim.state.achievements.debt_free, 'repaying a loan in full unlocks the achievement at once');
});

test('loan.repay needs the cash unless the game is a sandbox', () => {
  const sim = makeSim({ sandbox: false });
  const step = DIFFICULTY.medium.loanStep;
  sim.exec({ type: 'loan.take', amount: step });
  sim.state.company.money = step - 1;
  assert.equal(sim.exec({ type: 'loan.repay', amount: step }).error, ERR.NO_MONEY);
  assert.equal(sim.state.company.loan, step);
  const dry = sim.exec({ type: 'loan.repay', amount: step, dryRun: true });
  assert.deepEqual([dry.ok, dry.loan], [true, 0], 'a dry run ignores affordability (SPEC 6.1)');
  assert.equal(sim.state.company.loan, step);

  const box = makeSim({ sandbox: true });
  box.exec({ type: 'loan.take', amount: step });
  box.state.company.money = 0;
  assert.equal(box.exec({ type: 'loan.repay', amount: step }).ok, true);
});

// ---------------------------------------------------------------------------- ledger

test('monthly close: upkeep and interest are charged, the month is archived, others booked first', () => {
  // A module installed before company books in its own month listener: it must land in the closed month.
  const early = (sim) => sim.on('calendar:month', () => sim.money.spend(LEDGER.RUN_ROAD, 700));
  const sim = makeSim({ sandbox: false, difficulty: 'hard', startYear: 1900 }, [early]);
  const state = sim.state, c = state.company, d = DIFFICULTY.hard;
  state.net.maint[MODE.ROAD] = 12000;
  state.net.maint[MODE.RAIL] = 24000;
  sim.exec({ type: 'loan.take', amount: 4 * d.loanStep });
  sim.money.earn(LEDGER.INCOME_ROAD, 5000);
  const months = collect(sim, 'company:month');
  const money0 = c.money;

  runMonths(sim, 1);
  const upRoad = Math.round(12000 / 12 * d.running), upRail = Math.round(24000 / 12 * d.running);
  const interest = Math.round(4 * d.loanStep * d.interest / 12);
  const L = c.ledger;
  assert.equal(L.lastMonth[LEDGER.MAINT_ROAD], -upRoad);
  assert.equal(L.lastMonth[LEDGER.MAINT_RAIL], -upRail);
  assert.equal(L.lastMonth[LEDGER.INTEREST], -interest);
  assert.equal(L.lastMonth[LEDGER.RUN_ROAD], -700);
  assert.equal(L.lastMonth[LEDGER.INCOME_ROAD], 5000);
  assert.ok(L.month.every((v) => v === 0), 'the running month restarts at zero');
  assert.equal(L.year[LEDGER.INTEREST], -interest, 'the year keeps accumulating');
  assert.equal(c.money, money0 - upRoad - upRail - interest - 700);

  assert.equal(L.monthHistory.length, 1);
  const h = L.monthHistory[0];
  assert.equal(h.year, 1900);
  assert.equal(h.month, 0);
  assert.equal(h.totals.length, LEDGER_COUNT);
  assert.deepEqual(h.totals, L.lastMonth);
  assert.notEqual(h.totals, L.lastMonth, 'history rows are copies');
  assert.equal(h.money, c.money);
  assert.equal(h.loan, c.loan);
  assert.deepEqual(months, [{ year: 1900, month: 0 }]);

  const s = ledgerSummary(h.totals);
  assert.equal(s.income, 5000);
  assert.equal(s.maintenance, -upRoad - upRail);
  assert.equal(s.interest, -interest);
  assert.equal(s.operating, operatingProfit(h.totals));
  assert.equal(s.operating, 5000 - 700 - upRoad - upRail, 'income less running costs and upkeep; interest is not operating cost');
  assert.equal(s.total, ledgerTotal(h.totals));
  assert.equal(s.total, s.operating - interest);
});

test('operating result leaves out investment, interest and one-off amounts', () => {
  const t = new Array(LEDGER_COUNT).fill(0);
  t[LEDGER.INCOME_AIR] = 900; t[LEDGER.RUN_AIR] = -300; t[LEDGER.MAINT_WATER] = -100;
  t[LEDGER.CONSTRUCTION] = -5000; t[LEDGER.VEHICLES] = -4000; t[LEDGER.INTEREST] = -70; t[LEDGER.OTHER] = 12345;
  assert.equal(operatingProfit(t), 500);
  const s = ledgerSummary(t);
  assert.deepEqual(s, { income: 900, running: -300, maintenance: -100, construction: -5000, vehicles: -4000, interest: -70, other: 12345, operating: 500, total: ledgerTotal(t) });

  // A grant is money in the bank, not a profitable year: no streak, no achievement.
  const sim = makeSim({ sandbox: false, startYear: 1900 });
  sim.money.earn(LEDGER.OTHER, 50000);
  runToYear(sim, 1901);
  sim.runDays(10);
  assert.equal(sim.state.company.stats.profitStreak, 0);
  assert.ok(!sim.state.achievements.profit_year);
  assert.equal(sim.state.company.ledger.lastYear[LEDGER.OTHER], 50000);
});

test('month history is capped at 36 rows; the year close archives, applies inflation and raises the credit limit', () => {
  const sim = makeSim({ sandbox: false, startYear: 1950 });
  const state = sim.state, c = state.company, d = DIFFICULTY.medium;
  const years = collect(sim, 'company:year');
  sim.on('calendar:day', () => sim.money.earn(LEDGER.INCOME_RAIL, 100));
  runToYear(sim, 1951);
  const L = c.ledger;
  assert.equal(L.yearHistory.length, 1);
  const y = L.yearHistory[0];
  assert.equal(y.year, 1950);
  assert.equal(y.totals[LEDGER.INCOME_RAIL], 36500);
  assert.deepEqual(y.totals, L.lastYear);
  // The year closes after its last month: both listeners already ran, so the new year holds nothing.
  assert.ok(L.year.every((v) => v === 0));
  assert.equal(y.money, c.money);
  assert.equal(y.value, c.value);
  assert.deepEqual(years, [{ year: 1950 }]);
  assert.equal(L.monthHistory.length, 12);
  assert.equal(L.monthHistory.at(-1).month, 11);
  assert.ok(Math.abs(c.inflation - (1 + INFLATION_PER_YEAR)) < 1e-12);
  assert.equal(c.stats.profitStreak, 1);
  assert.ok(state.news.some((n) => n.kind === NEWS.FINANCE && /1950 closed with an operating profit of 36,500 cr/.test(n.text)));
  assert.equal(sim.money.price(1000), Math.round(1000 * (1 + INFLATION_PER_YEAR)));

  runToYear(sim, 1955);
  assert.equal(L.monthHistory.length, 36);
  assert.equal(L.monthHistory.at(-1).year, 1954);
  assert.equal(L.monthHistory[0].year, 1952);
  assert.equal(L.yearHistory.length, 5);
  assert.ok(Math.abs(c.inflation - Math.pow(1 + INFLATION_PER_YEAR, 5)) < 1e-9);
  assert.ok(Math.abs(c.inflation - sim.api.company.inflationAt(1955)) < 1e-9);
  assert.equal(c.maxLoan % d.loanStep, 0);
  assert.ok(c.maxLoan >= d.maxLoan);
  assert.equal(c.maxLoan, Math.max(d.maxLoan, Math.round(d.maxLoan * c.inflation / d.loanStep) * d.loanStep));
  assert.equal(c.stats.profitStreak, 5);
});

test('interest warning when the loan eats the income', () => {
  const sim = makeSim({ sandbox: false, difficulty: 'hard', startYear: 1900 });
  const d = DIFFICULTY.hard;
  sim.exec({ type: 'loan.take', amount: d.maxLoan });
  sim.on('calendar:month', () => sim.money.earn(LEDGER.INCOME_ROAD, 20000));
  runToYear(sim, 1901);
  assert.ok(sim.state.news.some((n) => n.kind === NEWS.WARNING && /Loan interest took \d+% of the income of 1900/.test(n.text)));
});

// ---------------------------------------------------------------------------- company value

test('asset values come from the cost tables', () => {
  assert.equal(edgeBaseValue({ net: NET.ROAD, type: 1, lvl: 0, bridge: -1, tram: TRAM.TRACK }), ROAD_TYPES[1].cost + TRAM_TRACK_COST);
  assert.equal(edgeBaseValue({ net: NET.RAIL, type: 0, lvl: 0, bridge: 1, elec: true, sigAB: 1, sigBA: 2 }),
    RAIL_TYPES[0].cost + CATENARY_COST + 2 * SIGNAL_COST + BRIDGE_TYPES[1].cost);
  assert.equal(stationBaseValue({ kind: 'bus_stop', size: 1 }), STATION_TYPES.bus_stop.cost);
  assert.equal(stationBaseValue({ kind: 'truck_station', size: 4 }), STATION_TYPES.truck_station.cost + 4 * STATION_TYPES.truck_station.costPerBay);
  assert.equal(stationBaseValue({ kind: 'train_station', size: 3, lenTiles: 10 }), STATION_TYPES.train_station.cost + 30 * STATION_TYPES.train_station.costPerTile);
  assert.equal(stationBaseValue({ kind: 'harbour', size: 2 }), STATION_TYPES.harbour.cost + 2 * STATION_TYPES.harbour.costPerDock);
  assert.equal(stationBaseValue({ kind: 'airport', size: 1, cargo: STATION_CARGO.BOTH }), AIRPORT_SIZES[1].cost * 1.25);
  assert.equal(stationBaseValue({ kind: 'nonsense' }), 0);
  assert.equal(depotBaseValue({ mode: MODE.WATER }), DEPOT_TYPES[MODE.WATER].cost);
});

test('company value = money - loan + fleet resale + half of the player infrastructure, refreshed monthly', () => {
  const sim = makeSim({ sandbox: false, difficulty: 'hard' });
  sim.api.vehicles = fakeVehiclesApi();
  const state = sim.state, c = state.company, d = DIFFICULTY.hard;
  assert.equal(sim.api.company.value(), c.money);

  addEdge(state, { type: 1 });                                  // player road
  addEdge(state, { type: 1, owner: OWNER.TOWN });               // town street: not ours
  addEdge(state, { net: NET.RAIL, type: 0, elec: true });
  addStation(state, 'truck_station', { size: 3, cargo: STATION_CARGO.CARGO });
  addDepot(state, MODE.RAIL);
  addVehicle(state, MODE.RAIL, 80000, 1, ['volt', 'alpha']);
  addVehicle(state, MODE.ROAD, 6000, 0);                        // parked, still worth money
  sim.exec({ type: 'loan.take', amount: d.loanStep });

  const infra = ROAD_TYPES[1].cost + RAIL_TYPES[0].cost + CATENARY_COST
    + STATION_TYPES.truck_station.cost + 3 * STATION_TYPES.truck_station.costPerBay + DEPOT_TYPES[MODE.RAIL].cost;
  sim.run(10); // two watch runs are plenty for a table this small
  const a = c.assets;
  assert.equal(a.infra, infra);
  assert.equal(a.vehicles, 86000);
  assert.equal(a.fleet, 1);
  assert.deepEqual(a.modes, [0, 0, 1, 0, 0]);
  assert.equal(a.traits & company.TRAIT.ELECTRIC, company.TRAIT.ELECTRIC);
  const expected = Math.round(c.money - c.loan + 86000 + REFUND_FACTOR * sim.money.price(infra));
  assert.equal(sim.api.company.value(), expected);
  assert.deepEqual(sim.api.company.assets(), { infra: Math.round(REFUND_FACTOR * sim.money.price(infra)), vehicles: 86000 });

  assert.notEqual(c.value, expected, 'state.company.value waits for the month end');
  runMonths(sim, 1);
  assert.equal(c.value, sim.api.company.value());
  assert.equal(c.ledger.monthHistory[0].value, c.value);
});

test('the asset scan is amortised: bounded work per call, state-resident cursor, same totals as a full pass', () => {
  const sim = makeSim();
  const state = sim.state, a = state.company.assets;
  let expected = 0;
  for (let i = 0; i < 20000; i++) { addEdge(state, { type: i % 7, owner: i % 5 === 0 ? OWNER.TOWN : OWNER.PLAYER }); if (i % 5) expected += ROAD_TYPES[i % 7].cost; }
  let fleet = 0;
  for (let i = 0; i < 600; i++) { addVehicle(state, i % 5, 1000, i % 3 ? 1 : 0); expected += 0; if (i % 3) fleet++; }
  const budget = Math.ceil((state.net.edges.length + state.net.stations.length + state.net.depots.length + state.vehicles.length) / 32) + 1;

  let calls = 0, lastCursor = a.cursor;
  while (a.infra === 0) {
    sim.run(5);
    calls++;
    assert.ok(a.cursor - lastCursor <= budget, 'one call scans at most its budget');
    lastCursor = a.cursor;
    assert.ok(calls < 200);
  }
  assert.ok(calls >= 20 && calls <= 40, 'a pass takes about 32 watch runs, took ' + calls);
  assert.equal(a.infra, expected);
  assert.equal(a.vehicles, 600 * 1000);
  assert.equal(a.fleet, fleet);
  assert.equal(a.accInfra, 0);
  assert.ok(JSON.parse(encodeState(state)).company.assets, 'scan state is part of the save');
});

// ---------------------------------------------------------------------------- bankruptcy

test('bankruptcy: six month ends overdrawn beyond the credit limit, with warnings, pause and event', () => {
  const sim = makeSim({ sandbox: false, difficulty: 'hard' });
  const state = sim.state, c = state.company;
  const events = collect(sim, 'company:bankrupt');
  c.money = -c.maxLoan - 1000;

  runMonths(sim, 1);
  assert.equal(c.negativeMonths, 1);
  assert.equal(sim.api.company.monthsToBankruptcy(), BANKRUPT_MONTHS - 1);
  assert.ok(state.news.at(-1).kind === NEWS.WARNING && /Bankruptcy in 5 months/.test(state.news.at(-1).text));

  runMonths(sim, BANKRUPT_MONTHS - 2);
  assert.equal(c.negativeMonths, BANKRUPT_MONTHS - 1);
  assert.equal(c.bankrupt, false);
  assert.ok(/Bankruptcy in 1 month /.test(state.news.at(-1).text));
  assert.equal(state.calendar.paused, false);

  runMonths(sim, 1);
  assert.equal(c.bankrupt, true);
  assert.equal(events.length, 1);
  assert.equal(state.calendar.paused, true);
  assert.ok(state.news.some((n) => n.kind === NEWS.FINANCE && /bankrupt/.test(n.text)));
  assert.equal(sim.exec({ type: 'loan.take', amount: DIFFICULTY.hard.loanStep }).error, ERR.INVALID);
  assert.equal(shouldAutosave(1e6, 5, state), false, 'a bankrupt game is not autosaved over the last good save');

  // Nothing fires twice.
  runMonths(sim, 2);
  assert.equal(events.length, 1);
});

test('bankruptcy: recovering resets the count; an overdraft the credit line can cover only warns once', () => {
  const sim = makeSim({ sandbox: false });
  const state = sim.state, c = state.company;
  c.money = -c.maxLoan - 1;
  runMonths(sim, 3);
  assert.equal(c.negativeMonths, 3);
  c.money = 10;
  runMonths(sim, 1);
  assert.equal(c.negativeMonths, 0);
  assert.equal(sim.api.company.monthsToBankruptcy(), -1);

  c.money = -5000; // well inside the unused credit
  const before = state.news.length;
  runMonths(sim, 4);
  assert.equal(c.negativeMonths, 0);
  assert.equal(c.bankrupt, false);
  const warnings = state.news.slice(before).filter((n) => n.kind === NEWS.WARNING && /overdrawn/.test(n.text));
  assert.equal(warnings.length, 1);

  // With the credit used up the same small overdraft does count.
  c.loan = c.maxLoan;
  runMonths(sim, 1);
  assert.equal(c.negativeMonths, 1);
});

test('bankruptcy never happens in a sandbox game', () => {
  const sim = makeSim({ sandbox: true });
  sim.state.company.money = -1e9;
  runMonths(sim, BANKRUPT_MONTHS + 2);
  assert.equal(sim.state.company.bankrupt, false);
  assert.equal(sim.state.company.negativeMonths, 0);
  assert.equal(sim.state.calendar.paused, false);
});

// ---------------------------------------------------------------------------- commands

test('company.rename validates name and colour', () => {
  const sim = makeSim();
  const c = sim.state.company;
  assert.equal(sim.exec({ type: 'company.rename' }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'company.rename', name: '   ' }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'company.rename', name: 42 }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'company.rename', color: 0x1000000 }).error, ERR.BAD_ARGS);
  assert.equal(sim.exec({ type: 'company.rename', name: 'Dry', dryRun: true }).ok, true);
  assert.equal(c.name, 'Waybound Transport');
  const r = sim.exec({ type: 'company.rename', name: '  Ironvale \n Freight  ', color: 0xaa3311 });
  assert.equal(r.ok, true);
  assert.equal(c.name, 'Ironvale Freight');
  assert.equal(c.color, 0xaa3311);
  sim.exec({ type: 'company.rename', name: 'x'.repeat(200) });
  assert.equal(c.name.length, 40);
  assert.equal(sim.exec({ type: 'company.rename', color: 0 }).ok, true);
  assert.equal(c.color, 0);
});

test('cheat.money works only in sandbox games and is booked', () => {
  const real = makeSim({ sandbox: false });
  assert.equal(real.exec({ type: 'cheat.money', amount: 1000 }).error, ERR.NOT_AVAILABLE);
  const box = makeSim({ sandbox: true });
  const m0 = box.state.company.money;
  assert.equal(box.exec({ type: 'cheat.money', amount: 'lots' }).error, ERR.BAD_ARGS);
  assert.equal(box.exec({ type: 'cheat.money', amount: 5000, dryRun: true }).ok, true);
  assert.equal(box.state.company.money, m0);
  assert.equal(box.exec({ type: 'cheat.money', amount: 5000 }).ok, true);
  assert.equal(box.exec({ type: 'cheat.money', amount: -2000 }).ok, true);
  assert.equal(box.state.company.money, m0 + 3000);
  assert.equal(box.state.company.ledger.month[LEDGER.OTHER], 3000);
});

// ---------------------------------------------------------------------------- news

test('news: post, the news input event, trimming, markRead', () => {
  const sim = makeSim({ startYear: 1920 });
  const state = sim.state;
  const added = collect(sim, 'news:added');
  const item = sim.api.company.post(NEWS.TOWN, 'Hello', { kind: 'town', id: 3, junk: 1 }, 100, 200);
  assert.deepEqual(item, { id: item.id, tick: 0, year: 1920, month: 0, dom: 1, kind: NEWS.TOWN, text: 'Hello', ref: { kind: 'town', id: 3 }, x: 100, z: 200, read: false });
  sim.emit('news', { kind: NEWS.INDUSTRY, text: 'From a module' });
  sim.emit('news', { text: 'No kind' });
  sim.emit('news', { kind: NEWS.INFO });
  sim.emit('news', null);
  assert.equal(state.news.length, 3);
  assert.deepEqual([state.news[1].kind, state.news[1].ref, state.news[1].x, state.news[1].z], [NEWS.INDUSTRY, null, -1, -1]);
  assert.equal(state.news[2].kind, NEWS.INFO);
  assert.equal(added.length, 3);
  assert.ok(state.news[2].id > state.news[1].id && state.news[1].id > state.news[0].id);
  assert.equal(sim.api.company.unreadNews(), 3);

  assert.equal(sim.exec({ type: 'news.markRead', id: 99999 }).error, ERR.NOT_FOUND);
  assert.equal(sim.exec({ type: 'news.markRead', id: item.id, dryRun: true }).ok, true);
  assert.equal(state.news[0].read, false);
  assert.equal(sim.exec({ type: 'news.markRead', id: item.id }).count, 1);
  assert.equal(state.news[0].read, true);
  assert.equal(sim.exec({ type: 'news.markRead' }).count, 2);
  assert.equal(sim.api.company.unreadNews(), 0);

  for (let i = 0; i < MAX_NEWS + 30; i++) sim.emit('news', { kind: NEWS.INFO, text: 'n' + i });
  assert.equal(state.news.length, MAX_NEWS);
  assert.equal(state.news.at(-1).text, 'n' + (MAX_NEWS + 29));
  assert.equal(state.news[0].text, 'n30');
});

test('vehicle availability news: once per model per year, not repeated when another module already posted it', () => {
  const sim = makeSim({ startYear: 1850 });
  sim.api.vehicles = fakeVehiclesApi();
  sim.api.company.init();
  const state = sim.state;
  runToYear(sim, 1851);
  sim.runDays(3);
  assert.equal(state.news.filter((n) => n.ref && n.ref.kind === 'model').length, 0, 'nothing new in 1851');
  runToYear(sim, 1852);
  sim.runDays(3);
  const fresh = state.news.filter((n) => n.kind === NEWS.VEHICLE_NEW);
  assert.equal(fresh.length, 1);
  assert.match(fresh[0].text, /Beta Coach/);
  assert.deepEqual(fresh[0].ref, { kind: 'model', id: 'beta' });
  const gone = state.news.filter((n) => n.kind === NEWS.INFO && /Alpha Coach is no longer built/.test(n.text));
  assert.equal(gone.length, 1);
  sim.runDays(400);
  assert.equal(state.news.filter((n) => n.kind === NEWS.VEHICLE_NEW).length, 1);

  // Same catalogue, but the vehicles module announces its own models on the year change.
  const other = createTestSim({ size: 32, options: { startYear: 1850 }, install: [(s) => {
    s.api.vehicles = fakeVehiclesApi();
    s.on('calendar:year', (p) => { if (p.year === 1852) s.emit('news', { kind: NEWS.VEHICLE_NEW, text: 'The Beta Coach is here!', ref: { kind: 'model', id: 'beta' } }); });
  }, install] });
  other.api.company.init();
  other.start();
  runToYear(other, 1852);
  other.runDays(5);
  assert.equal(other.state.news.filter((n) => n.kind === NEWS.VEHICLE_NEW).length, 1);
});

// ---------------------------------------------------------------------------- achievements

test('achievements: list is sound, nothing is unlocked on a fresh game', () => {
  assert.ok(ACHIEVEMENTS.length >= 20);
  assert.equal(new Set(ACHIEVEMENTS.map((a) => a.id)).size, ACHIEVEMENTS.length);
  for (const a of ACHIEVEMENTS) {
    assert.ok(/^[a-z0-9_]+$/.test(a.id) && a.title.length > 2 && a.text.length > 8, a.id);
    assert.deepEqual(Object.keys(a), ['id', 'title', 'text']);
  }
  const sim = makeSim();
  sim.api.company.init();
  sim.runDays(60);
  assert.deepEqual(sim.state.achievements, {});
  const list = sim.api.company.achievements();
  assert.equal(list.length, ACHIEVEMENTS.length);
  assert.ok(list.every((r) => r.unlocked === false && r.year === 0 && r.def));
});

test('achievements unlock from the state, once, with event and news', () => {
  const sim = makeSim({ startYear: 1900, sandbox: false });
  sim.api.vehicles = fakeVehiclesApi();
  const state = sim.state;
  const events = collect(sim, 'achievement:unlocked');
  const settle = () => sim.run(ACHIEVEMENTS.length * 5 + 400);

  state.econ.delivered[CARGO_ID.PAX] = 1200;
  addLine(state, MODE.ROAD);
  settle();
  for (const id of ['first_line', 'first_delivery', 'pax_1k']) assert.ok(state.achievements[id], id);
  assert.equal(state.achievements.pax_1k.year, 1900);
  assert.ok(state.achievements.pax_1k.tick > 0);
  assert.ok(!state.achievements.pax_25k && !state.achievements.freight_1k && !state.achievements.town_goods);
  const n = events.length;
  assert.equal(n, 3);
  assert.equal(state.news.filter((x) => x.kind === NEWS.ACHIEVEMENT).length, 3);
  settle();
  assert.equal(events.length, n, 'an achievement unlocks once');

  state.econ.delivered[CARGO_ID.COAL] = 900;
  state.econ.delivered[CARGO_ID.FOOD] = 200;
  for (let i = 0; i < 5; i++) addVehicle(state, i, 1000, 1, [i === MODE.RAIL ? 'dart' : 'alpha']);
  for (let i = 0; i < 25; i++) addVehicle(state, MODE.ROAD, 1000, 1);
  addTown(state, 'Aster', 12000); addTown(state, 'Brill', 800);
  state.econ.links.push({ a: 1, b: 2 });
  state.industries[1] = { id: 1, level: 4 };
  state.net.counts.railTiles = 500; state.net.counts.bridges = 10; state.net.counts.tunnels = 5;
  state.company.money = 11e6;
  settle();
  for (const id of ['freight_1k', 'town_goods', 'first_tram', 'first_train', 'first_ship', 'first_plane', 'all_modes', 'fleet_25',
    'electric', 'high_speed', 'rail_500', 'bridges_10', 'tunnels_5', 'metropolis', 'linked_all', 'industry_max', 'bank_10m']) {
    assert.ok(state.achievements[id], id);
  }
  for (const id of ['fleet_100', 'variety', 'value_100m', 'profit_year', 'century', 'gold_medal', 'pax_250k', 'freight_50k']) {
    assert.ok(!state.achievements[id], id);
  }
  const api = sim.api.company.achievements();
  assert.equal(api.filter((r) => r.unlocked).length, Object.keys(state.achievements).length);
  assert.equal(api.find((r) => r.def.id === 'metropolis').year, 1900);
});

test('money achievements scale with the price index', () => {
  const sim = makeSim({ startYear: 1900, sandbox: false });
  sim.state.company.inflation = 2;
  sim.state.company.money = 15e6;
  sim.run(ACHIEVEMENTS.length * 5 + 50);
  assert.ok(!sim.state.achievements.bank_10m);
  sim.state.company.money = 21e6;
  sim.run(ACHIEVEMENTS.length * 5 + 50);
  assert.ok(sim.state.achievements.bank_10m);
});

test('a sandbox game earns no money achievements, but everything else still unlocks', () => {
  const sim = makeSim({ startYear: 1900, sandbox: true });
  const state = sim.state;
  sim.on('calendar:month', () => sim.money.earn(LEDGER.INCOME_ROAD, 9000));
  sim.exec({ type: 'cheat.money', amount: 5e9 });
  state.company.value = 5e9;
  const step = DIFFICULTY.medium.loanStep;
  sim.exec({ type: 'loan.take', amount: step });
  sim.exec({ type: 'loan.repay', amount: step });
  state.econ.delivered[CARGO_ID.PAX] = 1500;
  addLine(state, MODE.ROAD);
  runToYear(sim, 1901);
  sim.run(ACHIEVEMENTS.length * 5 + 50);
  assert.equal(state.company.stats.profitStreak, 1);
  for (const id of ['bank_10m', 'value_100m', 'debt_free', 'profit_year', 'profit_5']) assert.ok(!state.achievements[id], id);
  for (const id of ['first_line', 'first_delivery', 'pax_1k']) assert.ok(state.achievements[id], id);
});

// ---------------------------------------------------------------------------- campaign

test('missions: at least six across the eras, with valid setups, winnable objectives and briefings', () => {
  assert.ok(MISSIONS.length >= 6);
  assert.equal(new Set(MISSIONS.map((m) => m.id)).size, MISSIONS.length);
  const years = MISSIONS.map((m) => m.year);
  assert.ok(Math.min(...years) <= 1860 && Math.max(...years) >= 1990, 'the campaign spans the eras');
  assert.equal(new Set(years.map((y) => Math.floor((y - 1850) / 25))).size >= 6, true, 'missions are spread over the timeline');
  assert.ok(new Set(MISSIONS.map((m) => m.options.climate)).size === 3, 'all three climates are visited');
  const types = new Set();
  let prev = null;
  MISSIONS.forEach((m, i) => {
    assert.equal(m.order, i + 1);
    assert.ok(m.title.length > 3);
    assert.ok(m.brief.split('\n\n').length >= 2 && m.brief.length > 200, m.id + ' needs a real briefing');
    const o = normalizeOptions(Object.assign({}, m.options, { mission: m.id }));
    assert.equal(o.mission, m.id);
    assert.ok(Object.values(MAP_SIZES).includes(o.size), m.id + ' size');
    assert.equal(o.size, m.options.size);
    assert.equal(o.startYear, m.year);
    assert.ok(m.year >= MIN_YEAR && m.year <= MAX_START_YEAR);
    assert.equal(o.townCount, m.options.townCount);
    assert.equal(o.difficulty, m.options.difficulty);
    assert.equal(o.climate, m.options.climate);
    assert.equal(o.sandbox, false);
    assert.ok(m.medals.gold > m.year && m.medals.gold < m.medals.silver && m.medals.silver < m.medals.bronze && m.medals.bronze < m.deadline, m.id + ' medal years');
    assert.equal(m.requires, prev, m.id + ' requires the mission before it');
    prev = m.id;

    assert.ok(m.objectives.length >= 2 && m.objectives.length <= 4);
    assert.equal(new Set(m.objectives.map((x) => x.id)).size, m.objectives.length);
    for (const obj of m.objectives) {
      types.add(obj.type);
      assert.ok(obj.text.length > 5 && obj.amount > 0, m.id + '/' + obj.id);
      if (obj.type === 'deliver') {
        const c = obj.cargo;
        assert.ok(cargoAvailable(c, o.climate, o.startYear), m.id + ': ' + CARGO[c].key + ' does not exist there');
        if (c !== CARGO_ID.PAX) {
          assert.ok(producersOf(c).some((t) => industryAvailable(t, o.climate, o.startYear)), m.id + ': nothing produces ' + CARGO[c].key);
          assert.ok(CARGO[c].townZone >= 0 || consumersOf(c).some((t) => industryAvailable(t, o.climate, o.startYear)), m.id + ': nothing takes ' + CARGO[c].key);
        }
      }
      if (obj.type === 'connect') assert.ok(obj.amount <= o.townCount);
      if (obj.type === 'population' && obj.scope !== 'total') {
        // Towns start with at most 2,500 residents (SPEC 14) and a well served one grows 6-9% a year:
        // the goal must not be met on day one and must be within reach before the gold year ends.
        const years = m.medals.gold - m.year + 1;
        assert.ok(obj.amount > 2500, m.id + ' population goal is met at the start');
        assert.ok(obj.amount <= 2500 * Math.pow(1.09, years), m.id + ' population goal is out of reach for gold');
      }
      if (obj.type === 'lines' && obj.mode === MODE.AIR) assert.ok(m.year >= 1920);
    }
    let last = -1;
    for (const e of m.script) {
      const at = e.year * 12 + e.month;
      assert.ok(at >= last && e.year >= m.year && e.year <= m.deadline && e.month >= 0 && e.month < 12 && e.news.length > 10, m.id + ' script');
      last = at;
    }
    assert.deepEqual(missionOptions(m.id), Object.assign({}, m.options, { mission: m.id, sandbox: false, tutorial: false }));
    assert.equal(missionById(m.id), m);
  });
  assert.ok(types.size >= 5, 'objective types in use: ' + [...types]);
  assert.equal(missionOptions('nope'), null);
  assert.equal(missionById('nope'), null);
});

test('medals follow the finishing year', () => {
  const m = MISSIONS[0];
  assert.equal(medalForYear(m, m.year), 'gold');
  assert.equal(medalForYear(m, m.medals.gold), 'gold');
  assert.equal(medalForYear(m, m.medals.gold + 1), 'silver');
  assert.equal(medalForYear(m, m.medals.silver + 1), 'bronze');
  assert.equal(medalForYear(m, m.medals.bronze + 1), '');
});

test('objective values are read from the state', () => {
  const sim = makeSim();
  const state = sim.state;
  assert.equal(objectiveValue({ type: 'deliver', cargo: CARGO_ID.COAL }, state), 0);
  state.econ.delivered[CARGO_ID.COAL] = 41.7;
  assert.equal(objectiveValue({ type: 'deliver', cargo: CARGO_ID.COAL }, state), 41);

  for (const [name, pop] of [['Aster', 900], ['Brill', 2400], ['Corve', 1500], ['Dunn', 600], ['Esk', 300]]) addTown(state, name, pop);
  assert.equal(objectiveValue({ type: 'population' }, state), 2400);
  assert.equal(objectiveValue({ type: 'population', scope: 'total' }, state), 5700);
  assert.equal(objectiveValue({ type: 'population', towns: ['Aster', 'Corve'] }, state), 900);

  assert.equal(largestLinkedGroup(state), 0);
  state.econ.links.push({ a: 1, b: 2 });
  assert.equal(largestLinkedGroup(state), 2);
  state.econ.links.push({ a: 4, b: 5 }, { a: 2, b: 3 });
  assert.equal(objectiveValue({ type: 'connect' }, state), 3);
  assert.equal(objectiveValue({ type: 'connect', towns: ['Aster', 'Corve', 'Esk'] }, state), 2);
  state.econ.links.push({ a: 5, b: 1 }, { a: 99, b: 1 }, { a: 0, b: 2 });
  assert.equal(largestLinkedGroup(state), 5);

  addLine(state, MODE.ROAD); addLine(state, MODE.RAIL); addLine(state, MODE.RAIL, 2); addLine(state, MODE.RAIL, 0); addLine(state, MODE.AIR, 1, false);
  assert.equal(objectiveValue({ type: 'lines' }, state), 3);
  assert.equal(objectiveValue({ type: 'lines', mode: MODE.RAIL }, state), 2);
  assert.equal(objectiveValue({ type: 'lines', mode: MODE.AIR }, state), 0);

  state.company.money = 1234.6; state.company.value = 99.4;
  assert.equal(objectiveValue({ type: 'money' }, state), 1235);
  assert.equal(objectiveValue({ type: 'value' }, state), 99);
  state.company.ledger.lastYear[LEDGER.INCOME_RAIL] = 9000;
  state.company.ledger.lastYear[LEDGER.RUN_RAIL] = -2000;
  state.company.ledger.lastYear[LEDGER.CONSTRUCTION] = -50000;
  state.company.ledger.lastYear[LEDGER.OTHER] = 40000;
  state.company.ledger.lastYear[LEDGER.INTEREST] = -1500;
  assert.equal(objectiveValue({ type: 'profit' }, state), 7000, 'the operating result: no construction, no grants, no interest');
  assert.equal(objectiveValue({ type: 'unknown' }, state), 0);
});

function missionSim(id, extra = {}) {
  const def = missionById(id);
  const sim = createTestSim({ size: 32, options: Object.assign({}, def.options, { size: 32, mission: id, sandbox: false }, extra), install: [install] });
  sim.api.company.init();
  sim.start();
  return sim;
}

test('campaign: init sets the mission up; free play has none', () => {
  const free = makeSim();
  free.api.company.init();
  assert.equal(free.state.campaign, null);
  assert.equal(free.api.company.mission(), null);
  assert.ok(/opens for business on 1 Jan 1850/.test(free.state.news[0].text));

  const sim = missionSim('m5_black_gold');
  const def = missionById('m5_black_gold'), camp = sim.state.campaign;
  assert.equal(camp.mission, def.id);
  assert.equal(camp.status, 'active');
  assert.equal(camp.medal, '');
  assert.equal(camp.doneYear, 0);
  assert.deepEqual(camp.objectives, def.objectives.map((o) => ({ id: o.id, done: false, value: 0, target: o.amount })));
  assert.equal(sim.state.company.loan, def.start.loan);
  assert.equal(sim.state.company.money, def.start.money);
  assert.equal(sim.state.company.value, def.start.money - def.start.loan);
  assert.equal(sim.state.company.founded, def.year);
  assert.equal(sim.state.calendar.year, def.year);
  const news = sim.state.news[0];
  assert.equal(news.kind, NEWS.MISSION);
  assert.ok(news.text.startsWith(def.title) && news.text.includes(def.brief.split('\n\n')[0]));
  const view = sim.api.company.mission();
  assert.equal(view.def, def);
  assert.equal(view.state, camp);

  const unknown = createTestSim({ size: 32, options: { mission: 'no_such_mission' }, install: [install] });
  unknown.api.company.init();
  assert.equal(unknown.state.campaign, null);
});

test('campaign: objectives latch, the mission is won with the medal of the year, the game pauses', () => {
  const sim = missionSim('m1_first_coaches');
  const state = sim.state, camp = state.campaign, def = missionById('m1_first_coaches');
  const objectives = collect(sim, 'mission:objective');
  const ended = collect(sim, 'mission:ended');

  state.econ.delivered[CARGO_ID.PAX] = 120;
  sim.run(40);
  assert.equal(camp.objectives[0].value, 120);
  assert.equal(camp.objectives[0].done, false);
  assert.equal(camp.status, 'active');

  state.econ.delivered[CARGO_ID.PAX] = 310;
  sim.run(40);
  assert.equal(camp.objectives[0].done, true);
  assert.deepEqual(objectives, [{ id: 'pax', done: true }]);
  assert.ok(state.news.some((n) => n.kind === NEWS.MISSION && n.text.includes('Objective met: Carry 300 passengers')));

  addTown(state, 'Aster', 500); addTown(state, 'Brill', 700);
  state.econ.links.push({ a: 1, b: 2 });
  sim.run(40);
  assert.equal(camp.objectives[1].value, 2);
  state.econ.links.length = 0; // the service lapses: a met objective stays met
  sim.run(40);
  assert.equal(camp.objectives[1].done, true);

  assert.equal(camp.status, 'won');
  assert.equal(camp.doneYear, def.year);
  assert.equal(camp.medal, 'gold');
  assert.deepEqual(ended, [{ status: 'won', medal: 'gold' }]);
  assert.equal(state.calendar.paused, true);
  assert.ok(state.achievements.gold_medal);
  assert.ok(state.news.some((n) => n.kind === NEWS.MISSION && /Mission complete: First Coaches\. You earned the gold medal/.test(n.text)));

  // Playing on after the win changes nothing about the result.
  sim.runDays(800);
  assert.equal(ended.length, 1);
  assert.equal(camp.medal, 'gold');
});

test('campaign: a later finish earns a lesser medal; the script pays its grant once', () => {
  const sim = missionSim('m1_first_coaches');
  const state = sim.state, camp = state.campaign, def = missionById('m1_first_coaches');
  const money0 = state.company.money;
  runToYear(sim, 1851);
  sim.runDays(2);
  const grant = def.script.find((e) => e.grant);
  assert.equal(state.company.ledger.year[LEDGER.OTHER], Math.round(grant.grant * state.company.inflation));
  assert.equal(state.company.money, money0 + Math.round(grant.grant * state.company.inflation));
  assert.ok(state.news.some((n) => n.text === grant.news));
  assert.ok(state.news.some((n) => n.text === def.script[0].news));
  assert.equal(camp.scriptAt, def.script.length);

  runToYear(sim, def.medals.silver + 1);
  assert.equal(state.company.ledger.yearHistory.reduce((s, y) => s + y.totals[LEDGER.OTHER], 0), Math.round(grant.grant * (1 + INFLATION_PER_YEAR)));
  state.econ.delivered[CARGO_ID.PAX] = 5000;
  addTown(state, 'Aster', 500); addTown(state, 'Brill', 700);
  state.econ.links.push({ a: 1, b: 2 });
  sim.run(40);
  assert.equal(camp.status, 'won');
  assert.equal(camp.medal, 'bronze');
  assert.equal(camp.doneYear, def.medals.silver + 1);
  assert.ok(!state.achievements.gold_medal);
});

test('campaign: the mission fails when the deadline year ends, or when the company goes bankrupt', () => {
  const sim = missionSim('m1_first_coaches');
  const def = missionById('m1_first_coaches'), camp = sim.state.campaign;
  const ended = collect(sim, 'mission:ended');
  runToYear(sim, def.deadline);
  sim.runDays(300);
  assert.equal(camp.status, 'active', 'the deadline year itself still counts');
  runToYear(sim, def.deadline + 1);
  assert.equal(camp.status, 'failed');
  assert.equal(camp.medal, '');
  assert.deepEqual(ended, [{ status: 'failed', medal: '' }]);
  assert.equal(sim.state.calendar.paused, true);
  assert.ok(sim.state.news.some((n) => /Mission failed: First Coaches/.test(n.text)));

  const broke = missionSim('m3_coal_and_steel');
  const ended2 = collect(broke, 'mission:ended');
  broke.state.company.money = -broke.state.company.maxLoan - 1;
  runMonths(broke, BANKRUPT_MONTHS);
  assert.equal(broke.state.company.bankrupt, true);
  assert.equal(broke.state.campaign.status, 'failed');
  assert.deepEqual(ended2, [{ status: 'failed', medal: '' }]);
});

test('campaign: an objective met in the very last ticks of the deadline year still wins', () => {
  const sim = missionSim('m1_first_coaches');
  const def = missionById('m1_first_coaches'), state = sim.state;
  runToYear(sim, def.deadline);
  runUntil(sim, () => state.calendar.month === 11 && state.calendar.dom === 31);
  sim.run(state.calendar.ticksPerDay - 2);
  assert.equal(state.calendar.year, def.deadline);
  state.econ.delivered[CARGO_ID.PAX] = 400;
  addTown(state, 'Aster', 500); addTown(state, 'Brill', 700);
  state.econ.links.push({ a: 1, b: 2 });
  sim.run(2);
  assert.equal(state.calendar.year, def.deadline + 1);
  assert.equal(state.campaign.status, 'won');
  assert.equal(state.campaign.medal, '');
  assert.equal(state.campaign.doneYear, def.deadline);
});

test('campaign: a yearly result earns the medal of the year it closes', () => {
  const sim = missionSim('m2_timber_run');
  const def = missionById('m2_timber_run'), state = sim.state, camp = state.campaign;
  const profit = def.objectives.find((o) => o.type === 'profit');
  state.econ.delivered[CARGO_ID.LOGS] = 5000;
  state.econ.delivered[CARGO_ID.PLANKS] = 5000;
  runToYear(sim, def.medals.gold);
  assert.equal(camp.status, 'active');
  assert.deepEqual(camp.objectives.map((o) => o.done), [true, true, false]);
  // The gold year is the profitable one. Its books close on 1 January of the next year.
  sim.money.earn(LEDGER.INCOME_ROAD, profit.amount + 500);
  runToYear(sim, def.medals.gold + 1);
  assert.equal(state.calendar.dom, 1);
  assert.equal(camp.status, 'won');
  assert.equal(camp.doneYear, def.medals.gold);
  assert.equal(camp.medal, 'gold');
  assert.equal(camp.objectives[2].value, profit.amount + 500);
});

test('profile helpers: best medal per mission, unlock chain, first year per achievement', () => {
  const p0 = emptyProfile();
  assert.equal(missionUnlocked(MISSIONS[0], p0), true);
  assert.equal(missionUnlocked(MISSIONS[1], p0), false);
  assert.equal(missionUnlocked(MISSIONS[1], null), false);
  const won = (medal, ach) => ({ campaign: { mission: MISSIONS[0].id, status: 'won', medal }, achievements: ach });
  const p1 = mergeProfile(p0, won('bronze', { first_line: { year: 1851, tick: 9 } }));
  assert.deepEqual(p0, emptyProfile(), 'inputs are not mutated');
  assert.deepEqual(p1, { medals: { [MISSIONS[0].id]: 'bronze' }, achievements: { first_line: 1851 } });
  assert.equal(missionUnlocked(MISSIONS[1], p1), true);
  const p2 = mergeProfile(p1, won('gold', { first_line: { year: 1900, tick: 1 }, pax_1k: { year: 1901, tick: 2 } }));
  assert.equal(p2.medals[MISSIONS[0].id], 'gold');
  assert.deepEqual(p2.achievements, { first_line: 1851, pax_1k: 1901 });
  const p3 = mergeProfile(p2, won('', {}));
  assert.equal(p3.medals[MISSIONS[0].id], 'gold', 'a worse result never replaces a better one');
  const p4 = mergeProfile(p3, { campaign: { mission: MISSIONS[1].id, status: 'failed', medal: '' }, achievements: {} });
  assert.equal(p4.medals[MISSIONS[1].id], undefined);
  const p5 = mergeProfile(null, { campaign: { mission: MISSIONS[1].id, status: 'won', medal: '' }, achievements: {} });
  assert.equal(p5.medals[MISSIONS[1].id], '');
  assert.equal(missionUnlocked(MISSIONS[2], p5), true, 'won without a medal still unlocks the next mission');
});

// ---------------------------------------------------------------------------- tutorial

test('tutorial steps are well formed', () => {
  assert.ok(TUTORIAL_STEPS.length >= 8);
  assert.equal(new Set(TUTORIAL_STEPS.map((s) => s.id)).size, TUTORIAL_STEPS.length);
  const anchors = new Set(['menu.road', 'menu.rail', 'menu.stations', 'window.lines', 'window.depot', 'hud.speed', 'hud.money', '']);
  for (const s of TUTORIAL_STEPS) {
    assert.deepEqual(Object.keys(s), ['id', 'title', 'text', 'focus']);
    assert.ok(anchors.has(s.focus), s.id + ' focus ' + s.focus);
    assert.ok(s.title.length > 3 && s.text.length > 40, s.id);
  }
});

test('tutorial: off by default; steps advance on Next, on events and on state conditions', () => {
  const off = makeSim();
  assert.equal(off.api.company.tutorial(), null);
  assert.equal(off.exec({ type: 'tutorial.next' }).error, ERR.NOTHING);
  assert.equal(off.exec({ type: 'tutorial.skip' }).error, ERR.NOTHING);

  const sim = makeSim({ tutorial: true });
  const state = sim.state, t = state.tutorial;
  const steps = collect(sim, 'tutorial:step');
  const at = () => sim.api.company.tutorial().step.id;
  assert.deepEqual(sim.api.company.tutorial(), { step: TUTORIAL_STEPS[0], index: 0, total: TUTORIAL_STEPS.length });
  assert.equal(at(), 'welcome');

  sim.runDays(30);
  assert.equal(at(), 'welcome', 'a manual step waits for Next');
  assert.equal(sim.exec({ type: 'tutorial.next', dryRun: true }).ok, true);
  assert.equal(t.step, 0);
  assert.equal(sim.exec({ type: 'tutorial.next' }).ok, true);
  assert.equal(at(), 'speed');
  assert.deepEqual(steps, [{ index: 1, id: 'speed' }]);

  sim.exec({ type: 'game.setSpeed', speed: 2 });
  assert.equal(at(), 'road');

  // A town street built by the economy does not count; the player's own road does.
  sim.commands.register('road.build', (_s, cmd) => (cmd.dryRun ? { ok: true } : { ok: true, cost: 0 }));
  sim.exec({ type: 'road.build', owner: OWNER.TOWN, path: [] });
  assert.equal(at(), 'road');
  sim.exec({ type: 'road.build', path: [], dryRun: true });
  assert.equal(at(), 'road');
  sim.exec({ type: 'road.build', path: [] });
  assert.equal(at(), 'stops');

  addStation(state, 'bus_stop'); sim.run(10);
  assert.equal(at(), 'stops');
  addStation(state, 'bus_stop'); sim.run(10);
  assert.equal(at(), 'depot');
  addDepot(state, MODE.ROAD); sim.run(10);
  assert.equal(at(), 'line');
  const line = addLine(state, MODE.ROAD, 0, false); sim.run(10);
  assert.equal(at(), 'vehicle');
  state.lines[line].vehicles.push(1); sim.run(10);
  assert.equal(at(), 'vehicle', 'the line must be valid too');
  state.lines[line].valid = true; sim.run(10);
  assert.equal(at(), 'income');
  state.econ.delivered[CARGO_ID.PAX] = 3; sim.run(10);
  assert.equal(at(), 'freight');
  addStation(state, 'truck_station', { cargo: STATION_CARGO.CARGO }); sim.run(10);
  assert.equal(at(), 'rail');
  addStation(state, 'train_station', { size: 1, lenTiles: 5 }); sim.run(10);
  assert.equal(at(), 'finance');
  runMonths(sim, 1);
  assert.equal(at(), 'onward');
  assert.equal(t.done, false);
  sim.exec({ type: 'tutorial.next' });
  assert.deepEqual(t, { active: false, step: TUTORIAL_STEPS.length, done: true });
  assert.equal(sim.api.company.tutorial(), null);
  assert.deepEqual(steps.at(-1), { index: TUTORIAL_STEPS.length, id: 'done' });
  assert.equal(steps.length, TUTORIAL_STEPS.length);
  assert.deepEqual(steps.map((s) => s.index), TUTORIAL_STEPS.map((_, i) => i + 1));
});

test('tutorial: steps whose condition already holds are passed one watch run at a time; skip and restart', () => {
  const sim = makeSim({ tutorial: true });
  const state = sim.state;
  addStation(state, 'bus_stop'); addStation(state, 'bus_stop'); addDepot(state, MODE.ROAD);
  sim.exec({ type: 'tutorial.next' });
  sim.exec({ type: 'game.setSpeed', speed: 4 });
  // Conditions that already hold are passed after each command and on each watch run.
  sim.run(15);
  assert.equal(sim.api.company.tutorial().step.id, 'line');

  const steps = collect(sim, 'tutorial:step');
  assert.equal(sim.exec({ type: 'tutorial.skip' }).ok, true);
  assert.equal(state.tutorial.active, false);
  assert.equal(state.tutorial.done, true);
  assert.deepEqual(steps, [{ index: TUTORIAL_STEPS.length, id: 'skipped' }]);
  assert.equal(sim.api.company.tutorial(), null);
  sim.run(50);
  assert.equal(steps.length, 1);

  assert.equal(sim.exec({ type: 'tutorial.restart' }).ok, true);
  assert.deepEqual(state.tutorial, { active: true, step: 0, done: false });
  assert.equal(sim.api.company.tutorial().index, 0);
});

// ---------------------------------------------------------------------------- save / load

test('save container: header layout, meta, peekSave', () => {
  const sim = busySim({ startYear: 1931, climate: 'arid', difficulty: 'hard', sandbox: false });
  sim.exec({ type: 'company.rename', name: 'Odd "Quote", {Ltd}' });
  sim.runDays(45);
  const text = saveGame(sim.state, { name: 'slot,"state":{x}', savedAt: '2026-01-01T00:00:00Z' });
  assert.ok(text.startsWith('{"format":"waybound-save","version":' + SAVE_VERSION + ',"meta":{'));
  const doc = JSON.parse(text);
  assert.deepEqual(Object.keys(doc), ['format', 'version', 'meta', 'state']);
  const meta = peekSave(text);
  assert.deepEqual(meta, doc.meta);
  assert.deepEqual(
    { name: meta.name, savedAt: meta.savedAt, year: meta.year, month: meta.month, money: meta.money, size: meta.size, climate: meta.climate, mission: meta.mission, company: meta.company },
    { name: 'slot,"state":{x}', savedAt: '2026-01-01T00:00:00Z', year: 1931, month: 1, money: Math.round(sim.state.company.money), size: 32, climate: 1, mission: null, company: 'Odd "Quote", {Ltd}' },
  );
  assert.equal(meta.difficulty, 'hard');
  assert.equal(meta.sandbox, false);
  assert.equal(meta.tick, sim.state.calendar.tick);

  assert.deepEqual(peekSave(JSON.stringify(doc, null, 2)), doc.meta, 're-formatted exports are still recognised');
  assert.equal(peekSave('garbage'), null);
  assert.equal(peekSave('{"format":"other","meta":{"name":"x"}}'), null);
  assert.equal(peekSave(text.slice(0, 80)), null);
  assert.equal(peekSave(null), null);
  assert.equal(saveGame(sim.state).includes('"savedAt":""'), true);
  assert.equal(exportFileName(meta), 'waybound-odd-quote-ltd-1931.json');
  assert.equal(exportFileName({}), 'waybound-company.json');
});

test('loadGame: round trip keeps every value and typed array; bad input is refused with a reason', () => {
  const sim = busySim({ sandbox: false });
  sim.state.world.heightV[5] = 12.75;
  sim.state.world.forest[9] = 200;
  sim.runDays(400);
  const text = saveGame(sim.state, { name: 'a' });
  const r = loadGame(text);
  assert.equal(r.ok, true);
  assert.equal(r.meta.name, 'a');
  assert.equal(r.meta.year, sim.state.calendar.year);
  assert.equal(stateHash(r.state), stateHash(sim.state));
  assert.equal(encodeState(r.state, true), encodeState(sim.state, true));
  assert.ok(r.state.world.heightV instanceof Float32Array && r.state.world.occId instanceof Int32Array);
  assert.ok(r.state.dirty.terrain instanceof Uint32Array && r.state.buildings.tx instanceof Uint16Array);
  assert.equal(r.state.world.heightV[5], 12.75);
  assert.equal(r.state.world.forest[9], 200);
  assert.equal(validateState(r.state), null);
  assert.equal(saveGame(r.state, { name: 'a' }), text, 'saving the loaded game reproduces the file');

  const bad = (t, re) => { const x = loadGame(t); assert.equal(x.ok, false); assert.match(x.error, re); assert.equal(x.state, undefined); };
  bad('', /empty/);
  bad(undefined, /empty/);
  bad('garbage', /not a readable/);
  bad('{"nope":1}', /not a Waybound save/);
  bad('{"format":"waybound-save","version":1,"meta":{}}', /not a Waybound save/);
  bad(text.replace('"version":' + SAVE_VERSION, '"version":' + (SAVE_VERSION + 1)), /newer version/);
  bad(text.replace('"version":' + SAVE_VERSION, '"version":0'), /unreadable version/);
  bad(text.replace('"version":' + SAVE_VERSION, '"version":"1"'), /unreadable version/);
  bad(text.slice(0, text.length - 40), /not a readable/);

  const doc = JSON.parse(text);
  const mutate = (fn) => { const d = structuredClone(doc); fn(d.state); return JSON.stringify(d); };
  bad(mutate((s) => { s.world.heightV.n = 7; }), /not a readable/);                 // typed array length lies
  bad(mutate((s) => { s.world.size = 48; }), /damaged \(world size mismatch\)/);
  bad(mutate((s) => { delete s.world.occ; }), /damaged \(bad occ grid\)/);
  bad(mutate((s) => { s.calendar.month = 14; }), /damaged \(bad date\)/);
  bad(mutate((s) => { delete s.company; }), /damaged \(bad company\)/);
  bad(mutate((s) => { s.company.ledger.month.push(1); }), /damaged \(bad ledger\.month\)/);
  bad(mutate((s) => { s.net.tileNode = [1, 2]; }), /damaged \(bad network grid\)/);
  bad(mutate((s) => { s.vehicles = {}; }), /damaged \(bad table vehicles\)/);
});

test('the save body is exactly what encodeState writes, and saving never touches the state', () => {
  const sim = busySim({ sandbox: false, tutorial: true, mission: 'm1_first_coaches', difficulty: 'easy' });
  sim.runDays(500);
  const state = sim.state;
  state.net.elevated[77] = [3, 4];
  state.fleet.termOcc['4:1'] = 9;
  state.world.heightV[3] = NaN; // inside a typed array the bytes are kept as they are
  assert.equal(encodeGameState(state), encodeState(state));
  const text = saveGame(state, { name: 'n' });
  assert.ok(text.endsWith(',"state":' + encodeState(state) + '}'));

  // Stray non-finite numbers are written as 0 (never null), wherever they sit; the live state keeps them.
  state.company.money = NaN;
  state.company.ledger.month[3] = Infinity;
  state.towns[1].pop = -Infinity;
  state.news[0].x = NaN;
  const before = state.world.heightV;
  const body = encodeGameState(state);
  assert.equal(body, encodeState(state));
  assert.ok(!/null,"loan"|"money":null/.test(body));
  assert.ok(Number.isNaN(state.company.money) && state.company.ledger.month[3] === Infinity && state.towns[1].pop === -Infinity);
  assert.equal(state.world.heightV, before);
  assert.ok(state.world.heightV instanceof Float32Array && state.dirty.net instanceof Uint32Array);
  const r = loadGame(saveGame(state));
  assert.equal(r.ok, true, r.error);
  assert.equal(r.state.company.money, 0);
  assert.equal(r.state.company.ledger.month[3], 0);
  assert.ok(Number.isNaN(r.state.world.heightV[3]));
  assert.deepEqual(r.state.net.elevated, { 77: [3, 4] });
});

test('loadGame repairs a save from an older build of the same version', () => {
  const state = createState({ size: 32, seed: 3 });
  makeFlatWorld(state);
  // What createState alone produces has none of the fields company adds: the loader supplies them.
  assert.equal(state.company.assets, undefined);
  state.company.ledger.month.length = 15;        // a build with fewer ledger categories
  state.company.ledger.lastYear.length = 15;
  state.company.ledger.yearHistory.push({ year: 1850, totals: [1, 2, 3], money: 5, loan: 0, value: 5 });
  delete state.ids.news;
  delete state.tutorial;
  const r = loadGame(saveGame(state));
  assert.equal(r.ok, true, r.error);
  assert.equal(r.state.company.ledger.month.length, LEDGER_COUNT);
  assert.equal(r.state.company.ledger.lastYear.length, LEDGER_COUNT);
  assert.equal(r.state.company.ledger.yearHistory[0].totals.length, LEDGER_COUNT);
  assert.deepEqual(r.state.company.ledger.yearHistory[0].totals.slice(0, 4), [1, 2, 3, 0]);
  assert.equal(r.state.ids.news, 1);
  assert.deepEqual(r.state.tutorial, { active: false, step: 0, done: false });
  assert.ok(r.state.company.assets && r.state.company.stats);
  // ... and it runs.
  const sim = createSim({ state: r.state, strict: true });
  install(sim);
  sim.start();
  sim.runDays(40);
  assert.equal(sim.state.company.ledger.monthHistory.length, 1);
});

test('migrateState walks the version chain and refuses a gap', () => {
  const table = {
    1: (s) => { s.renamed = s.old; delete s.old; },
    2: (s) => Object.assign({}, s, { extra: s.renamed * 2 }),
  };
  const r = migrateState({ version: 1, old: 21 }, 1, 3, table);
  assert.equal(r.ok, true);
  assert.deepEqual(r.state, { version: 3, renamed: 21, extra: 42 });
  const same = { version: 3 };
  assert.equal(migrateState(same, 3, 3, table).state, same);
  const gap = migrateState({ version: 1 }, 1, 4, table);
  assert.equal(gap.ok, false);
  assert.match(gap.error, /version 3/);
  assert.equal(migrateState({}, SAVE_VERSION, SAVE_VERSION).ok, true, 'the shipped table covers the current version');
});

test('a saved and resumed game continues exactly like the game that kept running', () => {
  for (const options of [
    { seed: 5, sandbox: false, difficulty: 'hard', startYear: 1850, tutorial: true },
    { seed: 9, sandbox: false, mission: 'm1_first_coaches', startYear: 1850, difficulty: 'easy' },
  ]) {
    const a = busySim(options);
    a.exec({ type: 'loan.take', amount: DIFFICULTY[options.difficulty].loanStep });
    // Stop mid-month and mid-scan, with news, achievements, tutorial and mission state in flight.
    a.run(7 * a.state.calendar.ticksPerDay * 30 + 13);
    const text = saveGame(a.state, { name: 'checkpoint' });
    const loaded = loadGame(text);
    assert.equal(loaded.ok, true, loaded.error);
    assert.notEqual(loaded.state, a.state);
    assert.equal(stateHash(loaded.state), stateHash(a.state));

    const b = resume(loaded.state);
    assert.equal(b.state.calendar.tick, a.state.calendar.tick);
    assert.equal(stateHash(b.state), stateHash(a.state), 'installing and starting must not change a loaded state');

    const script = (sim, i) => {
      if (i === 2) sim.exec({ type: 'loan.repay', amount: DIFFICULTY[options.difficulty].loanStep });
      if (i === 3) sim.exec({ type: 'company.rename', name: 'Second Wind' });
      if (i === 4) sim.exec({ type: 'news.markRead' });
      if (i === 5 && sim.state.tutorial.active) sim.exec({ type: 'tutorial.next' });
    };
    for (let i = 0; i < 8; i++) {
      script(a, i); script(b, i);
      a.run(1900 + i * 37); b.run(1900 + i * 37);
      assert.equal(stateHash(b.state), stateHash(a.state), 'diverged in leg ' + i);
    }
    assert.ok(a.state.calendar.year >= 1852, 'the run crossed month and year closes');
    assert.ok(a.state.company.ledger.yearHistory.length >= 2);
    assert.ok(a.state.news.length > 5);
    assert.ok(Object.keys(a.state.achievements).length > 0);
    assert.deepEqual(b.state.company, a.state.company);
    assert.deepEqual(b.state.campaign, a.state.campaign);

    // A second generation save of the resumed game is byte-identical to one of the original.
    assert.equal(saveGame(b.state, { name: 'x' }), saveGame(a.state, { name: 'x' }));
  }
});

test('determinism: the same options and commands give the same state', () => {
  const run = () => {
    const sim = busySim({ seed: 31, sandbox: false, tutorial: true });
    sim.run(3000);
    sim.exec({ type: 'loan.take', amount: 500000 });
    sim.exec({ type: 'tutorial.next' });
    sim.run(9000);
    return stateHash(sim.state);
  };
  assert.equal(run(), run());
});

test('state stays finite and serialisable through years of play', () => {
  const sim = busySim({ sandbox: false, difficulty: 'hard', startYear: 1990 });
  runToYear(sim, 1996);
  assert.doesNotThrow(() => encodeState(sim.state, true), 'no NaN or Infinity anywhere');
  const c = sim.state.company;
  assert.ok(c.ledger.monthHistory.length <= 36);
  assert.equal(c.ledger.yearHistory.length, 6);
  assert.ok(sim.state.news.length <= MAX_NEWS);
  assert.ok(Number.isInteger(c.value));
});

// ---------------------------------------------------------------------------- autosave

test('shouldAutosave policy', () => {
  const sim = makeSim();
  const s = sim.state;
  assert.equal(shouldAutosave(1e6, 5, s), false, 'nothing to save before the first tick');
  sim.run(1);
  assert.equal(shouldAutosave(299, 5, s), false);
  assert.equal(shouldAutosave(300, 5, s), true);
  assert.equal(shouldAutosave(1e6, 0, s), false, '0 = off');
  assert.equal(shouldAutosave(1e6, 5, null), false);
  s.company.bankrupt = true;
  assert.equal(shouldAutosave(1e6, 5, s), false);
  assert.deepEqual(SAVE_SLOTS, ['auto', 'slot1', 'slot2', 'slot3', 'slot4', 'slot5', 'slot6', 'slot7', 'slot8']);
  assert.equal(saveKey('auto'), 'waybound.save.auto');
});

test('createAutosaver: interval, unchanged games are skipped, failures back off and never throw', async () => {
  const sim = makeSim({ startYear: 1900 });
  const state = sim.state;
  const saved = [];
  const auto = createAutosaver({ intervalMinutes: 1, retrySeconds: 10, save: (s, name) => { saved.push([s.calendar.tick, name]); } });
  assert.throws(() => createAutosaver({}), TypeError);
  assert.equal(auto.update(120, state), false, 'tick 0 is never saved');
  assert.equal(auto.update(1, null), false);
  sim.run(3);
  assert.equal(auto.update(0.016, state), true);
  assert.deepEqual(saved, [[3, 'Autosave, 1 Jan 1900']]);
  assert.equal(autosaveName(state), 'Autosave, 1 Jan 1900');
  assert.equal(auto.saves, 1);
  assert.equal(auto.update(59, state), false);
  assert.equal(auto.update(2, state), false, 'nothing changed since the last autosave (paused game)');
  sim.money.spend(LEDGER.CONSTRUCTION, 10);
  assert.equal(auto.update(0.016, state), true, 'a command while paused is a change');
  assert.equal(saved.length, 2);
  auto.setIntervalMinutes(0);
  sim.run(1);
  assert.equal(auto.update(1e5, state), false);
  auto.setIntervalMinutes(1);
  auto.reset();
  assert.equal(auto.update(59, state), false);
  assert.equal(auto.update(1, state), true);

  // Synchronous failure (quota): reported, retried after retrySeconds, then twice that.
  const errors = [];
  let fail = true, calls = 0;
  const flaky = createAutosaver({ intervalMinutes: 1, retrySeconds: 10, onError: (e) => errors.push(e.message),
    save: () => { calls++; if (fail) throw new Error('quota'); } });
  assert.equal(flaky.update(60, state), true);
  assert.deepEqual(errors, ['quota']);
  assert.equal(flaky.failures, 1);
  assert.equal(flaky.update(9, state), false);
  assert.equal(flaky.update(1, state), true);
  assert.equal(flaky.failures, 2);
  assert.equal(flaky.update(19, state), false);
  fail = false;
  assert.equal(flaky.update(1, state), true);
  assert.equal(flaky.failures, 0);
  assert.equal(flaky.saves, 1);
  assert.equal(calls, 3);

  // Asynchronous storage: no second save while one is in flight; a rejection is handled.
  let resolve, reject;
  const names = [];
  const slow = createAutosaver({ intervalMinutes: 1, onSaved: (n) => names.push(n), onError: (e) => errors.push(e.message),
    save: () => new Promise((res, rej) => { resolve = res; reject = rej; }) });
  assert.equal(slow.update(60, state), true);
  sim.run(1);
  assert.equal(slow.update(600, state), false, 'still writing');
  resolve();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(slow.saves, 1);
  assert.equal(names.length, 1);
  sim.run(1);
  assert.equal(slow.update(60, state), true);
  reject(new Error('disk'));
  await Promise.resolve(); await Promise.resolve();
  assert.equal(slow.failures, 1);
  assert.equal(errors.at(-1), 'disk');
});

// ---------------------------------------------------------------------------- performance

test('performance: company work per tick is tiny on a big game and the save is fast', () => {
  const sim = createTestSim({ size: 384, options: { sandbox: false, tutorial: true, mission: 'm1_first_coaches', startYear: 1850 }, install: [install] });
  sim.api.vehicles = fakeVehiclesApi();
  const state = sim.state;
  for (let i = 0; i < 40000; i++) addEdge(state, { type: i % 7, net: i % 3 ? NET.ROAD : NET.RAIL, owner: i % 4 ? OWNER.PLAYER : OWNER.TOWN });
  for (let i = 0; i < 400; i++) addStation(state, i % 2 ? 'bus_stop' : 'train_station', { size: 2, lenTiles: 10 });
  for (let i = 0; i < 300; i++) addVehicle(state, i % 5, 20000, 1 + (i % 60), ['volt', 'alpha', 'alpha']);
  for (let i = 0; i < 60; i++) addLine(state, i % 5, 5);
  for (let i = 0; i < 20; i++) addTown(state, 'T' + i, 1000 + i * 100);
  for (let i = 1; i < 20; i++) state.econ.links.push({ a: i, b: i + 1 });
  for (let i = 1; i <= 80; i++) state.industries[i] = { id: i, level: 1 + (i % 3) };
  state.net.maint[MODE.ROAD] = 500000; state.net.maint[MODE.RAIL] = 900000;
  sim.api.company.init();
  sim.start();
  sim.run(2000); // warm up
  sim.perf.maxTickMs = 0;
  const t0 = performance.now();
  const N = 20000; // about 2.7 game years: many month closes, year closes, scan passes
  sim.run(N);
  const per = (performance.now() - t0) / N;
  assert.ok(per < 0.05, 'average tick with only the company module took ' + per.toFixed(4) + ' ms');
  assert.ok(sim.perf.maxTickMs < 4, 'worst tick ' + sim.perf.maxTickMs.toFixed(3) + ' ms');
  assert.ok(state.company.assets.infra > 0);

  const t1 = performance.now();
  const text = saveGame(state, { name: 'big' });
  const saveMs = performance.now() - t1;
  assert.ok(saveMs < 400, 'saving a large map took ' + saveMs.toFixed(0) + ' ms');
  const t2 = performance.now();
  const meta = peekSave(text);
  assert.ok(performance.now() - t2 < 5, 'peekSave must not parse the state');
  assert.equal(meta.size, 384);
  const t3 = performance.now();
  assert.equal(loadGame(text).ok, true);
  const loadMs = performance.now() - t3;
  assert.ok(loadMs < 600, 'loading a large map took ' + loadMs.toFixed(0) + ' ms');
});
