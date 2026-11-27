// Translucent overlays: construction ghosts, selection highlight, catchment areas, line ribbons and the
// cargo-flow layer. Each overlay is one persistent mesh whose RGBA geometry is rewritten in place (Dyn),
// so a ghost can be redrawn on every pointer move without allocating.

import * as THREE from 'three';
import { TILE, CARGO, OCC, surfaceAt } from '../../sim/core/index.js';

const LIN = new Uint8Array(256);
for (let i = 0; i < 256; i++) { const c = i / 255; LIN[i] = Math.round((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * 255); }

/** Growable RGBA triangle soup drawn by one mesh. */
class Dyn {
  constructor(material, name, renderOrder) {
    this.cap = 1024;
    this.pos = new Float32Array(this.cap * 3);
    this.col = new Uint8Array(this.cap * 4);
    this.icap = 2048;
    this.idx = new Uint32Array(this.icap);
    this.nv = 0; this.ni = 0;
    this.r = 255; this.g = 255; this.b = 255; this.a = 255;
    this.geo = new THREE.BufferGeometry();
    this.mesh = new THREE.Mesh(this.geo, material);
    this.mesh.name = name;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = renderOrder;
    this.mesh.visible = false;
    this.attached = 0;
  }
  reset() { this.nv = 0; this.ni = 0; return this; }
  rgba(hex, a) { this.r = LIN[(hex >>> 16) & 255]; this.g = LIN[(hex >>> 8) & 255]; this.b = LIN[hex & 255]; this.a = Math.round(a * 255); return this; }
  v(x, y, z) {
    if (this.nv >= this.cap) {
      const cap = this.cap * 2;
      const p = new Float32Array(cap * 3); p.set(this.pos); this.pos = p;
      const c = new Uint8Array(cap * 4); c.set(this.col); this.col = c;
      this.cap = cap;
    }
    const i = this.nv++, o = i * 3, q = i * 4;
    this.pos[o] = x; this.pos[o + 1] = y; this.pos[o + 2] = z;
    this.col[q] = this.r; this.col[q + 1] = this.g; this.col[q + 2] = this.b; this.col[q + 3] = this.a;
    return i;
  }
  tri(a, b, c) {
    if (this.ni + 3 > this.icap) { const cap = this.icap * 2; const x = new Uint32Array(cap); x.set(this.idx); this.idx = x; this.icap = cap; }
    this.idx[this.ni++] = a; this.idx[this.ni++] = b; this.idx[this.ni++] = c;
  }
  quad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz) {
    const a = this.v(ax, ay, az), b = this.v(bx, by, bz), c = this.v(cx, cy, cz), d = this.v(dx, dy, dz);
    this.tri(a, b, c); this.tri(a, c, d);
  }
  /** Upload what was written since reset(). */
  flush() {
    const g = this.geo;
    if (this.attached !== this.cap || !g.index || g.index.array.length < this.icap) {
      g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
      g.setAttribute('color', new THREE.BufferAttribute(this.col, 4, true).setUsage(THREE.DynamicDrawUsage));
      g.setIndex(new THREE.BufferAttribute(this.idx, 1).setUsage(THREE.DynamicDrawUsage));
      this.attached = this.cap;
    } else {
      const pa = g.attributes.position, ca = g.attributes.color, ia = g.index;
      if (pa.array !== this.pos) { pa.array = this.pos; }
      if (ca.array !== this.col) { ca.array = this.col; }
      if (ia.array !== this.idx) { ia.array = this.idx; }
      pa.clearUpdateRanges(); pa.addUpdateRange(0, this.nv * 3); pa.needsUpdate = true;
      ca.clearUpdateRanges(); ca.addUpdateRange(0, this.nv * 4); ca.needsUpdate = true;
      ia.clearUpdateRanges(); ia.addUpdateRange(0, this.ni); ia.needsUpdate = true;
    }
    g.setDrawRange(0, this.ni);
    this.mesh.visible = this.ni > 0;
  }
  dispose() { this.geo.dispose(); }
}

/**
 * @param {{state:object, mats:object, group:object, entityGroup:object}} ctx
 */
export function createOverlays(ctx) {
  const state = ctx.state, world = state.world, N = world.size;
  const mats = ctx.mats;
  const hlMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, depthTest: false, fog: false, side: THREE.DoubleSide });
  const ghost = new Dyn(mats.overlay, 'ghost', 20);
  const ghostTop = new Dyn(mats.overlayTop, 'ghost-outline', 21);
  const catchment = new Dyn(mats.overlay, 'catchment', 15);
  const highlight = new Dyn(hlMat, 'highlight', 30);
  const ribbons = new Dyn(mats.overlayTop, 'line-ribbons', 12);
  const flows = new Dyn(mats.overlayTop, 'cargo-flows', 13);
  for (const d of [ghost, ghostTop, catchment, highlight, ribbons, flows]) ctx.group.add(d.mesh);
  const badMark = new Uint8Array(N * N);

  // ------------------------------------------------------------------ helpers
  function surf(x, z) { return surfaceAt(world, x, z); }
  /** One tile draped over the terrain (same NW-SE split as the terrain mesh), lifted by `lift`. */
  function tileQuad(d, tx, ty, lift, inset = 0) {
    const x0 = tx * TILE + inset, z0 = ty * TILE + inset, x1 = (tx + 1) * TILE - inset, z1 = (ty + 1) * TILE - inset;
    const a = d.v(x0, surf(x0, z0) + lift, z0), b = d.v(x1, surf(x1, z0) + lift, z0);
    const c = d.v(x1, surf(x1, z1) + lift, z1), e = d.v(x0, surf(x0, z1) + lift, z1);
    d.tri(a, c, b); d.tri(a, e, c);
  }
  /** Band along a draped polyline segment from (ax,az) to (bx,bz), width w, split every ~8 m. */
  function drapedBand(d, ax, az, bx, bz, w, lift) {
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 1e-3) return;
    const nx = -(bz - az) / len * w / 2, nz = (bx - ax) / len * w / 2;
    const n = Math.max(1, Math.ceil(len / 8));
    let pa = -1, pb = -1;
    for (let i = 0; i <= n; i++) {
      const t = i / n, x = ax + (bx - ax) * t, z = az + (bz - az) * t;
      const l = d.v(x - nx, surf(x - nx, z - nz) + lift, z - nz), r = d.v(x + nx, surf(x + nx, z + nz) + lift, z + nz);
      if (pa >= 0) { d.tri(pa, l, r); d.tri(pa, r, pb); }
      pa = l; pb = r;
    }
  }
  function rectOutline(d, x0, z0, x1, z1, w, lift) {
    drapedBand(d, x0, z0, x1, z0, w, lift); drapedBand(d, x1, z0, x1, z1, w, lift);
    drapedBand(d, x1, z1, x0, z1, w, lift); drapedBand(d, x0, z1, x0, z0, w, lift);
  }
  function boxFaces(d, cx, cy, cz, sx, sy, sz, h) {
    const c = Math.cos(h), s = Math.sin(h);
    const hx = sx / 2, hz = sz / 2;
    // Corners: local (+-hx, +-hz) rotated by heading (forward = (cos h, sin h)).
    const X = (u, w) => cx + c * u - s * w, Z = (u, w) => cz + s * u + c * w;
    const y0 = cy, y1 = cy + sy;
    const pts = [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]];
    for (let i = 0; i < 4; i++) {
      const p = pts[i], q = pts[(i + 1) & 3];
      d.quad(X(p[0], p[1]), y0, Z(p[0], p[1]), X(q[0], q[1]), y0, Z(q[0], q[1]), X(q[0], q[1]), y1, Z(q[0], q[1]), X(p[0], p[1]), y1, Z(p[0], p[1]));
    }
    d.quad(X(-hx, -hz), y1, Z(-hx, -hz), X(hx, -hz), y1, Z(hx, -hz), X(hx, hz), y1, Z(hx, hz), X(-hx, hz), y1, Z(-hx, hz));
  }

  // ------------------------------------------------------------------ ghost
  const SEG_OK = [0x63d98a, 0x6fc8ff, 0xffd36b, 0xb79cff];
  function setGhost(preview, valid) {
    ghost.reset(); ghostTop.reset();
    if (preview) {
      const ok = valid !== false;
      const tiles = preview.tiles || [], bad = preview.bad || [], segs = preview.segs || [], boxes = preview.boxes || [];
      for (let i = 0; i < bad.length; i++) { const t = bad[i]; if (t >= 0 && t < badMark.length) badMark[t] = 1; }
      for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (t < 0 || t >= badMark.length) continue;
        const isBad = !ok || badMark[t] === 1;
        ghost.rgba(isBad ? 0xe2402f : 0x3ad16b, isBad ? 0.42 : 0.3);
        tileQuad(ghost, t % N, (t / N) | 0, 0.35, 0.6);
      }
      for (let i = 0; i < bad.length; i++) {
        const t = bad[i];
        if (t < 0 || t >= badMark.length) continue;
        if (badMark[t] === 1) {
          badMark[t] = 0;
          ghostTop.rgba(0xff3b2b, 0.85);
          const tx = t % N, ty = (t / N) | 0;
          rectOutline(ghostTop, tx * TILE + 0.8, ty * TILE + 0.8, (tx + 1) * TILE - 0.8, (ty + 1) * TILE - 0.8, 0.8, 0.5);
        }
      }
      for (let i = 0; i + 7 < segs.length; i += 8) {
        const ax = segs[i], ay = segs[i + 1], az = segs[i + 2], bx = segs[i + 3], by = segs[i + 4], bz = segs[i + 5];
        const w = Math.max(2, segs[i + 6]), kind = segs[i + 7] | 0;
        const len = Math.hypot(bx - ax, bz - az);
        if (len < 1e-3) continue;
        const nx = -(bz - az) / len * w / 2, nz = (bx - ax) / len * w / 2;
        const lift = kind === 3 ? 0.4 : 0.6;
        ghost.rgba(ok ? SEG_OK[kind & 3] : 0xe2402f, kind === 3 ? 0.35 : 0.55);
        ghost.quad(ax - nx, ay + lift, az - nz, bx - nx, by + lift, bz - nz, bx + nx, by + lift, bz + nz, ax + nx, ay + lift, az + nz);
        ghostTop.rgba(ok ? SEG_OK[kind & 3] : 0xff3b2b, 0.9);
        const ex = nx * 0.12, ez = nz * 0.12;
        ghostTop.quad(ax - nx, ay + lift + 0.05, az - nz, bx - nx, by + lift + 0.05, bz - nz, bx - nx + ex, by + lift + 0.05, bz - nz + ez, ax - nx + ex, ay + lift + 0.05, az - nz + ez);
        ghostTop.quad(ax + nx - ex, ay + lift + 0.05, az + nz - ez, bx + nx - ex, by + lift + 0.05, bz + nz - ez, bx + nx, by + lift + 0.05, bz + nz, ax + nx, ay + lift + 0.05, az + nz);
        if (kind === 2) {
          // Bridge: posts down to the ground at the segment start.
          const gy = surf(ax, az);
          if (ay - gy > 1.5) { ghost.rgba(ok ? 0xffd36b : 0xe2402f, 0.4); ghost.quad(ax - 0.6, gy, az, ax + 0.6, gy, az, ax + 0.6, ay, az, ax - 0.6, ay, az); ghost.quad(ax, gy, az - 0.6, ax, gy, az + 0.6, ax, ay, az + 0.6, ax, ay, az - 0.6); }
        }
      }
      for (let i = 0; i + 6 < boxes.length; i += 7) {
        ghost.rgba(ok ? 0x5fd38a : 0xe2402f, 0.32);
        boxFaces(ghost, boxes[i], boxes[i + 1], boxes[i + 2], boxes[i + 3], boxes[i + 4], boxes[i + 5], boxes[i + 6]);
      }
    }
    ghost.flush(); ghostTop.flush();
  }

  // ------------------------------------------------------------------ catchment
  function setCatchment(spec) {
    catchment.reset();
    let tx, ty, w, h, r;
    if (typeof spec === 'number') {
      const st = state.net.stations[spec];
      if (st) { tx = st.tx; ty = st.ty; w = st.w; h = st.h; r = st.radius; }
    } else if (spec && typeof spec === 'object') { tx = spec.tx; ty = spec.ty; w = spec.w || 1; h = spec.h || 1; r = spec.radius || 0; }
    if (tx !== undefined) {
      const x0 = Math.max(0, tx - r), y0 = Math.max(0, ty - r), x1 = Math.min(N - 1, tx + w - 1 + r), y1 = Math.min(N - 1, ty + h - 1 + r);
      const occ = world.occ;
      for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          const inside = xx >= tx && xx < tx + w && yy >= ty && yy < ty + h;
          const o = occ[yy * N + xx];
          // Covered houses and industries read stronger, so the player sees what the stop would serve.
          if (inside) catchment.rgba(0x2f7fe0, 0.45);
          else if (o === OCC.BUILDING || o === OCC.INDUSTRY) catchment.rgba(0x56b4ff, 0.34);
          else catchment.rgba(0x56b4ff, 0.16);
          tileQuad(catchment, xx, yy, 0.25);
        }
      }
      catchment.rgba(0x8fd0ff, 0.8);
      rectOutline(catchment, x0 * TILE, y0 * TILE, (x1 + 1) * TILE, (y1 + 1) * TILE, 1.2, 0.45);
    }
    catchment.flush();
  }

  // ------------------------------------------------------------------ highlight
  let hlRef = null, hlKind = '', hlId = 0, hlVer = -1, hlT = 0;
  function drawHighlightStatic() {
    highlight.reset();
    highlight.rgba(0xffe066, 0.95);
    const ref = hlRef;
    if (!ref) { highlight.flush(); return; }
    if (ref.kind === 'station' || ref.kind === 'depot' || ref.kind === 'industry') {
      const e = ref.kind === 'station' ? state.net.stations[ref.id] : ref.kind === 'depot' ? state.net.depots[ref.id] : state.industries[ref.id];
      if (e) {
        if (e.kind === 'bus_stop' || e.kind === 'tram_stop') {
          const t = e.tiles && e.tiles.length ? e.tiles[0] : e.ty * N + e.tx;
          const x = (t % N) * TILE, z = ((t / N) | 0) * TILE;
          rectOutline(highlight, x - 2, z - 2, x + TILE + 2, z + TILE + 2, 1.4, 0.6);
        } else {
          rectOutline(highlight, e.tx * TILE - 1.5, e.ty * TILE - 1.5, (e.tx + e.w) * TILE + 1.5, (e.ty + e.h) * TILE + 1.5, 1.6, 0.6);
        }
      }
    } else if (ref.kind === 'building' || ref.kind === 'tile') {
      let tx = -1, ty = -1;
      if (ref.kind === 'building') { const b = state.buildings; if (ref.id >= 0 && ref.id < b.count && b.level[ref.id]) { tx = b.tx[ref.id]; ty = b.ty[ref.id]; } }
      else { tx = ref.id % N; ty = (ref.id / N) | 0; }
      if (tx >= 0) rectOutline(highlight, tx * TILE + 0.5, ty * TILE + 0.5, (tx + 1) * TILE - 0.5, (ty + 1) * TILE - 0.5, 1.0, 0.6);
    } else if (ref.kind === 'town') {
      const t = state.towns[ref.id];
      if (t) {
        const cx = (t.tx + 0.5) * TILE, cz = (t.ty + 0.5) * TILE, R = Math.max(4, t.radius || 8) * TILE;
        const n = 64;
        for (let i = 0; i < n; i++) {
          const a0 = i / n * Math.PI * 2, a1 = (i + 1) / n * Math.PI * 2;
          drapedBand(highlight, cx + Math.cos(a0) * R, cz + Math.sin(a0) * R, cx + Math.cos(a1) * R, cz + Math.sin(a1) * R, 2.4, 0.8);
        }
      }
    }
    highlight.flush();
  }
  function setHighlight(ref) {
    hlRef = ref ? { kind: ref.kind, id: ref.id } : null;
    hlKind = hlRef ? hlRef.kind : ''; hlId = hlRef ? hlRef.id : 0;
    hlVer = -1;
    if (hlKind !== 'vehicle') drawHighlightStatic();
  }
  const vp = { x: 0, y: 0, z: 0, heading: 0 };
  /** Per frame: vehicle rings follow their vehicle; static outlines are redrawn when the thing changed. */
  function updateHighlight(dt, vehiclePos, vehicleLen) {
    hlT += dt;
    hlMat.opacity = 0.75 + 0.25 * Math.sin(hlT * 5);
    if (!hlRef) return;
    if (hlKind === 'vehicle') {
      highlight.reset();
      if (vehiclePos(hlId, vp)) {
        const R = Math.max(5, vehicleLen(hlId) * 0.6 + 2);
        highlight.rgba(0xffe066, 0.95);
        const n = 32, c = Math.cos(vp.heading), s = Math.sin(vp.heading);
        for (let i = 0; i < n; i++) {
          const a0 = i / n * Math.PI * 2, a1 = (i + 1) / n * Math.PI * 2;
          // An ellipse stretched along the vehicle.
          const u0 = Math.cos(a0) * R, w0 = Math.sin(a0) * R * 0.45, u1 = Math.cos(a1) * R, w1 = Math.sin(a1) * R * 0.45;
          const x0 = vp.x + c * u0 - s * w0, z0 = vp.z + s * u0 + c * w0, x1 = vp.x + c * u1 - s * w1, z1 = vp.z + s * u1 + c * w1;
          const y = vp.y + 0.4;
          const k = 0.9;
          const nx = -(z1 - z0), nz = (x1 - x0), l = Math.hypot(nx, nz) || 1;
          highlight.quad(x0 - nx / l * k, y, z0 - nz / l * k, x1 - nx / l * k, y, z1 - nz / l * k, x1 + nx / l * k, y, z1 + nz / l * k, x0 + nx / l * k, y, z0 + nz / l * k);
        }
      }
      highlight.flush();
      return;
    }
    const v = hlKind === 'building' ? state.ver.buildings : hlKind === 'industry' ? state.ver.industries : hlKind === 'town' ? state.ver.towns : state.ver.stations + state.ver.depots * 7919 + state.ver.terrain * 31;
    if (v !== hlVer) { hlVer = v; drawHighlightStatic(); }
  }

  // ------------------------------------------------------------------ line ribbons
  let wantLines = null, layerLines = false, ribbonKey = '', ribbonT = 1e9;
  function setLineOverlay(lines) {
    wantLines = lines === 'all' ? 'all' : Array.isArray(lines) ? lines.slice() : null;
    ribbonT = 1e9;
  }
  function buildRibbons(api) {
    ribbons.reset();
    const lines = state.lines;
    const list = [];
    if (wantLines === 'all' || layerLines) { for (let id = 1; id < lines.length; id++) if (lines[id]) list.push(id); }
    else if (wantLines) for (const id of wantLines) if (lines[id]) list.push(id);
    const n = list.length;
    for (let k = 0; k < n; k++) {
      const line = lines[list[k]];
      const poly = api && api.linePolyline ? api.linePolyline(line.id) : null;
      if (!poly || poly.length < 6) continue;
      const off = (k - (n - 1) / 2) * 3.4 * (n > 1 ? 1 : 0);
      ribbons.rgba(line.color, 0.88);
      const w = 2.6;
      for (let i = 0; i + 5 < poly.length; i += 3) {
        const ax = poly[i], ay = poly[i + 1], az = poly[i + 2], bx = poly[i + 3], by = poly[i + 4], bz = poly[i + 5];
        const len = Math.hypot(bx - ax, bz - az);
        if (len < 1e-3) continue;
        const rx = -(bz - az) / len, rz = (bx - ax) / len;
        const o0 = off - w / 2, o1 = off + w / 2;
        ribbons.quad(ax + rx * o0, ay + 2.2, az + rz * o0, bx + rx * o0, by + 2.2, bz + rz * o0, bx + rx * o1, by + 2.2, bz + rz * o1, ax + rx * o1, ay + 2.2, az + rz * o1);
      }
      // Stop markers: a square at every stop.
      for (const sp of line.stops) {
        const st = state.net.stations[sp.station];
        if (!st) continue;
        const y = st.y + 2.4, s = 6;
        ribbons.rgba(0xffffff, 0.95);
        ribbons.quad(st.x - s, y, st.z - s, st.x + s, y, st.z - s, st.x + s, y, st.z + s, st.x - s, y, st.z + s);
        ribbons.rgba(line.color, 1);
        ribbons.quad(st.x - s + 1.5, y + 0.05, st.z - s + 1.5, st.x + s - 1.5, y + 0.05, st.z - s + 1.5, st.x + s - 1.5, y + 0.05, st.z + s - 1.5, st.x - s + 1.5, y + 0.05, st.z + s - 1.5);
      }
    }
    ribbons.flush();
  }

  // ------------------------------------------------------------------ cargo flows
  let flowsOn = false, flowsRef = null, flowsLen = -1, flowsVer = -1;
  function buildFlows() {
    flows.reset();
    const list = state.econ && state.econ.flows;
    if (list && list.length) {
      const st = state.net.stations;
      // The strongest flows first, at most 600 arcs.
      const order = list.length > 600 ? list.map((f, i) => i).sort((a, b) => list[b].n - list[a].n).slice(0, 600) : null;
      const cnt = order ? order.length : list.length;
      for (let q = 0; q < cnt; q++) {
        const f = list[order ? order[q] : q];
        const a = st[f.from], b = st[f.to];
        if (!a || !b || f.n <= 0) continue;
        const def = CARGO[f.cargo];
        const w = Math.min(14, 1.6 + Math.log2(1 + f.n) * 1.3);
        const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz);
        if (len < 1) continue;
        const rx = -dz / len, rz = dx / len;
        // Arcs bow to the right of travel, so the two directions of a pair do not overlap.
        const bow = Math.min(len * 0.12, 160), up = Math.min(len * 0.18, 220);
        flows.rgba(def ? def.color : 0xffffff, 0.8);
        const n = Math.max(8, Math.min(40, Math.ceil(len / 60)));
        let pl = -1, pr = -1;
        for (let i = 0; i <= n; i++) {
          const t = i / n, arc = 4 * t * (1 - t);
          const x = a.x + dx * t + rx * bow * arc, z = a.z + dz * t + rz * bow * arc;
          const y = a.y + (b.y - a.y) * t + 6 + up * arc;
          const l = flows.v(x - rx * w / 2, y, z - rz * w / 2), r = flows.v(x + rx * w / 2, y, z + rz * w / 2);
          if (pl >= 0) { flows.tri(pl, l, r); flows.tri(pl, r, pr); }
          pl = l; pr = r;
        }
        // Arrow head at the destination end.
        const hx = b.x, hz = b.z, hy = b.y + 6;
        flows.quad(hx - rx * w * 1.2 - dx / len * w * 2, hy, hz - rz * w * 1.2 - dz / len * w * 2, hx, hy, hz, hx, hy, hz, hx + rx * w * 1.2 - dx / len * w * 2, hy, hz + rz * w * 1.2 - dz / len * w * 2);
      }
    }
    flows.flush();
  }

  return {
    setGhost, setCatchment, setHighlight, setLineOverlay,
    get highlightRef() { return hlRef; },
    /** The data layer chosen in core: 'lines' shows every line, 'flows' the cargo arcs. */
    setLayer(id) {
      layerLines = id === 'lines';
      flowsOn = id === 'flows';
      ribbonT = 1e9;
      if (!flowsOn) { flows.reset(); flows.flush(); flowsRef = null; flowsLen = -1; }
    },
    update(dt, api, vehiclePos, vehicleLen) {
      updateHighlight(dt, vehiclePos, vehicleLen);
      ribbonT += dt;
      if (ribbonT > 0.5) {
        ribbonT = 0;
        const key = (wantLines === 'all' || layerLines ? 'all' : wantLines ? wantLines.join(',') : '') + '|' + state.ver.lines + '|' + state.ver.road + '|' + state.ver.rail + '|' + state.ver.stations;
        if (key !== ribbonKey) { ribbonKey = key; buildRibbons(api); }
      }
      if (flowsOn) {
        const list = state.econ && state.econ.flows;
        const v = state.ver.stations + state.calendar.month * 1009;
        if (list !== flowsRef || (list && list.length !== flowsLen) || v !== flowsVer) {
          flowsRef = list; flowsLen = list ? list.length : 0; flowsVer = v;
          buildFlows();
        }
      }
    },
    dispose() {
      for (const d of [ghost, ghostTop, catchment, highlight, ribbons, flows]) { ctx.group.remove(d.mesh); d.dispose(); }
      hlMat.dispose();
    },
  };
}
