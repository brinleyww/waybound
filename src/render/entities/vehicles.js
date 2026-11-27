// Vehicles: one pooled InstancedMesh per (body style, era), filled every frame from the vehicles module's
// render data (SPEC 9.2). Parts are interpolated prev -> cur with sim.alpha, culled by frustum and distance,
// and written straight into the instance buffers; the only uploads are the used ranges of each pool.
// Steam and exhaust puffs (high tier) are a ring buffer of points advanced on the CPU.

import * as THREE from 'three';
import { MODE, TRACTION } from '../../sim/core/index.js';
import { VEHICLE_MODELS, RFLAG, RENDER_STRIDE } from '../../sim/vehicles/index.js';
import { Geo, hexToLinear } from './geom.js';
import { buildVehicleModel } from './vmodels.js';

const TAU = Math.PI * 2;
// The sim already reports road and rail units 0.15 m above the node line (the road surface);
// these add what is left up to the surface network.js draws: tram rails 0.2 m, rail top 0.47 m.
const LIFT = [0, 0.05, 0.32, 0, 0];
const MAX_PUFFS = 768;

/**
 * @param {{core:object, mats:object, group:object}} ctx
 */
export function createVehicleLayer(ctx) {
  const { core, mats, group } = ctx;
  const g = new Geo({ tint: true, cap: 4096 });
  /** @type {Map<string, object>} body:era -> pool */
  const pools = new Map();
  const poolList = [];
  /** Per model idx: its pool, or null until first seen. */
  let modelPool = [];
  let models = VEHICLE_MODELS;
  let sim = null;

  const frustum = new THREE.Frustum();
  const projView = new THREE.Matrix4();
  const sphere = new THREE.Sphere();
  const livery = new Float32Array(3);

  // Interpolated head position of every part this frame (for vehiclePos and picking).
  let partCap = 0;
  let px = new Float32Array(0), py = new Float32Array(0), pz = new Float32Array(0), ph = new Float32Array(0);
  let drawn = new Uint8Array(0);
  let emitAcc = new Float32Array(0);
  let partCount = 0;

  // ---- smoke
  const puffPos = new Float32Array(MAX_PUFFS * 3), puffData = new Float32Array(MAX_PUFFS * 3);
  const puffVel = new Float32Array(MAX_PUFFS * 3), puffLife = new Float32Array(MAX_PUFFS);
  for (let i = 0; i < MAX_PUFFS; i++) puffData[i * 3] = 1;
  let puffHead = 0, puffLive = 0;
  const puffGeo = new THREE.BufferGeometry();
  const puffPosAttr = new THREE.BufferAttribute(puffPos, 3).setUsage(THREE.DynamicDrawUsage);
  const puffDataAttr = new THREE.BufferAttribute(puffData, 3).setUsage(THREE.DynamicDrawUsage);
  puffGeo.setAttribute('position', puffPosAttr);
  puffGeo.setAttribute('aData', puffDataAttr);
  const puffs = new THREE.Points(puffGeo, mats.smoke);
  puffs.frustumCulled = false;
  puffs.renderOrder = 5;
  puffs.visible = false;
  group.add(puffs);
  let wind = 0;

  function poolFor(m) {
    const key = m.body + ':' + (m.era | 0);
    let p = pools.get(key);
    if (p) return p;
    g.reset();
    const info = buildVehicleModel(g, m.body, m.era | 0);
    const geo = g.toGeometry();
    const cap = 16;
    const tintB = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('tintB', tintB);
    const mesh = new THREE.InstancedMesh(geo, mats.tint, cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3).setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.name = 'vehicles:' + key;
    group.add(mesh);
    p = { key, info, mesh, geo, cap, n: 0, tris: g.triangles };
    pools.set(key, p);
    poolList.push(p);
    return p;
  }

  function growPool(p) {
    const cap = p.cap * 2;
    const old = p.mesh;
    const mat = new Float32Array(cap * 16); mat.set(old.instanceMatrix.array);
    const col = new Float32Array(cap * 3); col.set(old.instanceColor.array);
    const tb = new Float32Array(cap * 4); tb.set(p.geo.attributes.tintB.array);
    p.geo.setAttribute('tintB', new THREE.InstancedBufferAttribute(tb, 4).setUsage(THREE.DynamicDrawUsage));
    const mesh = new THREE.InstancedMesh(p.geo, mats.tint, cap);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(mat, 16).setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false; mesh.matrixAutoUpdate = false; mesh.name = old.name;
    mesh.castShadow = old.castShadow;
    group.remove(old); old.dispose();
    group.add(mesh);
    p.mesh = mesh; p.cap = cap;
  }

  function ensureParts(n) {
    if (n <= partCap) return;
    let cap = Math.max(64, partCap);
    while (cap < n) cap *= 2;
    const keep = emitAcc;
    px = new Float32Array(cap); py = new Float32Array(cap); pz = new Float32Array(cap); ph = new Float32Array(cap);
    drawn = new Uint8Array(cap);
    emitAcc = new Float32Array(cap); emitAcc.set(keep.subarray(0, Math.min(keep.length, cap)));
    partCap = cap;
  }

  function spawnPuff(x, y, z, size, grey, life) {
    const i = puffHead;
    puffHead = (puffHead + 1) % MAX_PUFFS;
    puffPos[i * 3] = x; puffPos[i * 3 + 1] = y; puffPos[i * 3 + 2] = z;
    puffData[i * 3] = 0; puffData[i * 3 + 1] = size; puffData[i * 3 + 2] = grey;
    puffVel[i * 3] = Math.cos(wind) * 1.2 + (Math.sin(i * 12.9898) * 0.5); puffVel[i * 3 + 1] = 2.4 + (i % 7) * 0.12; puffVel[i * 3 + 2] = Math.sin(wind) * 1.2 + (Math.cos(i * 78.233) * 0.5);
    puffLife[i] = life;
    if (puffLive < MAX_PUFFS) puffLive++;
  }

  function stepPuffs(dt) {
    let alive = 0;
    for (let i = 0; i < MAX_PUFFS; i++) {
      const a = puffData[i * 3];
      if (a >= 1) continue;
      const na = a + dt / puffLife[i];
      puffData[i * 3] = na >= 1 ? 1 : na;
      puffPos[i * 3] += puffVel[i * 3] * dt; puffPos[i * 3 + 1] += puffVel[i * 3 + 1] * dt; puffPos[i * 3 + 2] += puffVel[i * 3 + 2] * dt;
      puffVel[i * 3 + 1] *= 0.985;
      alive++;
    }
    puffLive = alive;
  }

  return {
    attach(s) {
      sim = s;
      const api = s.api && s.api.vehicles;
      models = (api && api.models) || VEHICLE_MODELS;
      modelPool = new Array(models.length).fill(null);
      partCount = 0;
    },

    detach() {
      for (const p of poolList) { group.remove(p.mesh); p.geo.dispose(); p.mesh.dispose(); }
      pools.clear(); poolList.length = 0; modelPool = [];
      for (let i = 0; i < MAX_PUFFS; i++) puffData[i * 3] = 1;
      puffLive = 0; puffs.visible = false;
      sim = null; partCount = 0;
    },

    dispose() {
      this.detach();
      group.remove(puffs); puffGeo.dispose();
    },

    /** @returns {number} vehicle parts drawn */
    update(dt, alpha, settings) {
      for (let k = 0; k < poolList.length; k++) poolList[k].n = 0;
      if (!sim) return 0;
      const api = sim.api.vehicles;
      const R = api && api.render;
      const count = R ? R.count : 0;
      ensureParts(count);
      partCount = count;
      const cam = core.camera, view = core.view;
      projView.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      frustum.setFromProjectionMatrix(projView);
      const ex = view.camX, ey = view.camY, ez = view.camZ;
      const maxD = settings.vehicleDistance;
      const smokeOn = settings.particles;
      const shadows = settings.shadows;
      wind += dt * 0.02;
      let total = 0;
      if (count > 0) {
        const cur = R.cur, prev = R.prev, modelArr = R.model, colorArr = R.color, flags = R.flags;
        const inv = 1 - alpha;
        for (let i = 0; i < count; i++) {
          drawn[i] = 0;
          const f = flags[i];
          if (!(f & RFLAG.VISIBLE) || (f & RFLAG.UNDERGROUND)) continue;
          const o = i * RENDER_STRIDE;
          let x, y, z, h, pitch, roll;
          if (f & RFLAG.TELEPORT) { x = cur[o]; y = cur[o + 1]; z = cur[o + 2]; h = cur[o + 3]; pitch = cur[o + 4]; roll = cur[o + 5]; }
          else {
            x = prev[o] * inv + cur[o] * alpha; y = prev[o + 1] * inv + cur[o + 1] * alpha; z = prev[o + 2] * inv + cur[o + 2] * alpha;
            let dh = cur[o + 3] - prev[o + 3];
            dh -= Math.round(dh / TAU) * TAU;
            h = prev[o + 3] + dh * alpha;
            pitch = prev[o + 4] * inv + cur[o + 4] * alpha; roll = prev[o + 5] * inv + cur[o + 5] * alpha;
          }
          const mi = modelArr[i];
          const m = models[mi];
          if (!m) continue;
          y += LIFT[m.mode] || 0;
          px[i] = x; py[i] = y; pz[i] = z; ph[i] = h;
          const len = m.lenM > 0 ? m.lenM : 10;
          const dx = x - ex, dy = y - ey, dz = z - ez;
          const d2 = dx * dx + dy * dy + dz * dz;
          // Small things vanish sooner than long trains and airliners.
          let lim = len * 90; if (lim < 260) lim = 260; if (lim > maxD) lim = maxD;
          if (d2 > lim * lim) continue;
          let p = modelPool[mi];
          if (!p) p = modelPool[mi] = poolFor(m);
          const info = p.info;
          const sx = len / info.L;
          const syz = info.uniform ? sx : 1;
          sphere.center.set(x, y + info.H * syz * 0.5, z);
          sphere.radius = (len * 0.5 + info.W * syz * 0.5 + 2);
          if (!frustum.intersectsSphere(sphere)) continue;
          drawn[i] = 1;
          if (p.n >= p.cap) growPool(p);
          const k = p.n++;
          const e = p.mesh.instanceMatrix.array, eo = k * 16;
          const c = Math.cos(h), s = -Math.sin(h), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
          e[eo] = c * cp * sx; e[eo + 1] = sp * sx; e[eo + 2] = -s * cp * sx; e[eo + 3] = 0;
          e[eo + 4] = (-c * sp * cr + s * sr) * syz; e[eo + 5] = cp * cr * syz; e[eo + 6] = (s * sp * cr + c * sr) * syz; e[eo + 7] = 0;
          e[eo + 8] = (c * sp * sr + s * cr) * syz; e[eo + 9] = -cp * sr * syz; e[eo + 10] = (-s * sp * sr + c * cr) * syz; e[eo + 11] = 0;
          e[eo + 12] = x; e[eo + 13] = y; e[eo + 14] = z; e[eo + 15] = 1;
          hexToLinear(colorArr[i], p.mesh.instanceColor.array, k * 3);
          const tb = p.geo.attributes.tintB.array;
          hexToLinear(m.color, livery, 0);
          tb[k * 4] = livery[0]; tb[k * 4 + 1] = livery[1]; tb[k * 4 + 2] = livery[2];
          tb[k * 4 + 3] = f & RFLAG.LOADED ? 1 : 0;
          total++;

          if (smokeOn && (f & RFLAG.SMOKE) && info.smokeY > 0 && d2 < 900 * 900) {
            const moving = (f & RFLAG.MOVING) !== 0;
            const steam = m.traction === TRACTION.STEAM;
            const rate = steam ? (moving ? 7 : 1.6) : (moving ? 2.5 : 0.6);
            emitAcc[i] += dt * rate;
            if (emitAcc[i] >= 1) {
              emitAcc[i] -= 1;
              if (emitAcc[i] > 2) emitAcc[i] = 0;
              // Emitter in world space: the model-space offset through the instance matrix.
              const ox = info.smokeX, oy = info.smokeY, oz = info.smokeZ;
              const wx = x + e[eo] * ox + e[eo + 4] * oy + e[eo + 8] * oz;
              const wy = y + e[eo + 1] * ox + e[eo + 5] * oy + e[eo + 9] * oz;
              const wz = z + e[eo + 2] * ox + e[eo + 6] * oy + e[eo + 10] * oz;
              const ship = m.mode === MODE.WATER;
              spawnPuff(wx, wy, wz, steam ? (ship ? 4.5 : 2.6) : 1.6, steam ? 0.9 : 0.32, steam ? 3.2 : 2.2);
            }
          }
        }
      }
      for (let k = 0; k < poolList.length; k++) {
        const p = poolList[k], mesh = p.mesh;
        mesh.count = p.n;
        mesh.visible = p.n > 0;
        if (p.n > 0) {
          const im = mesh.instanceMatrix, ic = mesh.instanceColor, tb = p.geo.attributes.tintB;
          im.clearUpdateRanges(); im.addUpdateRange(0, p.n * 16); im.needsUpdate = true;
          ic.clearUpdateRanges(); ic.addUpdateRange(0, p.n * 3); ic.needsUpdate = true;
          tb.clearUpdateRanges(); tb.addUpdateRange(0, p.n * 4); tb.needsUpdate = true;
          if (mesh.castShadow !== shadows) mesh.castShadow = shadows;
        }
      }
      if (smokeOn || puffLive > 0) {
        stepPuffs(dt);
        puffs.visible = puffLive > 0;
        if (puffs.visible) {
          puffPosAttr.needsUpdate = true; puffDataAttr.needsUpdate = true;
          const r = core.renderer;
          mats.smoke.uniforms.uScale.value = r.domElement.height / (2 * Math.tan(cam.fov * Math.PI / 360));
        }
      } else puffs.visible = false;
      return total;
    },

    /** Interpolated head of a vehicle this frame. */
    vehiclePos(id, out) {
      if (!sim) return false;
      const api = sim.api.vehicles;
      const i = api.partStart ? api.partStart(id) : -1;
      if (i < 0 || i >= partCount) return false;
      const R = api.render;
      if (!(R.flags[i] & RFLAG.VISIBLE)) return false;
      out.x = px[i]; out.y = py[i]; out.z = pz[i]; out.heading = ph[i];
      return true;
    },

    /**
     * Nearest drawn part hit by the ray (sphere test). Returns the vehicle id and fills hit, or 0.
     * @param {{ox:number,oy:number,oz:number,dx:number,dy:number,dz:number}} r
     */
    pick(r, hit) {
      if (!sim || partCount === 0) return 0;
      const R = sim.api.vehicles.render;
      let best = 0, bestT = Infinity;
      for (let i = 0; i < partCount; i++) {
        if (!drawn[i]) continue;
        const m = models[R.model[i]];
        if (!m) continue;
        const p = modelPool[R.model[i]];
        if (!p) continue;
        const len = m.lenM > 0 ? m.lenM : 10;
        const sc = p.info.uniform ? len / p.info.L : 1;
        // Ray against the unit's box in its own frame (heading only; a slightly padded box).
        const hx = len * 0.5 + 0.3, hy = p.info.H * sc * 0.5 + 0.3, hz = Math.max(1.2, p.info.W * sc * 0.5) + 0.3;
        const c = Math.cos(ph[i]), s = Math.sin(ph[i]);
        const wx = r.ox - px[i], wy = r.oy - (py[i] + hy), wz = r.oz - pz[i];
        const lox = c * wx + s * wz, loz = -s * wx + c * wz, ldx = c * r.dx + s * r.dz, ldz = -s * r.dx + c * r.dz;
        let t0 = 0, t1 = bestT;
        if (Math.abs(ldx) < 1e-9) { if (lox < -hx || lox > hx) continue; } else { let a = (-hx - lox) / ldx, b = (hx - lox) / ldx; if (a > b) { const t = a; a = b; b = t; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
        if (Math.abs(r.dy) < 1e-9) { if (wy < -hy || wy > hy) continue; } else { let a = (-hy - wy) / r.dy, b = (hy - wy) / r.dy; if (a > b) { const t = a; a = b; b = t; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
        if (Math.abs(ldz) < 1e-9) { if (loz < -hz || loz > hz) continue; } else { let a = (-hz - loz) / ldz, b = (hz - loz) / ldz; if (a > b) { const t = a; a = b; b = t; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
        if (t0 > t1) continue;
        bestT = t0; best = R.veh[i]; hit.x = r.ox + r.dx * t0; hit.y = r.oy + r.dy * t0; hit.z = r.oz + r.dz * t0;
      }
      hit.t = bestT;
      return best;
    },

    get pools() { return poolList.length; },
    get triangles() { let t = 0; for (const p of poolList) t += p.tris * p.n; return t; },
  };
}
