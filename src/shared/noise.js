// Stateless integer hashing and value noise. Deterministic (integer math + Math.floor only), usable
// by worldgen (sim) and by the renderer for per-tile visual variation without touching the sim rng.

/** 32-bit hash of (seed, x, y). @returns {number} uint32 */
export function hash2(seed, x, y) {
  let h = (seed | 0) ^ Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}
/** Hash to a float in [0, 1). */
export function hash01(seed, x, y) { return hash2(seed, x, y) / 4294967296; }
/** 32-bit hash of a single integer. */
export function hash1(seed, n) { return hash2(seed, n, 0x9e3779b9); }
/** Hash of a string to uint32 (FNV-1a), e.g. to turn a typed seed into a number. */
export function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/** Smooth 2D value noise in [-1, 1]. Period-free, lattice spacing 1. */
export function valueNoise2(seed, x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = x - xi, fy = y - yi;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const a = hash2(seed, xi, yi), b = hash2(seed, xi + 1, yi);
  const c = hash2(seed, xi, yi + 1), d = hash2(seed, xi + 1, yi + 1);
  const top = a + (b - a) * u, bot = c + (d - c) * u;
  return (top + (bot - top) * v) / 2147483648 - 1;
}

/**
 * Fractal Brownian motion of valueNoise2, normalised to roughly [-1, 1].
 * @param {number} seed @param {number} x @param {number} y
 * @param {number} [octaves=5] @param {number} [lacunarity=2] @param {number} [gain=0.5]
 */
export function fbm2(seed, x, y, octaves = 5, lacunarity = 2, gain = 0.5) {
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise2(seed + o * 1013, x * freq, y * freq);
    norm += amp; amp *= gain; freq *= lacunarity;
  }
  return sum / norm;
}

/** Ridged multifractal in [0, 1] (sharp mountain ridges). */
export function ridged2(seed, x, y, octaves = 5, lacunarity = 2, gain = 0.5) {
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let o = 0; o < octaves; o++) {
    const n = 1 - Math.abs(valueNoise2(seed + o * 7919, x * freq, y * freq));
    sum += amp * n * n; norm += amp; amp *= gain; freq *= lacunarity;
  }
  return sum / norm;
}
