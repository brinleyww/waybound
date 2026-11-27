// The simulation kernel: owns the state, the event bus, the command registry, the ordered system
// list, the calendar and the money primitives. Knows nothing about roads, towns or vehicles: the
// five sim modules plug in through install(sim) (see src/sim/index.js).
//
// No DOM, no three.js, no Math.random, no Date. performance.now() is used ONLY to measure tick
// duration and to enforce the per-frame time budget; it never influences what a tick computes.

import {
  DT, MAX_STEPS_PER_FRAME, TICK_BUDGET_MS, MONTH_DAYS, SPEEDS, DIFFICULTY, ERR, LEDGER_COUNT,
} from './constants.js';
import { Events } from './events.js';
import { Commands, ok, fail, bulldozeCommand } from './commands.js';
import { createState } from './state.js';

const now = typeof performance !== 'undefined' && performance.now ? () => performance.now() : () => 0;

/**
 * @typedef {Object} System
 * @property {string} name      unique
 * @property {number} order     lower runs first (see SPEC tick order table)
 * @property {number} [interval=1] run every `interval` ticks
 * @property {number} [phase=0]    run when tick % interval === phase (spread heavy systems apart)
 * @property {(sim: object, state: object) => void} update
 */

/**
 * Create a simulation.
 * @param {Object} [cfg]
 * @param {number|string} [cfg.seed]   convenience: overrides cfg.options.seed
 * @param {object} [cfg.options]       GameOptions (see state.js normalizeOptions)
 * @param {object} [cfg.state]         an existing (loaded) state to adopt instead of creating one
 * @param {boolean} [cfg.strict=false] rethrow exceptions from command handlers (tests)
 */
export function createSim(cfg = {}) {
  const options = Object.assign({}, cfg.options);
  if (cfg.seed !== undefined) options.seed = cfg.seed;
  const state = cfg.state || createState(options);
  const events = new Events();
  const commands = new Commands();
  /** @type {System[]} */
  const systems = [];
  const startHooks = [];
  let acc = 0;
  let started = false;
  let registered = 0;

  const diff = DIFFICULTY[state.options.difficulty] || DIFFICULTY.medium;

  const sim = {
    state,
    events,
    commands,
    /** Runtime API of each installed module: sim.api.world, .network, .economy, .vehicles, .company */
    api: {},
    systems,
    strict: !!cfg.strict,
    /** Interpolation factor 0..1 between the previous and the current tick, for the renderer. */
    alpha: 1,
    /** Set true to time every system individually (sim.perf.systems). */
    profile: false,
    perf: { tickMs: 0, maxTickMs: 0, lastTickMs: 0, ticks: 0, dropped: 0, systems: {} },
    difficulty: diff,

    on(name, fn) { return events.on(name, fn); },
    once(name, fn) { return events.once(name, fn); },
    off(name, fn) { events.off(name, fn); },
    emit(name, payload) { events.emit(name, payload); },

    /** Execute a command. @param {object} cmd {type, ...payload, dryRun?} @returns {import('./commands.js').CommandResult} */
    exec(cmd) { return commands.exec(sim, cmd); },

    /** Register a tick system. Systems run sorted by (order, registration order). @param {System} sys */
    registerSystem(sys) {
      if (!sys || typeof sys.update !== 'function' || typeof sys.name !== 'string') {
        throw new TypeError('registerSystem: need {name, order, update}');
      }
      if (systems.some((s) => s.name === sys.name)) throw new Error('registerSystem: duplicate system "' + sys.name + '"');
      const s = {
        name: sys.name,
        order: Number.isFinite(sys.order) ? sys.order : 500,
        interval: Math.max(1, sys.interval | 0 || 1),
        phase: 0,
        update: sys.update,
        _seq: registered++,
      };
      s.phase = ((sys.phase | 0) % s.interval + s.interval) % s.interval;
      systems.push(s);
      systems.sort((a, b) => a.order - b.order || a._seq - b._seq);
      sim.perf.systems[s.name] = 0;
      return s;
    },

    /**
     * Register a function to run once in sim.start(), in registration (= module install) order.
     * Use it to rebuild derived, non-serialised caches from the state (new game AND loaded game).
     */
    onStart(fn) { startHooks.push(fn); },

    /** Run the start hooks and emit 'game:start'. Call once, after the world exists / the state is loaded. */
    start() {
      if (started) return;
      started = true;
      for (let i = 0; i < startHooks.length; i++) startHooks[i](sim);
      events.emit('game:start', { loaded: state.calendar.tick > 0 });
    },
    get started() { return started; },

    /** Advance exactly one fixed step (DT), regardless of pause. */
    step() {
      const t0 = now();
      const cal = state.calendar;
      cal.tick++;
      if (cal.tick % cal.ticksPerDay === 0) advanceDay(cal, events);
      const tick = cal.tick;
      if (sim.profile) {
        const ps = sim.perf.systems;
        for (let i = 0; i < systems.length; i++) {
          const s = systems[i];
          if (s.interval !== 1 && tick % s.interval !== s.phase) continue;
          const a = now();
          s.update(sim, state);
          ps[s.name] += (now() - a - ps[s.name]) * 0.05;
        }
      } else {
        for (let i = 0; i < systems.length; i++) {
          const s = systems[i];
          if (s.interval === 1 || tick % s.interval === s.phase) s.update(sim, state);
        }
      }
      const ms = now() - t0;
      const p = sim.perf;
      p.lastTickMs = ms;
      p.tickMs += (ms - p.tickMs) * 0.05;
      if (ms > p.maxTickMs) p.maxTickMs = ms;
      p.ticks++;
    },

    /**
     * Real-time driver for the game loop. Accumulates dt * speed and runs whole fixed steps, at most
     * MAX_STEPS_PER_FRAME and at most TICK_BUDGET_MS of wall time; anything beyond that is dropped
     * (the game slows down instead of spiralling). Updates sim.alpha.
     * @param {number} dtSeconds real seconds since the previous call
     * @returns {number} steps executed
     */
    tick(dtSeconds) {
      const cal = state.calendar;
      if (cal.paused || cal.speed <= 0 || !(dtSeconds > 0)) return 0;
      if (dtSeconds > 0.25) dtSeconds = 0.25;
      acc += dtSeconds * cal.speed;
      let steps = 0;
      const t0 = now();
      while (acc >= DT) {
        if (steps >= MAX_STEPS_PER_FRAME || (steps > 0 && now() - t0 > TICK_BUDGET_MS)) {
          sim.perf.dropped += Math.floor(acc / DT);
          acc = acc % DT;
          break;
        }
        sim.step();
        acc -= DT;
        steps++;
        if (cal.paused) { acc = 0; break; } // a tick paused the game (bankruptcy, mission end)
      }
      sim.alpha = acc / DT;
      return steps;
    },

    /** Run n fixed steps synchronously (tests, fast-forward). Ignores pause and speed. */
    run(n) { for (let i = 0; i < n; i++) sim.step(); },
    /** Run whole calendar days synchronously. */
    runDays(days) { sim.run(Math.round(days * state.calendar.ticksPerDay)); },

    /** Seconds of sim time per tick. */
    dt: DT,

    /** Money primitives. The ONLY way any module changes company money or the ledger. */
    money: {
      /** Construction / purchase price for a base (1850, medium) price. @returns {number} whole crowns */
      price(base) { return Math.round(base * diff.cost * state.company.inflation); },
      /** Income for a base amount. */
      income(base) { return Math.round(base * diff.income * state.company.inflation); },
      /** Running / upkeep cost for a base amount (may be fractional per charge; not rounded). */
      running(base) { return base * diff.running * state.company.inflation; },
      /** Can the player pay this now? Always true in sandbox and for amounts <= 0. */
      canAfford(amount) { return amount <= 0 || state.options.sandbox || state.company.money >= amount; },
      /** Pay `amount` (>= 0) booked under a LEDGER category. Never fails: callers check canAfford first. */
      spend(category, amount) {
        if (!(amount > 0)) { if (amount < 0) sim.money.earn(category, -amount); return; }
        const c = state.company;
        c.money -= amount; c.ledger.month[category] -= amount; c.ledger.year[category] -= amount; c.moneyVer++;
      },
      /** Receive `amount` (>= 0) booked under a LEDGER category. */
      earn(category, amount) {
        if (!(amount > 0)) { if (amount < 0) sim.money.spend(category, -amount); return; }
        const c = state.company;
        c.money += amount; c.ledger.month[category] += amount; c.ledger.year[category] += amount; c.moneyVer++;
      },
    },
  };

  // ------------------------------------------------------------------ built-in commands
  commands.register('game.setSpeed', (_sim, cmd) => {
    const speed = Number(cmd.speed);
    if (!SPEEDS.includes(speed)) return fail(ERR.BAD_ARGS);
    if (cmd.dryRun) return ok();
    const cal = state.calendar;
    if (speed === 0) cal.paused = true;
    else { cal.speed = speed; cal.paused = false; }
    events.emit('game:speed', { speed: cal.speed, paused: cal.paused });
    return ok({ speed: cal.speed, paused: cal.paused });
  });
  commands.register('game.pause', (_sim, cmd) => {
    if (cmd.dryRun) return ok();
    const cal = state.calendar;
    cal.paused = cmd.paused === undefined ? !cal.paused : !!cmd.paused;
    if (!cal.paused) acc = 0;
    events.emit('game:speed', { speed: cal.speed, paused: cal.paused });
    return ok({ speed: cal.speed, paused: cal.paused });
  });
  commands.register('bulldoze', bulldozeCommand);

  if (state.company.ledger.month.length !== LEDGER_COUNT) {
    throw new Error('createSim: state ledger does not match LEDGER_COUNT (old save? migrate first)');
  }
  return sim;
}

/** Advance the calendar by one day and emit calendar events (day, then month, then year). */
function advanceDay(cal, events) {
  cal.day++;
  cal.dom++;
  let newMonth = false, newYear = false;
  const endedMonth = cal.month, endedYear = cal.year;
  if (cal.dom > MONTH_DAYS[cal.month]) {
    cal.dom = 1; cal.month++; newMonth = true;
    if (cal.month > 11) { cal.month = 0; cal.year++; newYear = true; }
  }
  events.emit('calendar:day', cal);
  if (newMonth) events.emit('calendar:month', { year: cal.year, month: cal.month, endedYear, endedMonth });
  if (newYear) events.emit('calendar:year', { year: cal.year, endedYear });
}

/**
 * Round-robin helper for staggered work: which slice [start, end) of `count` items to process on
 * this tick so that every item is visited exactly once per `period` ticks.
 * Usage: const s = sliceStart(tick, n, period), e = sliceEnd(tick, n, period); for (i = s; i < e; i++) ...
 */
export function sliceStart(tick, count, period) { return Math.floor(((tick % period) * count) / period); }
export function sliceEnd(tick, count, period) { return Math.floor((((tick % period) + 1) * count) / period); }
