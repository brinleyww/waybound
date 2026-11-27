// Forests: one InstancedMesh (one draw call) per chunk, built on demand around the camera from
// state.world.forest with positions from hash2(seed, tx, ty), so a tile always grows the same trees.
// A climate has two species. Both shapes live in one geometry, tagged per vertex (aKind); each instance
// carries its species in the red channel of its instance colour (+KIND_FLAG) and the vertex shader
// collapses the shape that is not its own, so mixed woods still cost a single draw call per chunk.
// Instances are stored in a shuffled order: drawing the first k of them is a uniform thinning, which makes
// tree density (quality) and the fade toward treeDistance a change of `count`, never a rebuild.
// There is a near and a far geometry; chunks swap by distance.

import { TILE, CHUNK, CHUNK_M, CLIMATE } from '../../sim/core/constants.js';
import { heightAt } from '../../sim/core/grid.js';
import { hash2, valueNoise2 } from '../../shared/noise.js';
import { linearRgb } from './palette.js';

const TREES_PER_TILE = 3.2;                 // at forest density 255
const MAX_TREES = CHUNK * CHUNK * 4;
const TREE_TOP = 16;                        // tallest tree (m), for bounds
const KIND_FLAG = 4;                        // added to instanceColor.r of second-species trees (tints stay below 2)

/** Collects indexed triangles with smooth normals and vertex colours. */
function builder() {
  const pos = [], nor = [], col = [], idx = [];
  const g = {
    /** Ring-to-ring frustum (r1 = 0 makes a cone). The top ring is centred on (ox, oz), the bottom ring on (bx, bz): leaning trunks. */
    cone(y0, y1, r0, r1, sides, c0, c1, ox = 0, oz = 0, bx = 0, bz = 0) {
      const base = pos.length / 3, slope = (r0 - r1) / (y1 - y0);
      for (let ring = 0; ring < 2; ring++) {
        const y = ring ? y1 : y0, r = ring ? r1 : r0, c = ring ? c1 : c0;
        for (let i = 0; i < sides; i++) {
          const a = (i / sides) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
          pos.push(ca * r + (ring ? ox : bx), y, sa * r + (ring ? oz : bz));
          const inv = 1 / Math.hypot(1, slope + 0.6);
          nor.push(ca * inv, (slope + 0.6) * inv, sa * inv);
          col.push(c[0], c[1], c[2]);
        }
      }
      for (let i = 0; i < sides; i++) {
        const j = (i + 1) % sides, a = base + i, b = base + j, c = base + sides + i, d = base + sides + j;
        idx.push(a, c, b);
        if (r1 > 0) idx.push(b, c, d);
      }
    },
    /** Low-poly ellipsoid: `rings` latitude rings between two poles. */
    blob(cy, rx, ry, sides, rings, cLow, cHigh, ox = 0, oz = 0) {
      const base = pos.length / 3;
      // Normals lean upward: a crown is lit as a soft mass, its shaded side never goes black.
      const put = (x, y, z) => {
        pos.push(x * rx + ox, cy + y * ry, z * rx + oz);
        const nx = x / rx, ny = (y + 1.1) / ry, nz = z / rx, inv = 1 / Math.hypot(nx, ny, nz);
        nor.push(nx * inv, ny * inv, nz * inv);
        const t = (y + 1) * 0.5;
        col.push(cLow[0] + (cHigh[0] - cLow[0]) * t, cLow[1] + (cHigh[1] - cLow[1]) * t, cLow[2] + (cHigh[2] - cLow[2]) * t);
      };
      put(0, 1, 0);
      for (let r = 0; r < rings; r++) {
        const lat = Math.PI * (r + 1) / (rings + 1), y = Math.cos(lat), rad = Math.sin(lat);
        for (let i = 0; i < sides; i++) {
          const a = ((i + (r & 1) * 0.5) / sides) * Math.PI * 2;
          put(Math.cos(a) * rad, y, Math.sin(a) * rad);
        }
      }
      put(0, -1, 0);
      const bottom = base + 1 + rings * sides;
      for (let i = 0; i < sides; i++) {
        const j = (i + 1) % sides;
        idx.push(base, base + 1 + j, base + 1 + i);
        for (let r = 0; r + 1 < rings; r++) {
          const a = base + 1 + r * sides + i, b = base + 1 + r * sides + j, c = a + sides, d = b + sides;
          idx.push(a, b, c, b, d, c);
        }
        const last = base + 1 + (rings - 1) * sides;
        idx.push(bottom, last + i, last + j);
      }
    },
    /** Drooping leaf blades around the crown point (ox, y, oz), both faces. */
    fronds(y, count, len, width, droop, c0, c1, ox = 0, oz = 0) {
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2 + 0.3, ca = Math.cos(a), sa = Math.sin(a);
        const base = pos.length / 3;
        const px = -sa * width * 0.5, pz = ca * width * 0.5, mx = ox + ca * len * 0.55, mz = oz + sa * len * 0.55;
        pos.push(ox, y, oz, mx + px, y - droop * 0.25, mz + pz, mx - px, y - droop * 0.25, mz - pz, ox + ca * len, y - droop, oz + sa * len);
        for (let k = 0; k < 4; k++) { nor.push(ca * 0.3, 0.95, sa * 0.3); const c = k === 3 ? c0 : c1; col.push(c[0], c[1], c[2]); }
        idx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3, base, base + 1, base + 2, base + 1, base + 3, base + 2);
      }
    },
    /** Vertices added so far. */
    count() { return pos.length / 3; },
    arrays() { return { pos: new Float32Array(pos), nor: new Float32Array(nor), col: new Float32Array(col), idx: new Uint16Array(idx) }; },
  };
  return g;
}

function shade(c, f) { return [c[0] * f, c[1] * f, c[2] * f]; }

// Species: near() and far() fill a builder. Shapes and proportions are this game's own.
const SPECIES = {
  broadleaf: {
    near(g, c) { g.cone(0, 3.4, 0.45, 0.32, 5, shade(c.trunk, 0.8), c.trunk); g.blob(6.8, 3.7, 4.0, 6, 2, shade(c.leaf, 0.62), shade(c.leaf, 1.12)); },
    far(g, c) { g.blob(6.0, 3.9, 4.9, 4, 2, shade(c.leaf, 0.66), shade(c.leaf, 1.14)); },
    trunk: 0x6b5138, leaf: 0x4f8a3a,
  },
  conifer: {
    near(g, c) {
      g.cone(0, 2.2, 0.42, 0.34, 4, shade(c.trunk, 0.8), c.trunk);
      g.cone(1.8, 7.2, 3.1, 0, 6, shade(c.leaf, 0.6), shade(c.leaf, 0.95));
      g.cone(5.2, 10.6, 2.3, 0, 6, shade(c.leaf, 0.7), shade(c.leaf, 1.05));
      g.cone(8.4, 13.2, 1.5, 0, 6, shade(c.leaf, 0.8), shade(c.leaf, 1.15));
    },
    far(g, c) { g.cone(1.0, 13.0, 3.0, 0, 4, shade(c.leaf, 0.62), shade(c.leaf, 1.1)); },
    trunk: 0x5c4630, leaf: 0x2f6b45,
  },
  thornbush: {
    near(g, c) { g.blob(1.3, 2.3, 1.6, 5, 1, shade(c.leaf, 0.6), shade(c.leaf, 1.1)); g.blob(1.0, 1.4, 1.1, 4, 1, shade(c.leaf, 0.55), c.leaf, 1.7, 0.9); },
    far(g, c) { g.blob(1.3, 2.5, 1.7, 4, 1, shade(c.leaf, 0.6), shade(c.leaf, 1.1)); },
    trunk: 0x6f5a3c, leaf: 0x8c9151,
  },
  flatcrown: {
    near(g, c) { g.cone(0, 4.6, 0.36, 0.24, 5, shade(c.trunk, 0.8), c.trunk, 0.5, 0.2); g.blob(5.5, 4.6, 1.35, 6, 1, shade(c.leaf, 0.6), shade(c.leaf, 1.1), 0.5, 0.2); },
    far(g, c) { g.cone(0, 4.6, 0.4, 0.3, 3, shade(c.trunk, 0.8), c.trunk, 0.5, 0.2); g.blob(5.5, 4.7, 1.4, 4, 1, shade(c.leaf, 0.6), shade(c.leaf, 1.1), 0.5, 0.2); },
    trunk: 0x7a6245, leaf: 0x7d9648,
  },
  broadcanopy: {
    near(g, c) { g.cone(0, 6.4, 0.55, 0.38, 5, shade(c.trunk, 0.8), c.trunk); g.blob(9.6, 4.8, 3.5, 6, 2, shade(c.leaf, 0.58), shade(c.leaf, 1.12)); },
    far(g, c) { g.blob(8.4, 5.0, 5.0, 4, 2, shade(c.leaf, 0.62), shade(c.leaf, 1.14)); },
    trunk: 0x62503a, leaf: 0x2c7a36,
  },
  palm: {
    near(g, c) {
      g.cone(0, 4.6, 0.34, 0.27, 5, shade(c.trunk, 0.8), c.trunk, 0.5, 0.1);
      g.cone(4.6, 8.8, 0.27, 0.2, 5, c.trunk, shade(c.trunk, 1.1), 0.9, 0.3, 0.5, 0.1);
      g.fronds(8.9, 7, 3.9, 1.3, 2.3, shade(c.leaf, 0.7), shade(c.leaf, 1.15), 0.9, 0.3);
    },
    far(g, c) { g.cone(0, 8.6, 0.36, 0.26, 3, shade(c.trunk, 0.8), c.trunk, 0.9, 0.3); g.blob(8.7, 3.4, 1.0, 4, 1, shade(c.leaf, 0.65), shade(c.leaf, 1.1), 0.9, 0.3); },
    trunk: 0x8a7350, leaf: 0x3f8f3e,
  },
};

const CLIMATE_SPECIES = {
  [CLIMATE.TEMPERATE]: ['broadleaf', 'conifer'],
  [CLIMATE.ARID]: ['thornbush', 'flatcrown'],
  [CLIMATE.TROPICAL]: ['broadcanopy', 'palm'],
};

/**
 * @param {object} THREE
 * @param {object} env { group: THREE.Group }
 */
export function createForest(THREE, env) {
  const KIND_GLSL = 'step(2.0, instanceColor.r)';
  const COLLAPSE_GLSL = '#include <begin_vertex>\ntransformed *= 1.0 - abs(' + KIND_GLSL + ' - aKind);';
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aKind;')
      .replace('#include <color_vertex>', '#include <color_vertex>\nvColor.r = color.r * (instanceColor.r - ' + KIND_FLAG.toFixed(1) + ' * ' + KIND_GLSL + ');')
      .replace('#include <begin_vertex>', COLLAPSE_GLSL);
  };
  material.customProgramCacheKey = () => 'waybound-trees';
  // Shadow pass: the same collapse, or every tree would cast the shadow of both shapes.
  const depthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depthMaterial.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aKind;')
      .replace('#include <begin_vertex>', COLLAPSE_GLSL);
  };
  depthMaterial.customProgramCacheKey = () => 'waybound-trees-depth';
  const geoCache = new Map();

  /** Both species of the pair in one geometry; `aKind` says which species a vertex belongs to. */
  function geometryFor(pair, lod) {
    const key = pair[0] + '+' + pair[1] + lod;
    let geo = geoCache.get(key);
    if (geo) return geo;
    const g = builder();
    let split = 0;
    for (let k = 0; k < 2; k++) {
      const sp = SPECIES[pair[k]];
      (lod === 0 ? sp.near : sp.far)(g, { trunk: linearRgb(sp.trunk), leaf: linearRgb(sp.leaf) });
      if (k === 0) split = g.count();
    }
    const a = g.arrays();
    const kind = new Float32Array(a.pos.length / 3);
    kind.fill(1, split);
    geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(a.pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(a.nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(a.col, 3));
    geo.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
    geo.setIndex(new THREE.BufferAttribute(a.idx, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 7, 0), 9);
    geoCache.set(key, geo);
    return geo;
  }

  const root = new THREE.Group();
  root.matrixAutoUpdate = false;
  root.matrixWorldAutoUpdate = false;
  env.group.add(root);

  let state = null, world = null, n = 0, cps = 0, seed = 0, climate = 0;
  let species = ['broadleaf', 'conifer'];
  let chunks = [];                  // per chunk: null | { mesh (null when treeless), total, tv, fv, lod }

  // Scratch for one chunk build.
  const sx = new Float32Array(MAX_TREES), sy = new Float32Array(MAX_TREES), sz = new Float32Array(MAX_TREES);
  const sScale = new Float32Array(MAX_TREES), sTall = new Float32Array(MAX_TREES), sRot = new Float32Array(MAX_TREES);
  const sTint = new Float32Array(MAX_TREES), sHue = new Float32Array(MAX_TREES);
  const sRank = new Uint8Array(MAX_TREES), sSpec = new Uint8Array(MAX_TREES);
  const order = new Uint16Array(MAX_TREES), bucket = new Uint16Array(257);

  /** Share of the second species (0..1) at a tile: a slow noise field plus a climate rule. */
  function secondShare(tx, ty, h) {
    const nz = valueNoise2(seed ^ 0x51ed, tx * 0.045, ty * 0.045);
    if (climate === CLIMATE.TEMPERATE) return 0.3 + nz * 0.55 + (h - 70) / 90;       // conifers on high ground
    if (climate === CLIMATE.ARID) return 0.28 + nz * 0.4;                            // scattered flat-crowned trees
    return 0.35 + nz * 0.35 + (h < 7 ? 0.5 : 0);                                     // palms along the coast
  }

  function disposeChunk(c) {
    if (c.mesh) { root.remove(c.mesh); c.mesh.dispose(); c.mesh = null; }
    stats.trees -= c.total;
    c.total = 0;
  }

  function buildChunk(ci) {
    const old = chunks[ci];
    if (old) disposeChunk(old);
    const cx = ci % cps, cy = (ci / cps) | 0;
    const forest = world.forest, water = world.water, occ = world.occ;
    let count = 0, minY = Infinity, maxY = -Infinity;
    for (let ly = 0; ly < CHUNK; ly++) {
      const ty = cy * CHUNK + ly;
      for (let lx = 0; lx < CHUNK; lx++) {
        const tx = cx * CHUNK + lx, ti = ty * n + tx;
        const d = forest[ti];
        if (d === 0 || water[ti] !== 0 || occ[ti] !== 0) continue;
        const f = d * (TREES_PER_TILE / 255);
        const h0 = hash2(seed ^ 0x7ee5, tx, ty);
        let trees = f | 0;
        if ((h0 & 1023) / 1024 < f - trees) trees++;
        let share = -2;
        for (let k = 0; k < trees && count < MAX_TREES; k++) {
          const a = hash2(seed + 131 * (k + 1), tx, ty), b = hash2(a, ty, tx);
          const x = (tx + 0.08 + ((a & 0xfff) / 4096) * 0.84) * TILE, z = (ty + 0.08 + (((a >>> 12) & 0xfff) / 4096) * 0.84) * TILE;
          const y = heightAt(world, x, z);
          if (share === -2) share = secondShare(tx, ty, y);
          const sp = ((b & 0xffff) / 65536) < share ? 1 : 0;
          sx[count] = x; sy[count] = y - 0.2; sz[count] = z;
          sScale[count] = 0.78 + (((b >>> 16) & 0xff) / 255) * 0.5;
          sTall[count] = 0.9 + ((a >>> 24) / 255) * 0.28;
          sRot[count] = ((b >>> 24) / 256) * Math.PI * 2;
          sTint[count] = 0.84 + ((h0 >>> (10 + k * 4)) & 15) / 15 * 0.3;
          sHue[count] = (((a >>> 8) & 0xff) / 255) - 0.5;
          sRank[count] = (b >>> 4) & 255;
          sSpec[count] = sp;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
          count++;
        }
      }
    }
    const c = { mesh: null, total: 0, tv: state.dirty.terrain[ci], fv: state.dirty.forest[ci], lod: -1 };
    chunks[ci] = c;
    stats.builds++;
    if (count === 0) return;

    // Counting sort by rank gives the shuffled draw order.
    bucket.fill(0);
    for (let i = 0; i < count; i++) bucket[sRank[i] + 1]++;
    for (let r = 0; r < 256; r++) bucket[r + 1] += bucket[r];
    for (let i = 0; i < count; i++) order[bucket[sRank[i]]++] = i;

    const mesh = new THREE.InstancedMesh(geometryFor(species, 1), material, count);
    const mat = mesh.instanceMatrix.array, colr = new Float32Array(count * 3);
    for (let w = 0; w < count; w++) {
      const i = order[w];
      const sc = sScale[i], cs = Math.cos(sRot[i]) * sc, sn = Math.sin(sRot[i]) * sc, m = w * 16;
      mat[m] = cs; mat[m + 1] = 0; mat[m + 2] = -sn; mat[m + 3] = 0;
      mat[m + 4] = 0; mat[m + 5] = sc * sTall[i]; mat[m + 6] = 0; mat[m + 7] = 0;
      mat[m + 8] = sn; mat[m + 9] = 0; mat[m + 10] = cs; mat[m + 11] = 0;
      mat[m + 12] = sx[i]; mat[m + 13] = sy[i]; mat[m + 14] = sz[i]; mat[m + 15] = 1;
      const t = sTint[i], hsh = sHue[i];
      colr[w * 3] = t * (1 + hsh * 0.28) + sSpec[i] * KIND_FLAG; colr[w * 3 + 1] = t; colr[w * 3 + 2] = t * (1 - hsh * 0.2);
    }
    mesh.instanceColor = new THREE.InstancedBufferAttribute(colr, 3);
    const hx = CHUNK_M * 0.5, hy = (maxY + TREE_TOP - minY) * 0.5;
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx * CHUNK_M + hx, minY + hy, cy * CHUNK_M + hx), Math.sqrt(2 * hx * hx + hy * hy) + 6);
    mesh.customDepthMaterial = depthMaterial;
    mesh.matrixAutoUpdate = false;
    mesh.receiveShadow = true;
    mesh.visible = false;
    root.add(mesh);
    c.mesh = mesh;
    c.total = count;
    stats.trees += count;
  }

  const stats = { builds: 0, trees: 0, drawn: 0 };

  const forestApi = {
    stats,
    pending: 0,

    attach(st) {
      state = st; world = st.world; n = world.size; cps = Math.ceil(n / CHUNK);
      seed = st.seed | 0; climate = world.climate;
      species = CLIMATE_SPECIES[climate] || CLIMATE_SPECIES[CLIMATE.TEMPERATE];
      chunks = new Array(cps * cps).fill(null);
      stats.builds = 0; stats.trees = 0; stats.drawn = 0;
      forestApi.pending = 1;
    },

    detach() {
      for (const c of chunks) if (c) disposeChunk(c);
      chunks = []; state = null; world = null;
      forestApi.pending = 0;
    },

    /**
     * Build missing chunks in range (nearest first, within the budget) and set LOD, density and visibility.
     * @param {object} view @param {object} settings
     * @param {number} maxBuilds @param {number} maxMs
     */
    update(view, settings, maxBuilds, maxMs) {
      if (!state) return;
      const T = settings.treeDistance, density = settings.treeDensity;
      const range = T + CHUNK_M * 0.5, drop = T * 1.6 + 600;
      const nearD = Math.min(420, T * 0.5);
      const dist = view.chunkDist, vis = view.chunkVisible, dt = state.dirty.terrain, df = state.dirty.forest;
      const t0 = performance.now();
      let builds = 0, pending = 0, drawn = 0;
      for (let pass = 0; ; pass++) {
        let best = -1, bestScore = Infinity;
        pending = 0;
        for (let ci = 0; ci < chunks.length; ci++) {
          const d = dist[ci], c = chunks[ci];
          if (d > range || density <= 0) {
            if (c !== null && pass === 0) {
              if (d > drop) { disposeChunk(c); chunks[ci] = null; }
              else if (c.mesh) c.mesh.visible = false;
            }
            continue;
          }
          if (c === null || c.tv !== dt[ci] || c.fv !== df[ci]) {
            pending++;
            const score = d * (vis[ci] ? 0.5 : 1);
            if (score < bestScore) { bestScore = score; best = ci; }
            if (c === null) continue;
          }
          const m = c.mesh;
          if (pass !== 0 || m === null) continue;
          const lod = c.lod === 0 ? (d > nearD * 1.15 ? 1 : 0) : (d < nearD ? 0 : 1);
          if (lod !== c.lod) {
            m.geometry = geometryFor(species, lod);
            m.castShadow = lod === 0;
            c.lod = lod;
          }
          let fade = 1;
          if (d > T * 0.55) { fade = 1 - 0.75 * (d - T * 0.55) / (T * 0.45); if (fade < 0.25) fade = 0.25; }
          const cnt = Math.ceil(c.total * density * fade);
          m.count = cnt;
          m.visible = cnt > 0;
          if (vis[ci]) drawn += cnt;
        }
        if (pass === 0) stats.drawn = drawn;
        if (best < 0 || builds >= maxBuilds || performance.now() - t0 > maxMs) break;
        buildChunk(best);
        builds++;
      }
      forestApi.pending = pending;
    },

    dispose() {
      forestApi.detach();
      for (const geo of geoCache.values()) geo.dispose();
      geoCache.clear();
      material.dispose(); depthMaterial.dispose();
      env.group.remove(root);
    },
  };
  return forestApi;
}
