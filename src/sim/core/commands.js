// Command registry. Every mutation of the game state that is not part of the tick goes through
//   sim.exec({ type: 'road.build', ...payload, dryRun?: boolean }) -> CommandResult
//
// Handler contract (see SPEC.md section 6):
//   handler(sim, cmd) -> CommandResult
//   1. validate everything first; on failure return fail(code) WITHOUT having mutated anything
//   2. compute cost (positive = the player pays, negative = refund), already passed through
//      sim.money.price()
//   3. if cmd.dryRun: return ok({cost, preview?, ...}) WITHOUT mutating state, the rng or id counters
//   4. unless cmd.owner === OWNER.TOWN: if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, {cost})
//   5. mutate, charge with sim.money.spend(category, cost) (or earn for refunds), bump versions,
//      mark dirty chunks, emit events, return ok({cost, ...ids of what was created})

import { ERR, ERR_TEXT, OCC, TFLAG } from './constants.js';

/**
 * @typedef {Object} CommandResult
 * @property {boolean} ok
 * @property {number} cost            crowns charged (or that would be charged); negative = refund; 0 on failure unless known
 * @property {string} [error]         ERR code when !ok
 * @property {string} [message]       human readable reason when !ok
 * @property {object} [preview]       ghost geometry (see SPEC "Preview"), present on dryRun and on failures where possible
 */

/** Success result. @param {object} [extra] merged in (cost defaults to 0) @returns {CommandResult} */
export function ok(extra) {
  const r = { ok: true, cost: 0 };
  if (extra) Object.assign(r, extra);
  return r;
}

/**
 * Failure result. @param {string} error ERR code @param {string|null} [message] @param {object} [extra]
 * @returns {CommandResult}
 */
export function fail(error, message, extra) {
  const r = { ok: false, cost: 0, error, message: message || ERR_TEXT[error] || error };
  if (extra) Object.assign(r, extra);
  return r;
}

export class Commands {
  constructor() {
    /** @type {Map<string, (sim:object, cmd:object) => CommandResult>} */
    this.handlers = new Map();
    /** @type {Map<number|string, (sim:object, tx:number, ty:number, dryRun:boolean, cmd:object) => object>} */
    this.bulldozers = new Map();
  }

  /**
   * Register the handler of a command type. Throws on duplicates so two modules cannot silently
   * claim the same command.
   * @param {string} type @param {(sim:object, cmd:object) => CommandResult} handler
   */
  register(type, handler) {
    if (typeof handler !== 'function') throw new TypeError('Commands.register: handler must be a function');
    if (this.handlers.has(type)) throw new Error('Commands.register: duplicate handler for "' + type + '"');
    this.handlers.set(type, handler);
  }

  has(type) { return this.handlers.has(type); }
  types() { return Array.from(this.handlers.keys()).sort(); }

  /**
   * Register what the generic `bulldoze` command does for one kind of tile content.
   * key: an OCC value, or 'forest' (unoccupied tile with trees), or 'elevated' (unoccupied tile with
   * a bridge above). fn(sim, tx, ty, dryRun, cmd) -> { ok, cost, error?, key? } where `key` identifies
   * a multi-tile entity (e.g. 'station:12') so a rectangle bulldoze counts it once.
   */
  registerBulldozer(key, fn) {
    if (this.bulldozers.has(key)) throw new Error('Commands.registerBulldozer: duplicate for ' + key);
    this.bulldozers.set(key, fn);
  }

  /** @param {object} sim @param {object} cmd @returns {CommandResult} */
  exec(sim, cmd) {
    if (!cmd || typeof cmd.type !== 'string') return fail(ERR.BAD_ARGS, 'Command needs a type');
    const handler = this.handlers.get(cmd.type);
    if (!handler) return fail(ERR.UNKNOWN_COMMAND, 'Unknown command: ' + cmd.type);
    let result;
    if (sim.strict) {
      result = handler(sim, cmd);
    } else {
      try {
        result = handler(sim, cmd);
      } catch (e) {
        if (typeof console !== 'undefined') console.error('[sim] command "' + cmd.type + '" threw', e);
        return fail(ERR.EXCEPTION, String((e && e.message) || e));
      }
    }
    if (!result || typeof result.ok !== 'boolean') {
      const msg = 'Command "' + cmd.type + '" returned no result';
      if (sim.strict) throw new Error(msg);
      return fail(ERR.EXCEPTION, msg);
    }
    if (result.cost === undefined) result.cost = 0;
    if (result.ok && !cmd.dryRun) sim.events.emit('command:done', { cmd, result });
    return result;
  }
}

/**
 * Built-in generic bulldoze: { type:'bulldoze', tx, ty, tx2?, ty2?, dryRun? } over an inclusive tile
 * rectangle. Dispatches each tile to the bulldozer registered for what is there.
 * Result: { ok, cost (sum, negative = net refund), removed (count), errors: {code: count}, error? }.
 * ok is true when at least one thing was (or would be) removed.
 */
export function bulldozeCommand(sim, cmd) {
  const world = sim.state.world, n = world.size;
  const ax = cmd.tx | 0, ay = cmd.ty | 0;
  const bx = cmd.tx2 === undefined ? ax : cmd.tx2 | 0, by = cmd.ty2 === undefined ? ay : cmd.ty2 | 0;
  const x0 = Math.max(0, Math.min(ax, bx)), x1 = Math.min(n - 1, Math.max(ax, bx));
  const y0 = Math.max(0, Math.min(ay, by)), y1 = Math.min(n - 1, Math.max(ay, by));
  if (x1 < x0 || y1 < y0) return fail(ERR.OUT_OF_BOUNDS);
  const dry = !!cmd.dryRun;
  const reg = sim.commands.bulldozers;
  const seen = dry ? new Set() : null;
  const errors = {};
  const tiles = [];
  let cost = 0, removed = 0, firstError = null;
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const ti = ty * n + tx;
      const occ = world.occ[ti];
      let fn = null;
      if (occ !== OCC.NONE) fn = reg.get(occ);
      else if (world.tflags[ti] & TFLAG.BRIDGE_ABOVE) fn = reg.get('elevated');
      else if (world.forest[ti] > 0) fn = reg.get('forest');
      else continue;
      if (!fn) { errors[ERR.INVALID] = (errors[ERR.INVALID] || 0) + 1; firstError = firstError || ERR.INVALID; continue; }
      const r = fn(sim, tx, ty, dry, cmd);
      if (!r || !r.ok) {
        const code = (r && r.error) || ERR.INVALID;
        errors[code] = (errors[code] || 0) + 1;
        firstError = firstError || code;
        continue;
      }
      if (seen && r.key !== undefined) {
        if (seen.has(r.key)) { tiles.push(ti); continue; }
        seen.add(r.key);
      }
      cost += r.cost || 0;
      removed++;
      tiles.push(ti);
    }
  }
  if (removed === 0) return fail(firstError || ERR.NOTHING, null, { errors, removed: 0 });
  return ok({ cost, removed, errors, preview: { tiles, bad: [], segs: [], boxes: [] } });
}
