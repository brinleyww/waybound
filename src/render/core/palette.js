// Colour tables per climate. Pure data: sRGB hex in, linear-light float triplets out (vertex colours and
// uniforms are linear in three.js). Index order of `ground` follows the GROUND enum.

import { GROUND, CLIMATE } from '../../sim/core/constants.js';

function srgbToLinear(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }

/** 0xRRGGBB (sRGB) -> [r, g, b] linear floats. */
export function linearRgb(hex) {
  return [srgbToLinear(((hex >> 16) & 255) / 255), srgbToLinear(((hex >> 8) & 255) / 255), srgbToLinear((hex & 255) / 255)];
}
function table(hexes) {
  const out = new Float32Array(hexes.length * 3);
  for (let i = 0; i < hexes.length; i++) { const c = linearRgb(hexes[i]); out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2]; }
  return out;
}

const G = GROUND;
function groundTable(m) {
  const hexes = new Array(9).fill(0x808080);
  hexes[G.GRASS] = m.grass; hexes[G.DIRT] = m.dirt; hexes[G.SAND] = m.sand; hexes[G.ROCK] = m.rock; hexes[G.SNOW] = m.snow;
  hexes[G.FARMLAND] = m.farm[0]; hexes[G.PAVED] = m.paved; hexes[G.SCRUB] = m.scrub; hexes[G.JUNGLE] = m.jungle;
  return table(hexes);
}

const SOURCES = {
  [CLIMATE.TEMPERATE]: {
    grass: 0x6d9a4a, dirt: 0x8b7452, sand: 0xd8c88e, rock: 0x8a8780, snow: 0xf1f4f6, paved: 0x90908b, scrub: 0x8b9a5c, jungle: 0x437f3d,
    farm: [0xb9aa58, 0x93ad4e, 0xcdb96a, 0x7f9c46],
    cliff: 0x7d7a73, forestFloor: 0x3f6a35, shore: 0xcdbd8a, bedShallow: 0x8fb5a0, bedDeep: 0x1f4a66, skirt: 0x75634a,
    water: 0x3f86a8, waterDeep: 0x1d5478, waterOpacity: 0.78,
    skyZenith: 0x3d7fc9, skyHorizon: 0xbcd6e6, fog: 0xbcd6e6,
    sun: 0xfff2d9, sunIntensity: 2.6, hemiSky: 0xcfe2f5, hemiGround: 0x6b6a50, hemiIntensity: 1.25,
  },
  [CLIMATE.ARID]: {
    grass: 0xa8a35f, dirt: 0xb18b5b, sand: 0xe1c589, rock: 0xa87f5e, snow: 0xf0ebe2, paved: 0x9b948b, scrub: 0xa29a63, jungle: 0x6b8a46,
    farm: [0xc3b062, 0xa7ad58, 0xd6bf74, 0x94a04f],
    cliff: 0x9a6f52, forestFloor: 0x7c8448, shore: 0xdcc28a, bedShallow: 0x9dbfa4, bedDeep: 0x235a6e, skirt: 0x8a6a4a,
    water: 0x4a93a6, waterDeep: 0x226077, waterOpacity: 0.76,
    skyZenith: 0x4a8fd0, skyHorizon: 0xe6d9bd, fog: 0xe6d9bd,
    sun: 0xfff0cf, sunIntensity: 2.9, hemiSky: 0xe3e2d6, hemiGround: 0x8a7350, hemiIntensity: 1.2,
  },
  [CLIMATE.TROPICAL]: {
    grass: 0x57a046, dirt: 0x9b6b46, sand: 0xe9d89e, rock: 0x7c7e77, snow: 0xedf3f3, paved: 0x8f918b, scrub: 0x7ea052, jungle: 0x2f7b37,
    farm: [0x9eb553, 0x79ad49, 0xb8c463, 0x5f9c44],
    cliff: 0x6f7168, forestFloor: 0x2b6331, shore: 0xe2d29a, bedShallow: 0x86cfc0, bedDeep: 0x17506e, skirt: 0x6e5640,
    water: 0x35a0ad, waterDeep: 0x17607f, waterOpacity: 0.74,
    skyZenith: 0x2f86d6, skyHorizon: 0xc2e3e6, fog: 0xc2e3e6,
    sun: 0xfff6e0, sunIntensity: 2.8, hemiSky: 0xcdeaf2, hemiGround: 0x5c7048, hemiIntensity: 1.3,
  },
};

const cache = new Map();

/**
 * @param {number} climate CLIMATE
 * @returns {object} palette: linear tables for vertex colours (`ground`, `farm`, `cliff`, ...) and the raw
 *   sRGB hex values (`hex.*`) for THREE.Color consumers (fog, lights, water uniforms)
 */
export function paletteFor(climate) {
  let p = cache.get(climate);
  if (p) return p;
  const m = SOURCES[climate] || SOURCES[CLIMATE.TEMPERATE];
  p = {
    ground: groundTable(m),
    farm: table(m.farm),
    cliff: linearRgb(m.cliff),
    forestFloor: linearRgb(m.forestFloor),
    shore: linearRgb(m.shore),
    bedShallow: linearRgb(m.bedShallow),
    bedDeep: linearRgb(m.bedDeep),
    skirt: linearRgb(m.skirt),
    waterOpacity: m.waterOpacity,
    sunIntensity: m.sunIntensity,
    hemiIntensity: m.hemiIntensity,
    hex: m,
  };
  cache.set(climate, p);
  return p;
}
