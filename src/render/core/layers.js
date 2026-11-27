// Data-layer overlay: one N x N RGBA texture (one texel per tile) that the terrain shader blends over the
// ground. Painted on the CPU a few rows per frame, uploaded once per finished pass, repainted only while a
// layer is shown and its inputs changed. 'flows' and 'lines' are drawn by render-entities: for those the
// ground is only dimmed a little so the 3D overlays read well.

import { LAYERS, OCC, WATER, GROUND, ZONE, BUILD_MAX_SLOPE } from '../../sim/core/constants.js';
import { POLLUTION_CELL } from '../../sim/core/state.js';

const PAINTED = { height: 1, slope: 1, landuse: 1, catchment: 1, emissions: 1 };
const DIMMED = { flows: 1, lines: 1 };
const CRISP = { slope: 1, landuse: 1, catchment: 1 };
const EMISSIONS_REFRESH_S = 1.5;
const POLL_S = 0.4;
const MIX = 0.86;

// Colour stops: value, r, g, b (sRGB bytes).
const HEIGHT_RAMP = [0, 104, 168, 104, 25, 158, 196, 106, 70, 222, 208, 124, 130, 196, 150, 98, 210, 150, 120, 112, 320, 246, 246, 244];
const DEPTH_RAMP = [0, 120, 176, 200, 6, 70, 130, 184, 40, 26, 62, 120];
const SLOPE_RAMP = [0, 70, 172, 92, BUILD_MAX_SLOPE, 232, 206, 80, 7, 226, 110, 60, 14, 150, 44, 52];
const EMIT_RAMP = [0, 250, 226, 110, 0.35, 244, 150, 60, 0.7, 208, 70, 70, 1.2, 120, 44, 110];

const LAND = {
  road: [112, 112, 118], rail: [78, 64, 56], station: [246, 214, 72], depot: [206, 178, 116], industry: [196, 92, 150],
  object: [150, 150, 150], water: [78, 128, 178],
  zone: { [ZONE.RES]: [72, 186, 172], [ZONE.COM]: [112, 124, 232], [ZONE.IND]: [236, 152, 62] },
  ground: {
    [GROUND.GRASS]: [176, 204, 152], [GROUND.DIRT]: [176, 150, 116], [GROUND.SAND]: [226, 212, 160], [GROUND.ROCK]: [156, 152, 146],
    [GROUND.SNOW]: [244, 246, 248], [GROUND.FARMLAND]: [214, 196, 108], [GROUND.PAVED]: [168, 166, 160], [GROUND.SCRUB]: [182, 186, 132],
    [GROUND.JUNGLE]: [120, 176, 112],
  },
  forest: [52, 120, 66],
};
const CATCH = [[22, 26, 34, 120], [84, 204, 124, 168], [64, 172, 236, 184], [176, 124, 244, 200]];

let rampR = 0, rampG = 0, rampB = 0;
function ramp(stops, v) {
  const last = stops.length - 4;
  if (v <= stops[0]) { rampR = stops[1]; rampG = stops[2]; rampB = stops[3]; return; }
  for (let i = 0; i < last; i += 4) {
    if (v < stops[i + 4]) {
      const t = (v - stops[i]) / (stops[i + 4] - stops[i]);
      rampR = stops[i + 1] + (stops[i + 5] - stops[i + 1]) * t;
      rampG = stops[i + 2] + (stops[i + 6] - stops[i + 2]) * t;
      rampB = stops[i + 3] + (stops[i + 7] - stops[i + 3]) * t;
      return;
    }
  }
  rampR = stops[last + 1]; rampG = stops[last + 2]; rampB = stops[last + 3];
}

/**
 * @param {object} THREE
 * @param {object} o { emit(name, payload): app.bus emitter }
 */
export function createLayers(THREE, o) {
  const blank = new THREE.DataTexture(new Uint8Array(4), 1, 1, THREE.RGBAFormat);
  blank.needsUpdate = true;

  let sim = null, state = null, world = null, n = 0;
  let data = null, texture = blank;
  let shown = 'none';          // layer whose pixels are on the GPU
  let job = null;              // { id, row } while a pass is being painted
  let builtSig = -1, sinceBuilt = 0, sincePoll = 0, forced = false;

  function signature(id) {
    const v = state.ver;
    if (id === 'height' || id === 'slope') return v.terrain;
    if (id === 'landuse') return v.terrain * 3 + v.forest * 5 + v.road * 7 + v.rail * 11 + v.stations * 13 + v.depots * 17 + v.buildings * 19 + v.industries * 23;
    if (id === 'catchment') return v.stations * 3 + v.terrain;
    return 0;
  }

  function catchmentGrid() {
    const net = sim.api && sim.api.network;
    if (!net || !net.catchmentGrid) return null;
    const g = net.catchmentGrid();
    return g && g.length === n * n ? g : null;
  }

  function paintRows(id, y0, y1, extra) {
    const s = n + 1, hv = world.heightV, water = world.water, waterY = world.waterY;
    for (let ty = y0; ty < y1; ty++) {
      let p = ty * n * 4;
      for (let tx = 0; tx < n; tx++, p += 4) {
        const ti = ty * n + tx, vi = ty * s + tx;
        const a = hv[vi], b = hv[vi + 1], c = hv[vi + s], d = hv[vi + s + 1];
        let r = 0, g = 0, bl = 0, al = 0;
        if (id === 'height') {
          const h = (a + b + c + d) * 0.25;
          if (water[ti] !== WATER.NONE && waterY[ti] > h) ramp(DEPTH_RAMP, waterY[ti] - h);
          else ramp(HEIGHT_RAMP, h - world.seaLevel);
          // A contour every 10 m: the tile whose corners straddle the level is darkened.
          const lo = Math.min(a, b, c, d), hi = Math.max(a, b, c, d);
          const k = Math.floor(lo / 10) !== Math.floor(hi / 10) && water[ti] === WATER.NONE ? 0.8 : 1;
          r = rampR * k; g = rampG * k; bl = rampB * k; al = 236;
        } else if (id === 'slope') {
          if (water[ti] !== WATER.NONE) { r = 60; g = 86; bl = 112; al = 150; }
          else { ramp(SLOPE_RAMP, Math.max(a, b, c, d) - Math.min(a, b, c, d)); r = rampR; g = rampG; bl = rampB; al = 226; }
        } else if (id === 'landuse') {
          const oc = world.occ[ti];
          let col;
          if (oc === OCC.ROAD) col = LAND.road;
          else if (oc === OCC.RAIL || oc === OCC.CROSSING) col = LAND.rail;
          else if (oc === OCC.STATION) col = LAND.station;
          else if (oc === OCC.DEPOT) col = LAND.depot;
          else if (oc === OCC.BUILDING) col = LAND.zone[state.buildings.zone[world.occId[ti]]] || LAND.zone[ZONE.RES];
          else if (oc === OCC.INDUSTRY) col = LAND.industry;
          else if (oc === OCC.OBJECT) col = LAND.object;
          else if (water[ti] !== WATER.NONE) col = LAND.water;
          else col = LAND.ground[world.ground[ti]] || LAND.ground[GROUND.GRASS];
          r = col[0]; g = col[1]; bl = col[2];
          const f = oc === OCC.NONE && water[ti] === WATER.NONE ? world.forest[ti] / 255 : 0;
          if (f > 0) { const fc = LAND.forest, m = 0.25 + f * 0.75; r += (fc[0] - r) * m; g += (fc[1] - g) * m; bl += (fc[2] - bl) * m; }
          al = oc === OCC.NONE ? 214 : 244;
        } else if (id === 'catchment') {
          const cnt = extra ? extra[ti] : 0;
          const col = CATCH[cnt > 3 ? 3 : cnt];
          r = col[0]; g = col[1]; bl = col[2]; al = col[3];
        } else if (id === 'emissions') {
          // Bilinear sample of the pollution cells (cell centres sit every POLLUTION_CELL tiles).
          const cells = state.econ.pollutionCells, pol = state.econ.pollution;
          let fx = (tx + 0.5) / POLLUTION_CELL - 0.5, fy = (ty + 0.5) / POLLUTION_CELL - 0.5;
          if (fx < 0) fx = 0; else if (fx > cells - 1) fx = cells - 1;
          if (fy < 0) fy = 0; else if (fy > cells - 1) fy = cells - 1;
          const cx = fx | 0, cy = fy | 0, cx1 = cx + 1 < cells ? cx + 1 : cx, cy1 = cy + 1 < cells ? cy + 1 : cy;
          const u = fx - cx, w = fy - cy;
          const top = pol[cy * cells + cx] + (pol[cy * cells + cx1] - pol[cy * cells + cx]) * u;
          const bot = pol[cy1 * cells + cx] + (pol[cy1 * cells + cx1] - pol[cy1 * cells + cx]) * u;
          const v = top + (bot - top) * w;
          if (v > 0.015) {
            ramp(EMIT_RAMP, v);
            const m = v > 0.4 ? 1 : v / 0.4;
            r = 26 + (rampR - 26) * m; g = 30 + (rampG - 30) * m; bl = 38 + (rampB - 38) * m; al = 110 + 125 * m;
          } else { r = 26; g = 30; bl = 38; al = 110; }
        } else {
          r = 20; g = 24; bl = 32; al = 70;
        }
        data[p] = r; data[p + 1] = g; data[p + 2] = bl; data[p + 3] = al;
      }
    }
  }

  function start(id) {
    job = { id, row: 0, extra: id === 'catchment' ? catchmentGrid() : null };
    builtSig = signature(id);
    sinceBuilt = 0;
    forced = false;
  }

  const layers = {
    current: 'none',
    /** THREE texture holding the painted layer (1 x 1 transparent while no game is attached). */
    texture,
    /** 0..1 blend of the overlay over the ground, eased; the terrain shader multiplies it with the texel alpha. */
    mix: 0,

    set(id) {
      if (!LAYERS.includes(id)) id = 'none';
      if (id === layers.current) return;
      layers.current = id;
      if (state && (PAINTED[id] || DIMMED[id])) start(id);
      else job = null;
      o.emit('layer:changed', { id });
    },

    /** Repaint the shown layer at the next update (the UI calls it after bulk changes). */
    refresh() { forced = true; },

    attach(s) {
      sim = s; state = s.state; world = state.world; n = world.size;
      data = new Uint8Array(n * n * 4);
      texture = new THREE.DataTexture(data, n, n, THREE.RGBAFormat);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.magFilter = THREE.LinearFilter; texture.minFilter = THREE.LinearFilter;
      texture.generateMipmaps = false;
      texture.needsUpdate = true;
      layers.texture = texture;
      shown = 'none'; job = null; layers.mix = 0;
      if (PAINTED[layers.current] || DIMMED[layers.current]) start(layers.current);
    },

    detach() {
      if (texture !== blank) texture.dispose();
      texture = blank; layers.texture = blank;
      data = null; sim = null; state = null; world = null; job = null; shown = 'none'; layers.mix = 0;
    },

    /**
     * Paint for at most `budgetMs`, upload a finished pass, ease the blend.
     * @param {number} dt seconds  @param {number} budgetMs
     */
    update(dt, budgetMs) {
      if (!state) return;
      const cur = layers.current, active = PAINTED[cur] === 1 || DIMMED[cur] === 1;
      if (active && job === null) {
        sinceBuilt += dt; sincePoll += dt;
        if (forced) start(cur);
        else if (sincePoll >= POLL_S) {
          sincePoll = 0;
          if (cur === 'emissions' ? sinceBuilt >= EMISSIONS_REFRESH_S : signature(cur) !== builtSig) start(cur);
        }
      }
      if (job !== null) {
        const t0 = performance.now();
        while (job.row < n) {
          const y1 = job.row + 16 < n ? job.row + 16 : n;
          paintRows(job.id, job.row, y1, job.extra);
          job.row = y1;
          if (performance.now() - t0 >= budgetMs) break;
        }
        if (job.row >= n) {
          const filter = CRISP[job.id] ? THREE.NearestFilter : THREE.LinearFilter;
          texture.magFilter = filter; texture.minFilter = filter;
          texture.needsUpdate = true;
          shown = job.id;
          job = null;
        }
      }
      // Fade out before a different layer's pixels arrive, fade in once they are there.
      const target = active && shown === cur ? MIX : 0;
      const d = target - layers.mix;
      layers.mix = Math.abs(d) < 0.01 ? target : layers.mix + d * (1 - Math.exp(-dt * 12));
    },

    dispose() {
      layers.detach();
      blank.dispose();
    },
  };
  return layers;
}
