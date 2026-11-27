// Waiting freight shown at stations: one InstancedMesh per pile look (CARGO.pile), tinted with the cargo
// colour and scaled with the amount waiting. Refreshed about once a second from econ.stations[id].byCargo.

import * as THREE from 'three';
import { CARGO } from '../../sim/core/index.js';
import { Geo } from './geom.js';

const LOOKS = ['crates', 'heap', 'logs', 'barrels', 'pallets', 'pens'];
const MAX_SPOTS = 12;

function buildLook(g, look) {
  // Unit pile on a ~4 m square, base at y = 0. Cargo-coloured parts take the instance colour.
  const T = () => g.c(0xffffff).tint(1, 0);
  const P = (hex) => g.c(hex).tint(0, 0);
  switch (look) {
    case 'crates':
      for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) for (let k = 0; k < 2; k++) {
        if (j === 1 && i + k === 2) continue;
        if ((i + k + j) & 1) T(); else g.c(0xd8d8d8).tint(1, 0);
        g.box(-1.9 + i * 1.95, j * 1.5, -1.9 + k * 1.95, -0.05 + i * 1.95, j * 1.5 + 1.45, -0.05 + k * 1.95, 0x3f);
      }
      break;
    case 'heap':
      T(); g.cone(0, 0, -0.2, 2.2, 2.2, 8);
      g.c(0xc8c8c8).tint(1, 0); g.cone(0.9, 0.6, -0.2, 1.2, 1.3, 7);
      break;
    case 'logs':
      T();
      for (let j = 0; j < 3; j++) for (let i = 0; i < 4 - j; i++) { const z = -1.4 + (i + j * 0.5) * 0.95, y = 0.45 + j * 0.8; g.tube(-2, y, z, 2, y, z, 0.45, 0.45, 6, true, true); }
      break;
    case 'barrels':
      for (let i = 0; i < 6; i++) {
        const x = -1.2 + (i % 3) * 1.2, z = -0.6 + ((i / 3) | 0) * 1.2;
        T(); g.cyl(x, z, 0, 1.3, 0.52, 0.52, 8, true);
        P(0x2d2f31); g.cyl(x, z, 0.62, 0.72, 0.54, 0.54, 8, false);
      }
      T(); g.cyl(-0.6, 0, 1.3, 2.6, 0.52, 0.52, 8, true); g.cyl(0.6, 0, 1.3, 2.6, 0.52, 0.52, 8, true);
      break;
    case 'pallets':
      for (let j = 0; j < 3; j++) {
        P(0x8a6a44); g.box(-1.8, j * 0.95, -1.8, 1.8, j * 0.95 + 0.15, 1.8, 0x3f);
        T(); g.box(-1.65, j * 0.95 + 0.15, -1.65, 1.65, j * 0.95 + 0.9, 1.65, 0x3f);
      }
      break;
    default: // pens: a fenced pen with animals in the cargo colour
      P(0x6b5238);
      g.q2(-2, 0, -2, 2, 0, -2, 2, 1.1, -2, -2, 1.1, -2); g.q2(2, 0, -2, 2, 0, 2, 2, 1.1, 2, 2, 1.1, -2);
      g.q2(2, 0, 2, -2, 0, 2, -2, 1.1, 2, 2, 1.1, 2); g.q2(-2, 0, 2, -2, 0, -2, -2, 1.1, -2, -2, 1.1, 2);
      T();
      for (let i = 0; i < 4; i++) { const x = -1 + (i & 1) * 1.6, z = -1 + (i >> 1) * 1.7; g.box(x - 0.7, 0.45, z - 0.3, x + 0.7, 1.2, z + 0.3, 0x3f); g.box(x + 0.6, 0.9, z - 0.22, x + 1.0, 1.35, z + 0.22, 0x3f); }
  }
  g.tint(0, 0);
}

/**
 * @param {{state:object, mats:object, group:object, pileSpots:(st:object, out:Float32Array, max:number) => number}} ctx
 */
export function createPiles(ctx) {
  const state = ctx.state;
  const g = new Geo({ tint: true, cap: 1024 });
  const lookIndex = {};
  const meshes = LOOKS.map((look, k) => {
    lookIndex[look] = k;
    g.reset(); buildLook(g, look);
    const geo = g.toGeometry();
    const tb = new Float32Array(4 * 4096).fill(1);
    geo.setAttribute('tintB', new THREE.InstancedBufferAttribute(tb, 4));
    const mesh = new THREE.InstancedMesh(geo, ctx.mats.tint, 4096);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(4096 * 3), 3);
    mesh.count = 0; mesh.frustumCulled = false; mesh.matrixAutoUpdate = false; mesh.visible = false;
    mesh.name = 'piles:' + look;
    ctx.group.add(mesh);
    return mesh;
  });
  const spots = new Float32Array(MAX_SPOTS * 3);
  const col = new THREE.Color();
  let t = 1e9;
  let instances = 0;

  function rebuild(maxDist, ex, ez) {
    for (let k = 0; k < meshes.length; k++) meshes[k].count = 0;
    instances = 0;
    const econ = state.econ, st = state.net.stations;
    if (!econ || !econ.stations) return;
    const md2 = maxDist * maxDist;
    for (let id = 1; id < st.length; id++) {
      const s = st[id];
      const se = econ.stations[id];
      if (!s || !se || !se.count) continue;
      const dx = s.x - ex, dz = s.z - ez;
      if (dx * dx + dz * dz > md2) continue;
      const by = se.byCargo;
      let n = -1;
      for (let c = 1; c < by.length; c++) {
        const units = by[c];
        if (units <= 0) continue;
        const def = CARGO[c];
        if (!def || def.pile === 'none') continue;
        if (n < 0) n = ctx.pileSpots(s, spots, MAX_SPOTS);
        if (n <= 0) break;
        const k = lookIndex[def.pile];
        if (k === undefined) continue;
        // Big stockpiles spread over a second spot.
        const fill = Math.min(1, units / Math.max(20, s.capacity || 100));
        const parts = fill > 0.5 && n > 1 ? 2 : 1;
        for (let p = 0; p < parts && n > 0; p++) {
          n--;
          const mesh = meshes[k];
          if (mesh.count >= 4096) continue;
          const i = mesh.count++;
          const sc = 0.55 + Math.sqrt(fill) * 0.75, sy = 0.4 + fill * 0.9;
          const e = mesh.instanceMatrix.array, o = i * 16;
          const rot = (id * 7 + c) & 3, a = rot * Math.PI / 2 + (s.rot & 1 ? Math.PI / 2 : 0);
          const cs = Math.cos(a) * sc, sn = Math.sin(a) * sc;
          e[o] = cs; e[o + 1] = 0; e[o + 2] = -sn; e[o + 3] = 0;
          e[o + 4] = 0; e[o + 5] = sy; e[o + 6] = 0; e[o + 7] = 0;
          e[o + 8] = sn; e[o + 9] = 0; e[o + 10] = cs; e[o + 11] = 0;
          e[o + 12] = spots[n * 3]; e[o + 13] = spots[n * 3 + 1]; e[o + 14] = spots[n * 3 + 2]; e[o + 15] = 1;
          col.setHex(def.color, THREE.SRGBColorSpace);
          mesh.instanceColor.array[i * 3] = col.r; mesh.instanceColor.array[i * 3 + 1] = col.g; mesh.instanceColor.array[i * 3 + 2] = col.b;
          instances++;
        }
        if (n <= 0) break;
      }
    }
    for (let k = 0; k < meshes.length; k++) {
      const m = meshes[k];
      m.visible = m.count > 0;
      if (m.count > 0) { m.instanceMatrix.needsUpdate = true; m.instanceColor.needsUpdate = true; }
    }
  }

  return {
    get instances() { return instances; },
    update(dt, settings, view) {
      t += dt;
      if (t < 1) return;
      t = 0;
      rebuild(Math.max(400, settings.detailDistance * 1.6), view.camX, view.camZ);
      const shadows = settings.shadows;
      for (let k = 0; k < meshes.length; k++) if (meshes[k].castShadow !== shadows) meshes[k].castShadow = shadows;
    },
    /** Force a refresh on the next update (a station was added or removed). */
    touch() { t = 1e9; },
    dispose() { for (const m of meshes) { ctx.group.remove(m); m.geometry.dispose(); m.dispose(); } },
  };
}
