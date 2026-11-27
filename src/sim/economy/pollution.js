// The emissions field (state.econ.pollution): one float per cell of POLLUTION_CELL x POLLUTION_CELL
// tiles. Vehicles, industries and towns add to it; system 450 decays and spreads one row per tick.

import { TILE, POLLUTION_CELL } from '../core/index.js';
import { EMIT_SCALE, POLLUTION_TAU_DAYS, POLLUTION_DIFFUSE } from './data.js';

const CELL_M = TILE * POLLUTION_CELL;

export function createPollution(ctx) {
  const { state } = ctx;
  const econ = state.econ, cal = state.calendar;

  /** Add pollution at a world position. O(1). */
  function add(x, z, amount) {
    const cps = econ.pollutionCells, cx = Math.floor(x / CELL_M), cy = Math.floor(z / CELL_M);
    if (cx >= 0 && cy >= 0 && cx < cps && cy < cps && amount > 0) econ.pollution[cy * cps + cx] += amount * EMIT_SCALE;
  }

  /** System 450: decay and diffuse one row of cells (every cell is visited once per `cps` ticks). */
  function update() {
    const cps = econ.pollutionCells, p = econ.pollution;
    const row = econ.pollRow < cps ? econ.pollRow : 0;
    econ.pollRow = row + 1 < cps ? row + 1 : 0;
    // A cell is visited every cps ticks; both rates are per calendar day so map size does not matter.
    const days = cps / cal.ticksPerDay;
    const keep = Math.exp(-days / POLLUTION_TAU_DAYS);
    const mix = Math.min(0.25, POLLUTION_DIFFUSE * days);
    const base = row * cps, up = row > 0 ? base - cps : base, down = row < cps - 1 ? base + cps : base;
    for (let cx = 0; cx < cps; cx++) {
      const i = base + cx, v = p[i];
      const around = (p[up + cx] + p[down + cx] + p[cx > 0 ? i - 1 : i] + p[cx < cps - 1 ? i + 1 : i]) * 0.25;
      if (v === 0 && around === 0) continue;
      const next = (v + (around - v) * mix) * keep;
      p[i] = next < 1e-5 ? 0 : next;
    }
  }

  return { add, update };
}
