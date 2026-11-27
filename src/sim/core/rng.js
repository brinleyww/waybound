// Seeded PRNG (sfc32). The generator state is a plain {a,b,c,d} object of int32 so it lives inside
// the game state and round-trips through JSON. All sim randomness MUST come from state.rng (or a
// fork of it) - never Math.random.

/** @typedef {{a:number,b:number,c:number,d:number}} Rng */

/** @param {number} seed uint32 @returns {Rng} */
export function rngCreate(seed) {
  const r = { a: 0x9e3779b9 | 0, b: 0x243f6a88 | 0, c: 0xb7e15162 | 0, d: (seed | 0) ^ 0x5bd1e995 };
  for (let i = 0; i < 16; i++) rngU32(r);
  return r;
}

/** Next uint32. */
export function rngU32(r) {
  const t = (((r.a + r.b) | 0) + r.d) | 0;
  r.d = (r.d + 1) | 0;
  r.a = r.b ^ (r.b >>> 9);
  r.b = (r.c + (r.c << 3)) | 0;
  r.c = (r.c << 21) | (r.c >>> 11);
  r.c = (r.c + t) | 0;
  return t >>> 0;
}

/** Float in [0, 1). */
export function rngFloat(r) { return rngU32(r) / 4294967296; }
/** Integer in [0, n). */
export function rngInt(r, n) { return Math.floor(rngFloat(r) * n); }
/** Float in [lo, hi). */
export function rngRange(r, lo, hi) { return lo + rngFloat(r) * (hi - lo); }
/** Integer in [lo, hi] inclusive. */
export function rngIntRange(r, lo, hi) { return lo + Math.floor(rngFloat(r) * (hi - lo + 1)); }
/** True with probability p. */
export function rngChance(r, p) { return rngFloat(r) < p; }
/** Random element (undefined for an empty array). */
export function rngPick(r, arr) { return arr.length ? arr[Math.floor(rngFloat(r) * arr.length)] : undefined; }
/** Index chosen with probability proportional to weights[i] (>= 0). -1 when all weights are 0. */
export function rngWeighted(r, weights) {
  let total = 0;
  for (let i = 0; i < weights.length; i++) total += weights[i];
  if (total <= 0) return -1;
  let x = rngFloat(r) * total;
  for (let i = 0; i < weights.length; i++) { x -= weights[i]; if (x < 0) return i; }
  return weights.length - 1;
}
/** In-place Fisher-Yates shuffle. */
export function rngShuffle(r, arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rngFloat(r) * (i + 1));
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}
/**
 * Independent child stream derived from the parent's current state and a salt, WITHOUT advancing the
 * parent. Worldgen uses forks so that adding draws in one phase does not shift every later phase.
 * @param {Rng} r @param {number} salt @returns {Rng}
 */
export function rngFork(r, salt) {
  return rngCreate((r.a ^ Math.imul(r.b, 0x85ebca6b) ^ Math.imul(r.c, 0xc2b2ae35) ^ Math.imul(salt | 0, 0x27d4eb2d)) >>> 0);
}
/** Approximate normal(0,1) (sum of 4 uniforms). */
export function rngGauss(r) { return (rngFloat(r) + rngFloat(r) + rngFloat(r) + rngFloat(r) - 2) * 1.7320508; }
