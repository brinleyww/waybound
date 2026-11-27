// sim/company - money, loans, ledger, company value, bankruptcy, inflation, news, achievements,
// campaign missions, tutorial, save container and autosave policy.
// Contract: SPEC.md sections 3.7 (state.company/news/achievements/campaign/tutorial), 4.3 (system 600 and
// the calendar listeners), 6.6 (commands), 8.5 (sim.api.company + static exports), 11 (save format).
//
// Files: format.js (money/date text), finance.js (state defaults, ledger arithmetic, asset scan),
// missions.js, achievements.js, tutorial.js (data + conditions), save.js, autosave.js.

import {
  ERR, NEWS, MAX_NEWS, LEDGER, LEDGER_COUNT, MODE_COUNT, BANKRUPT_MONTHS, INFLATION_PER_YEAR, REFUND_FACTOR, END_YEAR,
  allocId, ok, fail,
} from '../core/index.js';
import {
  formatMoney, formatMoneyShort, formatDate, formatMonth, dateOfDay, dayOfDate, formatDay, formatDays,
} from './format.js';
import {
  MAX_MONTH_HISTORY, TRAIT, ensureCompanyState, ledgerTotal, ledgerIncome, operatingProfit, ledgerSummary,
  edgeBaseValue, stationBaseValue, depotBaseValue, scanBudget, scanAssets, scanAssetsNow,
} from './finance.js';
import {
  MISSIONS, MEDALS, missionById, missionOptions, medalForYear, medalRank, createCampaignState, objectiveTarget,
  objectiveValue, largestLinkedGroup, emptyProfile, mergeProfile, missionUnlocked,
} from './missions.js';
import { ACHIEVEMENTS, ACHIEVEMENT_CHECKS, achievementIndex } from './achievements.js';
import { TUTORIAL_STEPS, TUTORIAL_RULES, TUTORIAL_EVENTS } from './tutorial.js';
import {
  SAVE_FORMAT, MIGRATIONS, migrateState, validateState, encodeGameState, saveGame, loadGame, peekSave, exportFileName,
} from './save.js';
import { SAVE_SLOTS, saveKey, shouldAutosave, autosaveName, createAutosaver } from './autosave.js';

export {
  formatMoney, formatMoneyShort, formatDate, formatMonth, dateOfDay, dayOfDate, formatDay, formatDays,
  MAX_MONTH_HISTORY, TRAIT, ensureCompanyState, ledgerTotal, ledgerIncome, operatingProfit, ledgerSummary,
  edgeBaseValue, stationBaseValue, depotBaseValue,
  MISSIONS, MEDALS, missionById, missionOptions, medalForYear, medalRank, objectiveValue, objectiveTarget,
  largestLinkedGroup, emptyProfile, mergeProfile, missionUnlocked,
  ACHIEVEMENTS, achievementIndex, TUTORIAL_STEPS,
  SAVE_FORMAT, MIGRATIONS, migrateState, validateState, encodeGameState, saveGame, loadGame, peekSave, exportFileName,
  SAVE_SLOTS, saveKey, shouldAutosave, autosaveName, createAutosaver,
};

/**
 * @typedef {Object} Objective
 * @property {string} id
 * @property {string} text            shown in the mission panel, e.g. 'Deliver 400 t of coal to the steel mill'
 * @property {'deliver'|'connect'|'population'|'profit'|'money'|'value'|'lines'} type   see objectiveValue() in missions.js
 * @property {number} [cargo]         deliver: CARGO id (pax = 0)
 * @property {number} [amount]        target value (units, towns, residents, crowns, count)
 * @property {string[]} [towns]       connect/population: restrict to these town names
 * @property {number} [mode]          lines: only lines of this MODE
 * @property {'largest'|'total'} [scope]  population: one town (default) or all towns together
 *
 * @typedef {Object} ScriptEntry      timed mission event, fired once when the date is reached
 * @property {number} year
 * @property {number} month           0..11
 * @property {string} news            text posted to the news feed
 * @property {number} [grant]         crowns paid to the company (start-year crowns; booked as LEDGER.OTHER)
 *
 * @typedef {Object} Mission
 * @property {string} id
 * @property {number} order           position in the campaign list
 * @property {string} title
 * @property {number} year            start year
 * @property {string} brief           briefing text, paragraphs separated by a blank line
 * @property {object} options         GameOptions overrides (seed, size, climate, startYear, difficulty, ...)
 * @property {{money?:number, loan?:number}|null} start   opening balance overrides applied by init()
 * @property {Objective[]} objectives all must be met to win; a met objective stays met
 * @property {{gold:number, silver:number, bronze:number}} medals   win by the END of that year for the medal
 * @property {number} deadline        the mission fails when this year ends unwon (won after the bronze year = no medal)
 * @property {ScriptEntry[]} script   in date order
 * @property {string|null} requires   mission id that must be won first, or null
 *
 * @typedef {Object} CampaignState    state.campaign (null in free play)
 * @property {string} mission
 * @property {{id:string, done:boolean, value:number, target:number}[]} objectives
 * @property {'active'|'won'|'failed'} status
 * @property {''|'bronze'|'silver'|'gold'} medal
 * @property {number} doneYear        year the last objective was met (0 while active)
 * @property {number} scriptAt        index of the next Mission.script entry to fire
 *
 * @typedef {Object} Achievement
 * @property {string} id
 * @property {string} title
 * @property {string} text
 *
 * @typedef {Object} TutorialStep
 * @property {string} id
 * @property {string} title
 * @property {string} text            what to do, 1-3 sentences
 * @property {string} focus           UI anchor to highlight: 'menu.road' | 'menu.rail' | 'menu.stations' |
 *                                    'window.lines' | 'window.depot' | 'hud.speed' | 'hud.money' | '' (none)
 *
 * @typedef {Object} NewsItem         state.news[i]
 * @property {number} id
 * @property {number} tick
 * @property {number} year
 * @property {number} month
 * @property {number} dom
 * @property {string} kind            NEWS
 * @property {string} text
 * @property {{kind:string, id:number|string}|null} ref  'vehicle'|'station'|'town'|'industry'|'line'|'model'
 * @property {number} x               world position to jump to, or -1
 * @property {number} z
 * @property {boolean} read
 *
 * @typedef {Object} SaveMeta
 * @property {string} name            slot label typed by the player
 * @property {string} savedAt         ISO timestamp supplied by the caller (the sim never reads the clock)
 * @property {number} year
 * @property {number} month
 * @property {number} money
 * @property {number} size
 * @property {number} climate
 * @property {string|null} mission
 * @property {string} company
 * @property {number} dom
 * @property {number} tick
 * @property {string} difficulty
 * @property {boolean} sandbox
 */

/**
 * @typedef {Object} CompanyApi
 * @property {() => void} init                  new game only: mission setup when state.options.mission, opening news
 * @property {() => string} dateText            e.g. '12 Mar 1854'
 * @property {(day:number) => string} dayText    the date of a calendar day number (vehicle.bought, ...)
 * @property {() => number} value               company value now: money - loan + resale of vehicles + 50% of infrastructure
 * @property {() => {loan:number, maxLoan:number, step:number, interest:number}} loanInfo
 * @property {(kind:string, text:string, ref?:object|null, x?:number, z?:number) => NewsItem} post
 *   append a news item (also what the 'news' event does), trim to MAX_NEWS, emit 'news:added'
 * @property {() => {def:Mission, state:CampaignState}|null} mission
 * @property {() => {step:TutorialStep, index:number, total:number}|null} tutorial   null when inactive or finished
 * @property {() => {def:Achievement, unlocked:boolean, year:number}[]} achievements
 * @property {(year:number) => number} inflationAt   price index for a year relative to the start year
 * @property {() => number} unreadNews
 * @property {() => number} monthsToBankruptcy   month ends left before bankruptcy, or -1 when solvent
 * @property {() => {infra:number, vehicles:number}} assets   priced infrastructure refund value and fleet resale value
 */

const NAME_MAX = 40;
/** A negative balance is charged at the loan rate plus this (yearly), so an overdraft is never cheaper than a loan. */
export const OVERDRAFT_EXTRA = 0.04;
const WATCH_INTERVAL = 5;

function firstParagraph(text) {
  const i = text.indexOf('\n\n');
  return i < 0 ? text : text.slice(0, i);
}

/** @param {object} sim */
export function install(sim) {
  const state = sim.state;
  ensureCompanyState(state);
  const diff = sim.difficulty;

  const modelLookup = (key) => {
    const v = sim.api.vehicles;
    return v && v.modelByKey ? v.modelByKey(key) : null;
  };

  // ---------------------------------------------------------------------------------- news
  function post(kind, text, ref = null, x = -1, z = -1) {
    const cal = state.calendar;
    const item = {
      id: allocId(state, 'news'), tick: cal.tick, year: cal.year, month: cal.month, dom: cal.dom,
      kind: typeof kind === 'string' && kind ? kind : NEWS.INFO,
      text: String(text),
      ref: ref && typeof ref === 'object' && ref.kind !== undefined && ref.id !== undefined ? { kind: ref.kind, id: ref.id } : null,
      x: Number.isFinite(x) ? x : -1,
      z: Number.isFinite(z) ? z : -1,
      read: false,
    };
    const news = state.news;
    news.push(item);
    if (news.length > MAX_NEWS) news.splice(0, news.length - MAX_NEWS);
    sim.emit('news:added', item);
    return item;
  }
  sim.on('news', (p) => { if (p && p.text) post(p.kind, p.text, p.ref, p.x, p.z); });

  // ---------------------------------------------------------------------------------- value
  function computeValue() {
    const c = state.company, a = c.assets;
    return Math.round(c.money - c.loan + a.vehicles + REFUND_FACTOR * sim.money.price(a.infra));
  }

  function creditLeft() { return Math.max(0, state.company.maxLoan - state.company.loan); }

  // ---------------------------------------------------------------------------------- campaign
  /** @param {'won'|'failed'} status @param {number} year the year the result counts for (medals) */
  function endMission(status, year) {
    const camp = state.campaign;
    if (!camp || camp.status !== 'active') return;
    const def = missionById(camp.mission);
    camp.status = status;
    if (status === 'won') {
      camp.doneYear = year;
      camp.medal = def ? medalForYear(def, camp.doneYear) : '';
    }
    const title = def ? def.title : camp.mission;
    const text = status === 'won'
      ? 'Mission complete: ' + title + (camp.medal ? '. You earned the ' + camp.medal + ' medal.' : '. Finished after the last medal year.')
      : 'Mission failed: ' + title + '.';
    post(NEWS.MISSION, text);
    sim.emit('mission:ended', { status: camp.status, medal: camp.medal });
    if (camp.medal === 'gold') checkAchievement(achievementIndex('gold_medal'));
    if (!state.calendar.paused) sim.exec({ type: 'game.pause', paused: true });
  }

  function evalObjectives(year) {
    const camp = state.campaign;
    const def = missionById(camp.mission);
    if (!def) return;
    let open = 0;
    for (let i = 0; i < camp.objectives.length; i++) {
      const o = camp.objectives[i], d = def.objectives[i];
      if (!d) continue;
      o.value = objectiveValue(d, state);
      if (!o.done && o.value >= o.target) {
        o.done = true;
        post(NEWS.MISSION, 'Objective met: ' + d.text + '.');
        sim.emit('mission:objective', { id: o.id, done: true });
      }
      if (!o.done) open++;
    }
    if (open === 0) endMission('won', year);
  }

  function runScript() {
    const camp = state.campaign;
    const def = missionById(camp.mission);
    if (!def) return;
    const cal = state.calendar, script = def.script;
    while (camp.scriptAt < script.length) {
      const e = script[camp.scriptAt];
      if (cal.year < e.year || (cal.year === e.year && cal.month < e.month)) break;
      camp.scriptAt++;
      if (e.grant > 0) sim.money.earn(LEDGER.OTHER, Math.round(e.grant * state.company.inflation));
      post(e.grant > 0 ? NEWS.FINANCE : NEWS.MISSION, e.news);
    }
  }

  // ---------------------------------------------------------------------------------- achievements
  function unlock(index) {
    const def = ACHIEVEMENTS[index];
    state.achievements[def.id] = { year: state.calendar.year, tick: state.calendar.tick };
    post(NEWS.ACHIEVEMENT, 'Achievement unlocked: ' + def.title + '. ' + def.text);
    sim.emit('achievement:unlocked', { id: def.id });
  }

  function checkAchievement(index) {
    if (state.achievements[ACHIEVEMENTS[index].id]) return;
    if (ACHIEVEMENT_CHECKS[index](state)) unlock(index);
  }

  // ---------------------------------------------------------------------------------- tutorial
  function advanceTutorial() {
    const t = state.tutorial;
    if (!t.active) return;
    t.step++;
    if (t.step >= TUTORIAL_STEPS.length) {
      t.step = TUTORIAL_STEPS.length;
      t.active = false;
      t.done = true;
      sim.emit('tutorial:step', { index: t.step, id: 'done' });
    } else {
      sim.emit('tutorial:step', { index: t.step, id: TUTORIAL_STEPS[t.step].id });
    }
  }

  function checkTutorial() {
    const t = state.tutorial;
    const rule = TUTORIAL_RULES[t.step];
    if (rule && rule.state && rule.state(state)) advanceTutorial();
  }

  for (const name of TUTORIAL_EVENTS) {
    sim.on(name, (payload) => {
      const t = state.tutorial;
      if (!t.active) return;
      const rule = TUTORIAL_RULES[t.step];
      if (rule && rule.event === name && (!rule.match || rule.match(payload, state))) advanceTutorial();
    });
  }
  // State rules are also checked after every player command, so steps complete while the game is
  // paused (the watch system does not run then, and the tutorial says building while paused is fine).
  sim.on('command:done', () => { if (state.tutorial.active) checkTutorial(); });

  // ---------------------------------------------------------------------------------- model news
  function alreadyAnnounced(kind, model) {
    const news = state.news, year = state.calendar.year;
    for (let i = news.length - 1; i >= 0; i--) {
      const n = news[i];
      if (n.year !== year) break;
      if (n.kind !== kind) continue;
      if ((n.ref && n.ref.kind === 'model' && n.ref.id === model.key) || n.text.indexOf(model.name) >= 0) return true;
    }
    return false;
  }

  // Runs once per year, a day after the year turned, so anything the vehicles module posts on the
  // year change itself is already in the feed and is not repeated.
  function announceModels() {
    const stats = state.company.stats, year = state.calendar.year;
    const models = sim.api.vehicles && sim.api.vehicles.models;
    if (models) {
      for (let i = 0; i < models.length; i++) {
        const m = models[i];
        if (m.yearFrom > stats.modelYear && m.yearFrom <= year && m.yearTo >= year) {
          if (!alreadyAnnounced(NEWS.VEHICLE_NEW, m)) post(NEWS.VEHICLE_NEW, 'New model available: ' + m.name + '.', { kind: 'model', id: m.key });
        } else if (m.yearTo >= stats.modelYear && m.yearTo < year) {
          if (!alreadyAnnounced(NEWS.INFO, m)) post(NEWS.INFO, m.name + ' is no longer built. Vehicles in service keep running.', { kind: 'model', id: m.key });
        }
      }
    }
    stats.modelYear = year;
  }

  // ---------------------------------------------------------------------------------- watch (order 600)
  function watch() {
    const cal = state.calendar, c = state.company;
    const run = (cal.tick / WATCH_INTERVAL) | 0;
    scanAssets(state, scanBudget(state), modelLookup);

    const camp = state.campaign;
    if (camp && camp.status === 'active') {
      runScript();
      if ((run & 3) === 0) evalObjectives(cal.year);
    }

    const n = ACHIEVEMENTS.length;
    checkAchievement((run * 2) % n);
    checkAchievement((run * 2 + 1) % n);

    if (state.tutorial.active) checkTutorial();
    if (c.stats.modelYear < cal.year && (cal.dom >= 2 || cal.month > 0)) announceModels();
  }
  sim.registerSystem({ name: 'company.watch', order: 600, interval: WATCH_INTERVAL, update: watch });

  // ---------------------------------------------------------------------------------- month and year close
  function goBankrupt() {
    const c = state.company;
    c.bankrupt = true;
    post(NEWS.FINANCE, c.name + ' is bankrupt. The creditors have taken the keys.');
    endMission('failed', state.calendar.year);
    if (!state.calendar.paused) sim.exec({ type: 'game.pause', paused: true });
    sim.emit('company:bankrupt', {});
  }

  function checkSolvency() {
    const c = state.company;
    if (state.options.sandbox || c.bankrupt) return;
    if (c.money >= 0) {
      c.negativeMonths = 0;
      c.stats.overdrawn = false;
      return;
    }
    // "No loan headroom": even borrowing up to the limit would not bring the balance back above zero.
    if (c.money + creditLeft() >= 0) {
      c.negativeMonths = 0;
      if (!c.stats.overdrawn) {
        c.stats.overdrawn = true;
        post(NEWS.WARNING, 'The company account is overdrawn by ' + formatMoney(-c.money) + '. Take a loan or cut costs before the credit runs out.');
      }
      return;
    }
    c.negativeMonths++;
    if (c.negativeMonths >= BANKRUPT_MONTHS) { goBankrupt(); return; }
    const left = BANKRUPT_MONTHS - c.negativeMonths;
    post(NEWS.WARNING, 'The account is overdrawn beyond the credit limit. Bankruptcy in ' + left + (left === 1 ? ' month' : ' months') + ' unless the balance recovers.');
  }

  const monthPayload = { year: 0, month: 0 };
  function closeMonth(year, month) {
    const c = state.company, L = c.ledger, maint = state.net.maint;
    for (let m = 0; m < MODE_COUNT; m++) {
      const base = maint[m];
      if (base > 0) {
        const amount = Math.round(sim.money.running(base / 12));
        if (amount > 0) sim.money.spend(LEDGER.MAINT_ROAD + m, amount);
      }
    }
    if (c.loan > 0) {
      const interest = Math.round(c.loan * c.interest / 12);
      if (interest > 0) sim.money.spend(LEDGER.INTEREST, interest);
    }
    if (c.money < 0 && !state.options.sandbox && !c.bankrupt) {
      const fee = Math.round(-c.money * (c.interest + OVERDRAFT_EXTRA) / 12);
      if (fee > 0) sim.money.spend(LEDGER.INTEREST, fee);
    }
    c.value = computeValue();

    const totals = new Array(LEDGER_COUNT);
    for (let i = 0; i < LEDGER_COUNT; i++) { totals[i] = L.month[i]; L.lastMonth[i] = L.month[i]; L.month[i] = 0; }
    L.monthHistory.push({ year, month, totals, money: c.money, loan: c.loan, value: c.value });
    if (L.monthHistory.length > MAX_MONTH_HISTORY) L.monthHistory.splice(0, L.monthHistory.length - MAX_MONTH_HISTORY);
    c.moneyVer++;

    checkSolvency();
    monthPayload.year = year; monthPayload.month = month;
    sim.emit('company:month', monthPayload);
  }

  function closeYear(year) {
    const c = state.company, L = c.ledger, stats = c.stats;
    const totals = new Array(LEDGER_COUNT);
    for (let i = 0; i < LEDGER_COUNT; i++) { totals[i] = L.year[i]; L.lastYear[i] = L.year[i]; L.year[i] = 0; }
    L.yearHistory.push({ year, totals, money: c.money, loan: c.loan, value: c.value });

    const profit = Math.round(operatingProfit(totals));
    stats.profitStreak = profit > 0 ? stats.profitStreak + 1 : 0;
    if (profit > stats.bestProfit) stats.bestProfit = profit;
    const active = ledgerIncome(totals) !== 0 || profit !== 0;
    if (active) {
      post(NEWS.FINANCE, year + ' closed with an operating ' + (profit >= 0 ? 'profit of ' + formatMoney(profit) : 'loss of ' + formatMoney(-profit)) + '.');
      const income = ledgerIncome(totals), interest = -totals[LEDGER.INTEREST];
      if (income > 0 && interest > income * 0.25) {
        post(NEWS.WARNING, 'Loan interest took ' + Math.round(100 * interest / income) + '% of the income of ' + year + '. Repaying part of the loan would help.');
      }
    }

    if (year === END_YEAR) {
      post(NEWS.INFO, 'The year ' + END_YEAR + ' is over: ' + (END_YEAR + 1 - c.founded) + ' years of ' + c.name + ', worth ' + formatMoney(c.value) + ' today. The timetable has no last page; play on for as long as you like.');
    }

    // Prices, running costs and income all follow the index (sim.money); so does the credit limit.
    c.inflation *= 1 + INFLATION_PER_YEAR;
    const step = diff.loanStep;
    c.maxLoan = Math.max(c.maxLoan, Math.round(diff.maxLoan * c.inflation / step) * step);
    c.moneyVer++;

    // What stands at the turn of the year counts for the year that just ended: a yearly result is
    // only known now, and it must earn the medal of its own year, not of the next one.
    const camp = state.campaign;
    if (camp && camp.status === 'active') {
      evalObjectives(year);
      const def = missionById(camp.mission);
      if (camp.status === 'active' && def && year >= def.deadline) endMission('failed', year);
    }
    sim.emit('company:year', { year });
  }

  sim.on('calendar:month', (p) => closeMonth(p.endedYear, p.endedMonth));
  sim.on('calendar:year', (p) => closeYear(p.endedYear));

  // ---------------------------------------------------------------------------------- api
  /** @type {CompanyApi} */
  const api = {
    init() {
      ensureCompanyState(state);
      const c = state.company, cal = state.calendar;
      c.founded = cal.year;
      c.stats.modelYear = cal.year;
      const def = state.options.mission ? missionById(state.options.mission) : null;
      if (def) {
        state.campaign = createCampaignState(def);
        if (def.start) {
          if (def.start.loan !== undefined) c.loan = Math.min(def.start.loan, c.maxLoan);
          if (def.start.money !== undefined) c.money = def.start.money;
          c.moneyVer++;
        }
        post(NEWS.MISSION, def.title + '. ' + firstParagraph(def.brief));
      } else {
        post(NEWS.INFO, c.name + ' opens for business on ' + formatDate(cal) + ' with ' + formatMoney(c.money) + ' in the bank.');
      }
      scanAssetsNow(state, modelLookup);
      c.value = computeValue();
    },
    dateText: () => formatDate(state.calendar),
    dayText: (day) => formatDay(state.options.startYear, day),
    value: computeValue,
    loanInfo: () => ({ loan: state.company.loan, maxLoan: state.company.maxLoan, step: diff.loanStep, interest: state.company.interest }),
    post,
    mission() {
      const camp = state.campaign;
      if (!camp) return null;
      const def = missionById(camp.mission);
      return def ? { def, state: camp } : null;
    },
    tutorial() {
      const t = state.tutorial;
      if (!t.active || t.step < 0 || t.step >= TUTORIAL_STEPS.length) return null;
      return { step: TUTORIAL_STEPS[t.step], index: t.step, total: TUTORIAL_STEPS.length };
    },
    achievements: () => ACHIEVEMENTS.map((def) => {
      const got = state.achievements[def.id];
      return { def, unlocked: !!got, year: got ? got.year : 0 };
    }),
    inflationAt: (year) => Math.pow(1 + INFLATION_PER_YEAR, Math.max(0, year - state.options.startYear)),
    unreadNews() {
      const news = state.news;
      let n = 0;
      for (let i = 0; i < news.length; i++) if (!news[i].read) n++;
      return n;
    },
    monthsToBankruptcy() {
      const c = state.company;
      if (state.options.sandbox || c.bankrupt || c.money >= 0 || c.money + creditLeft() >= 0) return -1;
      return Math.max(0, BANKRUPT_MONTHS - c.negativeMonths);
    },
    assets() {
      const a = state.company.assets;
      return { infra: Math.round(REFUND_FACTOR * sim.money.price(a.infra)), vehicles: Math.round(a.vehicles) };
    },
  };
  sim.api.company = api;

  sim.onStart(() => { ensureCompanyState(state); });

  // ---------------------------------------------------------------------------------- commands (SPEC 6.6)
  function loanAmount(cmd) {
    const amount = Number(cmd.amount), step = diff.loanStep;
    return Number.isFinite(amount) && amount > 0 && amount % step === 0 ? amount : 0;
  }
  const stepText = () => 'Loans move in steps of ' + formatMoney(diff.loanStep);

  sim.commands.register('loan.take', (_s, cmd) => {
    const c = state.company, amount = loanAmount(cmd);
    if (!amount) return fail(ERR.BAD_ARGS, stepText());
    if (c.bankrupt) return fail(ERR.INVALID, 'The company is bankrupt');
    if (c.loan + amount > c.maxLoan) return fail(ERR.LIMIT, 'Loan limit reached');
    if (cmd.dryRun) return ok({ loan: c.loan + amount });
    c.loan += amount; c.money += amount; c.moneyVer++;
    if (c.loan >= c.maxLoan && !c.stats.creditWarned) {
      c.stats.creditWarned = true;
      post(NEWS.WARNING, 'The credit limit of ' + formatMoney(c.maxLoan) + ' is reached. The bank will lend no more.');
    }
    sim.emit('company:loan', { loan: c.loan });
    return ok({ loan: c.loan });
  });

  sim.commands.register('loan.repay', (_s, cmd) => {
    const c = state.company;
    let amount = loanAmount(cmd);
    if (!amount) return fail(ERR.BAD_ARGS, stepText());
    if (!(c.loan > 0)) return fail(ERR.NOTHING, 'There is no loan to repay');
    if (amount > c.loan) amount = c.loan;
    if (cmd.dryRun) return ok({ loan: c.loan - amount });
    if (c.money < amount && !state.options.sandbox) return fail(ERR.NO_MONEY, 'Not enough money to repay ' + formatMoney(amount));
    c.loan -= amount; c.money -= amount; c.moneyVer++;
    if (c.loan < c.maxLoan) c.stats.creditWarned = false;
    if (c.loan === 0) { c.stats.loanCleared = true; checkAchievement(achievementIndex('debt_free')); }
    sim.emit('company:loan', { loan: c.loan });
    return ok({ loan: c.loan });
  });

  sim.commands.register('company.rename', (_s, cmd) => {
    const c = state.company;
    let name = null, color = null;
    if (cmd.name !== undefined) {
      if (typeof cmd.name !== 'string') return fail(ERR.BAD_ARGS);
      name = cmd.name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
      if (!name) return fail(ERR.BAD_ARGS, 'The company needs a name');
    }
    if (cmd.color !== undefined) {
      color = Number(cmd.color);
      if (!Number.isInteger(color) || color < 0 || color > 0xffffff) return fail(ERR.BAD_ARGS);
    }
    if (name === null && color === null) return fail(ERR.BAD_ARGS);
    if (cmd.dryRun) return ok();
    if (name !== null) c.name = name;
    if (color !== null) c.color = color;
    c.moneyVer++;
    return ok({ name: c.name, color: c.color });
  });

  sim.commands.register('news.markRead', (_s, cmd) => {
    const news = state.news;
    let count = 0;
    if (cmd.id === undefined) {
      if (cmd.dryRun) return ok();
      for (let i = 0; i < news.length; i++) if (!news[i].read) { news[i].read = true; count++; }
      return ok({ count });
    }
    for (let i = news.length - 1; i >= 0; i--) {
      if (news[i].id !== cmd.id) continue;
      if (cmd.dryRun) return ok();
      if (!news[i].read) { news[i].read = true; count = 1; }
      return ok({ count });
    }
    return fail(ERR.NOT_FOUND);
  });

  sim.commands.register('tutorial.next', (_s, cmd) => {
    if (!state.tutorial.active) return fail(ERR.NOTHING, 'The tutorial is not running');
    if (cmd.dryRun) return ok();
    advanceTutorial();
    return ok({ step: state.tutorial.step, done: state.tutorial.done });
  });

  sim.commands.register('tutorial.skip', (_s, cmd) => {
    const t = state.tutorial;
    if (!t.active) return fail(ERR.NOTHING, 'The tutorial is not running');
    if (cmd.dryRun) return ok();
    t.active = false; t.done = true;
    sim.emit('tutorial:step', { index: TUTORIAL_STEPS.length, id: 'skipped' });
    return ok({ step: t.step, done: true });
  });

  // Extra to the contract: lets the help window run the tutorial again in a game in progress.
  sim.commands.register('tutorial.restart', (_s, cmd) => {
    if (cmd.dryRun) return ok();
    const t = state.tutorial;
    t.active = true; t.step = 0; t.done = false;
    sim.emit('tutorial:step', { index: 0, id: TUTORIAL_STEPS[0].id });
    return ok({ step: 0, done: false });
  });

  sim.commands.register('cheat.money', (_s, cmd) => {
    if (!state.options.sandbox) return fail(ERR.NOT_AVAILABLE, 'Only in sandbox games');
    const amount = Math.round(Number(cmd.amount));
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1e10) return fail(ERR.BAD_ARGS);
    if (cmd.dryRun) return ok();
    if (amount > 0) sim.money.earn(LEDGER.OTHER, amount);
    else sim.money.spend(LEDGER.OTHER, -amount);
    return ok({ money: state.company.money });
  });
}
