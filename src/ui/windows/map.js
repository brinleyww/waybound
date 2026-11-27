// ui/windows/map - the minimap component (also docked in the HUD), the map window and the data layer picker.

import { TILE, OCC, WATER, LAYERS, ZONE } from '../../sim/core/index.js';
import { h, setClass, setText, toggle, button, css } from '../dom.js';

// Ground cover colours for the map (index = GROUND): grass, dirt, sand, rock, snow, farmland, paved, scrub, jungle.
const GROUND_RGB = [
  [112, 150, 86], [136, 114, 84], [206, 190, 142], [130, 128, 122], [232, 236, 238], [170, 172, 98], [150, 146, 140], [152, 148, 98], [64, 122, 72],
];
const ZONE_RGB = [[214, 190, 150], [150, 190, 214], [196, 150, 120]];
const REBUILD_GAP_MS = 3000;
const DRAW_GAP_MS = 480;

/**
 * Minimap. The terrain picture is an N x N image cached until the world changes (rebuilt in bands so no
 * refresh costs more than about a millisecond); markers are redrawn at 2 Hz.
 * @param {object} ctx
 * @param {{size:number, labels?:boolean}} o
 */
export function createMinimap(ctx, o) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const S = o.size, P = Math.round(S * dpr);
  const canvas = h('canvas', { class: 'wb-minimap', width: P, height: P, style: 'width:' + S + 'px;height:' + S + 'px' });
  const g = canvas.getContext('2d');
  const show = { vehicles: true, stations: true, industries: true, towns: true, lines: false };
  let base = null, baseG = null, image = null, baseSig = '', baseAt = 0, band = -1, pendingSig = '';
  let linesCanvas = null, linesSig = '';
  let lastDraw = 0;
  const colorCache = new Map();
  const cssOf = (c) => { let s = colorCache.get(c); if (!s) { s = css(c); colorCache.set(c, s); } return s; };

  function paintRows(state, y0, y1) {
    const w = state.world, N = w.size, d = image.data, b = state.buildings;
    const span = Math.max(1, w.heightMax - w.heightMin);
    for (let ty = y0; ty < y1; ty++) {
      for (let tx = 0; tx < N; tx++) {
        const ti = ty * N + tx, vi = ty * (N + 1) + tx;
        let r, gg, bb;
        const occ = w.occ[ti];
        if (occ === OCC.ROAD || occ === OCC.CROSSING) { r = 74; gg = 70; bb = 66; }
        else if (occ === OCC.RAIL) { r = 36; gg = 32; bb = 34; }
        else if (occ === OCC.BUILDING) { const z = ZONE_RGB[b.zone[w.occId[ti]]] || ZONE_RGB[ZONE.RES]; r = z[0]; gg = z[1]; bb = z[2]; }
        else if (occ === OCC.INDUSTRY) { r = 176; gg = 110; bb = 190; }
        else if (occ === OCC.STATION || occ === OCC.DEPOT) { r = 236; gg = 180; bb = 70; }
        else if (w.water[ti] !== WATER.NONE) {
          const depth = Math.min(1, Math.max(0, (w.waterY[ti] - w.heightV[vi]) / 24));
          if (w.water[ti] === WATER.SEA) { r = 44 - depth * 16; gg = 96 - depth * 30; bb = 136 - depth * 30; }
          else { r = 60; gg = 122; bb = 156; }
        } else {
          const c = GROUND_RGB[w.ground[ti]] || GROUND_RGB[0];
          const hgt = w.heightV[vi];
          let shade = 0.82 + 0.3 * (hgt - w.heightMin) / span + Math.max(-0.16, Math.min(0.16, (w.heightV[vi + 1] - hgt) * 0.035));
          r = c[0] * shade; gg = c[1] * shade; bb = c[2] * shade;
          const f = w.forest[ti];
          if (f > 50) { const k = f / 255 * 0.55; shade = 1 - k; r = r * shade + 44 * k; gg = gg * shade + 88 * k; bb = bb * shade + 54 * k; }
        }
        const p = ti * 4;
        d[p] = r; d[p + 1] = gg; d[p + 2] = bb; d[p + 3] = 255;
      }
    }
    baseG.putImageData(image, 0, 0, 0, y0, N, y1 - y0);
  }

  function updateBase(state, now) {
    const N = state.world.size, v = state.ver;
    const sig = N + ':' + v.terrain + ':' + v.road + ':' + v.rail + ':' + v.buildings + ':' + v.stations + ':' + v.depots + ':' + v.industries + ':' + v.forest;
    if (!base || base.width !== N) {
      base = document.createElement('canvas');
      base.width = base.height = N;
      baseG = base.getContext('2d');
      image = baseG.createImageData(N, N);
      paintRows(state, 0, N);
      baseSig = sig; baseAt = now; band = -1;
      return true;
    }
    if (band >= 0) {
      const y1 = Math.min(N, band + Math.ceil(N / 4));
      paintRows(state, band, y1);
      band = y1 >= N ? -1 : y1;
      if (band < 0) { baseSig = pendingSig; baseAt = now; }
      return true;
    }
    if (sig !== baseSig && now - baseAt > REBUILD_GAP_MS) { band = 0; pendingSig = sig; }
    return false;
  }

  function updateLines(state) {
    const sig = state.ver.lines + ':' + state.ver.road + ':' + state.ver.rail + ':' + state.ver.nav;
    if (linesCanvas && sig === linesSig) return;
    linesSig = sig;
    if (!linesCanvas) { linesCanvas = document.createElement('canvas'); linesCanvas.width = linesCanvas.height = P; }
    const lg = linesCanvas.getContext('2d');
    lg.clearRect(0, 0, P, P);
    const k = P / (state.world.size * TILE);
    lg.lineWidth = Math.max(1.5, dpr * 1.5); lg.lineJoin = 'round';
    const vapi = ctx.sim.api.vehicles;
    for (let i = 1; i < state.lines.length; i++) {
      const l = state.lines[i];
      if (!l) continue;
      const pts = vapi.linePolyline(l.id);
      if (!pts || pts.length < 6) continue;
      // A map pixel covers several network tiles: every third point is plenty.
      const step = pts.length > 600 ? 9 : 3;
      lg.beginPath();
      lg.moveTo(pts[0] * k, pts[2] * k);
      for (let p = step; p < pts.length; p += step) lg.lineTo(pts[p] * k, pts[p + 2] * k);
      lg.strokeStyle = cssOf(l.color);
      lg.stroke();
    }
  }

  function draw(state) {
    const N = state.world.size, k = P / (N * TILE);
    g.imageSmoothingEnabled = P < N;
    g.drawImage(base, 0, 0, N, N, 0, 0, P, P);
    if (show.lines) { updateLines(state); g.drawImage(linesCanvas, 0, 0); }
    if (show.industries) {
      g.fillStyle = '#c98ad8'; g.strokeStyle = '#201626'; g.lineWidth = 1;
      const r = 2.5 * dpr;
      for (let i = 1; i < state.industries.length; i++) {
        const n = state.industries[i];
        if (!n) continue;
        const x = n.x * k, y = n.z * k;
        g.beginPath(); g.moveTo(x, y - r); g.lineTo(x + r, y); g.lineTo(x, y + r); g.lineTo(x - r, y); g.closePath(); g.fill(); g.stroke();
      }
    }
    if (show.stations) {
      g.fillStyle = '#f1e9d2'; g.strokeStyle = '#14201e'; g.lineWidth = 1;
      const r = 2 * dpr;
      const st = state.net.stations;
      for (let i = 1; i < st.length; i++) { const s = st[i]; if (s) { g.fillRect(s.x * k - r, s.z * k - r, r * 2, r * 2); g.strokeRect(s.x * k - r, s.z * k - r, r * 2, r * 2); } }
    }
    if (show.vehicles) {
      const rd = ctx.sim.api.vehicles.render;
      const cur = rd.cur, veh = rd.veh, flags = rd.flags, col = rd.color, r = 1.5 * dpr;
      let prev = 0;
      for (let i = 0; i < rd.count; i++) {
        const id = veh[i];
        if (id === prev) continue;
        prev = id;
        if (!(flags[i] & 1)) continue;
        g.fillStyle = cssOf(col[i]);
        g.fillRect(cur[i * 6] * k - r, cur[i * 6 + 2] * k - r, r * 2, r * 2);
      }
    }
    if (show.towns) {
      g.font = (o.labels ? 11 : 9) * dpr + 'px Bahnschrift, "Segoe UI", sans-serif';
      g.textAlign = 'center'; g.lineWidth = 3 * dpr; g.lineJoin = 'round';
      g.strokeStyle = 'rgba(16,22,21,0.85)'; g.fillStyle = '#f1e9d2';
      for (let i = 1; i < state.towns.length; i++) {
        const t = state.towns[i];
        if (!t) continue;
        const x = (t.tx + 0.5) * TILE * k, y = (t.ty + 0.5) * TILE * k;
        if (o.labels || t.pop > 3000) { g.strokeText(t.name, x, y - 5 * dpr); g.fillText(t.name, x, y - 5 * dpr); }
      }
    }
    const rig = ctx.app.core && ctx.app.core.rig;
    if (rig) {
      const x = rig.x * k, y = rig.z * k, r = Math.max(4 * dpr, Math.min(P / 3, rig.dist * 0.45 * k));
      g.strokeStyle = '#d9a441'; g.lineWidth = 1.5 * dpr;
      g.beginPath(); g.arc(x, y, r, 0, 6.2832); g.stroke();
      // The camera sits at target + (sin yaw, cos yaw) * dist, so it looks along the opposite direction.
      g.beginPath(); g.moveTo(x, y); g.lineTo(x - Math.sin(rig.yaw) * r, y - Math.cos(rig.yaw) * r); g.stroke();
    }
  }

  function toWorld(e) {
    const r = canvas.getBoundingClientRect();
    const state = ctx.state;
    if (!state) return null;
    const m = state.world.size * TILE;
    return { x: Math.max(0, Math.min(m, (e.clientX - r.left) / r.width * m)), z: Math.max(0, Math.min(m, (e.clientY - r.top) / r.height * m)) };
  }
  let dragging = false;
  canvas.addEventListener('pointerdown', (e) => {
    const p = toWorld(e);
    if (!p) return;
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
    ctx.jump(p.x, p.z, true);
    lastDraw = 0;
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const p = toWorld(e);
    if (p) { ctx.jump(p.x, p.z, true); lastDraw = 0; }
  });
  const end = () => { dragging = false; };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  return {
    el: canvas,
    show,
    redraw() { lastDraw = 0; },
    update() {
      const state = ctx.state;
      if (!state || !state.world.generated && !state.world.heightV) return;
      const now = performance.now();
      if (now - lastDraw < DRAW_GAP_MS) return;
      lastDraw = now;
      updateBase(state, now);
      draw(state);
    },
  };
}

const LAYER_INFO = {
  none: ['Plain map', 'The world as it looks, with no overlay.'],
  height: ['Height', 'Tints the ground by elevation. Useful for planning gentle rail routes.'],
  slope: ['Slope', 'Shows where the ground is flat enough to build and where it needs earthworks.'],
  landuse: ['Land use', 'Homes, shops and workshops of every town.'],
  catchment: ['Station reach', 'The area your stations serve. Buildings and industries outside it get no service.'],
  emissions: ['Emissions', 'Smoke and exhaust from vehicles and industry. It slows town growth.'],
  flows: ['Cargo flows', 'Where passengers and freight travelled last month, drawn between stations.'],
  lines: ['Line colours', 'Every line drawn along its route in its own colour.'],
};

export function currentLayer(ctx) {
  const core = ctx.app.core;
  return (core && core.layers && core.layers.current) || 'none';
}
export function setLayer(ctx, id) {
  const core = ctx.app.core;
  if (core && core.layers && core.layers.set) core.layers.set(id);
  ctx.audio.play('click');
}

export const mapWindows = {
  map: {
    title: 'Map', width: 444, icon: 'map', side: 'right',
    build(win, params, ctx) {
      const map = createMinimap(ctx, { size: 412, labels: true });
      const opt = (key, label) => toggle(label, map.show[key], (on) => { map.show[key] = on; map.redraw(); map.update(); });
      const info = h('div', { class: 'wb-dim wb-summary' });
      win.body.append(map.el,
        h('div', { class: 'wb-row wb-wrap wb-mapopts' }, opt('towns', 'Town names'), opt('stations', 'Stations'), opt('industries', 'Industries'), opt('vehicles', 'Vehicles'), opt('lines', 'Lines')),
        h('div', { class: 'wb-row wb-between' }, info, button('Data layers', () => ctx.open('layers'), { icon: 'layers' })));
      return {
        refresh() {
          map.update();
          const st = ctx.state;
          const km = st.world.size * TILE / 1000;
          setText(info, km.toFixed(1) + ' x ' + km.toFixed(1) + ' km. Click or drag to move the camera.');
        },
      };
    },
  },

  layers: {
    title: 'Data layers', width: 340, icon: 'layers', side: 'right',
    build(win, params, ctx) {
      const rows = LAYERS.map((id) => {
        const info = LAYER_INFO[id] || [id, ''];
        const el = h('button', { class: 'wb-layer', type: 'button', onclick: () => { setLayer(ctx, id); paint(); } },
          h('span', { class: 'wb-radio' }), h('span', null, h('b', { text: info[0] }), h('span', { class: 'wb-dim', text: info[1] })));
        win.body.appendChild(el);
        return { id, el };
      });
      const paint = () => { const cur = currentLayer(ctx); for (const r of rows) setClass(r.el, 'on', r.id === cur); };
      return { refresh: paint };
    },
  },
};

