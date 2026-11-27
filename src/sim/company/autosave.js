// Autosave policy. Nothing here touches storage or the clock: the caller (main.js) passes the real
// seconds that went by and a `save` function.

import { formatDate } from './format.js';

/** Slots of the storage adapter (SPEC 10.8). */
export const SAVE_SLOTS = Object.freeze(['auto', 'slot1', 'slot2', 'slot3', 'slot4', 'slot5', 'slot6', 'slot7', 'slot8']);
export function saveKey(slot) { return 'waybound.save.' + slot; }

/**
 * Should an autosave happen now?
 * @param {number} secondsSinceLast real seconds since the last autosave
 * @param {number} intervalMinutes  setting (0 = off)
 * @param {object} state
 */
export function shouldAutosave(secondsSinceLast, intervalMinutes, state) {
  return intervalMinutes > 0 && !!state && !state.company.bankrupt && state.calendar.tick > 0
    && secondsSinceLast >= intervalMinutes * 60;
}

/** Slot label of an autosave: 'Autosave, 12 Mar 1854'. */
export function autosaveName(state) { return 'Autosave, ' + formatDate(state.calendar); }

/**
 * Autosave scheduler around an injected save function.
 *
 *   const auto = createAutosaver({ intervalMinutes: app.settings.autosaveMinutes, save: (state, name) => app.storage.save('auto', name) });
 *   // once per frame, between sim ticks:
 *   auto.update(dt, app.sim.state);
 *
 * Behaviour: saves when the interval has passed and the game changed since the last autosave (a
 * paused, untouched game is not written again). A failing save (exception or rejected promise, e.g.
 * storage quota) never throws: `onError` is told, and the next attempt waits `retrySeconds` times the
 * number of failures in a row (capped at the interval).
 *
 * @param {Object} cfg
 * @param {(state:object, name:string) => (void|Promise<*>)} cfg.save
 * @param {number} [cfg.intervalMinutes=5]
 * @param {number} [cfg.retrySeconds=30]
 * @param {(error:*) => void} [cfg.onError]
 * @param {(name:string) => void} [cfg.onSaved]
 */
export function createAutosaver(cfg) {
  if (!cfg || typeof cfg.save !== 'function') throw new TypeError('createAutosaver: need a save function');
  let interval = cfg.intervalMinutes === undefined ? 5 : Math.max(0, Number(cfg.intervalMinutes) || 0);
  const retry = cfg.retrySeconds > 0 ? cfg.retrySeconds : 30;
  let elapsed = 0, lastTick = -1, lastMoneyVer = -1, busy = false;

  const auto = {
    /** Saves that failed in a row. */
    failures: 0,
    /** Autosaves written since creation. */
    saves: 0,
    get intervalMinutes() { return interval; },
    get secondsSinceLast() { return elapsed; },
    /** Change the setting (0 = off). */
    setIntervalMinutes(minutes) { interval = Math.max(0, Number(minutes) || 0); },
    /** Restart the countdown (after a manual save or when another game is attached). */
    reset() { elapsed = 0; auto.failures = 0; lastTick = -1; lastMoneyVer = -1; },
    /**
     * @param {number} dtSeconds real seconds since the previous call
     * @param {object|null} state current game state, or null in the menu
     * @returns {boolean} true when a save was started by this call
     */
    update(dtSeconds, state) {
      if (!state || !(interval > 0)) return false;
      if (dtSeconds > 0) elapsed += dtSeconds;
      if (busy || !shouldAutosave(elapsed, interval, state)) return false;
      const tick = state.calendar.tick, moneyVer = state.company.moneyVer;
      if (tick === lastTick && moneyVer === lastMoneyVer) return false;
      const name = autosaveName(state);
      const done = () => {
        busy = false; elapsed = 0; auto.failures = 0; auto.saves++; lastTick = tick; lastMoneyVer = moneyVer;
        if (cfg.onSaved) cfg.onSaved(name);
      };
      const failed = (err) => {
        busy = false; auto.failures++;
        elapsed = Math.max(0, interval * 60 - retry * auto.failures);
        if (cfg.onError) cfg.onError(err);
      };
      busy = true;
      try {
        const r = cfg.save(state, name);
        if (r && typeof r.then === 'function') r.then(done, failed);
        else done();
      } catch (err) {
        failed(err);
      }
      return true;
    },
  };
  return auto;
}
