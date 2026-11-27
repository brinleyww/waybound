// Name labels for towns, stations and industries: text drawn once into 512 x 512 atlas pages, shown as
// screen-aligned instanced quads (one draw call per page). Town names always show; station and industry
// names fade out beyond quality.labelDistance. Rebuilt only when the set of names changes.

import * as THREE from 'three';
import { TILE, INDUSTRY_TYPES, surfaceAt } from '../../sim/core/index.js';
import { labelMaterial } from './materials.js';

const PAGE = 512;
const MODE_COL = ['#3d7fd0', '#c2463a', '#6b4fa8', '#2a8f9a', '#c68a1e'];

export function createLabels(ctx) {
  const state = ctx.state, world = state.world;
  const group = ctx.group;
  const pages = [];
  let key = '';
  let seen = -1;
  const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const view = new THREE.Vector2(1280, 720);

  const quad = new THREE.BufferGeometry();
  quad.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
  quad.setIndex([0, 1, 2, 0, 2, 3]);

  function clear() {
    for (const p of pages) { group.remove(p.mesh); p.mesh.geometry.dispose(); p.mat.dispose(); p.tex.dispose(); }
    pages.length = 0;
  }

  function collect() {
    const out = [];
    for (const t of state.towns) {
      if (!t) continue;
      const x = (t.tx + 0.5) * TILE, z = (t.ty + 0.5) * TILE;
      out.push({ kind: 0, text: t.name, x, y: surfaceAt(world, x, z) + 46, z, far: 0, mode: -1 });
    }
    for (const s of state.net.stations) {
      if (!s) continue;
      out.push({ kind: 1, text: s.name, x: s.x, y: s.y + 20, z: s.z, far: 1, mode: s.mode });
    }
    for (const it of state.industries) {
      if (!it) continue;
      const def = INDUSTRY_TYPES[it.type];
      out.push({ kind: 2, text: it.name || (def ? def.name : ''), x: it.x, y: it.y + 30, z: it.z, far: 0.75, mode: -1 });
    }
    return out;
  }

  function build(list) {
    clear();
    const canvas = document.createElement('canvas');
    const cx = canvas.getContext('2d');
    // Measure and pack on shelves.
    let page = null, sx = 0, sy = 0, shelfH = 0;
    function newPage() {
      const c = document.createElement('canvas');
      c.width = c.height = PAGE;
      page = { canvas: c, g: c.getContext('2d'), items: [] };
      pages.push(page);
      sx = 0; sy = 0; shelfH = 0;
    }
    for (const L of list) {
      if (!L.text) continue;
      const fontPx = L.kind === 0 ? 17 : L.kind === 1 ? 13 : 12;
      const font = (L.kind === 0 ? '700 ' : '600 ') + fontPx * dpr + 'px system-ui, "Segoe UI", sans-serif';
      cx.font = font;
      const tw = Math.ceil(cx.measureText(L.text).width);
      const padX = (L.kind === 0 ? 6 : L.kind === 1 ? 14 : 8) * dpr;
      const w = Math.min(PAGE - 2, tw + padX + 6 * dpr), h = Math.ceil((fontPx + (L.kind === 0 ? 9 : 8)) * dpr);
      if (!page) newPage();
      if (sx + w > PAGE) { sx = 0; sy += shelfH + 2; shelfH = 0; }
      if (sy + h > PAGE) newPage();
      page.items.push({ L, font, x: sx, y: sy, w, h });
      sx += w + 2; if (h > shelfH) shelfH = h;
    }
    for (const p of pages) {
      const g = p.g;
      g.clearRect(0, 0, PAGE, PAGE);
      g.textBaseline = 'middle';
      for (const it of p.items) {
        const { L, x, y, w, h } = it;
        g.font = it.font;
        if (L.kind === 0) {
          g.lineJoin = 'round';
          g.lineWidth = 4 * dpr;
          g.strokeStyle = 'rgba(16,22,26,0.85)';
          g.strokeText(L.text, x + 3 * dpr, y + h / 2);
          g.fillStyle = '#fffaf0';
          g.fillText(L.text, x + 3 * dpr, y + h / 2);
        } else {
          const r = 4 * dpr;
          g.fillStyle = L.kind === 1 ? 'rgba(20,26,32,0.82)' : 'rgba(58,44,30,0.78)';
          g.beginPath();
          g.moveTo(x + r, y + 1); g.lineTo(x + w - r, y + 1); g.quadraticCurveTo(x + w, y + 1, x + w, y + 1 + r);
          g.lineTo(x + w, y + h - 1 - r); g.quadraticCurveTo(x + w, y + h - 1, x + w - r, y + h - 1);
          g.lineTo(x + r, y + h - 1); g.quadraticCurveTo(x, y + h - 1, x, y + h - 1 - r);
          g.lineTo(x, y + 1 + r); g.quadraticCurveTo(x, y + 1, x + r, y + 1);
          g.fill();
          let tx = x + 4 * dpr;
          if (L.kind === 1) {
            g.fillStyle = MODE_COL[L.mode] || '#888';
            g.fillRect(x + 4 * dpr, y + h / 2 - 3.5 * dpr, 7 * dpr, 7 * dpr);
            tx = x + 14 * dpr;
          }
          g.fillStyle = L.kind === 1 ? '#f4f6f8' : '#f2e6d4';
          g.fillText(L.text, tx, y + h / 2 + 0.5 * dpr);
        }
      }
      const tex = new THREE.CanvasTexture(p.canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.generateMipmaps = false;
      tex.minFilter = THREE.LinearFilter;
      const n = p.items.length;
      const iPos = new Float32Array(n * 3), iUv = new Float32Array(n * 4), iSize = new Float32Array(n * 3);
      for (let k = 0; k < n; k++) {
        const it = p.items[k];
        iPos[k * 3] = it.L.x; iPos[k * 3 + 1] = it.L.y; iPos[k * 3 + 2] = it.L.z;
        iUv[k * 4] = it.x / PAGE; iUv[k * 4 + 1] = 1 - (it.y + it.h) / PAGE; iUv[k * 4 + 2] = it.w / PAGE; iUv[k * 4 + 3] = it.h / PAGE;
        iSize[k * 3] = it.w / dpr; iSize[k * 3 + 1] = it.h / dpr; iSize[k * 3 + 2] = it.L.far;
      }
      const geo = new THREE.InstancedBufferGeometry();
      geo.setIndex(quad.index);
      geo.setAttribute('position', quad.attributes.position);
      geo.setAttribute('iPos', new THREE.InstancedBufferAttribute(iPos, 3));
      geo.setAttribute('iUv', new THREE.InstancedBufferAttribute(iUv, 4));
      geo.setAttribute('iSize', new THREE.InstancedBufferAttribute(iSize, 3));
      geo.instanceCount = n;
      const mat = labelMaterial(tex);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      mesh.renderOrder = 40;
      mesh.matrixAutoUpdate = false;
      mesh.name = 'labels';
      group.add(mesh);
      p.tex = tex; p.mat = mat; p.mesh = mesh;
      p.canvas = null; p.g = null;
    }
  }

  return {
    get count() { let n = 0; for (const p of pages) n += p.mesh.geometry.instanceCount; return n; },
    update(renderer, settings, visible) {
      const v = state.ver.towns * 1 + state.ver.stations * 7919 + state.ver.industries * 104729 + state.ver.terrain * 31;
      if (v !== seen) {
        seen = v;
        const list = collect();
        let k = '';
        for (const L of list) k += L.text + '|' + Math.round(L.x) + ',' + Math.round(L.y) + ',' + Math.round(L.z) + ';';
        if (k !== key) { key = k; build(list); }
      }
      renderer.getSize(view);
      for (const p of pages) {
        p.mat.uniforms.uView.value.copy(view);
        p.mat.uniforms.uFar.value = settings.labelDistance;
        p.mesh.visible = visible;
      }
    },
    dispose() { clear(); quad.dispose(); },
  };
}
