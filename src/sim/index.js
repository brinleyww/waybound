// Sim composition root (architect-owned; do not edit from module folders).
// Wires the five sim modules into a kernel in the fixed install order and defines the new-game and
// load-game sequences. Runs unchanged in Node and in the browser.

import { createSim } from './core/sim.js';
import { install as installWorld } from './world/index.js';
import { install as installNetwork } from './network/index.js';
import { install as installEconomy } from './economy/index.js';
import { install as installVehicles } from './vehicles/index.js';
import { install as installCompany } from './company/index.js';

/** Install order = start-hook order = default system registration order. */
export const MODULES = Object.freeze([
  ['world', installWorld],
  ['network', installNetwork],
  ['economy', installEconomy],
  ['vehicles', installVehicles],
  ['company', installCompany],
]);

/**
 * Create a sim with all modules installed. Nothing is generated and sim.start() is not called.
 * @param {Object} [cfg]
 * @param {number|string} [cfg.seed]
 * @param {object} [cfg.options]  GameOptions
 * @param {object} [cfg.state]    loaded state to adopt
 * @param {boolean} [cfg.strict]
 */
export function createGame(cfg = {}) {
  const sim = createSim(cfg);
  for (const [name, install] of MODULES) {
    install(sim);
    if (!sim.api[name]) throw new Error('sim module "' + name + '" did not set sim.api.' + name);
  }
  return sim;
}

function* runInit(api, name, base, span) {
  if (!api || typeof api[name] !== 'function') return;
  const r = api[name]();
  if (r && typeof r.next === 'function') {
    for (const p of r) {
      yield { phase: (p && p.phase) || name, progress: base + span * Math.min(1, Math.max(0, (p && p.progress) || 0)) };
    }
  }
}

/**
 * New-game sequence as a generator so the browser can yield between steps and show progress.
 * Yields { phase: string, progress: 0..1 }. After it completes the sim is started and playable.
 *   world.generate()  ->  network.init()  ->  economy.init()  ->  vehicles.init()  ->  company.init()  ->  sim.start()
 * @param {object} sim from createGame()
 */
export function* newGameSteps(sim) {
  yield { phase: 'terrain', progress: 0 };
  yield* runInit(sim.api.world, 'generate', 0, 0.6);
  yield { phase: 'network', progress: 0.6 };
  yield* runInit(sim.api.network, 'init', 0.6, 0.02);
  yield { phase: 'towns', progress: 0.62 };
  yield* runInit(sim.api.economy, 'init', 0.62, 0.3);
  yield { phase: 'vehicles', progress: 0.92 };
  yield* runInit(sim.api.vehicles, 'init', 0.92, 0.02);
  yield { phase: 'company', progress: 0.94 };
  yield* runInit(sim.api.company, 'init', 0.94, 0.04);
  sim.start();
  yield { phase: 'done', progress: 1 };
}

/**
 * Synchronous new game (Node tests, window.__game.newGame in automation).
 * @param {Object} [cfg] same as createGame
 * @returns {object} started sim
 */
export function newGame(cfg = {}) {
  const sim = createGame(cfg);
  // eslint-disable-next-line no-unused-vars
  for (const _ of newGameSteps(sim)) { /* drain */ }
  return sim;
}

/**
 * Adopt a loaded state (already decoded and migrated by company.loadGame) and start it.
 * @param {object} state @param {Object} [cfg]
 * @returns {object} started sim
 */
export function resumeGame(state, cfg = {}) {
  const sim = createGame(Object.assign({}, cfg, { state }));
  sim.start();
  return sim;
}
