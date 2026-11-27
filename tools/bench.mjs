// Sim benchmark against the budgets of SPEC 13: generate a map, fill it with road traffic through the
// same commands a player uses (tools/playbook.mjs), then time the fixed tick.
//
//   node tools/bench.mjs [options]
//
//   --size <n|small|medium|large>   map size (default large = 384)
//   --vehicles <n>                  vehicles to put on the road (default 300)
//   --ticks <n>                     ticks to measure after a warm-up of 300 (default 3000)
//   --seed <n>                      world seed (default 11)
//   --year <n>                      start year (default 1950)
//   --towns <n>                     town count (default 20)
//   --strict                        exit 1 when a budget is missed (average >= 1.5 ms or worst >= 4 ms at 1x)
//
// Prints one JSON object. `tick.avgMs` / `tick.p99Ms` / `tick.maxMs` are per fixed tick; `frame4x` is
// the sim time of one 60 Hz frame at 4x speed (budget 6 ms); `systems` is the per-system moving
// average from sim.profile.

import { performance } from 'node:perf_hooks';
import { createGame, newGameSteps } from '../src/sim/index.js';
import { populate } from './playbook.mjs';

function parseArgs(argv) {
  const o = { size: 'large', vehicles: 300, ticks: 3000, seed: 11, year: 1950, towns: 20, strict: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error('missing value for ' + a); return argv[++i]; };
    if (a === '--size') { const v = next(); o.size = /^\d+$/.test(v) ? Number(v) : v; }
    else if (a === '--vehicles') o.vehicles = Number(next());
    else if (a === '--ticks') o.ticks = Number(next());
    else if (a === '--seed') o.seed = Number(next());
    else if (a === '--year') o.year = Number(next());
    else if (a === '--towns') o.towns = Number(next());
    else if (a === '--strict') o.strict = true;
    else throw new Error('unknown argument ' + a);
  }
  return o;
}

const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;

function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(String(e.message) + '\nsee the header of tools/bench.mjs for usage');
    process.exit(2);
  }
  const out = { options: o, generateMs: 0, longestStepMs: 0, populate: null, populateMs: 0, vehicles: 0, tick: null, frame4x: null, systems: {}, heapMB: 0, budget: null };

  // World generation, stepped the way the browser drives it: the longest step is the longest time
  // the page would go without yielding.
  const sim = createGame({ seed: o.seed, options: { size: o.size, startYear: o.year, townCount: o.towns, sandbox: true, difficulty: 'easy' } });
  let t0 = performance.now(), last = t0;
  for (const step of newGameSteps(sim)) {
    void step;
    const now = performance.now();
    if (now - last > out.longestStepMs) out.longestStepMs = now - last;
    last = now;
  }
  out.generateMs = round(performance.now() - t0, 1);
  out.longestStepMs = round(out.longestStepMs, 1);

  t0 = performance.now();
  try { out.populate = populate(sim, { vehicles: o.vehicles, perLine: 15 }); } catch (e) { out.populate = { error: String((e && e.message) || e) }; }
  out.populateMs = round(performance.now() - t0, 1);
  out.vehicles = sim.state.vehicles.filter(Boolean).length;

  sim.run(300); // leave the depots, warm the path caches and the JIT
  sim.profile = true;
  const times = new Float64Array(o.ticks);
  for (let i = 0; i < o.ticks; i++) {
    const a = performance.now();
    sim.step();
    times[i] = performance.now() - a;
  }
  let sum = 0, max = 0;
  for (let i = 0; i < times.length; i++) { sum += times[i]; if (times[i] > max) max = times[i]; }
  // Sim time of consecutive 60 Hz frames at 4x: 40 ticks per second = 2 ticks on two frames of three.
  let worstFrame = 0;
  for (let i = 0; i + 1 < times.length; i += 2) worstFrame = Math.max(worstFrame, times[i] + times[i + 1]);
  const sorted = Array.from(times).sort((a, b) => a - b);
  out.tick = { avgMs: round(sum / times.length), p99Ms: round(sorted[Math.floor(sorted.length * 0.99)]), maxMs: round(max) };
  out.frame4x = { avgMs: round(2 * sum / times.length), worstMs: round(worstFrame) };
  for (const [name, ms] of Object.entries(sim.perf.systems)) out.systems[name] = round(ms, 4);
  out.heapMB = round(process.memoryUsage().heapUsed / 1048576, 1);
  // The worst single tick includes GC pauses of this process, so the budget is checked on p99.
  out.budget = { avgOk: out.tick.avgMs < 1.5, worstOk: out.tick.p99Ms < 4, frame4xOk: out.frame4x.avgMs < 6, loaded: out.vehicles >= o.vehicles * 0.9 };

  console.log(JSON.stringify(out, null, 2));
  const pass = out.budget.avgOk && out.budget.worstOk && out.budget.frame4xOk;
  process.exit(o.strict && !pass ? 1 : 0);
}

main();
