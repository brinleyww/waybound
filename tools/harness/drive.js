// Drives tools/harness/tools.html through real DOM events (tools/smoke.mjs --script) on the flattest
// free block of the map: a road drag, a click-click rail, a signal, station and depot placement, an
// upgrade, terraforming, bulldozing (area and along the track), camera input and the keyboard shortcuts. Returns what happened so a run can be compared with the expectation by eye
// or by a caller. Commands may be refused while a sim module is still a stub; the input routing and
// the preview loop are exercised either way.

const h = window.__harness, { sim, tools, canvas, rig, log } = h;
const st = sim.state, N = st.world.size, TILE = 16;
// "Frames" of a 60 Hz display: at least n animation frames and n / 60 seconds (headless Chrome and
// fast monitors run requestAnimationFrame quicker than that, the preview loop runs on real time).
const frames = async (n) => {
  const end = performance.now() + n * 17;
  for (let i = 0; i < n || performance.now() < end; i++) await new Promise((r) => requestAnimationFrame(r));
};
const at = (tx, ty) => { const p = h.toScreen((tx + 0.5) * TILE, (ty + 0.5) * TILE); return { clientX: p[0], clientY: p[1] }; };
const pointer = (type, tx, ty, o = {}) => canvas.dispatchEvent(new PointerEvent(type, Object.assign({ pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true }, at(tx, ty), o)));
const key = (code, type = 'keydown') => window.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true, cancelable: true }));
const count = (table) => table.filter(Boolean).length;
const out = { steps: [], errors: [] };
const step = (name, data) => out.steps.push(Object.assign({ name }, data));

async function drag(ax, ay, bx, by) {
  pointer('pointermove', ax, ay); await frames(2);
  pointer('pointerdown', ax, ay);
  for (let i = 1; i <= 6; i++) { pointer('pointermove', ax + (bx - ax) * i / 6, ay + (by - ay) * i / 6); await frames(1); }
  await frames(5);
  const preview = h.preview;
  pointer('pointerup', bx, by);
  await frames(3);
  return preview;
}
async function click(tx, ty, o) {
  pointer('pointermove', tx, ty, o); await frames(5);
  const preview = h.preview;
  pointer('pointerdown', tx, ty, o); pointer('pointerup', tx, ty, o);
  await frames(3);
  return preview;
}
const brief = (p) => (p ? { ok: p.ok, cost: p.cost, error: p.error } : null);

/** NW tile of the flattest free w x h block of land (nothing built, no water), or the map centre. */
function clearBlock(w, hgt) {
  const wd = st.world, hv = wd.heightV;
  let best = null, bestRange = Infinity;
  for (let ty = 3; ty + hgt < N - 3; ty += 2) {
    for (let tx = 3; tx + w < N - 3; tx += 2) {
      let lo = Infinity, hi = -Infinity, free = true;
      for (let y = ty; y < ty + hgt && free; y++) {
        for (let x = tx; x < tx + w; x++) {
          const ti = y * N + x;
          if (wd.occ[ti] !== 0 || wd.water[ti] !== 0) { free = false; break; }
          const v = hv[y * (N + 1) + x];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      if (free && hi - lo < bestRange) { bestRange = hi - lo; best = [tx, ty]; }
    }
  }
  return best || [Math.floor(N / 2) - (w >> 1), Math.floor(N / 2) - (hgt >> 1)];
}
const [ox, oy] = clearBlock(26, 24);
const centre = () => { rig.setTarget((ox + 13) * TILE, (oy + 12) * TILE); rig.dist = 30 * TILE; rig.ver++; };
centre();
await frames(2);
out.block = [ox, oy];
const railNodeAt = (tx, ty) => st.net.nodes[st.net.tileRail[ty * N + tx]] || null;
const roadNodeAt = (tx, ty) => st.net.nodes[st.net.tileNode[ty * N + tx]] || null;
const edgeTypeAt = (tx, ty) => { const nd = roadNodeAt(tx, ty); return nd && nd.edges.length ? st.net.edges[nd.edges[0]].type : -1; };

try {
  const edges0 = count(st.net.edges);
  tools.setTool('road', { roadType: 'country' });
  step('road drag', { preview: brief(await drag(ox + 2, oy + 2, ox + 18, oy + 6)), edges: count(st.net.edges) - edges0, ghost: !!h.overlay.ghost });

  tools.setTool('rail', { railType: 'rail' });
  await click(ox + 2, oy + 12);
  const railPreview = await click(ox + 20, oy + 12);
  pointer('pointerdown', ox, oy, { button: 2, buttons: 2 }); pointer('pointerup', ox, oy, { button: 2 });
  step('rail click-click', { preview: brief(railPreview), edges: count(st.net.edges) - edges0, tool: tools.active.id });

  tools.setTool('signal', { kind: 'block' });
  const sigPreview = await click(ox + 10, oy + 12);
  const sigNode = railNodeAt(ox + 10, oy + 12);
  const signals = sigNode ? sigNode.edges.map((id) => st.net.edges[id]).filter((e) => e && (e.sigAB || e.sigBA)).length : 0;
  step('signal', { preview: brief(sigPreview), signals });

  tools.setTool('station', { kind: 'bus_stop' });
  step('bus stop', { preview: brief(await click(ox + 6, oy + 2)), stations: count(st.net.stations), catchment: !!h.overlay.catchment });
  tools.setTool('station', { kind: 'train_station', platforms: 2, length: 5 });
  pointer('pointermove', ox + 22, oy + 18); await frames(5);
  key('KeyT'); await frames(5);
  step('train station rotated', { rot: tools.active.opts.rot, preview: brief(await click(ox + 22, oy + 18)), stations: count(st.net.stations) });

  tools.setTool('depot', { mode: 0 });
  step('road depot', { preview: brief(await click(ox + 4, oy + 1)), rot: tools.active.opts.rot, depots: count(st.net.depots) });

  tools.setTool('upgrade', { target: 'road', roadType: 'street_s' });
  const typeBefore = edgeTypeAt(ox + 13, oy + 2);
  step('road upgrade', { preview: brief(await drag(ox + 12, oy + 2, ox + 14, oy + 2)), typeBefore, typeAfter: edgeTypeAt(ox + 13, oy + 2) });

  tools.setTool('terraform', { op: 'raise', radius: 2, amount: 2 });
  const vi = (oy + 21) * (N + 1) + (ox + 9), v0 = st.world.heightV[vi];
  pointer('pointermove', ox + 8.4, oy + 20.4); await frames(4);
  const terra = h.preview;
  pointer('pointerdown', ox + 8.4, oy + 20.4); await frames(40); pointer('pointerup', ox + 8.4, oy + 20.4);
  key('BracketRight');
  step('terraform hold', { preview: brief(terra), raised: st.world.heightV[vi] - v0, radius: tools.active.opts.radius });

  tools.setTool('bulldoze');
  const eb = count(st.net.edges);
  step('bulldoze drag', { preview: brief(await drag(ox + 9, oy + 1, ox + 10, oy + 3)), edges: count(st.net.edges) - eb });
  const er = count(st.net.edges), shift = { shiftKey: true };
  pointer('pointermove', ox + 14, oy + 12, shift); await frames(2);
  pointer('pointerdown', ox + 14, oy + 12, shift);
  pointer('pointermove', ox + 18, oy + 12, shift); await frames(6);
  const alongPreview = h.preview;
  pointer('pointerup', ox + 18, oy + 12, shift); await frames(3);
  step('bulldoze along the track (Shift)', { preview: brief(alongPreview), edges: count(st.net.edges) - er });

  // Camera: wheel zoom, right-drag pan, WASD, Escape back to select, speed keys.
  key('Escape');
  const cam = { x: rig.x, z: rig.z, dist: rig.dist };
  const wheel = new WheelEvent('wheel', Object.assign({ deltaY: -240, bubbles: true, cancelable: true }, at(ox + 13, oy + 12)));
  canvas.dispatchEvent(wheel);
  const zoomed = rig.dist < cam.dist;
  pointer('pointerdown', ox + 13, oy + 12, { button: 2, buttons: 2 }); pointer('pointermove', ox + 14, oy + 12, { button: 2, buttons: 2 }); pointer('pointermove', ox + 15, oy + 13, { button: 2, buttons: 2 }); pointer('pointerup', ox + 15, oy + 13, { button: 2 });
  key('KeyD'); await frames(6); key('KeyD', 'keyup');
  const panned = rig.x !== cam.x;
  centre();
  key('Digit3'); const speed = st.calendar.speed;
  key('Space'); const paused = st.calendar.paused; key('Space');
  key('KeyL');
  step('camera and keys', { zoomed, wheelPrevented: wheel.defaultPrevented, panned, tool: tools.active.id, speed, paused, windows: log.windows.slice() });
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
}
await frames(2);
tools.setTool('road', { roadType: 'country' });
pointer('pointermove', ox + 2, oy + 9); pointer('pointerdown', ox + 2, oy + 9); pointer('pointermove', ox + 24, oy + 15);
await frames(8); // leave a ghost on screen for the screenshot
out.toasts = log.toasts.slice(-6);
out.sounds = log.sounds.slice();
out.frames = h.frames;
return out;
