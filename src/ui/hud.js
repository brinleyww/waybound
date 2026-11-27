// ui/hud - top bar (money, date, speed, population, news ticker, window shortcuts), the build bar host,
// the docked minimap, the stop-picking banner and the floating income pop-ups.

import { heightAt, MODE, TRACTION } from '../sim/core/index.js';
import { h, setText, setClass, setShown, icon, iconButton, money, moneyShort, num, css, inkOn } from './dom.js';
import { formatDate } from '../sim/company/index.js';
import { createBuildBar } from './buildbar.js';
import { createMinimap } from './windows/map.js';
import { newsIcon } from './windows/system.js';

const HUD_S = 0.25;
const SLOW_S = 1;
const POP_COUNT = 6;
const CALL_GAP_MS = 5000;

export function createHud(ctx) {
  const app = ctx.app;
  let sim = null;
  let hudT = 0, slowT = 0;
  let unread = 0;
  let lastPop = 0;
  let lastCall = 0;
  let tickerUntil = 0;
  let tickerItem = null;
  const proj = { x: 0, y: 0, visible: false };

  // ---------------------------------------------------------------- top bar
  const companyDot = h('i', { class: 'wb-company-dot' });
  const companyName = h('span', { class: 'wb-ell' });
  const company = h('button', { class: 'wb-company', type: 'button', tip: 'Company and loan', onclick: () => ctx.open('finance', { tab: 'loan' }) }, companyDot, companyName);
  const moneyV = h('b');
  const moneyBtn = h('button', { class: 'wb-stat wb-stat-money', type: 'button', tip: 'Balance. Open the finances (G)', data: { anchor: 'hud.money' }, onclick: () => ctx.open('finance') }, icon('coin'), moneyV);
  const dateV = h('b');
  const dateBox = h('div', { class: 'wb-stat', tip: 'Date' }, dateV);
  const popV = h('b');
  const popBox = h('div', { class: 'wb-stat', tip: 'People living in all towns' }, icon('people'), popV);

  const speedBtns = [];
  const speedBtn = (ico, tip, speed) => {
    const b = h('button', { type: 'button', tip, 'aria-label': tip, onclick: () => {
      if (!sim) return;
      if (speed === 0) ctx.exec({ type: 'game.pause' }, { silent: true }); else ctx.exec({ type: 'game.setSpeed', speed }, { silent: true });
      ctx.audio.play('click');
      hudT = HUD_S;
    } }, icon(ico));
    b._speed = speed;
    speedBtns.push(b);
    return b;
  };
  const speed = h('div', { class: 'wb-speed', role: 'group', 'aria-label': 'Game speed', data: { anchor: 'hud.speed' } },
    speedBtn('pause', 'Pause (Space)', 0), speedBtn('play', 'Normal speed (1)', 1), speedBtn('ff', 'Double speed (2)', 2), speedBtn('fff', 'Four times speed (3)', 4));

  const tickerIco = h('span', { class: 'wb-ticker-ico' });
  const tickerText = h('span', { class: 'wb-ell' });
  const ticker = h('button', { class: 'wb-ticker', type: 'button', tip: 'Latest news. Click for the news list (N)', onclick: () => {
    const n = tickerItem;
    if (n && n.x >= 0 && n.z >= 0) ctx.jump(n.x, n.z);
    ctx.open('news');
  } }, tickerIco, tickerText);

  const fps = h('div', { class: 'wb-fps wb-hidden' });
  const badge = h('i', { class: 'wb-badge wb-hidden' });
  const shortcut = (kind, ico, label, tip, anchor) => h('button', { class: 'wb-hbtn', type: 'button', tip, data: anchor ? { anchor } : null, onclick: () => ctx.toggleWindow(kind) }, icon(ico), h('span', { text: label }));
  const newsBtn = shortcut('news', 'news', 'News', 'News (N)');
  newsBtn.appendChild(badge);
  const missionBtn = shortcut('mission', 'flag', 'Mission', 'Mission objectives');
  const shortcuts = h('div', { class: 'wb-shortcuts' },
    shortcut('lines', 'lines', 'Lines', 'Line manager (L)', 'window.lines'),
    shortcut('vehicles', 'vehicles', 'Vehicles', 'Vehicle list (V)'),
    shortcut('finance', 'finance', 'Finances', 'Finances (G)'),
    shortcut('map', 'map', 'Map', 'Map (M)'),
    shortcut('layers', 'layers', 'Layers', 'Data layers (O)'),
    newsBtn, missionBtn);

  const top = h('header', { class: 'wb-top' },
    iconButton('menu', 'Game menu', () => ctx.gameMenu(), 'wb-menu-btn'),
    company, moneyBtn, dateBox, speed, popBox, ticker, fps, shortcuts);

  // ---------------------------------------------------------------- build bar, dock, banner
  const build = createBuildBar(ctx);
  const banner = h('div', { class: 'wb-pickbanner wb-hidden' });
  const bannerText = h('span');
  banner.append(icon('locate'), bannerText, h('button', { class: 'wb-btn', type: 'button', text: 'Done', onclick: () => ctx.pickStops(0) }));

  let map = null;
  const dockBody = h('div', { class: 'wb-dock-body' });
  const dockToggle = iconButton('map', 'Show or hide the small map', () => {
    ctx.setSetting('minimapDock', !dockOn());
    paintDock();
  }, 'wb-dock-toggle');
  const muteBtn = iconButton('sound', 'Sound on or off', () => ctx.setSetting('muted', !app.settings.muted), 'wb-dock-btn');
  function paintMute() {
    const m = !!app.settings.muted;
    if (muteBtn._m === m) return;
    muteBtn._m = m;
    muteBtn.textContent = '';
    muteBtn.appendChild(icon(m ? 'mute' : 'sound'));
    setClass(muteBtn, 'off', m);
  }
  paintMute();
  const dock = h('div', { class: 'wb-dock' }, dockBody, h('div', { class: 'wb-dock-btns' }, muteBtn, dockToggle));
  const dockOn = () => (app.settings.minimapDock === undefined ? window.innerWidth >= 1100 : !!app.settings.minimapDock);
  function paintDock() {
    const on = dockOn() && !!sim;
    setClass(dock, 'open', on);
    if (on && !map) { map = createMinimap(ctx, { size: 172, labels: false }); map.show.stations = false; map.show.industries = false; dockBody.appendChild(map.el); }
  }

  // ---------------------------------------------------------------- income pop-ups
  const pops = h('div', { class: 'wb-pops' });
  const popPool = [];
  let popNext = 0;
  for (let i = 0; i < POP_COUNT; i++) { const p = h('div', { class: 'wb-pop' }); p.style.visibility = 'hidden'; pops.appendChild(p); popPool.push(p); }
  const POP_FRAMES = [{ opacity: 0, transform: 'translate3d(-50%, 6px, 0)' }, { opacity: 1, transform: 'translate3d(-50%, -8px, 0)', offset: 0.15 }, { opacity: 1, transform: 'translate3d(-50%, -26px, 0)', offset: 0.7 }, { opacity: 0, transform: 'translate3d(-50%, -40px, 0)' }];
  function incomePop(e) {
    if (!e || !(e.income > 0) || document.hidden) return;
    const now = performance.now();
    if (now - lastPop < 330) return;
    const core = app.core;
    if (!core || !core.project) return;
    const y = heightAt(sim.state.world, e.x, e.z) + 8;
    core.project(e.x, y, e.z, proj);
    if (!proj.visible) return;
    lastPop = now;
    const s = ctx.scale();
    const p = popPool[popNext];
    popNext = (popNext + 1) % POP_COUNT;
    p.textContent = '+' + moneyShort(e.income);
    p.style.left = Math.round(proj.x / s) + 'px';
    p.style.top = Math.round(proj.y / s) + 'px';
    p.style.visibility = 'visible';
    if (p.animate) {
      const a = p.animate(POP_FRAMES, { duration: 1400, easing: 'ease-out' });
      a.onfinish = () => { p.style.visibility = 'hidden'; };
    } else setTimeout(() => { p.style.visibility = 'hidden'; }, 1200);
    ctx.audio.play('cash', { volume: 0.5 });
  }

  /**
   * A vehicle left a stop: money pop-up, and its call when the camera is close (steam whistle, tram bell,
   * horn for other trains and for ships). At most one call every few seconds.
   */
  function departed(e) {
    incomePop(e);
    const rig = app.core && app.core.rig;
    if (!e || !rig || document.hidden) return;
    const now = performance.now();
    if (now - lastCall < CALL_GAP_MS || rig.dist > 900) return;
    const v = sim.state.vehicles[e.vehicle];
    if (!v || v.mode === MODE.ROAD || v.mode === MODE.AIR) return;
    const reach = 240 + rig.dist * 0.4;
    const dx = e.x - rig.x, dz = e.z - rig.z;
    const d2 = dx * dx + dz * dz;
    if (d2 > reach * reach) return;
    lastCall = now;
    const head = sim.api.vehicles.modelByKey(v.units[0]);
    const name = v.mode === MODE.TRAM ? 'bell' : v.mode === MODE.RAIL && head && head.traction === TRACTION.STEAM ? 'whistle' : 'horn';
    ctx.audio.play(name, { volume: 0.25 + 0.45 * (1 - Math.sqrt(d2) / reach) });
  }

  const el = h('div', { class: 'wb-hud wb-hidden' }, top, pops, banner, dock, build.el);

  function showNews(n) {
    tickerItem = n;
    setText(tickerText, n.text);
    tickerIco.textContent = '';
    tickerIco.appendChild(icon(newsIcon(n.kind)));
    ticker.classList.remove('flash');
    tickerUntil = performance.now() + 1200;
    setClass(ticker, 'fresh', true);
  }

  function refreshFast(state) {
    const c = state.company, cal = state.calendar;
    const m = Math.round(c.money);
    setText(moneyV, state.options.sandbox && m > 1e12 ? 'Unlimited' : money(m));
    setClass(moneyBtn, 'neg', m < 0);
    setText(dateV, formatDate(cal));
    for (const b of speedBtns) setClass(b, 'on', b._speed === 0 ? cal.paused : !cal.paused && cal.speed === b._speed);
    setClass(top, 'paused', cal.paused);
    paintMute();
    if (tickerUntil && performance.now() > tickerUntil) { tickerUntil = 0; setClass(ticker, 'fresh', false); }
    const pick = ctx.picking;
    setShown(banner, !!pick);
    if (pick) { const l = state.lines[pick.line]; setText(bannerText, 'Click stations to add them to ' + (l ? l.name : 'the line') + '. Press Esc when done.'); }
    if (app.settings.showFps) {
      const st = app.core && app.core.stats;
      setText(fps, st ? Math.round(st.fps || 0) + ' fps, sim ' + sim.perf.tickMs.toFixed(2) + ' ms' : '');
    }
  }

  function refreshSlow(state) {
    let pop = 0;
    for (let i = 1; i < state.towns.length; i++) { const t = state.towns[i]; if (t) pop += t.pop; }
    setText(popV, num(pop));
    const c = state.company;
    setText(companyName, c.name);
    if (companyDot._c !== c.color) { companyDot._c = c.color; companyDot.style.background = css(c.color); companyDot.style.color = inkOn(c.color); }
    let n = 0;
    const news = state.news;
    for (let i = 0; i < news.length; i++) if (!news[i].read) n++;
    if (n !== unread) { unread = n; setText(badge, n > 99 ? '99+' : String(n)); setShown(badge, n > 0); }
    if (!tickerItem && news.length) showNews(news[news.length - 1]);
    setShown(missionBtn, !!state.campaign);
    setShown(fps, !!app.settings.showFps);
    hum(state);
    ctx.applyFocus();
  }

  /** Vehicle hum from the moving vehicles near the camera target (once a second). */
  function hum(state) {
    const rig = app.core && app.core.rig;
    const rd = sim.api.vehicles.render;
    if (!rig || !rd || !rd.count || state.calendar.paused) { ctx.audio.setHum(0, 0); return; }
    const cur = rd.cur, flags = rd.flags, veh = rd.veh;
    const reach = 260 + Math.min(500, rig.dist * 0.5);
    const reach2 = reach * reach;
    let best = reach2, bestVeh = 0, near = 0, prev = 0;
    for (let i = 0; i < rd.count; i++) {
      const id = veh[i];
      if (id === prev) continue;
      prev = id;
      if ((flags[i] & 3) !== 3) continue;
      const dx = cur[i * 6] - rig.x, dz = cur[i * 6 + 2] - rig.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < reach2) { near++; if (d2 < best) { best = d2; bestVeh = id; } }
    }
    if (!bestVeh) { ctx.audio.setHum(0, 0); return; }
    const closeness = 1 - Math.sqrt(best) / reach;
    const zoom = Math.max(0, Math.min(1, 1.25 - rig.dist / 900));
    const v = state.vehicles[bestVeh];
    ctx.audio.setHum(Math.min(1, (0.35 + 0.65 * closeness) * zoom * (0.6 + Math.min(0.4, near * 0.08))), v ? v.mode : 0);
  }

  return {
    el,
    build,
    attach(s) {
      sim = s;
      el.classList.remove('wb-hidden');
      unread = -1; tickerItem = null; hudT = HUD_S; slowT = SLOW_S;
      setText(tickerText, 'Welcome. Build a line between two towns to start earning.');
      tickerIco.textContent = '';
      tickerIco.appendChild(icon('news'));
      build.reset();
      paintDock();
    },
    detach() {
      sim = null;
      el.classList.add('wb-hidden');
      setShown(banner, false);
      for (const p of popPool) p.style.visibility = 'hidden';
      if (map) { map.el.remove(); map = null; }
      paintDock();
    },
    onNews(n) { showNews(n); slowT = SLOW_S; },
    departed,
    paintDock,
    update(dt) {
      if (!sim) return;
      hudT += dt; slowT += dt;
      if (hudT >= HUD_S) {
        hudT = 0;
        const state = sim.state;
        refreshFast(state);
        if (slowT >= SLOW_S) { slowT = 0; refreshSlow(state); }
        if (map && dockOn()) map.update();
      }
    },
    refreshNow() { hudT = HUD_S; },
  };
}
