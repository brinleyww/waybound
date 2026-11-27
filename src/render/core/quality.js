// Quality tiers, hardware detection and the frame-time governor. Pure logic: no three.js, no DOM access
// except through the `env` object handed in, so it runs in Node for tests.

/** See the QualitySettings typedef in index.js. Keys are contract; values are tuned for the budgets of SPEC 13. */
export const QUALITY_PRESETS = Object.freeze({
  low:    Object.freeze({ tier: 'low',    pixelRatio: 1,    minPixelRatio: 0.6,  drawDistance: 2200, shadows: false, shadowMapSize: 0,    shadowDistance: 0,   antialias: false, treeDensity: 0.35, treeDistance: 800,  detailDistance: 350,  buildingDistance: 1400, vehicleDistance: 800,  labelDistance: 500,  particles: false, water: 0, chunkBuildsPerFrame: 1 }),
  medium: Object.freeze({ tier: 'medium', pixelRatio: 1.25, minPixelRatio: 0.75, drawDistance: 3600, shadows: false, shadowMapSize: 0,    shadowDistance: 0,   antialias: true,  treeDensity: 0.7,  treeDistance: 1300, detailDistance: 700,  buildingDistance: 2600, vehicleDistance: 1600, labelDistance: 900,  particles: false, water: 1, chunkBuildsPerFrame: 2 }),
  high:   Object.freeze({ tier: 'high',   pixelRatio: 2,    minPixelRatio: 1,    drawDistance: 6000, shadows: true,  shadowMapSize: 2048, shadowDistance: 600, antialias: true,  treeDensity: 1,    treeDistance: 2000, detailDistance: 1200, buildingDistance: 4500, vehicleDistance: 3000, labelDistance: 1400, particles: true,  water: 2, chunkBuildsPerFrame: 3 }),
});

/** Frame-time governor thresholds (milliseconds, EMA of frame time). */
export const GOVERNOR = Object.freeze({ slowMs: 22, fastMs: 12, slowSeconds: 1.5, fastSeconds: 6, pixelRatioStep: 0.125, distanceStep: 0.85, minDrawDistance: 1200 });

const TIERS = ['low', 'medium', 'high'];

/**
 * Sort a WEBGL_debug_renderer_info string into a coarse class.
 * @param {string} gpu unmasked renderer string ('' when unavailable)
 * @returns {'software'|'old'|'integrated'|'mobile'|'discrete'|'unknown'}
 */
export function classifyGpu(gpu) {
  const s = String(gpu || '').toLowerCase();
  if (!s) return 'unknown';
  if (/swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic|warp/.test(s)) return 'software';
  if (/apple m\d|apple gpu/.test(s)) return /apple m\d/.test(s) ? 'discrete' : 'mobile';
  if (/nvidia|geforce|quadro|rtx|gtx/.test(s)) return /geforce (gt )?[2-7]\d\dm?\b|geforce \d{3,4}m\b|nvs/.test(s) ? 'integrated' : 'discrete';
  if (/radeon rx|radeon pro|radeon r9|radeon r7|firepro|\barc\b/.test(s)) return 'discrete';
  if (/mali|adreno|powervr|videocore|tegra/.test(s)) return 'mobile';
  if (/intel/.test(s)) {
    if (/iris|uhd|xe/.test(s)) return 'integrated';
    const m = /hd graphics\s*(?:family)?\s*p?(\d+)?/.exec(s);
    if (m && m[1]) { const n = Number(m[1]); return n >= 500 && n < 1000 ? 'integrated' : 'old'; }
    return 'old';
  }
  if (/radeon|amd/.test(s)) return /hd \d{4}|r[2-5] |mobility/.test(s) ? 'old' : 'integrated';
  return 'unknown';
}

/**
 * Pick a starting tier. `env` = { gpu, cores, memory (GB, 0 when unknown), pixels (device pixels of the screen,
 * 0 when unknown) }. Software renderers and unidentified GPUs with fewer than 4 cores start at low (SPEC 13).
 * @returns {'low'|'medium'|'high'}
 */
export function detectTier(env) {
  const cls = classifyGpu(env.gpu);
  const cores = env.cores || 2;
  const mem = env.memory || 0;
  const pixels = env.pixels || 0;
  const weakCpu = cores < 4 || (mem > 0 && mem < 4);
  if (cls === 'software' || cls === 'old') return 'low';
  if (cls === 'unknown') return cores < 4 ? 'low' : 'medium';
  if (cls === 'mobile') return weakCpu || cores < 6 ? 'low' : 'medium';
  // An integrated chip driving a 4K-class panel has no fill rate to spare.
  if (cls === 'integrated') return weakCpu || pixels > 6e6 ? 'low' : 'medium';
  if (weakCpu) return 'medium';
  // Beyond 4K even a discrete card starts at medium; the governor may step up.
  return cores >= 6 && (mem === 0 || mem >= 8) && pixels <= 9e6 ? 'high' : 'medium';
}

/**
 * @param {object} o
 * @param {(name:string, payload:object) => void} o.emit   app.bus emitter
 * @param {() => object} o.env                              lazily read hardware facts (see detectTier)
 * @param {() => number} o.dpr                              current devicePixelRatio
 * @returns {object} Quality (see index.js typedef) plus `govern(dt, cpuMs, active)` and `effectivePixelRatio()`
 */
export function createQuality(o) {
  const settings = Object.assign({}, QUALITY_PRESETS.medium);
  let detected = null;

  // Governor state. upWait grows when a step up had to be taken back, so a machine that sits on the edge
  // does not oscillate between two levels every few seconds.
  let ema = 16.7, cpuEma = 4, slowT = 0, fastT = 0, cooldown = 0, upWait = GOVERNOR.fastSeconds, sinceUp = 1e9;
  let vsyncMs = 16.7, winSum = 0, winN = 0;

  function applyPreset(tier) { Object.assign(settings, QUALITY_PRESETS[tier]); }
  function changed() {
    quality.ver++;
    cooldown = 1;
    slowT = 0; fastT = 0;
    o.emit('quality:changed', { mode: quality.mode, tier: settings.tier });
  }
  function effectivePixelRatio() {
    const d = o.dpr() || 1;
    return settings.pixelRatio < d ? settings.pixelRatio : d;
  }

  function stepDown() {
    const eff = effectivePixelRatio();
    if (eff > settings.minPixelRatio + 1e-3) {
      settings.pixelRatio = Math.max(settings.minPixelRatio, eff - GOVERNOR.pixelRatioStep);
    } else if (settings.drawDistance > GOVERNOR.minDrawDistance + 1) {
      settings.drawDistance = Math.max(GOVERNOR.minDrawDistance, Math.round(settings.drawDistance * GOVERNOR.distanceStep));
    } else if (settings.shadows) {
      settings.shadows = false;
    } else if (quality.mode === 'auto' && settings.tier !== 'low') {
      // The lower tier starts from what was already given up, so a step down never makes a frame heavier;
      // stepUp() restores pixel ratio and draw distance once frames are fast again.
      const pr = settings.pixelRatio, dd = settings.drawDistance;
      applyPreset(TIERS[TIERS.indexOf(settings.tier) - 1]);
      if (pr < settings.pixelRatio) settings.pixelRatio = pr;
      if (dd < settings.drawDistance) settings.drawDistance = dd;
    } else return false;
    return true;
  }

  function stepUp() {
    const preset = QUALITY_PRESETS[settings.tier];
    const cap = Math.min(preset.pixelRatio, o.dpr() || 1);
    if (preset.shadows && !settings.shadows) {
      settings.shadows = true;
    } else if (settings.drawDistance < preset.drawDistance - 1) {
      settings.drawDistance = Math.min(preset.drawDistance, Math.round(settings.drawDistance / GOVERNOR.distanceStep));
    } else if (settings.pixelRatio < cap - 1e-3) {
      settings.pixelRatio = Math.min(cap, settings.pixelRatio + GOVERNOR.pixelRatioStep);
    } else if (quality.mode === 'auto' && TIERS.indexOf(settings.tier) < TIERS.indexOf(quality.detect())) {
      applyPreset(TIERS[TIERS.indexOf(settings.tier) + 1]);
    } else return false;
    return true;
  }

  const quality = {
    mode: 'auto',
    settings,
    ver: 1,
    /** Milliseconds: smoothed frame time the governor is acting on (also shown in stats). */
    frameMs: 16.7,
    /** Milliseconds between frames a frame-rate cap asks for (0 = no cap); such intervals are not "slow". */
    capMs: 0,
    set(mode) {
      if (mode !== 'low' && mode !== 'medium' && mode !== 'high') mode = 'auto';
      quality.mode = mode;
      applyPreset(mode === 'auto' ? quality.detect() : mode);
      upWait = GOVERNOR.fastSeconds; sinceUp = 1e9;
      changed();
    },
    detect() {
      if (!detected) detected = detectTier(o.env());
      return detected;
    },
    effectivePixelRatio,
    /**
     * Feed one frame. `dt` = seconds since the previous frame, `cpuMs` = main-thread time spent in update + render,
     * `active` = false while loading or in the menu (the timers then rest).
     * A display never reports frames faster than its refresh interval, so "fast" means: frame time at the
     * refresh interval (or under GOVERNOR.fastMs) and CPU work under GOVERNOR.fastMs.
     */
    govern(dt, cpuMs, active) {
      let ms = dt * 1000;
      if (!(ms > 0)) return;
      // A single long frame (tab switch, GC) barely moves the average; a device that really runs this slowly
      // must still be seen as slow, so long frames are clamped rather than ignored.
      if (ms > 250) ms = 250;
      ema += (ms - ema) * 0.1;
      cpuEma += (cpuMs - cpuEma) * 0.1;
      quality.frameMs = ema;
      winSum += ms; winN++;
      if (winN === 30) {
        const avg = winSum / 30;
        if (avg < vsyncMs && avg > 3.5) vsyncMs = avg;
        winSum = 0; winN = 0;
      }
      if (!active) { slowT = 0; fastT = 0; return; }
      if (cooldown > 0) { cooldown -= dt; return; }
      sinceUp += dt;
      const cap = quality.capMs > 0 ? quality.capMs : 0;
      const fastLimit = Math.max(GOVERNOR.fastMs, vsyncMs + 1.5, cap + 1.5);
      // Under a cap the interval says nothing about the GPU; the main-thread time still does.
      const slow = cap > 0 ? ema > Math.max(GOVERNOR.slowMs, cap * 1.25) || cpuEma > GOVERNOR.slowMs : ema > GOVERNOR.slowMs;
      if (slow) { slowT += dt; fastT = 0; }
      else if (ema < fastLimit && cpuEma < GOVERNOR.fastMs) { fastT += dt; slowT = 0; }
      else { slowT = 0; fastT = 0; }

      if (slowT >= GOVERNOR.slowSeconds) {
        if (sinceUp < 15) upWait = Math.min(120, upWait * 2);
        if (stepDown()) changed(); else slowT = 0;
      } else if (fastT >= upWait) {
        if (stepUp()) { sinceUp = 0; changed(); } else fastT = 0;
      }
    },
  };
  return quality;
}
