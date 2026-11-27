// sim.api.vehicles.render: one part per consist unit of every vehicle that is out of its depot,
// rewritten at the end of every vehicles.move tick (SPEC 9.2). Three position buffers rotate so the
// previous tick stays readable without copying when nothing was added or removed.

import { MODE, VSTATE, COUPLING_GAP, MAX_TRAIN_UNITS } from '../core/index.js';
import { modelByKey } from './catalogue.js';

export const RFLAG = Object.freeze({ VISIBLE: 1, MOVING: 2, SMOKE: 4, LOADED: 8, TELEPORT: 16, UNDERGROUND: 32 });
export const RENDER_STRIDE = 6;
const S = RENDER_STRIDE;

export function createRender(ctx) {
  const { state } = ctx;
  let cap = 64;
  const data = {
    count: 0, cap,
    cur: new Float32Array(cap * S), prev: new Float32Array(cap * S),
    model: new Uint16Array(cap), veh: new Int32Array(cap), color: new Uint32Array(cap), flags: new Uint8Array(cap),
    ver: 1,
  };
  let spare = new Float32Array(cap * S);
  let startOf = new Int32Array(256).fill(-1), startNew = new Int32Array(256).fill(-1);
  let partsOf = new Int32Array(256), partsNew = new Int32Array(256);
  const ds = new Float64Array(MAX_TRAIN_UNITS * 2);
  const pts = new Float64Array(MAX_TRAIN_UNITS * 2 * 5);
  const pose = new Float64Array(5);

  function grow(n) {
    if (n <= cap) return false;
    let c = cap;
    while (c < n) c *= 2;
    cap = c;
    data.cap = c;
    const cur = new Float32Array(c * S);
    cur.set(data.cur);
    data.cur = cur;
    data.prev = new Float32Array(c * S);
    spare = new Float32Array(c * S);
    data.model = new Uint16Array(c); data.veh = new Int32Array(c); data.color = new Uint32Array(c); data.flags = new Uint8Array(c);
    return true;
  }

  function growIds(n) {
    if (n <= startOf.length) return;
    let c = startOf.length;
    while (c < n) c *= 2;
    const a = new Int32Array(c).fill(-1); a.set(startOf); startOf = a;
    startNew = new Int32Array(c).fill(-1);
    const b = new Int32Array(c); b.set(partsOf); partsOf = b;
    partsNew = new Int32Array(c);
  }

  function writePart(out, i, x, y, z, h, pitch) {
    const o = i * S;
    out[o] = x; out[o + 1] = y; out[o + 2] = z; out[o + 3] = h; out[o + 4] = pitch; out[o + 5] = 0;
  }

  /** Rewrite every part. Returns nothing; bumps data.ver when the part mapping changed. */
  function update() {
    const list = state.vehicles;
    growIds(list.length + 1);
    let need = 0;
    for (let i = 1; i < list.length; i++) { const v = list[i]; if (v && v.state !== VSTATE.IN_DEPOT) need += v.units.length; }
    const grew = grow(need);
    const out = spare;
    const company = state.company.color;
    let idx = 0, mapChanged = grew || ctx.renderDirty || need !== data.count;
    for (let i = 1; i < list.length; i++) {
      const v = list[i];
      startNew[i] = -1; partsNew[i] = 0;
      if (!v || v.state === VSTATE.IN_DEPOT) continue;
      const n = v.units.length;
      const start = idx;
      startNew[i] = start; partsNew[i] = n;
      if (startOf[i] !== start || partsOf[i] !== n) mapChanged = true;
      const p = v.pos;
      const line = v.line ? state.lines[v.line] : null;
      const color = line ? line.color : company;
      let base = (v.speed > 0.2 ? RFLAG.MOVING : 0) | (v.loadN > 0 ? RFLAG.LOADED : 0);
      const smokeOk = v.speed > 0.2 || v.state === VSTATE.AT_STOP;
      if (v.mode === MODE.AIR) {
        ctx.planes.pose(v, pose);
        writePart(out, idx, pose[0], pose[1], pose[2], pose[3], pose[4]);
        const m = modelByKey(v.units[0]);
        data.model[idx] = m ? m.idx : 0; data.veh[idx] = v.id; data.color[idx] = color;
        data.flags[idx] = base | RFLAG.VISIBLE;
        v.x = pose[0]; v.y = pose[1]; v.z = pose[2]; v.heading = pose[3];
        idx++;
        continue;
      }
      // Front and back of each unit, front unit first in the direction of travel.
      let d = 0;
      for (let k = 0; k < n; k++) {
        const u = p.rev ? n - 1 - k : k;
        const m = modelByKey(v.units[u]);
        const L = m ? m.lenM : 8;
        ds[2 * k] = d; ds[2 * k + 1] = d + L;
        d += L + COUPLING_GAP;
      }
      if (v.mode === MODE.WATER) ctx.ships.sample(v, ds, 2 * n, pts);
      else ctx.track.sample(v, ds, 2 * n, pts);
      for (let k = 0; k < n; k++) {
        const u = p.rev ? n - 1 - k : k;
        const f = 10 * k, b = 10 * k + 5;
        const fx = pts[f], fy = pts[f + 1], fz = pts[f + 2], bx = pts[b], by = pts[b + 1], bz = pts[b + 2];
        const dx = fx - bx, dz = fz - bz, hd = Math.sqrt(dx * dx + dz * dz);
        let h = hd > 0.01 ? Math.atan2(dz, dx) : v.heading;
        let pitch = hd > 0.01 ? Math.atan2(fy - by, hd) : 0;
        if (k === 0) { v.x = fx; v.y = fy; v.z = fz; if (hd > 0.01) v.heading = h; }
        if (p.rev) { h += Math.PI; pitch = -pitch; }
        const at = start + u;
        writePart(out, at, (fx + bx) * 0.5, (fy + by) * 0.5, (fz + bz) * 0.5, h, pitch);
        const m = modelByKey(v.units[u]);
        data.model[at] = m ? m.idx : 0; data.veh[at] = v.id; data.color[at] = color;
        let fl = base;
        if (pts[b + 4] === 0) fl |= RFLAG.VISIBLE;
        if (pts[f + 3] && pts[b + 3]) fl |= RFLAG.UNDERGROUND;
        if (m && m.traction === 'steam' && smokeOk) fl |= RFLAG.SMOKE;
        data.flags[at] = fl;
      }
      idx += n;
    }
    // Previous positions in the new layout.
    let prevBuf;
    if (!mapChanged) prevBuf = data.cur;
    else {
      prevBuf = data.prev;
      const old = data.cur;
      for (let i = 1; i < list.length; i++) {
        const s = startNew[i];
        if (s < 0) continue;
        const n = partsNew[i];
        const os = startOf[i];
        if (os >= 0 && partsOf[i] === n) {
          for (let k = 0; k < n * S; k++) prevBuf[s * S + k] = old[os * S + k];
        } else {
          for (let k = 0; k < n * S; k++) prevBuf[s * S + k] = out[s * S + k];
          for (let k = 0; k < n; k++) data.flags[s + k] |= RFLAG.TELEPORT;
        }
      }
    }
    // Vehicles that jumped (left a depot, reversed) do not interpolate this tick.
    for (let i = 1; i < list.length; i++) {
      const v = list[i];
      if (!v || startNew[i] < 0 || !v.pos.tp) continue;
      v.pos.tp = 0;
      const s = startNew[i], n = partsNew[i];
      for (let k = 0; k < n * S; k++) prevBuf[s * S + k] = out[s * S + k];
      for (let k = 0; k < n; k++) data.flags[s + k] |= RFLAG.TELEPORT;
    }
    const oldCur = data.cur, oldPrev = data.prev;
    data.cur = out;
    data.prev = prevBuf;
    spare = prevBuf === oldCur ? oldPrev : oldCur;
    data.count = idx;
    if (mapChanged) data.ver++;
    const t = startOf; startOf = startNew; startNew = t;
    const q = partsOf; partsOf = partsNew; partsNew = q;
    ctx.renderDirty = false;
  }

  function partStart(vehicleId) { return vehicleId > 0 && vehicleId < startOf.length ? startOf[vehicleId] : -1; }

  return { data, update, partStart };
}
