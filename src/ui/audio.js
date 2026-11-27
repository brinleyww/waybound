// ui/audio - procedural WebAudio: short synthesised one-shots and a continuous vehicle hum.
// Contract: SPEC.md section 10.4. No audio files. The AudioContext is created on the first user gesture
// and suspended again whenever nothing has sounded for a few seconds, so an idle game costs no audio CPU.

/** Sound names accepted by audio.play(). */
export const SOUNDS = Object.freeze([
  'click', 'hover', 'open', 'close', 'error', 'notify', 'success',
  'build', 'bulldoze', 'terraform', 'cash', 'buy',
  'horn', 'whistle', 'bell',
]);

/**
 * @typedef {Object} Audio
 * @property {() => void} unlock                    create/resume the AudioContext (call from a pointer/key handler)
 * @property {(name:string, opts?:{volume?:number, pitch?:number}) => void} play   one-shot; silently ignores unknown names; rate-limited per name (>= 60 ms apart)
 * @property {(v:number) => void} setVolume         master 0..1 (also persisted by main via app.settings.volume)
 * @property {(m:boolean) => void} setMuted
 * @property {(level:number, mode:number) => void} setHum
 *   continuous vehicle hum: level 0..1 from the proximity and number of vehicles near the camera target,
 *   mode = MODE of the nearest vehicle (changes the timbre). 0 fades it out.
 * @property {(dt:number) => void} update           smooth parameter ramps; cheap, no allocation
 */

const MIN_GAP_MS = 60;
const IDLE_SUSPEND_S = 4;

// Hum timbre per MODE (road, tram, rail, water, air): oscillator type/frequency/level and noise band.
const HUM = [
  { osc: 'sawtooth', freq: 58, oscGain: 0.10, filt: 'lowpass', cut: 260, q: 0.7, noise: 0.16 },
  { osc: 'triangle', freq: 176, oscGain: 0.07, filt: 'bandpass', cut: 900, q: 1.2, noise: 0.07 },
  { osc: 'square', freq: 43, oscGain: 0.05, filt: 'lowpass', cut: 420, q: 0.9, noise: 0.24 },
  { osc: 'sine', freq: 38, oscGain: 0.16, filt: 'lowpass', cut: 180, q: 0.5, noise: 0.14 },
  { osc: 'sawtooth', freq: 96, oscGain: 0.04, filt: 'bandpass', cut: 620, q: 0.8, noise: 0.26 },
];

/** @param {object} app @returns {Audio} */
export function createAudio(app) {
  const settings = (app && app.settings) || {};
  let ctx = null;
  let master = null;
  let noiseBuf = null;
  let volume = Number.isFinite(settings.volume) ? settings.volume : 0.6;
  let muted = !!settings.muted;
  let idle = 0;
  const last = Object.create(null);

  // hum state
  let hum = null;
  let humLevel = 0, humTarget = 0, humMode = 0, humModeLive = -1;

  function ensure() {
    if (ctx) return true;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    try {
      ctx = new AC({ latencyHint: 'interactive' });
    } catch (e) { ctx = null; return false; }
    master = ctx.createGain();
    master.gain.value = muted ? 0 : volume;
    master.connect(ctx.destination);
    const len = ctx.sampleRate;
    noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    let s = 0x2545f491;
    for (let i = 0; i < len; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; d[i] = ((s >>> 0) / 2147483648) - 1; }
    return true;
  }

  function wake() {
    idle = 0;
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  /** Oscillator voice with an attack/decay envelope and an optional pitch glide. */
  function tone(type, f0, f1, t0, dur, gain, attack = 0.004) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t0);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(gain, t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(master);
    o.start(t0); o.stop(t0 + dur + 0.02);
  }

  /** Filtered noise burst with a decay envelope and a cutoff sweep. */
  function noise(filterType, c0, c1, t0, dur, gain, q = 0.8) {
    const src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = noiseBuf;
    f.type = filterType; f.Q.value = q;
    f.frequency.setValueAtTime(c0, t0);
    if (c1 !== c0) f.frequency.exponentialRampToValueAtTime(Math.max(30, c1), t0 + dur);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(gain, t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f); f.connect(g); g.connect(master);
    src.start(t0, (t0 * 0.37) % 0.5); src.stop(t0 + dur + 0.02);
  }

  const VOICES = {
    click(t, p, v) { tone('triangle', 1250 * p, 760 * p, t, 0.045, 0.16 * v); },
    hover(t, p, v) { tone('sine', 1900 * p, 1700 * p, t, 0.02, 0.04 * v); },
    open(t, p, v) { tone('triangle', 520 * p, 560 * p, t, 0.07, 0.11 * v); tone('triangle', 780 * p, 830 * p, t + 0.05, 0.09, 0.1 * v); },
    close(t, p, v) { tone('triangle', 760 * p, 720 * p, t, 0.06, 0.1 * v); tone('triangle', 500 * p, 470 * p, t + 0.045, 0.09, 0.09 * v); },
    error(t, p, v) { tone('sawtooth', 150 * p, 130 * p, t, 0.11, 0.12 * v); tone('sawtooth', 118 * p, 100 * p, t + 0.13, 0.16, 0.12 * v); },
    notify(t, p, v) { tone('sine', 880 * p, 880 * p, t, 0.35, 0.12 * v); tone('sine', 1320 * p, 1320 * p, t + 0.09, 0.4, 0.08 * v); },
    success(t, p, v) {
      tone('triangle', 523 * p, 523 * p, t, 0.16, 0.11 * v);
      tone('triangle', 659 * p, 659 * p, t + 0.09, 0.16, 0.11 * v);
      tone('triangle', 784 * p, 784 * p, t + 0.18, 0.3, 0.12 * v);
    },
    build(t, p, v) {
      tone('sine', 150 * p, 52 * p, t, 0.16, 0.3 * v);
      noise('lowpass', 2400, 500, t, 0.09, 0.18 * v);
      tone('square', 900 * p, 700 * p, t + 0.1, 0.03, 0.05 * v);
    },
    bulldoze(t, p, v) { noise('lowpass', 3200 * p, 180, t, 0.38, 0.3 * v); tone('sine', 90 * p, 40 * p, t, 0.3, 0.2 * v); },
    terraform(t, p, v) { noise('lowpass', 520 * p, 140, t, 0.42, 0.34 * v, 1.4); tone('sine', 70 * p, 46 * p, t, 0.34, 0.16 * v); },
    cash(t, p, v) { tone('sine', 1318 * p, 1318 * p, t, 0.12, 0.1 * v); tone('sine', 1976 * p, 1976 * p, t + 0.07, 0.26, 0.1 * v); },
    buy(t, p, v) {
      noise('highpass', 3000, 5000, t, 0.04, 0.12 * v);
      tone('sine', 1568 * p, 1568 * p, t + 0.05, 0.4, 0.1 * v);
      tone('sine', 2093 * p, 2093 * p, t + 0.05, 0.3, 0.06 * v);
    },
    horn(t, p, v) { tone('sawtooth', 233 * p, 230 * p, t, 0.42, 0.09 * v, 0.03); tone('sawtooth', 294 * p, 290 * p, t, 0.42, 0.08 * v, 0.03); },
    whistle(t, p, v) {
      tone('sine', 930 * p, 960 * p, t, 0.6, 0.09 * v, 0.06);
      tone('sine', 1240 * p, 1275 * p, t, 0.6, 0.06 * v, 0.06);
      noise('bandpass', 1100, 1300, t, 0.6, 0.08 * v, 3);
    },
    bell(t, p, v) {
      tone('sine', 880 * p, 880 * p, t, 0.9, 0.12 * v);
      tone('sine', 2429 * p, 2429 * p, t, 0.5, 0.05 * v);
      tone('sine', 4754 * p, 4754 * p, t, 0.22, 0.025 * v);
    },
  };

  function buildHum() {
    const osc = ctx.createOscillator(), oscGain = ctx.createGain();
    const src = ctx.createBufferSource(), filter = ctx.createBiquadFilter(), noiseGain = ctx.createGain();
    const out = ctx.createGain();
    src.buffer = noiseBuf; src.loop = true;
    out.gain.value = 0;
    osc.connect(oscGain); oscGain.connect(out);
    src.connect(filter); filter.connect(noiseGain); noiseGain.connect(out);
    out.connect(master);
    osc.start(); src.start();
    hum = { osc, oscGain, filter, noiseGain, out };
  }

  function applyHumMode(mode) {
    const m = HUM[mode] || HUM[0];
    const t = ctx.currentTime;
    hum.osc.type = m.osc;
    hum.osc.frequency.setTargetAtTime(m.freq, t, 0.3);
    hum.oscGain.gain.setTargetAtTime(m.oscGain, t, 0.3);
    hum.filter.type = m.filt;
    hum.filter.Q.value = m.q;
    hum.filter.frequency.setTargetAtTime(m.cut, t, 0.3);
    hum.noiseGain.gain.setTargetAtTime(m.noise, t, 0.3);
    humModeLive = mode;
  }

  return {
    unlock() {
      if (!ensure()) return;
      wake();
    },
    play(name, opts) {
      if (muted || volume <= 0) return;
      const voice = VOICES[name];
      if (!voice || !ctx) return;
      const now = performance.now();
      if (now - (last[name] || 0) < MIN_GAP_MS) return;
      last[name] = now;
      wake();
      if (ctx.state !== 'running' && ctx.state !== 'suspended') return;
      const p = opts && opts.pitch > 0 ? opts.pitch : 1;
      const v = opts && opts.volume >= 0 ? Math.min(1.5, opts.volume) : 1;
      try { voice(ctx.currentTime + 0.005, p, v); } catch (e) { /* a failed blip must never break the game */ }
    },
    setVolume(v) {
      volume = Math.max(0, Math.min(1, Number(v) || 0));
      if (master) master.gain.setTargetAtTime(muted ? 0 : volume, ctx.currentTime, 0.03);
    },
    setMuted(m) {
      muted = !!m;
      if (master) master.gain.setTargetAtTime(muted ? 0 : volume, ctx.currentTime, 0.03);
    },
    setHum(level, mode) {
      humTarget = Math.max(0, Math.min(1, Number(level) || 0));
      if (humTarget > 0) humMode = mode | 0;
    },
    update(dt) {
      if (!ctx) return;
      const audible = !muted && volume > 0;
      const target = audible ? humTarget : 0;
      if (target > 0.005 || humLevel > 0.005) {
        if (ctx.state === 'suspended') { if (target > 0.005) wake(); else humLevel = 0; }
        if (ctx.state === 'running') {
          if (!hum) buildHum();
          if (humModeLive !== humMode) applyHumMode(humMode);
          const next = humLevel + (target - humLevel) * Math.min(1, dt * 2.5);
          if (Math.abs(next - humLevel) > 0.002 || (target === 0 && humLevel !== 0)) {
            humLevel = next < 0.004 && target === 0 ? 0 : next;
            hum.out.gain.value = humLevel * 0.22;
          }
          idle = 0;
        }
        return;
      }
      if (ctx.state === 'running') {
        idle += dt;
        if (idle > IDLE_SUSPEND_S) { idle = 0; ctx.suspend().catch(() => {}); }
      }
    },
  };
}
