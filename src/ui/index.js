// ui - the DOM user interface: main menu, HUD, build menus, windows, dialogs, toasts, tooltips, audio.
// Contract: SPEC.md sections 10.3 (UI API), 10.6 (app.bus events), 12 (UI <-> sim rules), 13 (budgets).
// Browser only. No framework. The UI reads sim state and issues commands through sim.exec();
// it never writes to the state.
//
// Cost model: update() runs every frame but only advances timers. The HUD repaints at 4 Hz, each open
// window at 5 Hz, the menu at 2 Hz, and every text write is skipped when the text did not change.

import { NEWS, VSTATE, TILE } from '../sim/core/index.js';
import { ACHIEVEMENTS } from '../sim/company/index.js';
import { createAudio } from './audio.js';
import { h } from './dom.js';
import { createWM } from './wm.js';
import { createTooltip, createToasts, createModals } from './widgets.js';
import { createHud } from './hud.js';
import { createMenu, createLoading } from './menu.js';
import { createDialogs } from './dialogs.js';
import { errText } from './parts.js';
import { linesWindows } from './windows/lines.js';
import { vehicleWindows } from './windows/vehicles.js';
import { placeWindows } from './windows/places.js';
import { financeWindows } from './windows/finance.js';
import { mapWindows } from './windows/map.js';
import { systemWindows } from './windows/system.js';

/** Window kinds accepted by ui.openWindow(kind, params). */
export const WINDOW_KINDS = Object.freeze([
  'lines',        // line manager (list, create, colours, vehicle count +/-)
  'line',         // { id }   one line: stops, load rules, vehicles, statistics
  'vehicles',     // vehicle list (filter by mode / line)
  'vehicle',      // { id }   vehicle details, follow camera, replace, sell
  'depot',        // { id }   vehicle shop; consist builder for rail depots
  'station',      // { id }   waiting cargo by destination, lines calling, rating
  'town',         // { id }   population, demand, growth factors, connections
  'industry',     // { id }   inputs/outputs, production, shipped %
  'finance',      // ledger by category, month/year tables, balance + value charts, loan
  'map',          // map overview / minimap
  'layers',       // data layer picker
  'settings',     // graphics quality, edge scroll, autosave, audio, day length
  'saveload',     // slots, export, import
  'news',         // feed
  'achievements',
  'mission',      // objectives and medals of the running mission
  'tutorial',
  'help',         // keyboard shortcuts
]);

/** Windows that also exist as main-menu panels, so openWindow works without a running game. */
const MENU_SECTION = { settings: 'settings', saveload: 'load', achievements: 'achievements', help: 'help' };
/** What a click on a thing in the world opens. */
const SELECT_WINDOW = { vehicle: 'vehicle', station: 'station', depot: 'depot', industry: 'industry', town: 'town' };
const NO_PATH_TOAST_GAP_MS = 12000;
const WINDOW_KEYS = { F1: 'help', KeyH: 'help', KeyG: 'finance', KeyN: 'news', KeyL: 'lines', KeyV: 'vehicles', KeyM: 'map', KeyO: 'layers' };

/**
 * @typedef {Object} UI
 * @property {(sim:object) => void} attach     a game started: build the HUD, subscribe to sim events
 * @property {() => void} detach               the game ended: remove HUD and windows, unsubscribe
 * @property {(dt:number) => void} update
 *   Called every frame. The UI throttles itself: HUD text at most 4 Hz, each open window at most 5 Hz and
 *   only while visible, charts redraw only when their data version changed. No layout reads in update().
 * @property {() => void} showMainMenu         main menu: new free game (options), campaign, load, settings
 * @property {() => void} hideMainMenu
 * @property {(title:string) => void} showLoading
 * @property {(progress:number, text?:string) => void} setLoading     progress 0..1
 * @property {() => void} hideLoading
 * @property {(text:string, kind?:'info'|'good'|'bad') => void} toast
 * @property {(kind:string, params?:object) => object|null} openWindow  opens or focuses; one window per (kind, id)
 * @property {(kind?:string, id?:number) => void} closeWindow
 *   With no arguments (Esc): backs out of one thing - stop picking, build menu, top window, else the game menu.
 * @property {() => void} closeAll
 * @property {(text:string, opts?:{okText?:string, cancelText?:string}) => Promise<boolean>} confirm
 * @property {() => boolean} isTyping          a text input has focus (tools must ignore keyboard shortcuts)
 * @property {object} audio                    the Audio module instance (also stored in app.audio)
 */

/**
 * @param {object} app                 application context (SPEC 10)
 * @param {{root: HTMLElement}} opts   element the UI owns (positioned over the canvas, pointer-events only on its children)
 * @returns {UI}
 */
export function createUI(app, opts) {
  const audio = createAudio(app);
  if (app) app.audio = audio;

  const root = h('div', { class: 'wb-root' });
  opts.root.appendChild(root);

  let sim = null;
  let subs = [];
  let scale = 1;
  let fromUi = false;
  let slow = 0;
  let lastPointer = 0;
  let lastNoPath = 0;
  let focusName = '';
  let focusEls = [];
  const emptyProfile = { medals: {}, achievements: {} };

  /** Shared by every UI file: the running game, the other presentation modules and the common actions. */
  const ctx = {
    app, root, audio,
    get sim() { return sim; },
    get state() { return sim ? sim.state : null; },
    scale: () => scale,
    /** Stop-picking mode of the line window: {line} while clicks on stations append stops, else null. */
    picking: null,
    /** Vehicle id the camera follows, or 0. */
    followed: 0,

    open: (kind, params) => (sim ? wm.open(kind, params) : null),
    toggleWindow: (kind, params) => (sim ? wm.toggle(kind, params) : null),
    toast: (text, kind, o) => toasts.show(text, kind, o),
    confirm: (text, o) => modals.confirm(text, o),
    prompt: (title, value, o) => modals.prompt(title, value, o),
    gameMenu: () => dialogs.gameMenu(),
    showMenu: (section) => menu.show(section),
    profile() {
      const s = app.storage;
      return (s && s.getProfile && s.getProfile()) || emptyProfile;
    },
    setSetting(key, value) {
      if (app.game && app.game.setSetting) app.game.setSetting(key, value);
      else { app.settings[key] = value; app.bus.emit('settings:changed', { key, value }); }
    },

    /**
     * Run a command; on failure tell the player why (unless o.silent), on success play o.sound and make
     * the HUD and the open windows repaint on the next frame.
     */
    exec(cmd, o) {
      if (!sim) return { ok: false, error: 'no_game', message: 'No game is running', cost: 0 };
      const r = sim.exec(cmd);
      if (r.ok) {
        if (o && o.sound) audio.play(o.sound);
        wm.refreshSoon();
        hud.refreshNow();
      } else if (!(o && o.silent)) toasts.show(errText(r), 'bad');
      return r;
    },

    /** Call a method of the tools / entity renderer when it exists (both may be stubs or absent in tests). */
    tools(method, a, b) {
      const t = app.tools;
      return t && typeof t[method] === 'function' ? t[method](a, b) : undefined;
    },
    entities(method, a, b) {
      const e = app.entities;
      return e && typeof e[method] === 'function' ? e[method](a, b) : undefined;
    },

    /** Move the camera to a world position; `snap` skips the glide (dragging on the minimap). */
    jump(x, z, snap) {
      const rig = app.core && app.core.rig;
      if (!rig) return;
      if (ctx.followed) ctx.follow(0);
      if (snap || !rig.flyTo) rig.setTarget(x, z, true); else rig.flyTo(x, z);
    },

    /** Fly to a thing and open its window. `noJump` when the camera is already on its way. */
    show(ref, noJump) {
      if (!sim || !ref) return;
      const st = sim.state;
      if (!noJump) {
        let x = -1, z = -1;
        if (ref.kind === 'station') { const s = st.net.stations[ref.id]; if (s) { x = s.x; z = s.z; } }
        else if (ref.kind === 'depot') { const d = st.net.depots[ref.id]; if (d) { x = d.x; z = d.z; } }
        else if (ref.kind === 'industry') { const n = st.industries[ref.id]; if (n) { x = n.x; z = n.z; } }
        else if (ref.kind === 'town') { const t = st.towns[ref.id]; if (t) { x = (t.tx + 0.5) * TILE; z = (t.ty + 0.5) * TILE; } }
        else if (ref.kind === 'vehicle') { const v = st.vehicles[ref.id]; if (v && v.state !== VSTATE.IN_DEPOT) { x = v.x; z = v.z; } }
        if (x >= 0) ctx.jump(x, z);
      }
      fromUi = true;
      try { app.bus.emit('select', { kind: ref.kind, id: ref.id }); } finally { fromUi = false; }
    },

    /** Keep the camera on a vehicle (0 = stop). Tells the rest of the app through 'camera:follow'. */
    follow(id) {
      id = id || 0;
      if (ctx.followed === id) return;
      ctx.followed = id;
      const rig = app.core && app.core.rig;
      if (rig && rig.follow) rig.follow(id ? followPos : null);
      app.bus.emit('camera:follow', id ? { vehicle: id } : null);
      wm.refreshSoon();
    },

    /** Start (line id) or stop (0) appending clicked stations to a line. */
    pickStops(lineId) {
      ctx.picking = lineId ? { line: lineId } : null;
      if (lineId) ctx.tools('setTool', 'select');
      hud.refreshNow();
      wm.refreshSoon();
    },

    /** Tutorial highlight: every element whose data-anchor lists `name` gets the focus ring. */
    focusAnchor(name) {
      if (name === focusName) return;
      focusName = name || '';
      ctx.applyFocus();
    },
    applyFocus() {
      if (!focusName && !focusEls.length) return;
      const next = focusName ? Array.from(root.querySelectorAll('[data-anchor~="' + focusName + '"]')) : [];
      for (const el of focusEls) if (next.indexOf(el) < 0) el.classList.remove('wb-focus');
      for (const el of next) if (focusEls.indexOf(el) < 0) el.classList.add('wb-focus');
      focusEls = next;
    },
  };

  /** Camera follow source handed to the rig: the drawn position, else the sim position (depot, tunnel). */
  function followPos(out) {
    const id = ctx.followed;
    const v = sim && id ? sim.state.vehicles[id] : null;
    if (!v) return false;
    if (app.entities && app.entities.vehiclePos && app.entities.vehiclePos(id, out)) return true;
    out.x = v.x; out.y = v.y; out.z = v.z; out.heading = v.heading;
    return true;
  }

  const hud = createHud(ctx);
  root.appendChild(hud.el);
  const wm = createWM(ctx, Object.assign({}, linesWindows, vehicleWindows, placeWindows, financeWindows, mapWindows, systemWindows));
  const menu = createMenu(ctx);
  root.appendChild(menu.el);
  const loading = createLoading();
  root.appendChild(loading.el);
  const modals = createModals(root, audio);
  const toasts = createToasts(root, audio);
  const tooltip = createTooltip(root, ctx.scale);
  const dialogs = createDialogs(ctx, modals);

  /**
   * The whole UI is zoomed by settings.uiScale. Layout sizes that depend on the window are published as
   * CSS variables and classes in zoomed pixels, because viewport units and media queries ignore the zoom.
   */
  function applyScale() {
    const s = Number(app.settings.uiScale) || 1;
    scale = Math.max(0.75, Math.min(1.5, s));
    root.style.zoom = scale === 1 ? '' : String(scale);
    const w = window.innerWidth / scale, hgt = window.innerHeight / scale;
    root.style.setProperty('--wb-w', Math.round(w) + 'px');
    root.style.setProperty('--wb-h', Math.round(hgt) + 'px');
    root.classList.toggle('wb-compact', w < 1500);
    root.classList.toggle('wb-narrow', w < 1100);
    root.classList.toggle('wb-short', hgt < 700);
    wm.onResize();
  }
  applyScale();

  // ------------------------------------------------------------------ sim events
  function onNews(n) {
    hud.onNews(n);
    const go = () => { if (n.x >= 0 && n.z >= 0) ctx.jump(n.x, n.z); wm.open('news'); };
    if (n.kind === NEWS.WARNING) toasts.show(n.text, 'bad', { onclick: go });
    else if (n.kind === NEWS.FINANCE) toasts.show(n.text, 'info', { onclick: go });
    else if (n.kind !== NEWS.ACHIEVEMENT && n.kind !== NEWS.MISSION) audio.play('notify', { volume: 0.45 });
  }

  function onAchievement(e) {
    const def = ACHIEVEMENTS.find((a) => a.id === e.id);
    toasts.show('Achievement: ' + (def ? def.title : e.id), 'good', { onclick: () => wm.open('achievements'), ms: 6000 });
  }

  function onObjective(e) {
    if (!e.done || !sim) return;
    const m = sim.api.company.mission();
    const o = m && m.def.objectives.find((x) => x.id === e.id);
    toasts.show('Objective met' + (o ? ': ' + o.text : ''), 'good', { onclick: () => wm.open('mission'), ms: 6000 });
  }

  function onVehicleState(e) {
    if (e.state !== VSTATE.NO_PATH) return;
    const now = performance.now();
    if (now - lastNoPath < NO_PATH_TOAST_GAP_MS) return;
    lastNoPath = now;
    const v = sim.state.vehicles[e.vehicle];
    const id = e.vehicle;
    toasts.show((v ? v.name : 'A vehicle') + ' cannot find a route to its next stop', 'bad', { onclick: () => wm.open('vehicle', { id }) });
  }

  function onTutorialStep() {
    if (!sim) return;
    if (sim.api.company.tutorial()) wm.open('tutorial'); else ctx.focusAnchor('');
    wm.refreshSoon();
  }

  function subscribe(s) {
    return [
      s.on('news:added', onNews),
      s.on('vehicle:departed', hud.departed),
      s.on('vehicle:state', onVehicleState),
      s.on('achievement:unlocked', onAchievement),
      s.on('mission:objective', onObjective),
      s.on('mission:ended', (e) => dialogs.missionEnded(e)),
      s.on('company:bankrupt', () => dialogs.bankrupt()),
      s.on('tutorial:step', onTutorialStep),
      s.on('calendar:year', () => hud.build.onYear()),
      s.on('game:speed', hud.refreshNow),
      s.on('company:loan', hud.refreshNow),
    ];
  }

  // ------------------------------------------------------------------ app bus
  app.bus.on('tool:changed', (a) => {
    hud.build.onTool(a);
    if (ctx.picking && a && a.id !== 'select') ctx.pickStops(0);
  });
  app.bus.on('tool:preview', (p) => hud.build.onPreview(p));
  app.bus.on('select', (ref) => {
    if (!sim || !ref) return;
    if (ctx.picking && !fromUi && ref.kind === 'station') {
      const line = sim.state.lines[ctx.picking.line];
      if (!line) { ctx.pickStops(0); return; }
      const r = ctx.exec({ type: 'line.addStop', line: line.id, station: ref.id }, { sound: 'click' });
      const st = sim.state.net.stations[ref.id];
      if (r.ok && st) toasts.show(st.name + ' added to ' + line.name, 'good', { sound: false, ms: 2200 });
      return;
    }
    const kind = SELECT_WINDOW[ref.kind];
    if (kind) wm.open(kind, { id: ref.id });
  });
  app.bus.on('settings:changed', (e) => {
    if (!e) return;
    if (e.key === 'uiScale') applyScale();
    else if (e.key === 'volume') audio.setVolume(e.value);
    else if (e.key === 'muted') audio.setMuted(e.value);
    else if (e.key === 'minimapDock') hud.paintDock();
    else if (e.key === 'hints') hud.build.onYear();
    hud.refreshNow();
  });

  // ------------------------------------------------------------------ input plumbing
  function isTyping() {
    if (modals.active) return true;
    const a = document.activeElement;
    if (!a || a === document.body) return false;
    const tag = a.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const t = a.type;
      return t !== 'checkbox' && t !== 'range' && t !== 'radio' && t !== 'button' && t !== 'file';
    }
    return a.isContentEditable === true;
  }

  window.addEventListener('pointerdown', () => { lastPointer = performance.now(); audio.unlock(); }, true);
  window.addEventListener('keydown', (e) => {
    audio.unlock();
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTyping()) return;
    if (!sim) {
      if (!menu.visible) return;
      if (e.code === 'Escape') { menu.show('home'); e.preventDefault(); }
      else if (e.code === 'F1') { menu.show('help'); e.preventDefault(); }
      return;
    }
    // Esc, Space, digits and the camera keys belong to the tools. The window keys are handled here, before
    // the tools see them, so that a second press closes the window again.
    const kind = e.repeat ? undefined : WINDOW_KEYS[e.code];
    if (kind) { wm.toggle(kind); e.preventDefault(); }
  });
  window.addEventListener('resize', applyScale);

  root.addEventListener('pointerdown', (e) => {
    const b = e.target.closest && e.target.closest('button');
    if (b && !b.disabled) audio.play('click');
  });
  // A button or control that keeps the focus after a mouse click would swallow Space and the camera keys.
  root.addEventListener('click', (e) => {
    if (e.detail === 0) return;
    const a = document.activeElement;
    if (a && a.tagName === 'BUTTON' && root.contains(a)) a.blur();
  });
  root.addEventListener('change', (e) => {
    const t = e.target;
    if (performance.now() - lastPointer > 1500 || !t || !t.blur) return;
    if (t.tagName === 'SELECT' || (t.tagName === 'INPUT' && (t.type === 'range' || t.type === 'checkbox'))) t.blur();
  });
  root.addEventListener('contextmenu', (e) => {
    const t = e.target;
    if (!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'))) e.preventDefault();
  });

  // ------------------------------------------------------------------ public API
  /** @type {UI} */
  const ui = {
    audio,

    attach(s) {
      if (sim) ui.detach();
      sim = s;
      menu.hide();
      hud.attach(s);
      subs = subscribe(s);
      const st = s.state;
      const fresh = st.calendar.tick < 5;
      if (s.api.company.tutorial && s.api.company.tutorial()) wm.open('tutorial');
      if (st.campaign && fresh) wm.open('mission');
      if (st.company.bankrupt) dialogs.bankrupt();
    },

    detach() {
      if (!sim) return;
      for (const off of subs) off();
      subs = [];
      if (ctx.followed) ctx.follow(0);
      ctx.picking = null;
      ctx.focusAnchor('');
      wm.closeAll(true);
      if (modals.active) modals.close(false);
      toasts.clear();
      tooltip.hide();
      audio.setHum(0, 0);
      hud.detach();
      sim = null;
    },

    update(dt) {
      if (menu.visible) menu.update(dt);
      if (!sim) return;
      hud.update(dt);
      wm.update(dt);
      slow += dt;
      if (slow >= 1) {
        slow = 0;
        // Panning by hand releases the follow camera inside the rig: mirror that here.
        const rig = app.core && app.core.rig;
        if (ctx.followed && rig && rig.following === false) {
          ctx.followed = 0;
          app.bus.emit('camera:follow', null);
          wm.refreshSoon();
        }
      }
    },

    showMainMenu() { loading.hide(); menu.show('home'); },
    hideMainMenu() { menu.hide(); },
    showLoading(title) { tooltip.hide(); loading.show(title); },
    setLoading(progress, text) { loading.set(progress, text); },
    hideLoading() { loading.hide(); },

    toast(text, kind) { toasts.show(String(text), kind || 'info'); },

    openWindow(kind, params) {
      if (!sim) {
        if (MENU_SECTION[kind] && menu.visible) menu.show(MENU_SECTION[kind]);
        return null;
      }
      return wm.open(kind, params);
    },

    closeWindow(kind, id) {
      if (kind !== undefined) { wm.close(kind, id); return; }
      if (!sim || modals.active) return;
      if (ctx.picking) { ctx.pickStops(0); return; }
      if (hud.build.closeMenu()) return;
      if (wm.count) { wm.close(); return; }
      dialogs.gameMenu();
    },

    closeAll() { wm.closeAll(true); },
    confirm(text, o) { return modals.confirm(text, o); },
    isTyping,
  };
  return ui;
}
