// Frame-time probe for tools/smoke.mjs --script (runs in the page as the body of an async function).
// Fills the running game with traffic through tools/playbook.mjs, lets the scene settle, then samples
// requestAnimationFrame intervals while the camera pans, and reports them next to __game.stats().
//
// Tuned through the page's query string:
//   probeVehicles=<n>   vehicles to put on the road first (default 0 = measure the game as it is)
//   probeSeconds=<n>    seconds to sample (default 6)
//   probeSpeed=<1|2|4>  game speed while sampling (default 1)
//   probeStill=1        keep the camera still (default: slow pan and rotation, the common worst case)
//
// Result: { populate, frames, avgMs, p50Ms, p95Ms, p99Ms, maxMs, fps, over33, over50, stats }
// (`over33` / `over50` = frames slower than 30 / 20 fps).

const game = window.__game;
const q = new URLSearchParams(location.search);
const num = (key, d) => (/^[0-9.]+$/.test(q.get(key) || '') ? Number(q.get(key)) : d);
const vehicles = num('probeVehicles', 0), seconds = num('probeSeconds', 6), speed = num('probeSpeed', 1);
const still = q.get('probeStill') === '1';
const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));

let populated = null;
if (vehicles > 0) {
  const { populate } = await import(new URL('tools/playbook.mjs', document.baseURI).href);
  game.exec({ type: 'cheat.money', amount: 5e8 });
  populated = populate(game.sim, { vehicles, perLine: 15 });
  game.fastForward(20); // out of the depots and spread along their lines
}
game.exec({ type: 'game.setSpeed', speed });

// Let chunk builds and the quality governor settle before measuring.
const settleEnd = performance.now() + 2500;
while (performance.now() < settleEnd) await raf();

const rig = game.app.core.rig;
const times = [];
let last = await raf();
const end = last + seconds * 1000;
while (last < end) {
  if (!still && rig) { rig.panLocal(1.5, 0.6); rig.rotate(0.002); }
  const t = await raf();
  times.push(t - last);
  last = t;
}

times.sort((a, b) => a - b);
const at = (p) => times[Math.min(times.length - 1, Math.floor(times.length * p))] || 0;
const sum = times.reduce((a, b) => a + b, 0);
const round = (v) => Math.round(v * 100) / 100;
return {
  populate: populated,
  frames: times.length,
  avgMs: round(sum / Math.max(1, times.length)),
  p50Ms: round(at(0.5)), p95Ms: round(at(0.95)), p99Ms: round(at(0.99)), maxMs: round(times[times.length - 1] || 0),
  fps: round(1000 * times.length / Math.max(1, sum)),
  over33: times.filter((t) => t > 33.4).length,
  over50: times.filter((t) => t > 50).length,
  stats: game.stats(),
};
