// Terrain meshes.
//   L0: one mesh per 16 x 16 tile chunk at full resolution (512 triangles), built on demand around the camera
//       and rebuilt in place when state.dirty.terrain / .forest of the chunk changes.
//   L1: one mesh per 4 x 4 chunks at half resolution, always present, drawn instead of its 16 chunks when the
//       block is far away. Its border row keeps every vertex, so L0 and L1 neighbours meet without cracks.
//   A skirt around the map edge closes the side of the terrain block.
// Colours are per vertex (ground cover, slope, height, water depth, forest floor, climate); the data-layer
// overlay, the build grid and a faint detail texture are added in the fragment shader.

import { TILE, CHUNK, CHUNK_M, GROUND, MIN_HEIGHT } from '../../sim/core/constants.js';
import { hash2, valueNoise2 } from '../../shared/noise.js';

const SC = 4;                       // chunks per L1 block side
const VPC = CHUNK + 1;              // vertices per chunk side
const L0_VERTS = VPC * VPC;
const DEEP_M = 7;                   // water depth at which the bed reaches its deep colour (the sea shelf is about this deep)

function chunkIndexArray() {
  const idx = new Uint16Array(CHUNK * CHUNK * 6);
  let k = 0;
  for (let y = 0; y < CHUNK; y++) {
    for (let x = 0; x < CHUNK; x++) {
      const nw = y * VPC + x, ne = nw + 1, sw = nw + VPC, se = sw + 1;
      idx[k++] = nw; idx[k++] = se; idx[k++] = ne;
      idx[k++] = nw; idx[k++] = sw; idx[k++] = se;
    }
  }
  return idx;
}

/** Vertex list and triangles of a half-resolution block of w x h tiles whose border keeps full resolution. */
function coarseTopology(w, h) {
  const map = new Int32Array((w + 1) * (h + 1)).fill(-1);
  const coords = [];
  const index = [];
  const vid = (x, y) => {
    const m = y * (w + 1) + x;
    if (map[m] < 0) { map[m] = coords.length >> 1; coords.push(x, y); }
    return map[m];
  };
  const ring = [];
  for (let y0 = 0; y0 < h; y0 += 2) {
    for (let x0 = 0; x0 < w; x0 += 2) {
      const x1 = x0 + 2, y1 = y0 + 2;
      const nw = vid(x0, y0), ne = vid(x1, y0), sw = vid(x0, y1), se = vid(x1, y1);
      if (x0 > 0 && y0 > 0 && x1 < w && y1 < h) { index.push(nw, se, ne, nw, sw, se); continue; }
      const mid = vid(x0 + 1, y0 + 1);
      ring.length = 0;
      ring.push(nw);
      if (x0 === 0) ring.push(vid(x0, y0 + 1));
      ring.push(sw);
      if (y1 === h) ring.push(vid(x0 + 1, y1));
      ring.push(se);
      if (x1 === w) ring.push(vid(x1, y0 + 1));
      ring.push(ne);
      if (y0 === 0) ring.push(vid(x0 + 1, y0));
      for (let i = 0; i < ring.length; i++) index.push(mid, ring[i], ring[(i + 1) % ring.length]);
    }
  }
  return { coords: Uint8Array.from(coords), index: Uint16Array.from(index) };
}

/**
 * @param {object} THREE
 * @param {object} env  { group: THREE.Group, detailTexture: THREE.Texture, overlayTexture: THREE.Texture }
 */
export function createTerrain(THREE, env) {
  const uniforms = {
    uOverlay: { value: env.overlayTexture },
    uOverlayMix: { value: 0 },
    uGrid: { value: 0 },
    uDetail: { value: env.detailTexture },
    uDetailMix: { value: 0.5 },
    uInvMap: { value: 1 / 4096 },
    uContour: { value: 1 },
  };

  function patchShader(shader) {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vTerrainXZ; varying float vTerrainY;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTerrainXZ = transformed.xz; vTerrainY = transformed.y;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', [
        '#include <common>',
        'uniform sampler2D uOverlay; uniform sampler2D uDetail;',
        'uniform float uOverlayMix; uniform float uGrid; uniform float uDetailMix; uniform float uInvMap;',
        'varying vec2 vTerrainXZ; varying float vTerrainY; uniform float uContour;',
      ].join('\n'))
      .replace('#include <color_fragment>', [
        '#include <color_fragment>',
        'float dt = texture2D(uDetail, vTerrainXZ * 0.0213).r + texture2D(uDetail, vTerrainXZ * 0.0031).g - 1.0;',
        'diffuseColor.rgb *= 1.0 + dt * uDetailMix;',
        'if (uContour > 0.0) {',
        '  float cw = max(fwidth(vTerrainY), 1e-4);',
        '  float c1 = vTerrainY / 10.0; float c5 = vTerrainY / 50.0;',
        '  float l1 = 1.0 - smoothstep(0.0, 1.2, abs(fract(c1 - 0.5) - 0.5) * 10.0 / cw);',
        '  float l5 = 1.0 - smoothstep(0.0, 2.2, abs(fract(c5 - 0.5) - 0.5) * 50.0 / cw);',
        '  float fade = clamp(1.0 - cw * 0.35, 0.0, 1.0);',
        '  diffuseColor.rgb *= 1.0 - uContour * max(l1 * 0.22 * fade, l5 * 0.42);',
        '}',
        'if (uOverlayMix > 0.0) {',
        '  vec4 ov = texture2D(uOverlay, vTerrainXZ * uInvMap);',
        '  diffuseColor.rgb = mix(diffuseColor.rgb, ov.rgb, ov.a * uOverlayMix);',
        '}',
        'if (uGrid > 0.0) {',
        '  vec2 gp = vTerrainXZ * ' + (1 / TILE).toFixed(6) + ';',
        '  vec2 gw = max(fwidth(gp), vec2(1e-5));',
        '  vec2 ga = abs(fract(gp - 0.5) - 0.5) / gw;',
        '  float gl = 1.0 - min(min(ga.x, ga.y), 1.0);',
        '  float gf = clamp(1.0 - max(gw.x, gw.y) * 3.0, 0.0, 1.0);',
        '  diffuseColor.rgb *= 1.0 - 0.34 * gl * gf * uGrid;',
        '}',
      ].join('\n'));
  }

  function makeMaterial(offsetFactor, offsetUnits) {
    const m = new THREE.MeshLambertMaterial({ vertexColors: true });
    m.onBeforeCompile = patchShader;
    m.customProgramCacheKey = () => 'waybound-terrain';
    // Pushing the ground back a little in depth lets everything laid on it (roads, track, decals) win cleanly.
    m.polygonOffset = true; m.polygonOffsetFactor = offsetFactor; m.polygonOffsetUnits = offsetUnits;
    return m;
  }
  const matNear = makeMaterial(0.75, 1);
  const matFar = makeMaterial(2.5, 8);
  const matSkirt = new THREE.MeshLambertMaterial({ vertexColors: true });

  const chunkIndex = new THREE.BufferAttribute(chunkIndexArray(), 1);
  const coarseCache = new Map();

  // Per-game data (set in attach).
  let state = null, world = null, pal = null;
  let n = 0, s = 0, cps = 0, scps = 0, seed = 0;
  let hv = null, ground = null, forest = null, water = null, waterY = null;
  let chunks = [];                  // per chunk: null | { mesh, geo, tv, fv }
  let blocks = [];                  // per L1 block: { mesh, geo, sig, built, detail, x0, z0, x1, z1, minY, maxY, c0x, c0y, cw, ch }
  let skirt = null, skirtSig = -1;
  const root = new THREE.Group();
  root.matrixAutoUpdate = false;
  root.matrixWorldAutoUpdate = false;
  env.group.add(root);

  // Scratch for one vertex.
  let accR = 0, accG = 0, accB = 0, accN = 0, accPaved = 0, accWet = 0, accWaterY = 0;
  let fillMinY = 0, fillMaxY = 0;

  function addTile(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= n || ty >= n) return;
    const ti = ty * n + tx;
    const gt = ground[ti];
    let r, g, b;
    if (gt === GROUND.FARMLAND) {
      const f = (hash2(seed ^ 0x5fa7, ((tx + ((ty / 3) | 0) * 2) / 5) | 0, (ty / 3) | 0) & 3) * 3;
      r = pal.farm[f]; g = pal.farm[f + 1]; b = pal.farm[f + 2];
    } else {
      const o = (gt < 9 ? gt : 0) * 3;
      r = pal.ground[o]; g = pal.ground[o + 1]; b = pal.ground[o + 2];
      if (gt === GROUND.PAVED) accPaved++;
    }
    const fo = forest[ti];
    if (fo !== 0) {
      // Strong enough that forests still read as forests from afar, where the trees are no longer drawn.
      const m = fo * (0.85 / 255), ff = pal.forestFloor;
      r += (ff[0] - r) * m; g += (ff[1] - g) * m; b += (ff[2] - b) * m;
    }
    if (water[ti] !== 0) { accWet++; if (waterY[ti] > accWaterY) accWaterY = waterY[ti]; }
    accR += r; accG += g; accB += b; accN++;
  }

  /** Position, normal and colour of terrain vertex (vx, vy) into slot k of the three arrays. */
  function fillVertex(vx, vy, pos, nor, col, k) {
    const vi = vy * s + vx;
    const h = hv[vi];
    const o = k * 3;
    pos[o] = vx * TILE; pos[o + 1] = h; pos[o + 2] = vy * TILE;
    if (h < fillMinY) fillMinY = h;
    if (h > fillMaxY) fillMaxY = h;

    const hl = vx > 0 ? hv[vi - 1] : h, hr = vx < n ? hv[vi + 1] : h;
    const hu = vy > 0 ? hv[vi - s] : h, hd = vy < n ? hv[vi + s] : h;
    let nx = (hl - hr) / (vx > 0 && vx < n ? 2 : 1), nz = (hu - hd) / (vy > 0 && vy < n ? 2 : 1);
    const inv = 1 / Math.sqrt(nx * nx + TILE * TILE + nz * nz);
    nx *= inv; nz *= inv;
    const ny = TILE * inv;
    nor[o] = nx; nor[o + 1] = ny; nor[o + 2] = nz;

    accR = accG = accB = 0; accN = 0; accPaved = 0; accWet = 0; accWaterY = -Infinity;
    addTile(vx - 1, vy - 1); addTile(vx, vy - 1); addTile(vx - 1, vy); addTile(vx, vy);
    const ic = 1 / accN;
    let r = accR * ic, g = accG * ic, b = accB * ic;

    const steep = 1 - ny;
    if (steep > 0.07) {
      let m = (steep - 0.07) / 0.18; if (m > 1) m = 1;
      m = m * m * (3 - 2 * m) * (1 - accPaved * ic);
      const c = pal.cliff;
      r += (c[0] - r) * m; g += (c[1] - g) * m; b += (c[2] - b) * m;
    }

    let up = h / 180; if (up < 0) up = 0; else if (up > 1) up = 1;
    // Exaggerated hillshade and a height tint so relief reads at a glance.
    let hs = (nx + nz) * -1.4; if (hs > 0.3) hs = 0.3; else if (hs < -0.3) hs = -0.3;
    let br = 0.98 + valueNoise2(seed ^ 0x2b1d, vx * 0.09, vy * 0.09) * 0.08
      + ((hash2(seed ^ 0x77c3, vx, vy) & 255) / 255 - 0.5) * 0.05 + up * 0.34 - 0.07 + hs;

    if (accWet !== 0) {
      const depth = accWaterY - h;
      if (depth > 0) {
        let t = depth / DEEP_M; if (t > 1) t = 1;
        t = Math.sqrt(t);
        // Toward the map border the bed takes the colour of the open sea around the map.
        const edge = Math.min(vx, vy, n - vx, n - vy);
        if (edge < 8) t += (1 - t) * (1 - edge / 8);
        const a = pal.bedShallow, d = pal.bedDeep;
        let m = depth / 0.6; if (m > 1) m = 1;
        r += (a[0] + (d[0] - a[0]) * t - r) * m; g += (a[1] + (d[1] - a[1]) * t - g) * m; b += (a[2] + (d[2] - a[2]) * t - b) * m;
        br = 1 + (br - 1) * 0.5;
      } else if (depth > -1.5) {
        const m = (1 + depth / 1.5) * 0.65, c = pal.shore;
        r += (c[0] - r) * m; g += (c[1] - g) * m; b += (c[2] - b) * m;
      }
    }
    col[o] = r * br; col[o + 1] = g * br; col[o + 2] = b * br;
  }

  function newGeometry(vertCount, indexAttr) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertCount * 3), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(vertCount * 3), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(vertCount * 3), 3));
    geo.setIndex(indexAttr);
    geo.boundingSphere = new THREE.Sphere();
    return geo;
  }
  function newMesh(geo, material) {
    const mesh = new THREE.Mesh(geo, material);
    mesh.matrixAutoUpdate = false;
    mesh.receiveShadow = true;
    mesh.visible = false;
    root.add(mesh);
    return mesh;
  }
  function finishGeometry(geo, x0, z0, x1, z1) {
    geo.attributes.position.needsUpdate = true;
    geo.attributes.normal.needsUpdate = true;
    geo.attributes.color.needsUpdate = true;
    const hx = (x1 - x0) * 0.5, hz = (z1 - z0) * 0.5, hy = (fillMaxY - fillMinY) * 0.5;
    geo.boundingSphere.center.set(x0 + hx, fillMinY + hy, z0 + hz);
    geo.boundingSphere.radius = Math.sqrt(hx * hx + hy * hy + hz * hz) + 0.5;
  }

  function buildChunk(ci) {
    let c = chunks[ci];
    if (!c) {
      const geo = newGeometry(L0_VERTS, chunkIndex);
      c = chunks[ci] = { geo, mesh: newMesh(geo, matNear), tv: 0, fv: 0 };
    }
    const cx = ci % cps, cy = (ci / cps) | 0;
    const pos = c.geo.attributes.position.array, nor = c.geo.attributes.normal.array, col = c.geo.attributes.color.array;
    fillMinY = Infinity; fillMaxY = -Infinity;
    let k = 0;
    for (let ly = 0; ly <= CHUNK; ly++) {
      for (let lx = 0; lx <= CHUNK; lx++) fillVertex(cx * CHUNK + lx, cy * CHUNK + ly, pos, nor, col, k++);
    }
    finishGeometry(c.geo, cx * CHUNK_M, cy * CHUNK_M, (cx + 1) * CHUNK_M, (cy + 1) * CHUNK_M);
    c.tv = state.dirty.terrain[ci]; c.fv = state.dirty.forest[ci];
    stats.chunkBuilds++;
  }

  function blockSignature(b) {
    const dt = state.dirty.terrain, df = state.dirty.forest;
    let sig = 0;
    for (let cy = b.c0y; cy < b.c0y + b.ch; cy++) {
      for (let cx = b.c0x; cx < b.c0x + b.cw; cx++) sig += dt[cy * cps + cx] + df[cy * cps + cx];
    }
    return sig;
  }

  function buildBlock(b) {
    const w = b.cw * CHUNK, h = b.ch * CHUNK;
    const key = w + 'x' + h;
    let topo = coarseCache.get(key);
    if (!topo) {
      topo = coarseTopology(w, h);
      topo.indexAttr = new THREE.BufferAttribute(topo.index, 1);
      coarseCache.set(key, topo);
    }
    if (!b.geo) {
      b.geo = newGeometry(topo.coords.length >> 1, topo.indexAttr);
      b.mesh = newMesh(b.geo, matFar);
    }
    const pos = b.geo.attributes.position.array, nor = b.geo.attributes.normal.array, col = b.geo.attributes.color.array;
    const coords = topo.coords, ox = b.c0x * CHUNK, oy = b.c0y * CHUNK;
    fillMinY = Infinity; fillMaxY = -Infinity;
    for (let k = 0, m = coords.length >> 1; k < m; k++) fillVertex(ox + coords[k * 2], oy + coords[k * 2 + 1], pos, nor, col, k);
    finishGeometry(b.geo, b.x0, b.z0, b.x1, b.z1);
    b.minY = fillMinY; b.maxY = fillMaxY;
    b.sig = blockSignature(b);
    b.built = true;
    b.mesh.visible = !b.detail;
    stats.blockBuilds++;
  }

  function borderSignature() {
    const dt = state.dirty.terrain;
    let sig = 0;
    for (let i = 0; i < cps; i++) sig += dt[i] + dt[(cps - 1) * cps + i] + dt[i * cps] + dt[i * cps + cps - 1];
    return sig;
  }

  /** Top of the map wall at a border vertex: the ground, or an inland water surface above it on a border tile. */
  function borderTop(h, t1x, t1y, t2x, t2y) {
    let top = h;
    for (let k = 0; k < 2; k++) {
      const tx = k ? t2x : t1x, ty = k ? t2y : t1y;
      if (tx < 0 || ty < 0 || tx >= n || ty >= n) continue;
      const ti = ty * n + tx;
      if (water[ti] !== 0 && waterY[ti] > world.seaLevel + 0.01 && waterY[ti] > top) top = waterY[ti];
    }
    return top;
  }

  function buildSkirt() {
    const quads = 4 * n;
    if (!skirt) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(quads * 12), 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(quads * 12), 3));
      geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(quads * 12), 3));
      const idx = new Uint16Array(quads * 6);
      for (let q = 0; q < quads; q++) { const v = q * 4; idx.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], q * 6); }
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
      geo.boundingSphere = new THREE.Sphere();
      skirt = new THREE.Mesh(geo, matSkirt);
      skirt.matrixAutoUpdate = false;
      root.add(skirt);
    }
    const geo = skirt.geometry;
    const pos = geo.attributes.position.array, nor = geo.attributes.normal.array, col = geo.attributes.color.array;
    const bottom = MIN_HEIGHT - 1;    // meets the sea bed drawn around the map (water.js)
    const size = n * TILE, c = pal.skirt;
    let k = 0;
    const sea = world.seaLevel, bed = pal.bedDeep;
    // Under the sea the wall is coloured and lit like the sea bed around the map, so no edge shows through the water.
    const put = (x, z, y, top, nx, nz, shade) => {
      const wet = top < sea;
      pos[k] = x; pos[k + 1] = y; pos[k + 2] = z;
      // Dry wall normals lean upward so a side facing away from the sun still reads as earth, not a black band.
      nor[k] = wet ? 0 : nx * 0.7; nor[k + 1] = wet ? 1 : 0.714; nor[k + 2] = wet ? 0 : nz * 0.7;
      col[k] = wet ? bed[0] : c[0] * shade; col[k + 1] = wet ? bed[1] : c[1] * shade; col[k + 2] = wet ? bed[2] : c[2] * shade;
      k += 3;
    };
    for (let side = 0; side < 4; side++) {
      const nx = side === 2 ? -1 : side === 3 ? 1 : 0, nz = side === 0 ? -1 : side === 1 ? 1 : 0;
      for (let i = 0; i < n; i++) {
        let ax, az, bx, bz, ha, hb, ta, tb;
        if (side < 2) {
          const vy = side === 0 ? 0 : n, ty = side === 0 ? 0 : n - 1;
          ax = i * TILE; bx = ax + TILE; az = bz = vy * TILE; ha = hv[vy * s + i]; hb = hv[vy * s + i + 1];
          ta = borderTop(ha, i - 1, ty, i, ty); tb = borderTop(hb, i, ty, i + 1, ty);
        } else {
          const vx = side === 2 ? 0 : n, tx = side === 2 ? 0 : n - 1;
          az = i * TILE; bz = az + TILE; ax = bx = vx * TILE; ha = hv[i * s + vx]; hb = hv[(i + 1) * s + vx];
          ta = borderTop(ha, tx, i - 1, tx, i); tb = borderTop(hb, tx, i, tx, i + 1);
        }
        // Front faces point out of the map (the wall is only ever seen from outside): the south and west
        // sides run the other way round.
        if (side === 1 || side === 2) {
          let t = ax; ax = bx; bx = t; t = az; az = bz; bz = t; t = ha; ha = hb; hb = t; t = ta; ta = tb; tb = t;
        }
        put(ax, az, ta, ha, nx, nz, 1); put(bx, bz, tb, hb, nx, nz, 1);
        put(ax, az, bottom, ha, nx, nz, 0.55); put(bx, bz, bottom, hb, nx, nz, 0.55);
      }
    }
    geo.attributes.position.needsUpdate = true;
    geo.attributes.normal.needsUpdate = true;
    geo.attributes.color.needsUpdate = true;
    const top = world.heightMax;
    geo.boundingSphere.center.set(size / 2, (top + bottom) / 2, size / 2);
    geo.boundingSphere.radius = Math.hypot(size / 2, size / 2, (top - bottom) / 2) + 1;
    skirtSig = borderSignature();
  }

  function chunkFresh(ci) {
    const c = chunks[ci];
    return c !== null && c.tv === state.dirty.terrain[ci] && c.fv === state.dirty.forest[ci];
  }

  const stats = { chunkBuilds: 0, blockBuilds: 0, chunksLive: 0, pending: 0 };

  const terrain = {
    uniforms,
    stats,
    /** Chunks and blocks still to build before the area around the camera is complete. */
    pending: 0,

    attach(st, palette) {
      state = st; world = st.world; pal = palette;
      n = world.size; s = n + 1; cps = Math.ceil(n / CHUNK); scps = Math.ceil(cps / SC);
      seed = st.seed | 0;
      hv = world.heightV; ground = world.ground; forest = world.forest; water = world.water; waterY = world.waterY;
      uniforms.uInvMap.value = 1 / (n * TILE);
      chunks = new Array(cps * cps).fill(null);
      blocks = [];
      for (let by = 0; by < scps; by++) {
        for (let bx = 0; bx < scps; bx++) {
          const c0x = bx * SC, c0y = by * SC;
          const cw = Math.min(SC, cps - c0x), ch = Math.min(SC, cps - c0y);
          blocks.push({
            mesh: null, geo: null, sig: -1, built: false, detail: false,
            c0x, c0y, cw, ch,
            x0: c0x * CHUNK_M, z0: c0y * CHUNK_M, x1: (c0x + cw) * CHUNK_M, z1: (c0y + ch) * CHUNK_M,
            minY: world.heightMin, maxY: world.heightMax,
          });
        }
      }
      skirtSig = -1;
      stats.chunkBuilds = 0; stats.blockBuilds = 0; stats.chunksLive = 0;
      terrain.pending = 1;
    },

    detach() {
      for (const c of chunks) if (c) { root.remove(c.mesh); c.geo.dispose(); }
      for (const b of blocks) if (b.geo) { root.remove(b.mesh); b.geo.dispose(); }
      if (skirt) { root.remove(skirt); skirt.geometry.dispose(); skirt = null; }
      chunks = []; blocks = [];
      state = null; world = null; hv = null; ground = null; forest = null; water = null; waterY = null;
      terrain.pending = 0;
    },

    /**
     * Choose L0 or L1 per block and spend this frame's build budget, nearest first.
     * @param {object} view  @param {object} settings quality settings
     * @param {number} maxBuilds  chunk builds allowed this frame  @param {number} maxMs  wall-clock cap for them
     */
    update(view, settings, maxBuilds, maxMs) {
      if (!state) return;
      // Arrays may be replaced by a growing sim; heights never are, but stay safe.
      hv = world.heightV; ground = world.ground; forest = world.forest; water = world.water; waterY = world.waterY;
      const ex = view.camX, ey = view.camY, ez = view.camZ;
      let detail = settings.drawDistance * 0.7;
      if (detail < 900) detail = 900; else if (detail > 3200) detail = 3200;
      const vis = view.chunkVisible, dist = view.chunkDist;

      const t0 = performance.now();
      let builds = 0, pending = 0;
      if (skirtSig !== borderSignature()) buildSkirt();

      for (let pass = 0; ; pass++) {
        // One scan finds the most urgent missing piece; repeated while the budget lasts.
        let bestKind = 0, bestIdx = -1, bestScore = Infinity;
        pending = 0;
        for (let bi = 0; bi < blocks.length; bi++) {
          const b = blocks[bi];
          const dx = ex < b.x0 ? b.x0 - ex : ex > b.x1 ? ex - b.x1 : 0;
          const dz = ez < b.z0 ? b.z0 - ez : ez > b.z1 ? ez - b.z1 : 0;
          const dy = ey < b.minY ? b.minY - ey : ey > b.maxY ? ey - b.maxY : 0;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          const wantDetail = d < (b.detail ? detail * 1.12 : detail);
          const stale = !b.built || b.sig !== blockSignature(b);

          let ready = wantDetail;
          if (wantDetail) {
            for (let cy = b.c0y; cy < b.c0y + b.ch; cy++) {
              for (let cx = b.c0x; cx < b.c0x + b.cw; cx++) {
                const ci = cy * cps + cx;
                if (chunkFresh(ci)) continue;
                pending++;
                if (!b.detail || chunks[ci] === null) ready = false;
                const score = dist[ci] * (vis[ci] ? 0.5 : 1);
                if (score < bestScore) { bestScore = score; bestKind = 1; bestIdx = ci; }
              }
            }
          }
          if (stale) {
            // A stale block that is on screen (or about to be) outranks everything; one hidden behind its
            // chunks only gets idle time.
            const shown = !(wantDetail && ready);
            if (shown) pending++;
            const score = shown ? d * 0.25 - 1e6 : 1e9 + d;
            if (score < bestScore) { bestScore = score; bestKind = 2; bestIdx = bi; }
          }

          const showChunks = wantDetail ? ready : b.detail && stale;
          if (showChunks !== b.detail || pass === 0) {
            b.detail = showChunks;
            if (b.mesh) b.mesh.visible = !showChunks;
            for (let cy = b.c0y; cy < b.c0y + b.ch; cy++) {
              for (let cx = b.c0x; cx < b.c0x + b.cw; cx++) {
                const c = chunks[cy * cps + cx];
                if (c) c.mesh.visible = showChunks;
              }
            }
          }
        }
        if (bestIdx < 0 || builds >= maxBuilds || performance.now() - t0 > maxMs) break;
        if (bestKind === 1) { if (chunks[bestIdx] === null) stats.chunksLive++; buildChunk(bestIdx); builds += 0.25; }
        else { buildBlock(blocks[bestIdx]); builds += 1; }
      }
      terrain.pending = pending;
      stats.pending = pending;
    },

    dispose() {
      terrain.detach();
      matNear.dispose(); matFar.dispose(); matSkirt.dispose();
      env.group.remove(root);
    },
  };
  return terrain;
}
