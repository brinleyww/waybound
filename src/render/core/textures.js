// Small procedural canvas textures, made on first use and shared by name (core.texture(name)).
// Everything tiles, so each can repeat over any surface. Total GPU cost of the whole set: under 0.5 MB.
//
//   'noise'  128 px  three independent smooth noise fields in r, g, b (water shimmer, clouds, ground detail)
//   'grain'   64 px  fine grey speckle around mid grey (asphalt, gravel, roofs: multiply at low strength)
//   'blob'    32 px  soft round alpha falloff (smoke puffs, glows, blob shadows)
//   'hatch'   32 px  diagonal stripes in alpha (ghost and overlay fills)
//   'white'    1 px  opaque white (placeholder map)

import { hash2 } from '../../shared/noise.js';

/** Value noise that repeats every `period` lattice cells, 0..1. */
function tileNoise(seed, x, y, period) {
  const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const x0 = ((xi % period) + period) % period, y0 = ((yi % period) + period) % period;
  const x1 = (x0 + 1) % period, y1 = (y0 + 1) % period;
  const a = hash2(seed, x0, y0), b = hash2(seed, x1, y0), c = hash2(seed, x0, y1), d = hash2(seed, x1, y1);
  const top = a + (b - a) * u, bot = c + (d - c) * u;
  return (top + (bot - top) * v) / 4294967296;
}

/** Three octaves of tileNoise, 0..1 with most values in 0.25..0.75. */
function tileFbm(seed, x, y, period) {
  return tileNoise(seed, x, y, period) * 0.55 + tileNoise(seed + 17, x * 2, y * 2, period * 2) * 0.3
    + tileNoise(seed + 31, x * 4, y * 4, period * 4) * 0.15;
}

function canvasOf(size, paint) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  paint(img.data, size);
  ctx.putImageData(img, 0, 0);
  return c;
}

const PAINTERS = {
  noise(d, size) {
    const cells = 8, k = cells / size;
    for (let y = 0, o = 0; y < size; y++) {
      for (let x = 0; x < size; x++, o += 4) {
        d[o] = tileFbm(101, x * k, y * k, cells) * 255;
        d[o + 1] = tileFbm(211, x * k, y * k, cells) * 255;
        d[o + 2] = tileFbm(307, x * k, y * k, cells) * 255;
        d[o + 3] = 255;
      }
    }
  },
  grain(d, size) {
    for (let y = 0, o = 0; y < size; y++) {
      for (let x = 0; x < size; x++, o += 4) {
        const fine = (hash2(977, x, y) & 255) / 255, soft = tileNoise(431, x / 8, y / 8, size / 8);
        const v = 128 + (fine - 0.5) * 70 + (soft - 0.5) * 60;
        d[o] = d[o + 1] = d[o + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
        d[o + 3] = 255;
      }
    }
  },
  blob(d, size) {
    const h = (size - 1) / 2;
    for (let y = 0, o = 0; y < size; y++) {
      for (let x = 0; x < size; x++, o += 4) {
        const r = Math.hypot(x - h, y - h) / h;
        const a = r >= 1 ? 0 : (1 - r * r) * (1 - r * r);
        d[o] = d[o + 1] = d[o + 2] = 255;
        d[o + 3] = a * 255;
      }
    }
  },
  hatch(d, size) {
    for (let y = 0, o = 0; y < size; y++) {
      for (let x = 0; x < size; x++, o += 4) {
        const t = ((x + y) % 8) / 8, edge = Math.abs(t - 0.5) * 2;
        d[o] = d[o + 1] = d[o + 2] = 255;
        d[o + 3] = edge < 0.45 ? 255 : edge < 0.6 ? 255 * (0.6 - edge) / 0.15 : 0;
      }
    }
  },
  white(d) { d[0] = d[1] = d[2] = d[3] = 255; },
};
const SIZES = { noise: 128, grain: 64, blob: 32, hatch: 32, white: 1 };
/** Textures that hold data or masks rather than colour. */
const LINEAR_DATA = { noise: true, grain: true };

/** @param {object} THREE */
export function createTextures(THREE) {
  const made = new Map();
  return {
    /** @param {string} name @returns {object|null} THREE.CanvasTexture shared by every caller, null for unknown names */
    get(name) {
      let t = made.get(name);
      if (t) return t;
      if (!PAINTERS[name]) return null;
      t = new THREE.CanvasTexture(canvasOf(SIZES[name], PAINTERS[name]));
      t.name = name;
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.colorSpace = LINEAR_DATA[name] ? THREE.NoColorSpace : THREE.SRGBColorSpace;
      t.generateMipmaps = SIZES[name] > 1;
      t.minFilter = SIZES[name] > 1 ? THREE.LinearMipmapLinearFilter : THREE.NearestFilter;
      t.magFilter = SIZES[name] > 1 ? THREE.LinearFilter : THREE.NearestFilter;
      made.set(name, t);
      return t;
    },
    dispose() {
      for (const t of made.values()) t.dispose();
      made.clear();
    },
  };
}
