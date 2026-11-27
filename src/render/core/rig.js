// Orbit camera rig over the ground. Pure math (no three.js, no DOM listeners): src/tools routes input to the
// methods, index.js copies the resulting eye/target into the three.js camera once per frame.
//
// Two poses are kept: `goal` (where input wants the camera) and the live pose (rig.x, rig.z, rig.yaw,
// rig.pitch, rig.dist) that eases toward it, so wheel steps and key presses feel smooth at any frame rate.

import { TILE } from '../../sim/core/constants.js';
import { surfaceAt } from '../../sim/core/grid.js';

export const RIG_LIMITS = Object.freeze({ minPitch: 0.2, maxPitch: 1.5, minDist: 30, maxDistFactor: 1.2, eyeClearance: 4, flySeconds: 0.6 });

function wrap(a) {
  a = a % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2; else if (a <= -Math.PI) a += Math.PI * 2;
  return a;
}
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

/**
 * @param {object} o
 * @param {(clientX:number, clientY:number, out:object) => object|null} o.pickGround  ground under a screen point
 * @returns {object} CameraRig (see index.js typedef) plus eye/target fields and update()
 */
export function createRig(o) {
  const goal = { x: 0, z: 0, yaw: 0.6, pitch: 0.9, dist: 600 };
  const fly = { on: false, t: 0, x0: 0, z0: 0, d0: 0, y0: 0, x1: 0, z1: 0, d1: 0, y1: 0 };
  const hit = { x: 0, y: 0, z: 0, tx: 0, ty: 0, vx: 0, vy: 0, water: false };
  const followPos = { x: 0, y: 0, z: 0, heading: 0 };
  let followFn = null;
  let world = null, mapSize = 4096;
  let lastEx = NaN, lastEy = NaN, lastEz = NaN, lastTy = NaN, lastYaw = NaN;

  function clampGoal() {
    goal.x = clamp(goal.x, 0, mapSize);
    goal.z = clamp(goal.z, 0, mapSize);
    goal.pitch = clamp(goal.pitch, RIG_LIMITS.minPitch, RIG_LIMITS.maxPitch);
    goal.dist = clamp(goal.dist, RIG_LIMITS.minDist, RIG_LIMITS.maxDistFactor * mapSize);
  }
  function userMove() { fly.on = false; if (followFn) { followFn = null; rig.following = false; } }

  const rig = {
    x: 0, z: 0, yaw: 0.6, pitch: 0.9, dist: 600, ver: 0, following: false,
    /** Height of the orbit centre (terrain or the followed thing), eased. */
    targetY: 0,
    /** Camera eye in world metres, valid after update(). */
    eyeX: 0, eyeY: 400, eyeZ: 500,
    /** Metres between the eye and the ground or water straight below it. */
    eyeClear: 400,
    /** Set by the core on resize: viewport height in CSS px and tan(fov / 2). */
    viewH: 720, tanHalfFov: Math.tan(20 * Math.PI / 180),

    /** Bind to a world (or null in the menu). Keeps the pose when it still fits the map. */
    setWorld(w) {
      world = w;
      mapSize = w ? w.size * TILE : 4096;
      clampGoal();
      rig.x = clamp(rig.x, 0, mapSize); rig.z = clamp(rig.z, 0, mapSize);
      rig.targetY = w ? surfaceAt(w, rig.x, rig.z) : 0;
      lastEx = NaN;
    },

    setTarget(x, z, snap) {
      userMove();
      goal.x = x; goal.z = z; clampGoal();
      if (snap) { rig.x = goal.x; rig.z = goal.z; if (world) rig.targetY = surfaceAt(world, rig.x, rig.z); }
    },

    panScreen(dxPx, dyPx) {
      userMove();
      const mpp = 2 * rig.dist * rig.tanHalfFov / rig.viewH;
      const sinP = Math.sin(rig.pitch);
      const right = -dxPx * mpp, fwd = dyPx * mpp / (sinP < 0.25 ? 0.25 : sinP);
      const c = Math.cos(rig.yaw), s = Math.sin(rig.yaw);
      const mx = c * right - s * fwd, mz = -s * right - c * fwd;
      goal.x += mx; goal.z += mz; clampGoal();
      // Dragging is 1:1: the live pose moves with the goal instead of easing after it.
      rig.x = clamp(rig.x + mx, 0, mapSize); rig.z = clamp(rig.z + mz, 0, mapSize);
    },

    panLocal(dx, dz) {
      userMove();
      const c = Math.cos(goal.yaw), s = Math.sin(goal.yaw);
      goal.x += c * dx - s * dz; goal.z += -s * dx - c * dz;
      clampGoal();
    },

    rotate(dYaw) { fly.on = false; goal.yaw += dYaw; },
    tilt(dPitch) { fly.on = false; goal.pitch += dPitch; clampGoal(); },

    zoom(factor, clientX, clientY) {
      if (!(factor > 0)) return;
      fly.on = false;
      const before = goal.dist;
      goal.dist *= factor; clampGoal();
      const f = goal.dist / before;
      if (clientX !== undefined && clientY !== undefined && !followFn && f !== 1 && o.pickGround(clientX, clientY, hit)) {
        goal.x = hit.x + (goal.x - hit.x) * f;
        goal.z = hit.z + (goal.z - hit.z) * f;
        clampGoal();
      }
    },

    flyTo(x, z, dist, yaw) {
      userMove();
      fly.on = true; fly.t = 0;
      fly.x0 = rig.x; fly.z0 = rig.z; fly.d0 = rig.dist; fly.y0 = rig.yaw;
      fly.x1 = clamp(x, 0, mapSize); fly.z1 = clamp(z, 0, mapSize);
      fly.d1 = dist === undefined ? goal.dist : clamp(dist, RIG_LIMITS.minDist, RIG_LIMITS.maxDistFactor * mapSize);
      fly.y1 = yaw === undefined ? goal.yaw : rig.yaw + wrap(yaw - rig.yaw);
    },

    follow(getPos) {
      fly.on = false;
      followFn = typeof getPos === 'function' ? getPos : null;
      rig.following = !!followFn;
    },

    getState() { return { x: goal.x, z: goal.z, yaw: goal.yaw, pitch: goal.pitch, dist: goal.dist }; },

    setState(st) {
      if (!st) return;
      fly.on = false;
      if (Number.isFinite(st.x)) goal.x = st.x;
      if (Number.isFinite(st.z)) goal.z = st.z;
      if (Number.isFinite(st.yaw)) goal.yaw = st.yaw;
      if (Number.isFinite(st.pitch)) goal.pitch = st.pitch;
      if (Number.isFinite(st.dist)) goal.dist = st.dist;
      clampGoal();
      rig.x = goal.x; rig.z = goal.z; rig.yaw = goal.yaw; rig.pitch = goal.pitch; rig.dist = goal.dist;
      if (world) rig.targetY = surfaceAt(world, rig.x, rig.z);
    },

    /** Advance smoothing by dt seconds and recompute the eye. @returns {boolean} true when the pose changed */
    update(dt) {
      if (followFn) {
        if (followFn(followPos) === false) { followFn = null; rig.following = false; }
        else { goal.x = followPos.x; goal.z = followPos.z; clampGoal(); }
      }
      if (fly.on) {
        fly.t += dt / RIG_LIMITS.flySeconds;
        const t = fly.t >= 1 ? 1 : fly.t;
        const e = t * t * (3 - 2 * t);
        goal.x = fly.x0 + (fly.x1 - fly.x0) * e; goal.z = fly.z0 + (fly.z1 - fly.z0) * e;
        goal.dist = fly.d0 + (fly.d1 - fly.d0) * e; goal.yaw = fly.y0 + (fly.y1 - fly.y0) * e;
        rig.x = goal.x; rig.z = goal.z; rig.dist = goal.dist; rig.yaw = goal.yaw;
        if (t >= 1) fly.on = false;
      }
      const k = 1 - Math.exp(-dt * 14);
      let d = goal.x - rig.x; rig.x = Math.abs(d) < 0.01 ? goal.x : rig.x + d * k;
      d = goal.z - rig.z; rig.z = Math.abs(d) < 0.01 ? goal.z : rig.z + d * k;
      d = goal.dist - rig.dist; rig.dist = Math.abs(d) < 0.01 ? goal.dist : rig.dist + d * k;
      d = goal.pitch - rig.pitch; rig.pitch = Math.abs(d) < 1e-4 ? goal.pitch : rig.pitch + d * k;
      d = goal.yaw - rig.yaw; rig.yaw = Math.abs(d) < 1e-4 ? goal.yaw : rig.yaw + d * k;
      if (goal.yaw > 64 || goal.yaw < -64) { const w = wrap(goal.yaw); rig.yaw += w - goal.yaw; goal.yaw = w; }

      let ground = 0;
      if (world) ground = surfaceAt(world, rig.x, rig.z);
      const wantY = followFn ? followPos.y : ground;
      d = wantY - rig.targetY;
      rig.targetY = Math.abs(d) < 0.01 ? wantY : rig.targetY + d * (1 - Math.exp(-dt * 8));

      const cp = Math.cos(rig.pitch);
      const ex = rig.x + rig.dist * cp * Math.sin(rig.yaw);
      const ez = rig.z + rig.dist * cp * Math.cos(rig.yaw);
      let ey = rig.targetY + rig.dist * Math.sin(rig.pitch);
      if (world) {
        const floor = surfaceAt(world, ex, ez) + RIG_LIMITS.eyeClearance;
        if (ey < floor) ey = floor;
        rig.eyeClear = ey - floor + RIG_LIMITS.eyeClearance;
      }
      rig.eyeX = ex; rig.eyeY = ey; rig.eyeZ = ez;
      const moved = ex !== lastEx || ey !== lastEy || ez !== lastEz || rig.targetY !== lastTy || rig.yaw !== lastYaw;
      if (moved) { lastEx = ex; lastEy = ey; lastEz = ez; lastTy = rig.targetY; lastYaw = rig.yaw; rig.ver++; }
      return moved;
    },
  };
  return rig;
}
