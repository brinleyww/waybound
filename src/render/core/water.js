// Water surfaces. The map is cut into blocks of 4 x 4 chunks; each block with water gets one mesh whose
// flat, deep parts are merged into large rectangles (open sea = a handful of triangles), while shallow tiles
// and sloping river tiles keep their own quads. Surface heights are averaged at the vertices so rivers run
// down smoothly, and the surface is extended one tile onto the shore. Every vertex carries the water depth
// there, so the surface fades out exactly where the ground rises through it: the waterline follows the
// terrain, not the tile grid.
// Outside the map a ring of sea reaches to the horizon.
// Three shader levels (settings.water): 0 flat colour, 1 moving shimmer and shore foam, 2 + sky fresnel and sun glint.
// While a data layer is shown the surface carries the same overlay texture as the ground.

import { TILE, CHUNK, CHUNK_M, MIN_HEIGHT } from '../../sim/core/constants.js';

const SC = 4;
const MAX_TILES = SC * CHUNK;                         // tiles per block side
const RING = 40000;                                   // metres of sea drawn around the map
const BED_Y = MIN_HEIGHT - 1;                         // sea bed under that ring: below any terrain, so no gap shows at the map edge
const FADE_DEPTH = 3;                                 // metres: deeper water is drawn uniformly (and merged)

const VERT = `
#include <common>
#include <fog_pars_vertex>
attribute float aDepth;
varying vec3 vWorld;
varying float vDepth;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vDepth = aDepth;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const FRAG = `
#include <common>
#include <fog_pars_fragment>
uniform vec3 uColor; uniform vec3 uSky; uniform vec3 uSunDir; uniform vec3 uSunColor;
uniform float uOpacity; uniform float uTime; uniform sampler2D uNoise;
uniform sampler2D uOverlay; uniform float uOverlayMix; uniform float uInvMap;
varying vec3 vWorld;
varying float vDepth;
void main() {
  vec3 col = uColor;
  // Clear over the first decimetres, full colour from about a metre and a half down.
  float alpha = uOpacity * clamp(vDepth * 0.7, 0.0, 1.0);
  #if WATER_LEVEL >= 1
    vec2 p = vWorld.xz;
    vec3 n1 = texture2D(uNoise, p * 0.0110 + vec2(uTime * 0.011, uTime * 0.006)).rgb;
    vec3 n2 = texture2D(uNoise, p * 0.0273 + vec2(-uTime * 0.008, uTime * 0.013)).rgb;
    col *= 1.0 + (n1.r + n2.g - 1.0) * 0.22;
    float foam = clamp(vDepth * 4.0, 0.0, 1.0) * clamp(1.0 - vDepth * 1.1, 0.0, 1.0) * (0.35 + n2.b * 0.9);
    col = mix(col, vec3(1.0), foam * 0.5);
    alpha = max(alpha, foam * 0.55);
  #endif
  #if WATER_LEVEL >= 2
    vec3 V = normalize(cameraPosition - vWorld);
    vec3 N = normalize(vec3(n1.g + n2.r - 1.0, 5.0, n1.b + n2.b - 1.0));
    float fres = pow(1.0 - max(dot(N, V), 0.0), 4.0);
    col = mix(col, uSky, fres * 0.6);
    float spec = pow(max(dot(N, normalize(uSunDir + V)), 0.0), 48.0);
    col += uSunColor * spec * 0.14;
    alpha = mix(alpha, 1.0, fres * 0.7);
  #endif
  if (uOverlayMix > 0.0) {
    vec2 uv = vWorld.xz * uInvMap;
    if (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
      vec4 ov = texture2D(uOverlay, uv);
      float k = ov.a * uOverlayMix;
      col = mix(col, ov.rgb, k);
      alpha = min(1.0, alpha * (1.0 + 0.3 * k));
    }
  }
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

/**
 * @param {object} THREE
 * @param {object} env { group: THREE.Group, noiseTexture: THREE.Texture, overlayTexture: THREE.Texture, sunDir: {x,y,z} }
 */
export function createWater(THREE, env) {
  const shared = {
    uColor: { value: new THREE.Color(0x3f86a8) },
    uSky: { value: new THREE.Color(0xbcd6e6) },
    uSunDir: { value: new THREE.Vector3(env.sunDir.x, env.sunDir.y, env.sunDir.z).normalize() },
    uSunColor: { value: new THREE.Color(0xfff2d9) },
    uOpacity: { value: 0.78 },
    uTime: { value: 0 },
    uNoise: { value: env.noiseTexture },
    uOverlay: { value: env.overlayTexture },
    uOverlayMix: { value: 0 },
    uInvMap: { value: 1 / 4096 },
  };
  const materials = [0, 1, 2].map((level) => new THREE.ShaderMaterial({
    name: 'water' + level,
    defines: { WATER_LEVEL: level },
    uniforms: Object.assign(THREE.UniformsUtils.clone(THREE.UniformsLib.fog), shared),
    vertexShader: VERT, fragmentShader: FRAG,
    transparent: true, depthWrite: false, fog: true,
  }));
  const bedMaterial = new THREE.MeshLambertMaterial({ color: 0x1f4a66 });
  let level = 0;

  const root = new THREE.Group();
  root.matrixAutoUpdate = false;
  root.matrixWorldAutoUpdate = false;
  env.group.add(root);

  let state = null, world = null, n = 0, s = 0, cps = 0;
  let blocks = [];
  let ringMesh = null, bedMesh = null;

  // Scratch reused by every build.
  const wv = new Float32Array((MAX_TILES + 1) * (MAX_TILES + 1));
  const pos = new Float32Array(MAX_TILES * MAX_TILES * 12);
  const dep = new Float32Array(MAX_TILES * MAX_TILES * 4);
  const idx = new Uint16Array(MAX_TILES * MAX_TILES * 6);
  const runX0 = new Int16Array(MAX_TILES), runX1 = new Int16Array(MAX_TILES), runKey = new Float32Array(MAX_TILES), runUsed = new Uint8Array(MAX_TILES);
  const openX0 = new Int16Array(MAX_TILES), openX1 = new Int16Array(MAX_TILES), openY0 = new Int16Array(MAX_TILES), openKey = new Float32Array(MAX_TILES);
  const rowKey = new Float32Array(MAX_TILES);
  let nv = 0, ni = 0, minW = 0, maxW = 0;

  function quad(x0, z0, x1, z1, a, b, c, d, da, db, dc, dd) {
    const o = nv * 3;
    dep[nv] = da; dep[nv + 1] = db; dep[nv + 2] = dc; dep[nv + 3] = dd;
    pos[o] = x0; pos[o + 1] = a; pos[o + 2] = z0;
    pos[o + 3] = x1; pos[o + 4] = b; pos[o + 5] = z0;
    pos[o + 6] = x0; pos[o + 7] = c; pos[o + 8] = z1;
    pos[o + 9] = x1; pos[o + 10] = d; pos[o + 11] = z1;
    idx[ni++] = nv; idx[ni++] = nv + 3; idx[ni++] = nv + 1;
    idx[ni++] = nv; idx[ni++] = nv + 2; idx[ni++] = nv + 3;
    nv += 4;
    if (a < minW) minW = a; if (a > maxW) maxW = a;
    if (b < minW) minW = b; if (b > maxW) maxW = b;
    if (c < minW) minW = c; if (c > maxW) maxW = c;
    if (d < minW) minW = d; if (d > maxW) maxW = d;
  }

  function blockSignature(b) {
    const dt = state.dirty.terrain;
    let sig = 0;
    for (let cy = b.c0y; cy < b.c0y + b.ch; cy++) for (let cx = b.c0x; cx < b.c0x + b.cw; cx++) sig += dt[cy * cps + cx];
    return sig;
  }

  function buildBlock(b) {
    const water = world.water, waterY = world.waterY, hv = world.heightV;
    const w = b.cw * CHUNK, h = b.ch * CHUNK, tx0 = b.c0x * CHUNK, ty0 = b.c0y * CHUNK, ws = w + 1;
    // Water height per vertex: mean surface of the water tiles touching it, NaN when there are none.
    let any = false;
    for (let ly = 0; ly <= h; ly++) {
      const vy = ty0 + ly;
      for (let lx = 0; lx <= w; lx++) {
        const vx = tx0 + lx;
        let sum = 0, cnt = 0;
        for (let k = 0; k < 4; k++) {
          const tx = vx - (k & 1), ty = vy - (k >> 1);
          if (tx < 0 || ty < 0 || tx >= n || ty >= n) continue;
          const ti = ty * n + tx;
          if (water[ti] !== 0) { sum += waterY[ti]; cnt++; }
        }
        wv[ly * ws + lx] = cnt ? sum / cnt : NaN;
        if (cnt) any = true;
      }
    }
    nv = 0; ni = 0; minW = Infinity; maxW = -Infinity;
    if (any) {
      let openN = 0;
      for (let ly = 0; ly <= h; ly++) {
        let runN = 0;
        if (ly < h) {
          const ty = ty0 + ly;
          for (let lx = 0; lx < w; lx++) {
            const tx = tx0 + lx, wi = ly * ws + lx, vi = ty * s + tx;
            let a = wv[wi], bb = wv[wi + 1], c = wv[wi + ws], d = wv[wi + ws + 1];
            rowKey[lx] = NaN;
            // Shore tile corners that no water tile touches: the surface is faded out there, so it never ends in a hard edge.
            let fa = false, fb = false, fc = false, fd = false;
            if (water[ty * n + tx] === 0) {
              let sum = 0, cnt = 0;
              if (a === a) { sum += a; cnt++; } if (bb === bb) { sum += bb; cnt++; }
              if (c === c) { sum += c; cnt++; } if (d === d) { sum += d; cnt++; }
              if (cnt === 0) continue;
              const mean = sum / cnt;
              let lo = hv[vi]; if (hv[vi + 1] < lo) lo = hv[vi + 1]; if (hv[vi + s] < lo) lo = hv[vi + s]; if (hv[vi + s + 1] < lo) lo = hv[vi + s + 1];
              if (lo >= mean) continue;
              if (a !== a) { a = mean; fa = true; } if (bb !== bb) { bb = mean; fb = true; }
              if (c !== c) { c = mean; fc = true; } if (d !== d) { d = mean; fd = true; }
            }
            let da = a - hv[vi], db = bb - hv[vi + 1], dc = c - hv[vi + s], dd = d - hv[vi + s + 1];
            if (fa && da > 0) da = 0; if (fb && db > 0) db = 0; if (fc && dc > 0) dc = 0; if (fd && dd > 0) dd = 0;
            if (a === bb && a === c && a === d && da >= FADE_DEPTH && db >= FADE_DEPTH && dc >= FADE_DEPTH && dd >= FADE_DEPTH) rowKey[lx] = a;
            else quad(tx * TILE, ty * TILE, (tx + 1) * TILE, (ty + 1) * TILE, a, bb, c, d, da, db, dc, dd);
          }
          for (let lx = 0; lx < w;) {
            const key = rowKey[lx];
            if (key !== key) { lx++; continue; }
            let x1 = lx + 1;
            while (x1 < w && rowKey[x1] === key) x1++;
            runX0[runN] = lx; runX1[runN] = x1; runKey[runN] = key; runUsed[runN] = 0; runN++;
            lx = x1;
          }
        }
        // Rectangles from the rows above either continue with an identical run or are closed here.
        let keep = 0;
        for (let o = 0; o < openN; o++) {
          let match = -1;
          for (let r = 0; r < runN; r++) {
            if (!runUsed[r] && runX0[r] === openX0[o] && runX1[r] === openX1[o] && runKey[r] === openKey[o]) { match = r; break; }
          }
          if (match >= 0) {
            runUsed[match] = 1;
            openX0[keep] = openX0[o]; openX1[keep] = openX1[o]; openY0[keep] = openY0[o]; openKey[keep] = openKey[o]; keep++;
          } else {
            const y = openKey[o];
            quad((tx0 + openX0[o]) * TILE, (ty0 + openY0[o]) * TILE, (tx0 + openX1[o]) * TILE, (ty0 + ly) * TILE, y, y, y, y, FADE_DEPTH, FADE_DEPTH, FADE_DEPTH, FADE_DEPTH);
          }
        }
        openN = keep;
        for (let r = 0; r < runN; r++) {
          if (runUsed[r]) continue;
          openX0[openN] = runX0[r]; openX1[openN] = runX1[r]; openY0[openN] = ly; openKey[openN] = runKey[r]; openN++;
        }
      }
    }

    if (b.mesh) { root.remove(b.mesh); b.mesh.geometry.dispose(); b.mesh = null; }
    if (nv > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos.slice(0, nv * 3), 3));
      geo.setAttribute('aDepth', new THREE.BufferAttribute(dep.slice(0, nv), 1));
      geo.setIndex(new THREE.BufferAttribute(idx.slice(0, ni), 1));
      const hx = (b.x1 - b.x0) * 0.5, hz = (b.z1 - b.z0) * 0.5, hy = (maxW - minW) * 0.5;
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(b.x0 + hx, minW + hy, b.z0 + hz), Math.sqrt(hx * hx + hy * hy + hz * hz) + 1);
      const mesh = new THREE.Mesh(geo, materials[level]);
      mesh.matrixAutoUpdate = false;
      mesh.renderOrder = 1;
      root.add(mesh);
      b.mesh = mesh;
    }
    b.sig = blockSignature(b);
    b.built = true;
    stats.builds++;
  }

  /** A flat frame around the map: a 4 x 4 vertex grid without its middle cell, whose hole is the map inset by `inset` metres. */
  function ringGeometry(y, size, inset) {
    const line = [-RING, inset, size - inset, size + RING];
    const p = new Float32Array(48), nrm = new Float32Array(48), ix = new Uint16Array(48);
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 4; i++) { const o = (j * 4 + i) * 3; p[o] = line[i]; p[o + 1] = y; p[o + 2] = line[j]; nrm[o + 1] = 1; }
    }
    let k = 0;
    for (let j = 0; j < 3; j++) {
      for (let i = 0; i < 3; i++) {
        if (i === 1 && j === 1) continue;
        const v = j * 4 + i;
        ix[k++] = v; ix[k++] = v + 5; ix[k++] = v + 1; ix[k++] = v; ix[k++] = v + 4; ix[k++] = v + 5;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(p, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute('aDepth', new THREE.BufferAttribute(new Float32Array(16).fill(FADE_DEPTH), 1));
    geo.setIndex(new THREE.BufferAttribute(ix, 1));
    return geo;
  }

  const stats = { builds: 0 };

  const waterApi = {
    /** Shared uniforms; the core sets uOverlay / uOverlayMix from the data layers. */
    uniforms: shared,
    stats,
    pending: 0,

    attach(st, palette) {
      state = st; world = st.world; n = world.size; s = n + 1; cps = Math.ceil(n / CHUNK);
      const m = palette.hex;
      shared.uColor.value.setHex(m.water);
      shared.uSky.value.setHex(m.skyHorizon);
      shared.uSunColor.value.setHex(m.sun);
      shared.uOpacity.value = palette.waterOpacity;
      shared.uInvMap.value = 1 / (n * TILE);
      bedMaterial.color.setHex(m.bedDeep);
      const scps = Math.ceil(cps / SC);
      blocks = [];
      for (let by = 0; by < scps; by++) {
        for (let bx = 0; bx < scps; bx++) {
          const c0x = bx * SC, c0y = by * SC, cw = Math.min(SC, cps - c0x), ch = Math.min(SC, cps - c0y);
          blocks.push({ mesh: null, sig: -1, built: false, c0x, c0y, cw, ch, x0: c0x * CHUNK_M, z0: c0y * CHUNK_M, x1: (c0x + cw) * CHUNK_M, z1: (c0y + ch) * CHUNK_M });
        }
      }
      const size = n * TILE;
      ringMesh = new THREE.Mesh(ringGeometry(world.seaLevel, size, 0), materials[level]);
      // The bed reaches a little way in under the terrain, so nothing shows through a seam at the border.
      bedMesh = new THREE.Mesh(ringGeometry(BED_Y, size, 2 * TILE), bedMaterial);
      for (const mesh of [ringMesh, bedMesh]) { mesh.matrixAutoUpdate = false; mesh.frustumCulled = false; root.add(mesh); }
      ringMesh.renderOrder = 1;
      stats.builds = 0;
      waterApi.pending = blocks.length;
    },

    detach() {
      for (const b of blocks) if (b.mesh) { root.remove(b.mesh); b.mesh.geometry.dispose(); }
      for (const mesh of [ringMesh, bedMesh]) if (mesh) { root.remove(mesh); mesh.geometry.dispose(); }
      blocks = []; ringMesh = null; bedMesh = null; state = null; world = null;
      waterApi.pending = 0;
    },

    /** Rebuild stale blocks (nearest first, within the budget), pick the shader level, advance the shimmer. */
    update(view, settings, maxBuilds, maxMs, dt) {
      if (!state) return;
      shared.uTime.value = (shared.uTime.value + dt) % 4096;
      const want = settings.water | 0;
      if (want !== level) {
        level = want < 0 ? 0 : want > 2 ? 2 : want;
        for (const b of blocks) if (b.mesh) b.mesh.material = materials[level];
        ringMesh.material = materials[level];
      }
      const ex = view.camX, ez = view.camZ, t0 = performance.now();
      let builds = 0, pending = 0;
      for (;;) {
        let best = -1, bestD = Infinity;
        pending = 0;
        for (let i = 0; i < blocks.length; i++) {
          const b = blocks[i];
          if (b.built && b.sig === blockSignature(b)) continue;
          pending++;
          const dx = ex < b.x0 ? b.x0 - ex : ex > b.x1 ? ex - b.x1 : 0, dz = ez < b.z0 ? b.z0 - ez : ez > b.z1 ? ez - b.z1 : 0;
          const d = dx * dx + dz * dz;
          if (d < bestD) { bestD = d; best = i; }
        }
        if (best < 0 || builds >= maxBuilds || performance.now() - t0 > maxMs) break;
        buildBlock(blocks[best]);
        builds++;
      }
      waterApi.pending = pending;
    },

    dispose() {
      waterApi.detach();
      for (const m of materials) m.dispose();
      bedMaterial.dispose();
      env.group.remove(root);
    },
  };
  return waterApi;
}
