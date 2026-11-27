// Raw input on the canvas and the window, turned into camera motion and a few semantic callbacks
// for the tool manager. Owns every DOM listener of the tools module.
//
// Routing (SPEC 10.5):
//   left button / one finger   -> the active tool (cb.primaryDown / primaryUp); pans instead when
//                                 cb.primaryPans() says so (the select tool)
//   right drag, two-finger drag -> pan          right click without a drag -> cb.secondaryClick()
//   right button during a left drag -> the drag is dropped (cb.primaryAbort())
//   middle drag, Alt + left drag -> rotate / tilt     two-finger twist -> rotate
//   wheel, pinch                -> zoom toward the cursor
//   W A S D / arrows pan, Q E rotate, R F tilt, + - zoom, Shift = faster; edge scroll when enabled
// Nothing here allocates per event or per frame.

const DRAG_PX = 6;            // movement that turns a press into a drag
const ORBIT_PER_PX = 0.006;   // radians per pixel of middle-drag
const TWIST_DEADZONE = 0.1;   // radians of two-finger twist ignored before rotation starts
const EDGE_PX = 14;           // edge-scroll band over the canvas
const EDGE_PX_UI = 2;         // edge-scroll band when the pointer is over a UI element

const MODE_NONE = 0, MODE_TOOL = 1, MODE_PAN = 2, MODE_ORBIT = 3, MODE_TOUCH2 = 4, MODE_DRAIN = 5, MODE_DROPPED = 6;

/**
 * @param {Object} env
 * @param {HTMLCanvasElement} env.canvas
 * @param {Window} env.win
 * @param {Document} env.doc
 * @param {object} env.app
 * @param {Object} env.cb   callbacks into the tool manager:
 *   point(x, y, touch)            pointer position over the canvas (client px)
 *   leave()                       mouse left the canvas
 *   primaryDown(x, y, ev)         left press / first finger
 *   primaryUp(x, y, moved, ev)    its release
 *   primaryAbort()                the press turned into a camera gesture, or was cancelled
 *   primaryPans() -> boolean      a left drag should pan the camera instead of driving the tool
 *   secondaryClick()              right click without a drag
 *   wheel(ev) -> boolean          true when the tool consumed the wheel
 *   key(ev) -> boolean            a non-camera key; true when handled
 */
export function createInput(env) {
  const { canvas, win, doc, app, cb } = env;

  // Held camera keys as 0/1 flags (so opposite keys cancel out).
  const held = { f: 0, b: 0, l: 0, r: 0, rl: 0, rr: 0, tu: 0, td: 0, zi: 0, zo: 0, fast: 0 };
  const mouse = { x: 0, y: 0, inWin: false, overCanvas: false };
  const view = { w: 0, h: 0 };
  // Up to two tracked touches.
  const t0 = { id: -1, x: 0, y: 0 }, t1 = { id: -1, x: 0, y: 0 };
  const gesture = { cx: 0, cy: 0, dist: 0, ang: 0, twist: 0 };

  let mode = MODE_NONE;
  let activeId = -1, button = 0, moved = false;
  let downX = 0, downY = 0, lastX = 0, lastY = 0;
  let attached = false;
  let audioUnlocked = false;

  const rig = () => (app.core ? app.core.rig : null);

  function unlockAudio() {
    if (audioUnlocked || !app.audio) return;
    audioUnlocked = true;
    try { app.audio.unlock(); } catch (e) { /* audio is optional */ }
  }

  function capture(id) { try { canvas.setPointerCapture(id); } catch (e) { /* synthetic pointer */ } }
  function release(id) { try { canvas.releasePointerCapture(id); } catch (e) { /* not captured */ } }

  function blurUi() {
    const el = doc.activeElement;
    if (el && el !== doc.body && el !== canvas && typeof el.blur === 'function') el.blur();
  }

  // ---------------------------------------------------------------- touch gesture
  function touchCount() { return (t0.id >= 0 ? 1 : 0) + (t1.id >= 0 ? 1 : 0); }
  function touchFor(id) { return t0.id === id ? t0 : t1.id === id ? t1 : null; }

  function readGesture(first) {
    const cx = (t0.x + t1.x) * 0.5, cy = (t0.y + t1.y) * 0.5;
    const dx = t1.x - t0.x, dy = t1.y - t0.y;
    const dist = Math.sqrt(dx * dx + dy * dy), ang = Math.atan2(dy, dx);
    const r = rig();
    if (!first && r) {
      r.panScreen(cx - gesture.cx, cy - gesture.cy);
      if (gesture.dist > 12 && dist > 12) r.zoom(gesture.dist / dist, cx, cy);
      let da = ang - gesture.ang;
      if (da > Math.PI) da -= Math.PI * 2; else if (da < -Math.PI) da += Math.PI * 2;
      if (Math.abs(gesture.twist) < TWIST_DEADZONE) gesture.twist += da;
      else r.rotate(da);
    } else {
      gesture.twist = 0;
    }
    gesture.cx = cx; gesture.cy = cy; gesture.dist = dist; gesture.ang = ang;
  }

  // ---------------------------------------------------------------- pointer
  function beginPress(ev, m) {
    activeId = ev.pointerId;
    button = ev.button;
    moved = false;
    downX = lastX = ev.clientX;
    downY = lastY = ev.clientY;
    mode = m;
    capture(ev.pointerId);
  }

  function onPointerDown(ev) {
    if (!cb.active()) return;
    unlockAudio();
    blurUi();
    if (ev.pointerType === 'touch') {
      const slot = t0.id < 0 ? t0 : t1.id < 0 ? t1 : null;
      if (!slot) return;
      slot.id = ev.pointerId; slot.x = ev.clientX; slot.y = ev.clientY;
      capture(ev.pointerId);
      if (touchCount() === 1 && mode === MODE_NONE) {
        beginPress(ev, MODE_TOOL);
        cb.primaryDown(ev.clientX, ev.clientY, ev);
      } else if (touchCount() === 2) {
        if (mode === MODE_TOOL) cb.primaryAbort();
        mode = MODE_TOUCH2;
        activeId = -1;
        readGesture(true);
      }
      ev.preventDefault();
      return;
    }
    if (mode !== MODE_NONE) return;
    if (ev.button === 0 && !ev.altKey) {
      beginPress(ev, MODE_TOOL);
      cb.primaryDown(ev.clientX, ev.clientY, ev);
    } else if (ev.button === 2) {
      beginPress(ev, MODE_PAN);
    } else if (ev.button === 1 || ev.button === 0) {
      beginPress(ev, MODE_ORBIT);
    }
    ev.preventDefault();
  }

  function drag(ev) {
    const dx = ev.clientX - lastX, dy = ev.clientY - lastY;
    lastX = ev.clientX; lastY = ev.clientY;
    if (!moved) {
      const mx = ev.clientX - downX, my = ev.clientY - downY;
      if (mx * mx + my * my <= DRAG_PX * DRAG_PX) return;
      moved = true;
      if (mode === MODE_TOOL && cb.primaryPans()) { mode = MODE_PAN; cb.primaryAbort(); return; }
      if (mode !== MODE_TOOL) return; // swallow the jump over the threshold
    }
    const r = rig();
    if (mode === MODE_TOOL) cb.point(ev.clientX, ev.clientY, ev.pointerType === 'touch');
    else if (mode === MODE_PAN) { if (r) r.panScreen(dx, dy); }
    else if (mode === MODE_ORBIT) { if (r) { r.rotate(-dx * ORBIT_PER_PX); r.tilt(dy * ORBIT_PER_PX); } }
  }

  function onPointerMove(ev) {
    if (!cb.active()) return;
    if (ev.pointerType === 'touch') {
      const t = touchFor(ev.pointerId);
      if (!t) return;
      t.x = ev.clientX; t.y = ev.clientY;
      if (mode === MODE_TOUCH2) readGesture(false);
      else if ((mode === MODE_TOOL || mode === MODE_PAN) && ev.pointerId === activeId) drag(ev);
      return;
    }
    if (mode === MODE_NONE) { cb.point(ev.clientX, ev.clientY, false); return; }
    if (ev.pointerId !== activeId) return;
    // Pressing the right button during a left drag drops the drag (a second button of the same
    // mouse arrives as a move, not as a press); the rest of the press is then ignored.
    if (mode === MODE_TOOL && (ev.buttons & 2) !== 0) { mode = MODE_DROPPED; cb.primaryAbort(); return; }
    drag(ev);
  }

  function endPress(ev, cancelled) {
    const m = mode;
    mode = MODE_NONE;
    activeId = -1;
    release(ev.pointerId);
    if (m === MODE_TOOL) {
      if (cancelled) cb.primaryAbort();
      else cb.primaryUp(ev.clientX, ev.clientY, moved, ev);
    } else if (m === MODE_PAN && !moved && button === 2 && !cancelled) {
      cb.secondaryClick();
    }
  }

  function onPointerUp(ev) { finishPointer(ev, false); }
  function onPointerCancel(ev) { finishPointer(ev, true); }

  function finishPointer(ev, cancelled) {
    if (ev.pointerType === 'touch') {
      const t = touchFor(ev.pointerId);
      if (!t) return;
      t.id = -1;
      release(ev.pointerId);
      if (mode === MODE_TOUCH2) mode = touchCount() > 0 ? MODE_DRAIN : MODE_NONE;
      else if (mode === MODE_DRAIN) { if (touchCount() === 0) mode = MODE_NONE; }
      else if (ev.pointerId === activeId) endPress(ev, cancelled);
      return;
    }
    if (ev.pointerId === activeId) endPress(ev, cancelled);
  }

  function onPointerLeave(ev) {
    if (ev.pointerType !== 'touch' && mode === MODE_NONE) cb.leave();
  }

  function onWheel(ev) {
    if (!cb.active()) return;
    ev.preventDefault();
    if (cb.wheel(ev)) return;
    let d = ev.deltaY;
    if (ev.deltaMode === 1) d *= 32; else if (ev.deltaMode === 2) d *= 400;
    if (ev.ctrlKey) d *= 4; // trackpad pinch arrives as ctrl + small wheel deltas
    if (d > 300) d = 300; else if (d < -300) d = -300;
    const r = rig();
    if (r && d !== 0) r.zoom(Math.exp(d * 0.0016), ev.clientX, ev.clientY);
  }

  function onContextMenu(ev) { ev.preventDefault(); }
  function onMouseDown(ev) { if (ev.button === 1) ev.preventDefault(); } // no browser autoscroll

  // ---------------------------------------------------------------- keyboard
  function setHeld(code, v) {
    switch (code) {
      case 'KeyW': case 'ArrowUp': held.f = v; return true;
      case 'KeyS': case 'ArrowDown': held.b = v; return true;
      case 'KeyA': case 'ArrowLeft': held.l = v; return true;
      case 'KeyD': case 'ArrowRight': held.r = v; return true;
      case 'KeyQ': held.rl = v; return true;
      case 'KeyE': held.rr = v; return true;
      case 'KeyR': held.tu = v; return true;
      case 'KeyF': held.td = v; return true;
      case 'Equal': case 'NumpadAdd': held.zi = v; return true;
      case 'Minus': case 'NumpadSubtract': held.zo = v; return true;
      default: return false;
    }
  }

  function clearHeld() {
    held.f = held.b = held.l = held.r = held.rl = held.rr = held.tu = held.td = held.zi = held.zo = held.fast = 0;
  }

  function typing() { return !!(app.ui && app.ui.isTyping && app.ui.isTyping()); }

  function onKeyDown(ev) {
    if (!cb.active() || ev.defaultPrevented) return;
    if (ev.code === 'ShiftLeft' || ev.code === 'ShiftRight') { held.fast = 1; return; }
    if (typing()) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return; // leave browser shortcuts alone
    unlockAudio();
    if (setHeld(ev.code, 1)) { ev.preventDefault(); return; }
    if (ev.repeat) { if (cb.repeatable(ev) && cb.key(ev)) ev.preventDefault(); return; }
    if (cb.key(ev)) ev.preventDefault();
  }

  function onKeyUp(ev) {
    if (ev.code === 'ShiftLeft' || ev.code === 'ShiftRight') { held.fast = 0; return; }
    setHeld(ev.code, 0);
  }

  function onBlur() {
    clearHeld();
    mouse.inWin = false;
  }

  function onMouseMove(ev) {
    mouse.x = ev.clientX; mouse.y = ev.clientY;
    mouse.inWin = true;
    mouse.overCanvas = ev.target === canvas;
  }
  function onMouseOut(ev) { if (!ev.relatedTarget) mouse.inWin = false; }
  function onResize() { view.w = win.innerWidth; view.h = win.innerHeight; }

  // ---------------------------------------------------------------- public
  return {
    attach() {
      if (attached) return;
      attached = true;
      onResize();
      const active = { passive: false };
      canvas.addEventListener('pointerdown', onPointerDown, active);
      canvas.addEventListener('pointermove', onPointerMove, active);
      canvas.addEventListener('pointerup', onPointerUp, active);
      canvas.addEventListener('pointercancel', onPointerCancel, active);
      canvas.addEventListener('pointerleave', onPointerLeave);
      canvas.addEventListener('wheel', onWheel, active);
      canvas.addEventListener('contextmenu', onContextMenu);
      canvas.addEventListener('mousedown', onMouseDown);
      win.addEventListener('keydown', onKeyDown);
      win.addEventListener('keyup', onKeyUp);
      win.addEventListener('blur', onBlur);
      win.addEventListener('resize', onResize);
      win.addEventListener('mousemove', onMouseMove, { passive: true });
      doc.addEventListener('mouseout', onMouseOut);
    },

    detach() {
      if (!attached) return;
      attached = false;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerCancel);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('mousedown', onMouseDown);
      win.removeEventListener('keydown', onKeyDown);
      win.removeEventListener('keyup', onKeyUp);
      win.removeEventListener('blur', onBlur);
      win.removeEventListener('resize', onResize);
      win.removeEventListener('mousemove', onMouseMove);
      doc.removeEventListener('mouseout', onMouseOut);
      clearHeld();
      mode = MODE_NONE; activeId = -1; t0.id = -1; t1.id = -1;
      mouse.inWin = false;
    },

    /** Held-key camera motion and edge scroll. */
    update(dt) {
      const r = rig();
      if (!r) return;
      let px = held.r - held.l, pz = held.f - held.b;
      if (px === 0 && pz === 0 && mode === MODE_NONE && mouse.inWin && app.settings.edgeScroll && !typing()) {
        const band = mouse.overCanvas ? EDGE_PX : EDGE_PX_UI;
        if (mouse.x <= band) px = -1; else if (mouse.x >= view.w - 1 - band) px = 1;
        if (mouse.y <= band) pz = 1; else if (mouse.y >= view.h - 1 - band) pz = -1;
      }
      const fast = held.fast ? 2.2 : 1;
      if (px !== 0 || pz !== 0) {
        let step = Math.max(60, r.dist) * 1.1 * fast * dt;
        if (px !== 0 && pz !== 0) step *= 0.7071;
        r.panLocal(px * step, pz * step);
      }
      const rot = held.rl - held.rr, tilt = held.tu - held.td, zoom = held.zi - held.zo;
      if (rot !== 0) r.rotate(rot * 1.7 * fast * dt);
      if (tilt !== 0) r.tilt(tilt * 0.9 * dt);
      if (zoom !== 0) r.zoom(Math.exp(-zoom * 1.5 * fast * dt));
    },

    /** True while a press or camera gesture is in progress. */
    get busy() { return mode !== MODE_NONE; },
  };
}
