// ui/wm - window manager: one window per (kind, id), draggable by transform, resizable from the corner,
// z-ordered, minimisable. Each window refreshes itself at most 5 times per second and only while it is
// expanded; at most a couple of windows refresh in one frame so that many open windows never refresh in
// lockstep and spike a frame.

import { h, icon, iconButton, setText } from './dom.js';

const REFRESH_S = 0.2;
/** Per frame: refresh at most this many windows, and stop early once this many ms were spent. */
const MAX_REFRESH_PER_FRAME = 2;
const REFRESH_BUDGET_MS = 2.5;
const TOP_BAR = 52;
const MIN_BODY = 260;
const MIN_W = 280;
const MIN_H = 140;
const GAP = 8;

/**
 * Window definition fields: title, width, icon, build(win, params, ctx), and optionally
 *   side 'right'      open at the right edge instead of the left
 *   anchor 'tr'       pin below the top bar at the right edge (does not cascade)
 *   wide              on large screens the window opens wider, up to this width
 *   passive           opening or re-opening never raises it above the other windows (a click on it does)
 * @param {object} ctx  ui context (root, audio, app, scale(), reserved())
 * @param {Record<string, object>} registry
 */
export function createWM(ctx, registry) {
  const layer = h('div', { class: 'wb-windows' });
  ctx.root.appendChild(layer);
  /** @type {Map<string, object>} */
  const wins = new Map();
  const remembered = new Map();
  let z = 10;
  let low = 10;
  let cascade = 0;
  let lastTopClose = 0;

  const keyOf = (kind, id) => kind + ':' + (id === undefined || id === null ? '' : id);
  const view = () => { const s = ctx.scale(); return { vw: window.innerWidth / s, vh: window.innerHeight / s }; };

  function place(win) {
    win.el.style.transform = 'translate3d(' + Math.round(win.x) + 'px,' + Math.round(win.y) + 'px,0)';
  }
  function clampWin(win) {
    const { vw, vh } = view();
    win.x = Math.max(8 - win.w + 120, Math.min(vw - 120, win.x));
    win.y = Math.max(TOP_BAR, Math.min(vh - 44, win.y));
  }
  /**
   * Lowest y the window's lower edge may reach: the viewport bottom, raised above the build bar and the
   * minimap dock where the window overlaps them sideways. Reads layout, so only on open, drop and resize.
   */
  function floorOf(win) {
    const { vh } = view();
    let floor = vh - GAP;
    const bands = ctx.reserved ? ctx.reserved() : null;
    if (bands) {
      for (const b of bands) {
        if (win.x < b.x1 && win.x + win.w > b.x0 && b.top - GAP > win.y + MIN_BODY) floor = Math.min(floor, b.top - GAP);
      }
    }
    return floor;
  }
  /** Keep the window's lower edge on screen and clear of the build bar: its body scrolls instead. */
  function fit(win) {
    const maxH = Math.max(MIN_BODY, Math.round(floorOf(win) - win.y));
    if (win.maxH !== maxH) { win.maxH = maxH; win.el.style.maxHeight = maxH + 'px'; }
  }
  function focus(win) {
    if (win.z !== z) { win.z = ++z; win.el.style.zIndex = String(win.z); }
  }
  /** Passive windows open underneath the others. */
  function sink(win) {
    win.z = --low;
    win.el.style.zIndex = String(win.z);
  }
  function remember(win) {
    remembered.set(win.key, { x: win.x, y: win.y, w: win.userW ? win.w : 0, hgt: win.userH || 0 });
  }

  function startDrag(win, e) {
    if (e.button !== undefined && e.button !== 0) return;
    if (e.target.closest('button,input,select')) return;
    const s = ctx.scale();
    const sx = e.clientX, sy = e.clientY, ox = win.x, oy = win.y;
    const bar = win.bar;
    bar.setPointerCapture(e.pointerId);
    win.el.classList.add('dragging');
    const move = (ev) => {
      win.x = ox + (ev.clientX - sx) / s;
      win.y = oy + (ev.clientY - sy) / s;
      clampWin(win);
      place(win);
    };
    const up = () => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
      win.el.classList.remove('dragging');
      remember(win);
      fit(win);
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  }

  /** Corner grip: width and height follow the pointer; the size is remembered for the next open. */
  function startResize(win, e) {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const s = ctx.scale();
    const grip = win.grip;
    const sx = e.clientX, sy = e.clientY;
    const ow = win.w;
    const oh = win.el.offsetHeight; // one layout read when the drag starts, never per frame
    grip.setPointerCapture(e.pointerId);
    win.el.classList.add('dragging');
    const move = (ev) => {
      const { vw, vh } = view();
      const w = Math.round(Math.max(Math.min(MIN_W, win.def.width), Math.min(vw - win.x - GAP, ow + (ev.clientX - sx) / s)));
      const hh = Math.round(Math.max(MIN_H, Math.min(vh - win.y - GAP, oh + (ev.clientY - sy) / s)));
      if (w !== win.w) { win.w = w; win.userW = true; win.el.style.width = w + 'px'; }
      if (hh !== win.userH) {
        win.userH = hh;
        win.el.style.height = hh + 'px';
        if (win.maxH < hh) { win.maxH = hh; win.el.style.maxHeight = hh + 'px'; }
      }
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      win.el.classList.remove('dragging');
      remember(win);
      if (win.onResize) win.onResize();
      win.timer = REFRESH_S;
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  }

  function open(kind, params = {}) {
    const def = registry[kind];
    if (!def) return null;
    const id = params && params.id !== undefined ? params.id : null;
    const key = keyOf(kind, id);
    let win = wins.get(key);
    if (win) {
      if (win.minimised) setMin(win, false);
      if (!def.passive) focus(win);
      if (win.onParams) win.onParams(params);
      win.timer = REFRESH_S;
      return win;
    }
    const title = h('span', { class: 'wb-win-title', text: def.title });
    const body = h('div', { class: 'wb-win-body' });
    const bar = h('div', { class: 'wb-win-bar' },
      def.icon ? h('span', { class: 'wb-win-badge' }, icon(def.icon)) : null,
      title,
      iconButton('min', 'Minimise', () => setMin(win, !win.minimised), 'wb-win-ctl'),
      iconButton('close', 'Close', () => close(kind, id), 'wb-win-ctl'));
    const grip = h('div', { class: 'wb-win-grip', tip: 'Drag to resize', 'aria-hidden': 'true' });
    const el = h('section', { class: 'wb-win wb-win-' + kind, 'aria-label': def.title }, bar, body, grip);
    const { vw, vh } = view();
    const mem = remembered.get(key);
    // Wide windows (long lists) use more of a large screen.
    const natural = def.wide ? Math.max(def.width, Math.min(def.wide, Math.round(vw * 0.5))) : def.width;
    const w = Math.round(Math.min(mem && mem.w ? mem.w : natural, vw - 16));
    el.style.width = w + 'px';
    const right = def.side === 'right' || def.anchor === 'tr';
    const step = def.anchor === 'tr' ? 0 : cascade * 26;
    win = {
      key, kind, id, el, body, bar, grip, w, def,
      x: mem ? mem.x : Math.max(8, Math.min(vw - w - 8, right ? vw - w - 16 - step : 16 + step)),
      y: mem ? mem.y : Math.min(vh - 200, TOP_BAR + 12 + step),
      z: 0, maxH: 0, minimised: false, timer: 0, dead: false, userW: !!(mem && mem.w), userH: 0,
      refresh: null, dispose: null, onParams: null, onResize: null,
      setTitle(t) { setText(title, t); },
      close() { close(kind, id); },
    };
    if (mem && mem.hgt) { win.userH = Math.min(mem.hgt, vh - win.y - GAP); el.style.height = win.userH + 'px'; }
    if (!mem && def.anchor !== 'tr') cascade = (cascade + 1) % 6;
    clampWin(win);
    place(win);
    if (def.passive) sink(win); else focus(win);
    bar.addEventListener('pointerdown', (e) => startDrag(win, e));
    bar.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) setMin(win, !win.minimised); });
    grip.addEventListener('pointerdown', (e) => startResize(win, e));
    el.addEventListener('pointerdown', () => focus(win), true);
    let made = null;
    try {
      made = def.build(win, params, ctx);
    } catch (err) {
      console.error('ui: window "' + kind + '" failed to build', err);
      body.appendChild(h('p', { class: 'wb-empty', text: 'This window could not be shown.' }));
    }
    if (made) { win.refresh = made.refresh || null; win.dispose = made.dispose || null; win.onParams = made.onParams || null; win.onResize = made.onResize || null; }
    if (win.dead) return null;
    layer.appendChild(el);
    wins.set(key, win);
    fit(win);
    safeRefresh(win);
    ctx.audio.play('open');
    ctx.app.bus.emit('ui:window', { kind, id, open: true });
    return win;
  }

  function setMin(win, on) {
    win.minimised = on;
    win.el.classList.toggle('min', on);
    if (!on) win.timer = REFRESH_S;
  }

  function safeRefresh(win) {
    if (!win.refresh) return;
    try { win.refresh(); } catch (err) {
      console.error('ui: window "' + win.kind + '" refresh failed', err);
      win.refresh = null;
    }
  }

  function destroy(win, silent) {
    win.dead = true;
    if (!wins.delete(win.key)) return;
    try { if (win.dispose) win.dispose(); } catch (err) { console.error(err); }
    win.el.remove();
    if (!silent) ctx.audio.play('close');
    ctx.app.bus.emit('ui:window', { kind: win.kind, id: win.id, open: false });
  }

  function top() {
    let best = null;
    for (const w of wins.values()) if (!best || w.z > best.z) best = w;
    return best;
  }

  function close(kind, id) {
    if (kind === undefined) {
      // Esc may reach this from both the tools and the ui key handlers: close one window per key press.
      const now = performance.now();
      if (now - lastTopClose < 60) return false;
      const w = top();
      if (!w) return false;
      lastTopClose = now;
      destroy(w);
      return true;
    }
    if (id === undefined || id === null) {
      let any = false;
      for (const w of Array.from(wins.values())) if (w.kind === kind && (id === undefined || w.id === null)) { destroy(w); any = true; }
      return any;
    }
    const w = wins.get(keyOf(kind, id));
    if (w) destroy(w);
    return !!w;
  }

  return {
    layer,
    open,
    close,
    get(kind, id) { return wins.get(keyOf(kind, id)) || null; },
    isOpen(kind, id) { return wins.has(keyOf(kind, id)); },
    toggle(kind, params) {
      const id = params && params.id !== undefined ? params.id : null;
      if (wins.has(keyOf(kind, id))) { close(kind, id); return null; }
      return open(kind, params);
    },
    closeAll(silent = true) { for (const w of Array.from(wins.values())) destroy(w, silent); cascade = 0; },
    get count() { return wins.size; },
    /** Make every open window refresh soon (after a command changed the game); update() spreads them out. */
    refreshSoon() { for (const w of wins.values()) w.timer = REFRESH_S; },
    update(dt) {
      // Advance every clock, then refresh the most overdue windows within the per-frame cap and budget.
      let due = 0;
      for (const w of wins.values()) {
        if (w.minimised || !w.refresh) continue;
        w.timer += dt;
        if (w.timer >= REFRESH_S) due++;
      }
      if (!due) return;
      const t0 = performance.now();
      for (let n = 0; n < MAX_REFRESH_PER_FRAME && due > 0; n++) {
        let best = null;
        for (const w of wins.values()) {
          if (w.minimised || !w.refresh || w.timer < REFRESH_S) continue;
          if (!best || w.timer > best.timer) best = w;
        }
        if (!best) break;
        best.timer = 0;
        due--;
        safeRefresh(best);
        if (performance.now() - t0 > REFRESH_BUDGET_MS) break;
      }
    },
    onResize() { for (const w of wins.values()) { clampWin(w); place(w); fit(w); } },
    /** Re-fit every window to the free space (the build bar or the dock changed size). */
    refit() { for (const w of wins.values()) fit(w); },
  };
}
