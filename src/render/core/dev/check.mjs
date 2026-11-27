// Node checks for the parts of render-core that need neither a browser nor three.js:
//   node --test src/render/core/dev/check.mjs
// quality (detection, governor), rig (bounds, smoothing, follow), picking (heightfield ray cast), view (culling).

import test from 'node:test';
import assert from 'node:assert/strict';
import { TILE, CHUNK_M } from '../../../sim/core/constants.js';
import { heightAt, surfaceAt } from '../../../sim/core/grid.js';
import { QUALITY_PRESETS, GOVERNOR, classifyGpu, detectTier, createQuality } from '../quality.js';
import { createRig, RIG_LIMITS } from '../rig.js';
import { raycastTerrain } from '../picking.js';
import { createView, viewAttach, viewUpdate, frustumPlanes } from '../view.js';
import { paletteFor } from '../palette.js';
import { makeFakeSim } from './fakeworld.js';

const sim = makeFakeSim({ size: 64, seed: 5 });
const world = sim.state.world;
const SIZE = world.size * TILE;

function newQuality(env, dpr = 1) {
  const events = [];
  const q = createQuality({ emit: (name, payload) => events.push([name, payload]), env: () => env, dpr: () => dpr });
  return { q, events };
}
/** Feed `seconds` of frames of `ms` each. */
function run(q, seconds, ms, cpuMs = ms * 0.5) {
  for (let t = 0; t < seconds; t += ms / 1000) q.govern(ms / 1000, cpuMs, true);
}

test('presets carry every contracted key and respect the low-tier rules', () => {
  const keys = ['tier', 'pixelRatio', 'minPixelRatio', 'drawDistance', 'shadows', 'shadowMapSize', 'shadowDistance', 'antialias', 'treeDensity',
    'treeDistance', 'detailDistance', 'buildingDistance', 'vehicleDistance', 'labelDistance', 'particles', 'water', 'chunkBuildsPerFrame'];
  for (const tier of ['low', 'medium', 'high']) {
    const p = QUALITY_PRESETS[tier];
    assert.equal(p.tier, tier);
    for (const k of keys) assert.ok(k in p, tier + '.' + k);
    assert.ok(p.minPixelRatio <= p.pixelRatio && p.drawDistance >= GOVERNOR.minDrawDistance);
  }
  const low = QUALITY_PRESETS.low;
  assert.ok(!low.shadows && !low.antialias && !low.particles && low.pixelRatio <= 1 && low.water === 0);
  assert.equal(low.treeDensity, 0.35);
});

test('gpu strings sort into classes and tiers', () => {
  assert.equal(classifyGpu('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)'), 'software');
  assert.equal(classifyGpu('ANGLE (Intel, Intel(R) HD Graphics 4000 Direct3D11 vs_5_0 ps_5_0)'), 'old');
  assert.equal(classifyGpu('ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0)'), 'integrated');
  assert.equal(classifyGpu('ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0)'), 'discrete');
  assert.equal(classifyGpu('Mali-G52'), 'mobile');
  assert.equal(classifyGpu(''), 'unknown');
  assert.equal(detectTier({ gpu: 'llvmpipe (LLVM 15.0.7, 256 bits)', cores: 16, memory: 32, pixels: 2e6 }), 'low');
  assert.equal(detectTier({ gpu: '', cores: 2, memory: 0, pixels: 0 }), 'low');
  assert.equal(detectTier({ gpu: '', cores: 8, memory: 0, pixels: 0 }), 'medium');
  assert.equal(detectTier({ gpu: 'Intel(R) UHD Graphics 620', cores: 4, memory: 8, pixels: 2e6 }), 'medium');
  assert.equal(detectTier({ gpu: 'Intel(R) UHD Graphics 620', cores: 2, memory: 4, pixels: 2e6 }), 'low');
  assert.equal(detectTier({ gpu: 'Intel(R) Iris(R) Xe Graphics', cores: 8, memory: 16, pixels: 8.3e6 }), 'low');
  assert.equal(detectTier({ gpu: 'NVIDIA GeForce RTX 3060', cores: 12, memory: 8, pixels: 2e6 }), 'high');
});

test('set() applies presets, bumps ver and announces the change', () => {
  const { q, events } = newQuality({ gpu: 'Intel(R) UHD Graphics 620', cores: 4, memory: 8, pixels: 2e6 });
  const v = q.ver;
  q.set('high');
  assert.equal(q.settings.tier, 'high');
  assert.equal(q.settings.shadows, true);
  assert.ok(q.ver > v);
  assert.deepEqual(events.at(-1), ['quality:changed', { mode: 'high', tier: 'high' }]);
  q.set('auto');
  assert.equal(q.mode, 'auto');
  assert.equal(q.settings.tier, 'medium');
  q.set('nonsense');
  assert.equal(q.mode, 'auto');
});

test('governor: pixel ratio, then draw distance, then shadows, then (auto only) a tier', () => {
  const { q } = newQuality({ gpu: 'NVIDIA GeForce RTX 3060', cores: 12, memory: 16, pixels: 2e6 }, 2);
  q.set('high');
  const s = q.settings;
  run(q, 3, 16, 3);
  assert.equal(s.pixelRatio, 2, 'smooth frames change nothing below the preset');
  let guard = 0;
  while (s.pixelRatio > s.minPixelRatio && guard++ < 50) { const before = s.pixelRatio; run(q, 3.5, 40); assert.ok(s.pixelRatio <= before); }
  assert.equal(s.pixelRatio, QUALITY_PRESETS.high.minPixelRatio);
  assert.equal(s.drawDistance, QUALITY_PRESETS.high.drawDistance, 'distance untouched until the pixel ratio is at its floor');
  guard = 0;
  while (s.drawDistance > GOVERNOR.minDrawDistance && guard++ < 50) run(q, 3.5, 40);
  assert.equal(s.drawDistance, GOVERNOR.minDrawDistance);
  assert.equal(s.shadows, true);
  run(q, 3.5, 40);
  assert.equal(s.shadows, false);
  run(q, 12, 40);
  assert.equal(s.tier, 'high', 'a fixed mode never changes tier');

  q.set('auto');
  assert.equal(s.tier, 'high');
  guard = 0;
  while (s.tier !== 'low' && guard++ < 200) run(q, 3.5, 40);
  assert.equal(s.tier, 'low');
  assert.ok(s.pixelRatio <= 1 && s.drawDistance === GOVERNOR.minDrawDistance, 'a tier step keeps what was already given up');
  guard = 0;
  while (s.pixelRatio > s.minPixelRatio && guard++ < 50) run(q, 3.5, 40);
  assert.equal(s.pixelRatio, QUALITY_PRESETS.low.minPixelRatio);
});

test('governor: a 30 fps frame cap is not read as an overloaded GPU', () => {
  const { q } = newQuality({ gpu: 'NVIDIA GeForce RTX 3060', cores: 8 }, 1);
  q.set('high');
  q.capMs = 1000 / 30;
  const before = JSON.stringify(q.settings);
  run(q, 20, 33.4, 4);
  assert.equal(JSON.stringify(q.settings), before);
  run(q, 20, 33.4, 30);                      // the main thread itself is overloaded
  assert.notEqual(JSON.stringify(q.settings), before);
});

test('governor: very slow devices are seen as slow, single hitches are not', () => {
  const { q } = newQuality({ gpu: '', cores: 2 }, 1);
  q.set('low');
  run(q, 6, 16, 3);
  const pr = q.settings.pixelRatio;
  q.govern(0.25, 200, true);                 // one hitch
  run(q, 2, 16, 3);
  assert.equal(q.settings.pixelRatio, pr);
  run(q, 8, 250, 200);                       // 4 fps
  assert.ok(q.settings.pixelRatio < pr);
});

test('governor: steps back up when frames are fast, never above the preset or the detected tier', () => {
  const { q } = newQuality({ gpu: 'Intel(R) UHD Graphics 620', cores: 4, memory: 8, pixels: 2e6 }, 2);
  q.set('auto');
  const s = q.settings;
  assert.equal(s.tier, 'medium');
  let guard = 0;
  while (s.tier !== 'low' && guard++ < 200) run(q, 3.5, 40);
  run(q, 900, 8, 2);
  assert.equal(s.tier, 'medium');
  assert.equal(s.pixelRatio, QUALITY_PRESETS.medium.pixelRatio);
  assert.equal(s.drawDistance, QUALITY_PRESETS.medium.drawDistance);
  run(q, 300, 8, 2);
  assert.equal(s.tier, 'medium', 'not above what the hardware was detected as');
  // Not active (menu, loading): nothing moves.
  const ver = q.ver;
  for (let i = 0; i < 600; i++) q.govern(0.04, 30, false);
  assert.equal(q.ver, ver);
});

test('rig: bounds, limits and smoothing', () => {
  const rig = createRig({ pickGround: () => null });
  rig.setWorld(world);
  rig.setState({ x: SIZE / 2, z: SIZE / 2, dist: 500, yaw: 0, pitch: 0.9 });
  rig.update(0.016);
  const cp = Math.cos(0.9);
  assert.ok(Math.abs(rig.eyeX - SIZE / 2) < 1e-6 && Math.abs(rig.eyeZ - (SIZE / 2 + 500 * cp)) < 1e-6, 'yaw 0 puts the eye south of the target');
  rig.setTarget(-500, 1e6);
  for (let i = 0; i < 200; i++) rig.update(0.016);
  assert.equal(rig.x, 0); assert.equal(rig.z, SIZE);
  rig.zoom(1e-6); rig.tilt(-9);
  for (let i = 0; i < 200; i++) rig.update(0.016);
  assert.equal(rig.dist, RIG_LIMITS.minDist); assert.equal(rig.pitch, RIG_LIMITS.minPitch);
  rig.zoom(1e9); rig.tilt(9);
  for (let i = 0; i < 400; i++) rig.update(0.016);
  assert.ok(Math.abs(rig.dist - RIG_LIMITS.maxDistFactor * SIZE) < 0.02); assert.equal(rig.pitch, RIG_LIMITS.maxPitch);

  // Easing: one step moves part of the way, the pose settles exactly, ver stops changing.
  rig.setState({ x: 300, z: 300, dist: 400, yaw: 0, pitch: 1 });
  rig.update(0.016);
  rig.panLocal(100, 0);
  rig.update(0.016);
  assert.ok(rig.x > 300 && rig.x < 400);
  for (let i = 0; i < 300; i++) rig.update(0.016);
  assert.equal(rig.x, 400);
  const ver = rig.ver;
  assert.equal(rig.update(0.016), false);
  assert.equal(rig.ver, ver);
  // The eye never sinks into the ground or the water.
  for (let k = 0; k < 200; k++) {
    rig.setState({ x: (k * 37) % SIZE, z: (k * 91) % SIZE, dist: 30 + (k % 7) * 40, yaw: k, pitch: 0.2 });
    rig.update(0.016);
    assert.ok(rig.eyeY >= surfaceAt(world, rig.eyeX, rig.eyeZ) + RIG_LIMITS.eyeClearance - 1e-6);
  }
});

test('rig: panLocal follows the view direction, panScreen keeps the ground under the cursor', () => {
  const rig = createRig({ pickGround: () => null });
  rig.setWorld(world);
  rig.viewH = 720;
  for (const yaw of [0, 0.7, Math.PI / 2, 2.5, -1.2]) {
    rig.setState({ x: SIZE / 2, z: SIZE / 2, dist: 300, yaw, pitch: Math.PI / 2 - 1e-3 });
    rig.update(0.016);
    // Forward on screen = away from the eye.
    const fx = rig.x - (rig.x + Math.sin(yaw)), fz = rig.z - (rig.z + Math.cos(yaw));
    rig.panLocal(0, 10);
    const g = rig.getState();
    assert.ok(Math.abs(g.x - (SIZE / 2 + fx * 10)) < 1e-6 && Math.abs(g.z - (SIZE / 2 + fz * 10)) < 1e-6);
    rig.setState({ x: SIZE / 2, z: SIZE / 2 });
    rig.panLocal(10, 0);
    const r = rig.getState();
    assert.ok(Math.abs((r.x - SIZE / 2) * fx + (r.z - SIZE / 2) * fz) < 1e-6, 'right is perpendicular to forward');
    assert.ok((r.x - SIZE / 2) * -fz + (r.z - SIZE / 2) * fx > 0, 'and points to the right-hand side');
  }
  // Looking straight down, dragging by the full view height moves the target by the visible ground height.
  rig.setState({ x: SIZE / 2, z: SIZE / 2, dist: 300, yaw: 0, pitch: RIG_LIMITS.maxPitch });
  rig.update(0.016);
  rig.panScreen(0, 720);
  const moved = Math.hypot(rig.getState().x - SIZE / 2, rig.getState().z - SIZE / 2);
  assert.ok(Math.abs(moved - 2 * 300 * rig.tanHalfFov / Math.sin(RIG_LIMITS.maxPitch)) < 1e-6);
});

test('rig: follow, flyTo and zoom toward the cursor', () => {
  let hit = null;
  const rig = createRig({ pickGround: (x, y, out) => { if (!hit) return null; out.x = hit.x; out.z = hit.z; return out; } });
  rig.setWorld(world);
  rig.setState({ x: 200, z: 200, dist: 400, yaw: 0, pitch: 1 });
  const target = { x: 500, y: 30, z: 420 };
  let alive = true;
  rig.follow((out) => { if (!alive) return false; out.x = target.x; out.y = target.y; out.z = target.z; out.heading = 0; return true; });
  assert.equal(rig.following, true);
  for (let i = 0; i < 300; i++) { target.x += 0.1; rig.update(0.016); }
  assert.ok(Math.abs(rig.x - target.x) < 1 && Math.abs(rig.z - target.z) < 1e-3);
  assert.ok(Math.abs(rig.targetY - 30) < 0.05, 'orbit centre rides at the height of the followed thing');
  rig.rotate(0.2); rig.zoom(0.9);
  assert.equal(rig.following, true, 'turning and zooming keep following');
  alive = false;
  rig.update(0.016);
  assert.equal(rig.following, false, 'the target went away');
  rig.follow(() => true);
  rig.panLocal(1, 0);
  assert.equal(rig.following, false, 'a pan cancels following');

  rig.setState({ x: 100, z: 100, dist: 400, yaw: 0, pitch: 1 });
  rig.flyTo(600, 700, 250, 1);
  for (let i = 0; i < 20; i++) rig.update(0.016);
  assert.ok(rig.x > 100 && rig.x < 600);
  for (let i = 0; i < 60; i++) rig.update(0.016);
  assert.ok(Math.abs(rig.x - 600) < 1e-6 && Math.abs(rig.z - 700) < 1e-6 && Math.abs(rig.dist - 250) < 1e-6 && Math.abs(rig.yaw - 1) < 1e-6);

  rig.setState({ x: 400, z: 400, dist: 400, yaw: 0, pitch: 1 });
  hit = { x: 500, z: 440 };
  rig.zoom(0.5, 10, 10);
  const g = rig.getState();
  assert.equal(g.dist, 200);
  assert.ok(Math.abs(g.x - 450) < 1e-9 && Math.abs(g.z - 420) < 1e-9, 'the point under the cursor stays put');
});

test('picking: hits agree with heightAt / surfaceAt', () => {
  const out = { x: 0, y: 0, z: 0, tx: 0, ty: 0, vx: 0, vy: 0, water: false };
  let rnd = 12345;
  const rand = () => ((rnd = (rnd * 1103515245 + 12345) >>> 0) / 4294967296);
  let hits = 0, wet = 0;
  for (let k = 0; k < 4000; k++) {
    const ox = rand() * SIZE * 1.4 - SIZE * 0.2, oz = rand() * SIZE * 1.4 - SIZE * 0.2, oy = world.heightMax + 20 + rand() * 600;
    const ax = rand() * SIZE, az = rand() * SIZE;
    const ay = surfaceAt(world, ax, az) - 5;
    const dx = ax - ox, dy = ay - oy, dz = az - oz;
    assert.ok(raycastTerrain(world, ox, oy, oz, dx, dy, dz, out), 'a ray aimed below the surface inside the map must hit');
    hits++;
    assert.ok(out.tx >= 0 && out.tx < world.size && out.ty >= 0 && out.ty < world.size);
    assert.ok(out.x >= out.tx * TILE - 1e-3 && out.x <= (out.tx + 1) * TILE + 1e-3 && out.z >= out.ty * TILE - 1e-3 && out.z <= (out.ty + 1) * TILE + 1e-3);
    assert.ok(Math.abs(out.vx * TILE - out.x) <= TILE / 2 + 1e-3 && Math.abs(out.vy * TILE - out.z) <= TILE / 2 + 1e-3);
    if (out.water) { wet++; assert.ok(Math.abs(out.y - world.waterY[out.ty * world.size + out.tx]) < 1e-3); }
    else assert.ok(Math.abs(out.y - heightAt(world, out.x, out.z)) < 2e-2, 'hit lies on the terrain');
    // First hit: nothing along the ray before it is below the surface.
    const t = (out.x - ox) / (dx || 1e-9);
    for (let j = 1; j < 8; j++) {
      const tt = t * j / 8, px = ox + dx * tt, pz = oz + dz * tt;
      if (px < 0 || pz < 0 || px > SIZE || pz > SIZE) continue;
      assert.ok(oy + dy * tt >= heightAt(world, px, pz) - 0.05, 'ray passed through the ground before the reported hit');
    }
  }
  assert.ok(hits === 4000 && wet > 50);
  assert.equal(raycastTerrain(world, SIZE / 2, 500, SIZE / 2, 0, 1, 0, out), false, 'upward ray');
  assert.equal(raycastTerrain(world, -500, 300, -500, -1, -1, -1, out), false, 'ray leaving the map');
  assert.ok(raycastTerrain(world, 100.5, 900, 200.5, 0, -1, 0, out), 'vertical ray');
  assert.ok(Math.abs(out.x - 100.5) < 1e-9 && Math.abs(out.z - 200.5) < 1e-9);
});

test('view: chunks behind the camera or beyond the draw distance are culled', () => {
  const big = makeFakeSim({ size: 128, seed: 3 });
  const view = createView();
  viewAttach(view, big.state);
  assert.equal(view.cps, 8);
  // Camera at the map centre, 300 m up, looking north (-z) and slightly down. Column-major view-projection.
  const eye = [1024, 300, 1024];
  const near = 2, far = 5000, f = 1 / Math.tan(20 * Math.PI / 180), aspect = 16 / 9;
  const pitch = -0.35, c = Math.cos(pitch), s = Math.sin(pitch);
  // view = Rx(-pitch) * T(-eye), camera forward = (0, s, -c)
  const viewM = [1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, -eye[0], -(c * eye[1] + s * eye[2]), -(-s * eye[1] + c * eye[2]), 1];
  const proj = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0];
  const m = new Array(16).fill(0);
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) m[col * 4 + row] += proj[k * 4 + row] * viewM[col * 4 + k];
  const planes = new Float32Array(24);
  frustumPlanes(m, planes);
  viewUpdate(view, big.state, planes, eye[0], eye[1], eye[2], 900);
  let ahead = 0;
  for (let ci = 0; ci < 64; ci++) {
    const cx = ci % 8, cy = (ci / 8) | 0, cz = (cy + 0.5) * CHUNK_M, px = (cx + 0.5) * CHUNK_M;
    const d = Math.hypot(px - eye[0], cz - eye[2]);
    if (cz > eye[2] + CHUNK_M) assert.equal(view.chunkVisible[ci], 0, 'chunk behind the camera');
    if (d > 900 + CHUNK_M * 1.5 + 400) assert.equal(view.chunkVisible[ci], 0, 'chunk beyond the draw distance');
    if (view.chunkVisible[ci]) ahead++;
    assert.ok(Math.abs(view.chunkDist[ci] - Math.hypot(px - eye[0], (view.chunkMinY[ci] + view.chunkMaxY[ci]) / 2 - eye[1], cz - eye[2])) < 1e-2);
  }
  assert.ok(ahead >= 2 && ahead === view.visibleCount);
  // The chunk straight ahead is seen.
  assert.equal(view.chunkVisible[2 * 8 + 4], 1);
  // Bounds follow terrain edits through state.dirty.terrain.
  const w = big.state.world;
  w.heightV[0] = 300; big.state.dirty.terrain[0]++;
  viewUpdate(view, big.state, planes, eye[0], eye[1], eye[2], 900);
  assert.equal(view.chunkMaxY[0], 300);
});

test('palette: every climate has its own complete ground table', () => {
  const seen = new Set();
  for (const climate of [0, 1, 2]) {
    const p = paletteFor(climate);
    assert.equal(p.ground.length, 27);
    for (const v of p.ground) assert.ok(v >= 0 && v <= 1);
    assert.equal(p.farm.length, 12);
    seen.add(Array.from(p.ground.subarray(0, 3)).join());
    assert.equal(paletteFor(climate), p, 'cached');
  }
  assert.equal(seen.size, 3);
});
