// Tool manager: owns the active build tool, the ghost / cost preview loop and all raw input on the
// canvas (SPEC 10.5, 10.6, 6). Browser only at run time, but nothing here touches the DOM at import.
//
// Each build tool:
//   pointer move  -> sim.exec({...cmd, dryRun:true}) at most 20 times per second, and only when the
//                    hovered tile, the options or the world changed
//                 -> app.entities.setGhost(result.preview, ok)
//                 -> app.bus.emit('tool:preview', { ok, cost, error, message })
//   click/release -> sim.exec(cmd) -> app.bus.emit('tool:done', { id, result }) -> sound

import { ERR, ERR_TEXT, TILE } from '../sim/core/index.js';
import { createInput } from './input.js';
import {
  createPathTool, createLayTool, createPlaceTool, createSignalTool, createTerraformTool, createBulldozeTool, createSelectTool,
} from './controllers.js';

/**
 * Tool ids and their options (ui build menus call tools.setTool(id, opts)).
 * @typedef {Object} ToolOptions
 * road      { roadType: ROAD_TYPES key, oneWay?: boolean, busLane?: boolean, tram?: 0|1|2, bridge?: BRIDGE_TYPES key|'auto' }
 * rail      { railType: RAIL_TYPES key, elec?: boolean, bridge?: BRIDGE_TYPES key|'auto' }
 * signal    { kind: 'block'|'oneway', remove?: boolean }
 * station   { kind: STATION_TYPES key, rot?: 0..3, cargo?: STATION_CARGO, platforms?, length?, terminus?, bays?, docks?, size? }
 * depot     { mode: MODE, rot?: 0..3 }
 * terraform { op: 'raise'|'lower'|'level'|'smooth', radius: 0..8, amount?: number }
 * bulldoze  { along?: boolean }   along: a drag removes only the road or track between its two ends (also: Shift + drag)
 * upgrade   { target: 'road'|'rail', roadType?: key, railType?: key, elec?: boolean, busLane?: boolean, tram?: 0|1|2 }
 * select    { }
 * (Option names match the command payloads of SPEC 6 one to one. No payload ever uses the key `type`:
 * that is the command name.)
 */
export const TOOL_IDS = Object.freeze(['select', 'road', 'rail', 'signal', 'station', 'depot', 'terraform', 'bulldoze', 'upgrade']);

/** Default key bindings (shown by the ui help window). `action` strings are contract for the help text only. */
export const KEYMAP = Object.freeze([
  { keys: 'W A S D / arrows', action: 'Pan camera' },
  { keys: 'Q / E', action: 'Rotate camera' },
  { keys: 'R / F', action: 'Tilt camera' },
  { keys: 'Mouse wheel / + -', action: 'Zoom' },
  { keys: 'Right drag', action: 'Pan' },
  { keys: 'Middle drag', action: 'Rotate and tilt' },
  { keys: 'Space / P', action: 'Pause / resume' },
  { keys: '1 2 3', action: 'Game speed 1x / 2x / 4x' },
  { keys: 'Esc', action: 'Cancel tool / close window' },
  { keys: 'B / Delete', action: 'Bulldoze' },
  { keys: 'T', action: 'Rotate the thing being placed, or bend a road or track the other way' },
  { keys: 'L', action: 'Line manager' },
  { keys: 'V', action: 'Vehicle list' },
  { keys: 'M', action: 'Map' },
  { keys: 'G', action: 'Finances' },
  { keys: 'N', action: 'News' },
  { keys: 'O', action: 'Data layers' },
  { keys: 'H / F1', action: 'Keyboard help' },
  { keys: 'Home', action: 'Back to the company: first station, else the largest town' },
  { keys: 'F5', action: 'Quick save' },
  { keys: 'Shift', action: 'Move the camera faster' },
  { keys: 'Alt + drag', action: 'Rotate and tilt (no middle button)' },
  { keys: 'Right click', action: 'Cancel the drag, then the tool' },
  { keys: '[ / ]  or  Shift + wheel', action: 'Terraform brush size' },
  { keys: 'Shift + drag (bulldozer)', action: 'Remove only the road or track between the two ends of the drag' },
]);

const PREVIEW_INTERVAL = 0.05; // seconds between dry runs: 20 per second at most
const PREVIEW_MAX_INTERVAL = 0.4;
const PREVIEW_SHARE = 0.2;     // a slow dry run (long drag on a weak machine) may use this share of real time
const clock = typeof performance !== 'undefined' && performance.now ? () => performance.now() : () => 0;

/**
 * @typedef {Object} Tools
 * @property {(sim:object) => void} attach
 * @property {() => void} detach
 * @property {(dt:number) => void} update          per frame: held-key camera motion, edge scroll, throttled re-preview
 * @property {(id:string, opts?:object) => void} setTool     activate a tool (emits app.bus 'tool:changed'); opts are
 *           merged over the tool's defaults, and without opts the tool returns as it was last used
 * @property {(key:string, value:*) => void} setOption       change one option of the active tool (re-previews)
 * @property {() => void} rotate                    rotate the placement (stations, depots)
 * @property {() => void} cancel                    drop the current drag, or return to 'select'
 * @property {{id:string, opts:object}} active
 */

/**
 * @param {object} app                         application context
 * @param {{canvas: HTMLCanvasElement, window?: Window, document?: Document}} opts   input surface
 * @returns {Tools}
 */
export function createTools(app, opts = {}) {
  const canvas = opts.canvas;
  const win = opts.window || globalThis.window;
  const doc = opts.document || globalThis.document;

  let sim = null;
  let tool = null;                 // active controller
  const memory = {};               // last options per tool id (kept while the page lives)
  const hitScratch = { x: 0, y: 0, z: 0, tx: 0, ty: 0, vx: 0, vy: 0, water: false };
  const info = { x: 0, y: 0, moved: false, touch: false, shift: false };

  let previewDirty = false, previewClock = 0, hadPreview = false, ghostOn = false;
  let previewEvery = PREVIEW_INTERVAL;   // grows while dry runs are expensive, so previews never eat the frame
  let rigVer = -1, worldVer = -1;
  let lastTapKey = -1;
  let baseCursor = '';
  let pressTool = null;                  // controller that received the current press
  let offFollow = null;
  const followId = { id: 0 };

  const ctx = {
    app,
    sim: null,
    opts: {},
    hover: { valid: false, x: 0, y: 0, z: 0, tx: 0, ty: 0, vx: 0, vy: 0, water: false },
    pointer: { x: 0, y: 0, has: false, dirty: false, touch: false },
    invalidate() { previewDirty = true; },
    dry(cmd) {
      cmd.dryRun = true;
      const r = sim.exec(cmd);
      delete cmd.dryRun;
      return r;
    },
    commit,
    setOption(key, value, quiet) { setOption(key, value, quiet); },
    confirm(text, o) {
      return app.ui && app.ui.confirm ? app.ui.confirm(text, o) : Promise.resolve(true);
    },
    setCursor(c) { if (canvas && canvas.style) canvas.style.cursor = c || baseCursor; },
  };

  const controllers = {
    select: createSelectTool(ctx),
    road: createLayTool(ctx, 'road'),
    rail: createLayTool(ctx, 'rail'),
    upgrade: createPathTool(ctx, 'upgrade'),
    signal: createSignalTool(ctx),
    station: createPlaceTool(ctx, 'station'),
    depot: createPlaceTool(ctx, 'depot'),
    terraform: createTerraformTool(ctx),
    bulldoze: createBulldozeTool(ctx),
  };

  function play(name) { if (app.audio) app.audio.play(name); }

  /**
   * Run a command for real, announce it and give feedback.
   * @param {object} cmd @param {string} sound played on success @param {boolean} [quiet] no feedback on failure
   */
  function commit(cmd, sound, quiet) {
    const result = sim.exec(cmd);
    app.bus.emit('tool:done', { id: tools.active.id, result, cmd });
    if (result.ok) {
      play(sound);
    } else if (!quiet) {
      play('error');
      if (result.error !== ERR.NOTHING && app.ui && app.ui.toast) app.ui.toast(result.message || ERR_TEXT[result.error] || 'Not possible here', 'bad');
    }
    previewDirty = true;
    return result;
  }

  function setGhost(preview, valid) {
    if (!preview && !ghostOn) return;
    ghostOn = !!preview;
    app.entities.setGhost(preview, valid);
  }

  function clearPreview() {
    setGhost(null, true);
    if (tool && tool.afterPreview) tool.afterPreview(null, null);
    if (hadPreview) { hadPreview = false; app.bus.emit('tool:preview', null); }
  }

  function runPreview() {
    if (!sim || !tool) return;
    let cmd = null, result = null;
    if (ctx.hover.valid) {
      const t0 = clock();
      if (tool.preview) {
        const p = tool.preview();
        if (p) { cmd = p.cmd; result = p.result; }
      } else {
        cmd = tool.command ? tool.command() : null;
        if (cmd) result = ctx.dry(cmd);
      }
      const spent = (clock() - t0) / 1000;
      previewEvery = Math.min(PREVIEW_MAX_INTERVAL, Math.max(PREVIEW_INTERVAL, spent / PREVIEW_SHARE));
    }
    if (!cmd) {
      const cursor = ctx.hover.valid && tool.cursorGhost ? tool.cursorGhost() : null;
      if (tool.afterPreview) tool.afterPreview(null, null);
      setGhost(cursor, true);
      if (hadPreview) { hadPreview = false; app.bus.emit('tool:preview', null); }
      return;
    }
    const cost = result.cost || 0;
    const affordable = sim.money.canAfford(cost);
    let ok = result.ok, error = result.error || null, message = result.message || '';
    if (ok && !affordable) { ok = false; error = ERR.NO_MONEY; message = ERR_TEXT[ERR.NO_MONEY]; }
    setGhost(result.preview || (tool.fallbackGhost ? tool.fallbackGhost(cmd) : null), ok);
    if (tool.afterPreview) tool.afterPreview(cmd, result);
    hadPreview = true;
    app.bus.emit('tool:preview', { ok, cost, error: ok ? null : error, message: ok ? '' : message, tool: tools.active.id, affordable, result });
  }

  function refreshHover() {
    const h = ctx.hover, p = ctx.pointer;
    p.dirty = false;
    const hit = p.has && app.core ? app.core.pick.ground(p.x, p.y, hitScratch) : null;
    if (!hit) {
      if (h.valid) { h.valid = false; previewDirty = true; }
      return;
    }
    const tileChanged = !h.valid || hit.tx !== h.tx || hit.ty !== h.ty;
    const vertexChanged = !h.valid || hit.vx !== h.vx || hit.vy !== h.vy;
    h.valid = true;
    h.x = hit.x; h.y = hit.y; h.z = hit.z;
    h.tx = hit.tx; h.ty = hit.ty; h.vx = hit.vx; h.vy = hit.vy;
    h.water = !!hit.water;
    if (tool.hoverChanged) tool.hoverChanged(tileChanged, vertexChanged);
    else if (tileChanged) previewDirty = true;
  }

  function fillInfo(x, y, moved, ev) {
    info.x = x; info.y = y; info.moved = moved;
    info.touch = ev.pointerType === 'touch';
    info.shift = !!ev.shiftKey;
    return info;
  }

  function point(x, y, touch) {
    const p = ctx.pointer;
    p.x = x; p.y = y; p.has = true; p.dirty = true; p.touch = !!touch;
  }

  // ------------------------------------------------------------------ keyboard shortcuts
  function speed(v) { sim.exec({ type: 'game.setSpeed', speed: v }); }
  function openWindow(kind) { if (app.ui && app.ui.openWindow) app.ui.openWindow(kind); }

  /** Fly to the first station of the company, or to the largest town while nothing is built yet. */
  function goHome() {
    const rig = app.core ? app.core.rig : null;
    if (!rig) return;
    const st = sim.state, stations = st.net.stations, towns = st.towns;
    let x = -1, z = -1;
    for (let i = 1; i < stations.length && x < 0; i++) if (stations[i]) { x = stations[i].x; z = stations[i].z; }
    if (x < 0) {
      let best = null;
      for (let i = 1; i < towns.length; i++) if (towns[i] && (!best || towns[i].pop > best.pop)) best = towns[i];
      if (!best) return;
      x = (best.tx + 0.5) * TILE; z = (best.ty + 0.5) * TILE;
    }
    if (rig.flyTo) rig.flyTo(x, z); else if (rig.setTarget) rig.setTarget(x, z, false);
  }

  function onKey(ev) {
    switch (ev.code) {
      case 'Escape':
        if (tools.active.id === 'select' && !tool.dragging) {
          if (app.ui && app.ui.closeWindow) app.ui.closeWindow();
          app.bus.emit('select', null);
        } else {
          tools.cancel();
        }
        return true;
      case 'Space': case 'KeyP': sim.exec({ type: 'game.pause' }); return true;
      case 'Digit1': case 'Numpad1': speed(1); return true;
      case 'Digit2': case 'Numpad2': speed(2); return true;
      case 'Digit3': case 'Numpad3': speed(4); return true;
      case 'KeyB': case 'Delete': tools.setTool(tools.active.id === 'bulldoze' ? 'select' : 'bulldoze'); return true;
      case 'KeyT': tools.rotate(); return true;
      case 'KeyL': openWindow('lines'); return true;
      case 'KeyV': openWindow('vehicles'); return true;
      case 'KeyM': openWindow('map'); return true;
      case 'KeyG': openWindow('finance'); return true;
      case 'KeyN': openWindow('news'); return true;
      case 'KeyO': openWindow('layers'); return true;
      case 'KeyH': case 'F1': openWindow('help'); return true;
      case 'Home': goHome(); return true;
      case 'F5':
        if (app.game && app.game.quickSave) app.game.quickSave();
        return true;
      case 'BracketLeft': if (tool.resize) tool.resize(-1); return true;
      case 'BracketRight': if (tool.resize) tool.resize(1); return true;
      default: return false;
    }
  }

  const input = canvas ? createInput({
    canvas, win, doc, app,
    cb: {
      active: () => sim !== null,
      point,
      leave() {
        ctx.pointer.has = false;
        if (!tool.dragging && ctx.hover.valid) { ctx.hover.valid = false; previewDirty = true; }
      },
      primaryDown(x, y, ev) {
        point(x, y, ev.pointerType === 'touch');
        refreshHover();
        pressTool = tool;
        if (ctx.hover.valid && tool.down) tool.down(fillInfo(x, y, false, ev));
      },
      primaryUp(x, y, moved, ev) {
        point(x, y, ev.pointerType === 'touch');
        refreshHover();
        // A press that began in another tool (switched by a shortcut mid-drag) ends without effect.
        const stale = pressTool !== tool;
        pressTool = null;
        if (stale) return;
        const i = fillInfo(x, y, moved, ev);
        if (i.touch && tool.confirmTap && !moved) {
          // No hover on touch screens: the first tap shows the ghost and the price, the second builds.
          const h = ctx.hover;
          const key = h.valid ? h.ty * sim.state.world.size + h.tx : -1;
          if (key !== lastTapKey) {
            lastTapKey = key;
            if (tool.cancel) tool.cancel();
            previewDirty = true;
            previewClock = PREVIEW_MAX_INTERVAL;
            return;
          }
          lastTapKey = -1;
        }
        if (tool.up) tool.up(i);
      },
      primaryAbort() { pressTool = null; if (tool.cancel) tool.cancel(); },
      primaryPans: () => tools.active.id === 'select',
      secondaryClick() { tools.cancel(); },
      wheel: (ev) => !!(tool.wheel && tool.wheel(ev)),
      key: onKey,
      repeatable: (ev) => ev.code === 'BracketLeft' || ev.code === 'BracketRight',
    },
  }) : null;

  // ------------------------------------------------------------------ follow camera
  /** The drawn position of the followed vehicle, else its sim position (in a depot or a tunnel). */
  function followPos(out) {
    const v = sim !== null && followId.id !== 0 ? sim.state.vehicles[followId.id] : null;
    if (!v) return false;
    if (app.entities.vehiclePos && app.entities.vehiclePos(followId.id, out)) return true;
    out.x = v.x; out.y = v.y; out.z = v.z; out.heading = v.heading;
    return true;
  }

  /**
   * 'camera:follow' {vehicle}: keep the camera on a vehicle until the player pans. An emitter that
   * already gave the rig a position source itself (the ui does) keeps its own; this covers the rest.
   */
  function onFollow(p) {
    const rig = app.core ? app.core.rig : null;
    if (!rig || !rig.follow) return;
    const id = p && p.vehicle > 0 && sim && sim.state.vehicles[p.vehicle] ? p.vehicle : 0;
    if (id === 0) {
      if (followId.id !== 0) { followId.id = 0; rig.follow(null); }
    } else if (rig.following === true && followId.id === 0) {
      return;
    } else {
      followId.id = id;
      rig.follow(followPos);
    }
  }

  // ------------------------------------------------------------------ options
  /**
   * A caller that holds tools.active.opts (the ui does) may have written the value already, so an
   * unchanged value still re-previews; only the tool's own quiet updates skip the work.
   */
  function setOption(key, value, quiet) {
    const o = tools.active.opts;
    if (quiet && o[key] === value) return;
    o[key] = value;
    if (key === 'mode') { const c = controllers[tools.active.id]; if (c && c.optionChanged) c.optionChanged(); }
    if (!quiet) previewDirty = true;
    app.bus.emit('tool:changed', tools.active);
  }

  /** @type {Tools} */
  const tools = {
    active: { id: 'select', opts: {} },

    attach(s) {
      if (sim) tools.detach();
      sim = s;
      ctx.sim = s;
      ctx.hover.valid = false;
      ctx.pointer.has = false;
      rigVer = -1; worldVer = -1;
      hadPreview = false; ghostOn = false;
      previewEvery = PREVIEW_INTERVAL;
      pressTool = null;
      followId.id = 0;
      if (input) input.attach();
      offFollow = app.bus.on('camera:follow', onFollow);
      tools.setTool('select');
    },

    detach() {
      if (!sim) return;
      if (tool && tool.leave) tool.leave();
      clearPreview();
      if (input) input.detach();
      if (offFollow) { offFollow(); offFollow = null; }
      if (followId.id !== 0) { followId.id = 0; if (app.core && app.core.rig && app.core.rig.follow) app.core.rig.follow(null); }
      ctx.setCursor('');
      tool = null;
      pressTool = null;
      sim = null;
      ctx.sim = null;
      tools.active = { id: 'select', opts: {} };
      ctx.opts = tools.active.opts;
    },

    update(dt) {
      if (!sim || !tool) return;
      if (input) input.update(dt);

      const rig = app.core ? app.core.rig : null;
      const p = ctx.pointer;
      if (p.has && (p.dirty || (rig && rig.ver !== rigVer))) refreshHover();
      if (rig) rigVer = rig.ver;

      if (tool.tick) tool.tick(dt);

      // Anything built or grown since the last dry run may change what is possible here.
      const v = sim.state.ver;
      const wv = v.terrain + v.road + v.rail + v.stations + v.depots + v.buildings + v.industries;
      if (wv !== worldVer) { worldVer = wv; previewDirty = true; }

      previewClock += dt;
      if (previewDirty && previewClock >= previewEvery) {
        previewClock = 0;
        previewDirty = false;
        runPreview();
      }
    },

    setTool(id, o) {
      if (!TOOL_IDS.includes(id)) id = 'select';
      const next = controllers[id];
      if (tool && tool.leave) tool.leave();
      if (sim) clearPreview();
      // Given options describe the tool completely (anything left out is the default, never a
      // leftover of the previous use: "remove signal" must not stick to "block signal"). Without
      // options (keyboard shortcut, tests) the tool comes back the way it was last used.
      const merged = Object.assign({}, next.defaults(sim), o || memory[id]);
      memory[id] = merged;
      tools.active = { id, opts: merged };
      ctx.opts = merged;
      lastTapKey = -1;
      baseCursor = id === 'select' ? '' : 'crosshair';
      ctx.setCursor('');
      if (!sim) return;
      tool = next;
      if (tool.enter) tool.enter();
      previewDirty = true;
      app.bus.emit('tool:changed', tools.active);
    },

    setOption(key, value) { setOption(key, value, false); },

    rotate() { if (tool && tool.rotate) tool.rotate(); },

    cancel() {
      if (!tool) return;
      lastTapKey = -1;
      if (tool.cancel && tool.cancel()) { previewDirty = true; return; }
      if (tools.active.id !== 'select') tools.setTool('select');
    },
  };
  ctx.opts = tools.active.opts;
  return tools;
}
