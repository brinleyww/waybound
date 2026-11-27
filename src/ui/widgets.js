// ui/widgets - virtual list, tabs, canvas charts, tooltip, toasts and modal dialogs.

import { h, clear, setText, setClass, icon, button, css, moneyShort } from './dom.js';

// ---------------------------------------------------------------------------------- virtual list
/**
 * Fixed-row-height virtual list. Only the visible rows exist in the DOM; scrolling and refreshes reuse them.
 * @param {{rowH:number, height:number, create:() => object, update:(row:object, item:*, index:number) => void}} o
 *        create() returns {el, ...refs}
 */
export function virtualList(o) {
  const spacer = h('div', { class: 'wb-vspacer' });
  const el = h('div', { class: 'wb-vlist', style: 'height:' + o.height + 'px' }, spacer);
  const pool = [];
  const visible = Math.ceil(o.height / o.rowH) + 2;
  let items = [];
  let top = 0;
  let countShown = -1;

  function draw() {
    if (items.length !== countShown) { countShown = items.length; spacer.style.height = (items.length * o.rowH) + 'px'; }
    const first = Math.max(0, Math.min(Math.floor(top / o.rowH), items.length - visible + 1));
    for (let i = 0; i < visible; i++) {
      let row = pool[i];
      const idx = first + i;
      if (idx >= items.length || idx < 0) { if (row && !row._off) { row._off = true; row.el.style.display = 'none'; } continue; }
      if (!row) {
        row = pool[i] = o.create();
        row.el.classList.add('wb-vrow');
        row.el.style.height = o.rowH + 'px';
        spacer.appendChild(row.el);
      }
      if (row._off !== false) { row._off = false; row.el.style.display = ''; }
      if (row._y !== idx) { row._y = idx; row.el.style.transform = 'translate3d(0,' + (idx * o.rowH) + 'px,0)'; }
      row.index = idx;
      o.update(row, items[idx], idx);
    }
  }
  el.addEventListener('scroll', () => { top = el.scrollTop; draw(); }, { passive: true });
  return {
    el,
    setItems(list) { items = list; draw(); },
    refresh: draw,
    get items() { return items; },
  };
}

// ---------------------------------------------------------------------------------- tabs
/** tabs: [[id, label]]. Returns {el (tab strip), value, set(id)}; onchange(id). */
export function tabs(list, value, onchange) {
  const el = h('div', { class: 'wb-tabs', role: 'tablist' });
  const btns = [];
  const api = {
    el, value,
    set(id) { api.value = id; for (const b of btns) setClass(b, 'on', b._v === id); },
  };
  for (const t of list) {
    const b = h('button', { type: 'button', role: 'tab', text: t[1], onclick: () => { api.set(t[0]); onchange(t[0]); } });
    b._v = t[0];
    btns.push(b);
    el.appendChild(b);
  }
  api.set(value);
  return api;
}

// ---------------------------------------------------------------------------------- colour palette
export const LINE_COLORS = [
  0xd9a441, 0xe2604f, 0x4f9fe0, 0x5fbf7a, 0xb57be0, 0xe07fb0, 0x3fbfb5, 0xe08a3c,
  0x8f9bff, 0xa3c84a, 0xc9604a, 0x6fb7d6, 0xd6c14a, 0x9a7b5c, 0xf1e9d2, 0x7a8a99,
];
export function swatches(value, onpick) {
  const el = h('div', { class: 'wb-swatches' });
  const btns = LINE_COLORS.map((c) => {
    const b = h('button', { type: 'button', style: 'background:' + css(c), 'aria-label': 'Colour ' + css(c), onclick: () => { el.set(c); onpick(c); } });
    b._v = c;
    el.appendChild(b);
    return b;
  });
  el.set = (v) => { for (const b of btns) setClass(b, 'on', b._v === v); };
  el.set(value);
  return el;
}

// ---------------------------------------------------------------------------------- charts
// Chart series colours validated for the panel surface (categorical, fixed order).
export const SERIES = ['#c98500', '#3987e5', '#d95f8f'];
const INK = '#f1e9d2', INK_DIM = '#a9b8a8', GRID = 'rgba(241,233,210,0.10)';
const FONT = '11px Bahnschrift, "DIN Alternate", "Segoe UI", sans-serif';

function niceStep(range, target) {
  const raw = range / Math.max(1, target);
  const p = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}
function axisText(v) {
  const a = Math.abs(v);
  if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 || v % 1e6 === 0 ? 0 : 1) + 'M';
  if (a >= 1e3) return Math.round(v / 1e3) + 'k';
  return String(Math.round(v));
}

/**
 * Canvas chart with one shared y axis. kind 'line' (series as lines, first one washed) or 'bars' (grouped
 * columns). Draws only when draw() is called; hovering shows a crosshair and a value read-out.
 * @param {{w:number, h:number, kind:'line'|'bars', format?:(v:number) => string}} o
 */
export function chart(o) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const canvas = h('canvas', { class: 'wb-chart', width: Math.round(o.w * dpr), height: Math.round(o.h * dpr), style: 'width:' + o.w + 'px;height:' + o.h + 'px' });
  const legend = h('div', { class: 'wb-legend' });
  const read = h('div', { class: 'wb-chart-read' });
  const el = h('div', { class: 'wb-chartbox' }, legend, canvas, read);
  const g = canvas.getContext('2d');
  const fmt = o.format || moneyShort;
  const pad = { l: 44, r: 10, t: 8, b: 20 };
  let data = { labels: [], series: [] };
  let hover = -1;
  let scale = null;

  function draw() {
    const W = o.w, H = o.h, n = data.labels.length;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    g.font = FONT;
    if (!n) {
      g.fillStyle = INK_DIM; g.textAlign = 'center';
      g.fillText('Figures appear after the first month closes', W / 2, H / 2);
      scale = null;
      return;
    }
    let lo = 0, hi = 0;
    for (const s of data.series) for (const v of s.values) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi === lo) hi = lo + 1;
    const step = niceStep(hi - lo, 4);
    lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
    const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
    const yOf = (v) => pad.t + ph - ((v - lo) / (hi - lo)) * ph;
    const slot = pw / Math.max(1, o.kind === 'bars' ? n : n - 1);
    const xOf = (i) => (o.kind === 'bars' ? pad.l + slot * (i + 0.5) : pad.l + (n === 1 ? pw / 2 : slot * i));
    scale = { xOf, slot, n };

    g.lineWidth = 1; g.textAlign = 'right'; g.textBaseline = 'middle';
    for (let v = lo; v <= hi + step * 0.01; v += step) {
      const y = Math.round(yOf(v)) + 0.5;
      g.strokeStyle = v === 0 ? 'rgba(241,233,210,0.32)' : GRID;
      g.beginPath(); g.moveTo(pad.l, y); g.lineTo(W - pad.r, y); g.stroke();
      g.fillStyle = INK_DIM; g.fillText(axisText(v), pad.l - 6, y);
    }
    g.textAlign = 'center'; g.textBaseline = 'alphabetic';
    const every = Math.max(1, Math.ceil(n / 7));
    for (let i = 0; i < n; i += every) { g.fillStyle = INK_DIM; g.fillText(data.labels[i], xOf(i), H - 5); }

    if (o.kind === 'bars') {
      const m = data.series.length;
      const bw = Math.max(2, Math.min(14, (slot - 4) / m - 2));
      const y0 = yOf(0);
      data.series.forEach((s, si) => {
        g.fillStyle = SERIES[si];
        for (let i = 0; i < n; i++) {
          const x = xOf(i) + (si - (m - 1) / 2) * (bw + 2) - bw / 2;
          const y = yOf(s.values[i]);
          const top = Math.min(y, y0), hgt = Math.max(1, Math.abs(y - y0));
          g.beginPath();
          if (g.roundRect) g.roundRect(x, top, bw, hgt, y <= y0 ? [3, 3, 0, 0] : [0, 0, 3, 3]); else g.rect(x, top, bw, hgt);
          g.fill();
        }
      });
    } else {
      data.series.forEach((s, si) => {
        g.beginPath();
        for (let i = 0; i < n; i++) { const x = xOf(i), y = yOf(s.values[i]); if (i) g.lineTo(x, y); else g.moveTo(x, y); }
        g.strokeStyle = SERIES[si]; g.lineWidth = 2; g.lineJoin = 'round'; g.lineCap = 'round';
        g.stroke();
        if (si === 0 && n > 1) {
          g.lineTo(xOf(n - 1), yOf(Math.max(lo, 0))); g.lineTo(xOf(0), yOf(Math.max(lo, 0))); g.closePath();
          g.globalAlpha = 0.1; g.fillStyle = SERIES[0]; g.fill(); g.globalAlpha = 1;
        }
        const lx = xOf(n - 1), ly = yOf(s.values[n - 1]);
        g.beginPath(); g.arc(lx, ly, 4, 0, 6.2832); g.fillStyle = SERIES[si]; g.fill();
        g.lineWidth = 2; g.strokeStyle = '#16302d'; g.stroke();
      });
    }
    if (hover >= 0 && hover < n) {
      const x = Math.round(xOf(hover)) + 0.5;
      g.strokeStyle = 'rgba(241,233,210,0.45)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, pad.t); g.lineTo(x, H - pad.b); g.stroke();
    }
    g.fillStyle = INK;
  }

  function showRead() {
    clear(read);
    const n = data.labels.length;
    const i = hover >= 0 && hover < n ? hover : n - 1;
    if (i < 0) return;
    read.appendChild(h('span', { class: 'wb-dim', text: data.labels[i] }));
    data.series.forEach((s, si) => {
      read.appendChild(h('span', null, h('i', { class: 'wb-key', style: 'background:' + SERIES[si] }), s.name + ' ', h('b', { text: fmt(s.values[i]) })));
    });
  }
  canvas.addEventListener('pointermove', (e) => {
    if (!scale) return;
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left) * (o.w / r.width);
    const i = Math.max(0, Math.min(scale.n - 1, Math.round((x - scale.xOf(0)) / (scale.slot || 1))));
    if (i !== hover) { hover = i; draw(); showRead(); }
  });
  canvas.addEventListener('pointerleave', () => { if (hover !== -1) { hover = -1; draw(); showRead(); } });

  return {
    el,
    /** @param {{labels:string[], series:{name:string, values:number[]}[]}} d */
    set(d) {
      data = d;
      clear(legend);
      if (d.series.length > 1) {
        d.series.forEach((s, si) => legend.appendChild(h('span', null, h('i', { class: 'wb-key', style: 'background:' + SERIES[si] }), s.name)));
      }
      draw(); showRead();
    },
  };
}

/** Tiny bar strip for 12 monthly profits (no axes; hover title carries the values). */
export function sparkBars(w, hgt) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const canvas = h('canvas', { class: 'wb-spark', width: Math.round(w * dpr), height: Math.round(hgt * dpr), style: 'width:' + w + 'px;height:' + hgt + 'px' });
  const g = canvas.getContext('2d');
  let sig = '';
  canvas.set = (values) => {
    const s = values.join(',');
    if (s === sig) return;
    sig = s;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hgt);
    let max = 1;
    for (const v of values) max = Math.max(max, Math.abs(v));
    const hasNeg = values.some((v) => v < 0);
    const y0 = hasNeg ? hgt / 2 : hgt - 1;
    const slot = w / Math.max(1, values.length), bw = Math.max(2, slot - 2);
    g.fillStyle = 'rgba(241,233,210,0.25)'; g.fillRect(0, Math.round(y0), w, 1);
    values.forEach((v, i) => {
      const bh = Math.max(1, Math.abs(v) / max * (hasNeg ? hgt / 2 - 1 : hgt - 2));
      g.fillStyle = v >= 0 ? '#6fd08c' : '#e2604f';
      g.fillRect(i * slot + 1, v >= 0 ? y0 - bh : y0 + 1, bw, bh);
    });
  };
  return canvas;
}

/** Small line (population history). */
export function sparkLine(w, hgt, color) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const canvas = h('canvas', { class: 'wb-spark', width: Math.round(w * dpr), height: Math.round(hgt * dpr), style: 'width:' + w + 'px;height:' + hgt + 'px' });
  const g = canvas.getContext('2d');
  let sig = '';
  canvas.set = (values) => {
    const s = values.length + ':' + values[values.length - 1];
    if (s === sig) return;
    sig = s;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hgt);
    if (values.length < 2) return;
    let lo = Infinity, hi = -Infinity;
    for (const v of values) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi === lo) hi = lo + 1;
    g.beginPath();
    values.forEach((v, i) => {
      const x = 2 + (w - 4) * i / (values.length - 1), y = hgt - 3 - (hgt - 6) * (v - lo) / (hi - lo);
      if (i) g.lineTo(x, y); else g.moveTo(x, y);
    });
    g.strokeStyle = color || SERIES[0]; g.lineWidth = 2; g.lineJoin = 'round'; g.stroke();
  };
  return canvas;
}

// ---------------------------------------------------------------------------------- tooltip
/** One tooltip element for the whole UI, driven by [data-tip] and event delegation. */
export function createTooltip(root, getScale) {
  const tip = h('div', { class: 'wb-tip wb-hidden', role: 'tooltip' });
  root.appendChild(tip);
  let target = null, timer = 0;
  function show() {
    if (!target || !target.isConnected) return;
    tip.textContent = target.dataset.tip;
    tip.classList.remove('wb-hidden');
    const s = getScale();
    const r = target.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const vw = window.innerWidth / s, vh = window.innerHeight / s;
    let x = (r.left + r.width / 2) / s - tw / 2;
    let y = r.bottom / s + 8;
    if (y + th > vh - 4) y = r.top / s - th - 8;
    x = Math.max(4, Math.min(vw - tw - 4, x));
    tip.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
  }
  function hide() { clearTimeout(timer); target = null; tip.classList.add('wb-hidden'); }
  root.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const t = e.target.closest && e.target.closest('[data-tip]');
    if (t === target) return;
    hide();
    if (!t) return;
    target = t;
    timer = setTimeout(show, 350);
  });
  root.addEventListener('pointerdown', hide, true);
  root.addEventListener('pointerleave', hide);
  return { hide };
}

// ---------------------------------------------------------------------------------- toasts
export function createToasts(root, audio) {
  const box = h('div', { class: 'wb-toasts', role: 'status', 'aria-live': 'polite' });
  root.appendChild(box);
  const live = [];
  let lastText = '', lastAt = 0;
  function drop(t) {
    const i = live.indexOf(t);
    if (i < 0) return;
    live.splice(i, 1);
    clearTimeout(t.timer);
    t.el.classList.add('out');
    setTimeout(() => t.el.remove(), 180);
  }
  return {
    el: box,
    show(text, kind = 'info', opts = {}) {
      const now = performance.now();
      if (text === lastText && now - lastAt < 1500) return;
      lastText = text; lastAt = now;
      while (live.length >= 4) drop(live[0]);
      const t = { el: null, timer: 0 };
      t.el = h('div', { class: 'wb-toast wb-toast-' + kind, onclick: () => { drop(t); if (opts.onclick) opts.onclick(); } },
        icon(kind === 'bad' ? 'warn' : kind === 'good' ? 'check' : 'news'), h('span', { text }));
      box.appendChild(t.el);
      live.push(t);
      t.timer = setTimeout(() => drop(t), opts.ms || (kind === 'bad' ? 5000 : 3800));
      if (opts.sound !== false && audio) audio.play(kind === 'bad' ? 'error' : kind === 'good' ? 'success' : 'notify');
    },
    clear() { while (live.length) drop(live[0]); },
  };
}

// ---------------------------------------------------------------------------------- modal dialogs
/**
 * Modal layer: confirm, prompt and free-form dialogs. One at a time; Esc cancels, Enter accepts.
 */
export function createModals(root, audio) {
  const layer = h('div', { class: 'wb-modal-layer wb-hidden' });
  root.appendChild(layer);
  let current = null;

  function close(value) {
    if (!current) return;
    const c = current;
    current = null;
    layer.classList.add('wb-hidden');
    clear(layer);
    window.removeEventListener('keydown', onKey, true);
    c.resolve(value);
  }
  function onKey(e) {
    if (!current) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (current.dismissable) close(current.cancelValue); }
    else if (e.key === 'Enter' && !(e.target && e.target.tagName === 'TEXTAREA')) { e.preventDefault(); e.stopPropagation(); current.accept(); }
    else if (e.target && e.target.tagName !== 'INPUT') e.stopPropagation();
  }
  /**
   * @param {{title?:string, body:Node|string, buttons:{text:string, value:*, kind?:string}[], cancelValue?:*, dismissable?:boolean, wide?:boolean, accept?:() => void}} o
   * @returns {Promise<*>} the value of the button pressed
   */
  function open(o) {
    if (current) close(current.cancelValue);
    return new Promise((resolve) => {
      const box = h('div', { class: 'wb-modal' + (o.wide ? ' wb-modal-wide' : ''), role: 'dialog', 'aria-modal': 'true' },
        o.title ? h('h2', { text: o.title }) : null,
        typeof o.body === 'string' ? h('p', { class: 'wb-modal-text', text: o.body }) : o.body,
        h('div', { class: 'wb-modal-actions' }, o.buttons.map((b) => button(b.text, () => { if (audio) audio.play('click'); close(typeof b.value === 'function' ? b.value() : b.value); }, { kind: b.kind }))));
      current = {
        resolve, cancelValue: o.cancelValue, dismissable: o.dismissable !== false,
        accept: o.accept || (() => { const b = o.buttons.find((x) => x.kind === 'primary') || o.buttons[o.buttons.length - 1]; close(typeof b.value === 'function' ? b.value() : b.value); }),
      };
      layer.appendChild(box);
      layer.classList.remove('wb-hidden');
      window.addEventListener('keydown', onKey, true);
      const focus = box.querySelector('input,select,button.wb-btn-primary') || box.querySelector('button');
      if (focus) focus.focus();
    });
  }
  layer.addEventListener('pointerdown', (e) => { if (e.target === layer && current && current.dismissable) close(current.cancelValue); });

  return {
    open,
    close,
    get active() { return !!current; },
    confirm(text, opts = {}) {
      return open({
        title: opts.title, body: text, cancelValue: false,
        buttons: [{ text: opts.cancelText || 'Cancel', value: false }, { text: opts.okText || 'Confirm', value: true, kind: opts.danger ? 'danger' : 'primary' }],
      });
    },
    prompt(title, value, opts = {}) {
      const input = h('input', { class: 'wb-input', type: 'text', value: value || '', maxLength: opts.maxLength || 40, placeholder: opts.placeholder || '', spellcheck: false });
      return open({
        title, cancelValue: null,
        body: h('div', null, opts.text ? h('p', { class: 'wb-modal-text', text: opts.text }) : null, input),
        buttons: [{ text: 'Cancel', value: null }, { text: opts.okText || 'Save', value: () => input.value.trim() || null, kind: 'primary' }],
      });
    },
  };
}

/** Progress bar with a label (objectives, loading). */
export function progress(cls) {
  const fill = h('i');
  const label = h('span');
  const el = h('div', { class: 'wb-progress' + (cls ? ' ' + cls : '') }, h('div', { class: 'wb-progress-track' }, fill), label);
  return {
    el,
    set(v, text) {
      const w = Math.round(Math.max(0, Math.min(1, v || 0)) * 1000) / 1000;
      if (fill._w !== w) { fill._w = w; fill.style.transform = 'scaleX(' + w + ')'; }
      if (text !== undefined) setText(label, text);
    },
  };
}
