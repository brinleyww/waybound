// ui/menu - the main menu (new game options, campaign, load, settings, achievements, help) and the
// loading screen. Panels are built the first time they are shown, so the menu is interactive at once.

import {
  MAP_SIZES, CLIMATE_KEYS, DIFFICULTY, DIFFICULTY_KEYS, CARGO, MIN_YEAR, MAX_START_YEAR, TILE, MODE_NAMES, MODE_COUNT,
  DAY_TICKS_OPTIONS, cargoAvailable,
} from '../sim/core/index.js';
import { MISSIONS, missionUnlocked } from '../sim/company/index.js';
import { VEHICLE_MODELS } from '../sim/vehicles/index.js';
import { h, clear, setText, setClass, setShown, setTone, icon, button, segmented, slider, toggle, select, cargoChip, money, moneyShort, num, MODE_ICONS } from './dom.js';
import { swatches, LINE_COLORS, progress } from './widgets.js';
import { buildSettings, buildSaveLoad, buildAchievements, buildHelp } from './windows/system.js';

const SECTIONS = [
  ['home', 'Start', 'flag'],
  ['new', 'New game', 'plus'],
  ['campaign', 'Campaign', 'trophy'],
  ['load', 'Load game', 'save'],
  ['settings', 'Settings', 'settings'],
  ['achievements', 'Achievements', 'star'],
  ['help', 'How to play', 'help'],
];
const TITLES = {
  new: ['New game', 'Shape the land, pick the year you start in and how hard the bank will be on you.'],
  campaign: ['Campaign', MISSIONS.length + ' missions from the first coach roads to high-speed rail. Each one unlocks the next.'],
  load: ['Load game', 'Pick up a saved company, or bring one in from a file.'],
  settings: ['Settings', 'These apply to every game on this device.'],
  achievements: ['Achievements', 'Earned across all your games.'],
  help: ['How to play', 'The first line in five steps, and every key.'],
};
const SIZE_LABEL = { small: 'Small', medium: 'Medium', large: 'Large' };
const CLIMATE_INFO = [
  ['Temperate', 'Woods, meadows and farmland under a mild sky.'],
  ['Arid', 'Dry plains, mesas and dunes; water is scarce.'],
  ['Tropical', 'Jungle, islands and warm coasts.'],
];
const DAY_LABEL = { 10: 'Short days (1 s)', 20: 'Normal days (2 s)', 40: 'Long days (4 s)', 80: 'Very long days (8 s)' };
const MODE_YEAR = [1850, 1860, 1850, 1850, 1920];
const COMPANY_NAMES = ['Waybound Transport', 'Harrow & Vale Carriers', 'Northmark Lines', 'Copperfield Transit', 'Larkspur Haulage', 'Meridian Wayworks'];

function eraText(y) {
  if (y < 1870) return 'Horse coaches, carts, river boats and the first steam locomotives.';
  if (y < 1900) return 'Steam rules the rails and the rivers; horse trams roll through the streets.';
  if (y < 1925) return 'Electric trams, the first motor buses and lorries, wires over the main lines.';
  if (y < 1950) return 'Diesel power, paved highways and the first airfields.';
  if (y < 1975) return 'Motorways, proper airports and fast electric trains.';
  return 'High-speed rail, large ships and wide jets from the first day.';
}

function level(v, words) { return words[Math.min(words.length - 1, Math.floor(v * words.length))]; }
function randomSeed() { return (Math.floor(Math.random() * 0xffffffff) >>> 0) % 1000000; }

const ART = '<svg class="wb-menu-art" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true">'
  + '<g fill="none" stroke="#f1e9d2" stroke-opacity=".06" stroke-width="2">'
  + '<path d="M-20 660C180 580 320 720 520 660S860 540 1040 620s360 40 600-40"/>'
  + '<path d="M-20 600C200 510 330 650 540 590S880 470 1060 550s350 30 580-60"/>'
  + '<path d="M-20 540C220 440 340 580 560 520S900 400 1080 480s340 20 560-80"/>'
  + '<path d="M-20 480C240 370 350 510 580 450S920 330 1100 410s330 10 540-100"/>'
  + '<path d="M620 250c60-70 190-80 260-20s60 150-10 200-200 40-250-30-40-110 0-150Z"/>'
  + '<path d="M670 280c40-45 120-50 165-12s38 96-6 128-128 26-160-19-26-70 1-97Z"/>'
  + '<path d="M1220 700c50-60 170-60 220 0s20 140-60 160-170-10-190-70 0-60 30-90Z"/>'
  + '</g>'
  + '<g fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="9">'
  + '<path stroke="#4f9fe0" stroke-opacity=".55" d="M520 110h240l150 150v190l130 130h280l110 110h220"/>'
  + '<path stroke="#e2604f" stroke-opacity=".55" d="M1680 400h-200l-130 130h-130l-110 110v150l-90 90v80"/>'
  + '<path stroke="#d9a441" stroke-opacity=".8" d="M640 960V770l150-150h270l150-150V310l130-130h320"/>'
  + '</g>'
  + '<g fill="#10201f" stroke="#f1e9d2" stroke-opacity=".8" stroke-width="5">'
  + '<circle cx="640" cy="770" r="11"/><circle cx="790" cy="620" r="11"/><circle cx="1060" cy="620" r="15"/><circle cx="1210" cy="470" r="11"/>'
  + '<circle cx="1210" cy="310" r="11"/><circle cx="1340" cy="180" r="11"/><circle cx="910" cy="260" r="11"/>'
  + '<circle cx="1320" cy="580" r="11"/><circle cx="1350" cy="530" r="11"/><circle cx="1110" cy="640" r="11"/><circle cx="1020" cy="880" r="11"/>'
  + '</g></svg>';

const LOGO = '<svg viewBox="0 0 48 48" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="11" fill="#16302d" stroke="#d9a441" stroke-width="2"/>'
  + '<path d="M8 34c9 0 9-20 16-20s7 20 16 20" fill="none" stroke="#d9a441" stroke-width="4" stroke-linecap="round"/><circle cx="24" cy="14" r="4" fill="#f1e9d2"/></svg>';

export function createMenu(ctx) {
  const app = ctx.app;
  const el = h('div', { class: 'wb-menu wb-hidden' });
  const nav = h('nav', { class: 'wb-menu-nav', 'aria-label': 'Main menu' });
  const host = h('div', { class: 'wb-menu-main' });
  const brand = h('div', { class: 'wb-brand' });
  const panels = {};
  const navBtns = [];
  let visible = false;
  let built = false;
  let current = '';
  let clock = 0;

  function build() {
    built = true;
    const art = h('div', { class: 'wb-menu-artbox' });
    art.innerHTML = ART;
    const logo = h('span', { class: 'wb-brand-logo' });
    logo.innerHTML = LOGO;
    brand.append(logo, h('div', null, h('h1', { text: 'Waybound' }), h('p', { text: 'Road, rail, water and air. 1850 to 2050.' })));
    for (const [id, label, ico] of SECTIONS) {
      const b = h('button', { type: 'button', class: 'wb-nav-btn', onclick: () => pick(id) }, icon(ico), h('span', { text: label }));
      b._id = id;
      navBtns.push(b);
      nav.appendChild(b);
    }
    el.append(art,
      h('aside', { class: 'wb-menu-side' }, brand, nav, h('p', { class: 'wb-menu-foot wb-dim', text: 'Version ' + (app.version || '1') + '. Games are saved in this browser.' })),
      host);
  }

  function panel(id, body, refresh, onShow) {
    const t = TITLES[id];
    const pel = h('section', { class: 'wb-menu-panel wb-menu-panel-' + id },
      t ? h('header', { class: 'wb-menu-head' }, h('h2', { text: t[0] }), h('p', { class: 'wb-dim', text: t[1] })) : null, body);
    return { el: pel, refresh, onShow };
  }

  // ---------------------------------------------------------------- home
  function buildHome() {
    const cont = h('div', { class: 'wb-continue' });
    const tile = (id, ico, title, text) => h('button', { class: 'wb-home-tile', type: 'button', onclick: () => pick(id) },
      h('span', { class: 'wb-home-ico' }, icon(ico)), h('b', { text: title }), h('span', { class: 'wb-dim', text }));
    const body = h('div', { class: 'wb-home' },
      h('p', { class: 'wb-home-lead', text: 'Found a transport company in the age of horse coaches and carry it through two centuries: join towns, feed industries, lay track across valleys and under hills, and keep the books in the black.' }),
      cont,
      h('div', { class: 'wb-home-tiles' },
        tile('new', 'plus', 'Free game', 'Your map, your year, your rules.'),
        tile('campaign', 'trophy', 'Campaign', MISSIONS.length + ' missions with medals.'),
        tile('help', 'help', 'How to play', 'The first line in five steps.')));
    function onShow() {
      clear(cont);
      let list = [];
      try { list = (app.storage && app.storage.list()) || []; } catch (e) { list = []; }
      let best = null;
      for (const e of list) if (!best || String(e.meta.savedAt || '') > String(best.meta.savedAt || '')) best = e;
      if (!best) return;
      const m = best.meta;
      cont.append(h('div', null, h('span', { class: 'wb-dim', text: 'Continue' }), h('b', { text: m.name || m.company || 'Saved game' }),
        h('span', { class: 'wb-dim', text: (m.company ? m.company + ', ' : '') + (m.year || '') + (m.money !== undefined ? ', ' + moneyShort(m.money) : '') })),
      button('Continue', () => { if (app.game && app.game.loadSlot) app.game.loadSlot(best.slot); }, { kind: 'primary', icon: 'play' }));
    }
    return panel('home', body, null, onShow);
  }

  // ---------------------------------------------------------------- new game
  function buildNew() {
    let saved = {};
    try { saved = JSON.parse(app.settings.lastNewGame || '{}') || {}; } catch (e) { saved = {}; }
    const o = Object.assign({
      size: 256, climate: 0, hilliness: 0.5, water: 0.5, townCount: 12, industryDensity: 0.5, startYear: MIN_YEAR,
      difficulty: 'medium', sandbox: false, tutorial: true, company: COMPANY_NAMES[0], color: LINE_COLORS[0],
    }, saved);
    o.seed = String(randomSeed());
    let townsTouched = saved.townCount !== undefined;
    const defTowns = (size) => (size <= 192 ? 8 : size <= 256 ? 12 : 18);

    const field = (label, control, note) => h('div', { class: 'wb-field' }, h('label', { text: label }), control, note || null);
    const note = (text) => h('span', { class: 'wb-dim wb-field-note', text: text || '' });

    const name = h('input', { class: 'wb-input', type: 'text', value: o.company, maxLength: 40, spellcheck: false, oninput: () => { o.company = name.value; } });
    const nameDice = button('', () => { o.company = COMPANY_NAMES[(COMPANY_NAMES.indexOf(o.company) + 1) % COMPANY_NAMES.length]; name.value = o.company; }, { icon: 'dice', tip: 'Suggest a name' });
    const color = swatches(o.color, (c) => { o.color = c; });

    const sizeNote = note();
    const size = segmented(Object.keys(MAP_SIZES).map((k) => [MAP_SIZES[k], SIZE_LABEL[k] || k]), o.size, (v) => {
      o.size = v;
      if (!townsTouched) { o.townCount = defTowns(v); towns.set(o.townCount); }
      paint();
    });
    const seed = h('input', { class: 'wb-input', type: 'text', value: o.seed, maxLength: 24, spellcheck: false, oninput: () => { o.seed = seed.value.trim(); } });
    const seedDice = button('', () => { o.seed = String(randomSeed()); seed.value = o.seed; }, { icon: 'dice', tip: 'Roll a new seed' });

    const climateNote = note();
    const climate = segmented(CLIMATE_INFO.map((c, i) => [i, c[0]]), o.climate, (v) => { o.climate = v; paint(); });
    const cargoBox = h('div', { class: 'wb-chips wb-cargo-chips' });

    const hills = slider(0, 100, 5, Math.round(o.hilliness * 100), (v) => { o.hilliness = v / 100; }, (v) => level(v / 101, ['Flat', 'Rolling', 'Hilly', 'Mountainous']));
    const water = slider(0, 100, 5, Math.round(o.water * 100), (v) => { o.water = v / 100; }, (v) => level(v / 101, ['Dry', 'Rivers', 'Lakes and sea', 'Islands']));
    const towns = slider(6, 24, 1, o.townCount, (v) => { o.townCount = v; townsTouched = true; }, (v) => v + ' towns');
    const industry = slider(0, 100, 5, Math.round(o.industryDensity * 100), (v) => { o.industryDensity = v / 100; }, (v) => level(v / 101, ['Sparse', 'Few', 'Normal', 'Many', 'Dense']));

    const yearNote = note();
    const modesBox = h('div', { class: 'wb-era-modes' });
    const modeEls = [];
    for (let m = 0; m < MODE_COUNT; m++) {
      const e = h('span', { class: 'wb-mode wb-mode-' + m, tip: MODE_NAMES[m] + ' transport from ' + MODE_YEAR[m] }, icon(MODE_ICONS[m]));
      modeEls.push(e);
      modesBox.appendChild(e);
    }
    const year = slider(MIN_YEAR, MAX_START_YEAR, 5, o.startYear, (v) => { o.startYear = v; paint(); }, (v) => String(v));

    const diffNote = note();
    const diff = segmented(DIFFICULTY_KEYS.map((k) => [k, DIFFICULTY[k].name]), o.difficulty, (v) => { o.difficulty = v; paint(); });
    const sandbox = toggle('Sandbox: unlimited money, no bankruptcy', o.sandbox, (on) => { o.sandbox = on; });
    const tutorial = toggle('Guide me through the first line', o.tutorial, (on) => { o.tutorial = on; });
    const day = select(DAY_TICKS_OPTIONS.map((d) => [d, DAY_LABEL[d] || d + ' ticks']), app.settings.dayTicks || 20, (v) => ctx.setSetting('dayTicks', Number(v)));

    const deviceNote = h('p', { class: 'wb-banner wb-banner-info wb-hidden' });
    const startBtn = button('Start the company', () => start(), { kind: 'primary', icon: 'play', class: 'wb-btn-lg' });

    const body = h('div', { class: 'wb-newgame' },
      h('div', { class: 'wb-newgame-grid' },
        h('fieldset', null, h('legend', { text: 'Company' }),
          field('Name', h('div', { class: 'wb-row' }, name, nameDice)),
          field('Livery', color)),
        h('fieldset', null, h('legend', { text: 'Map' }),
          field('Size', size, sizeNote),
          field('Seed', h('div', { class: 'wb-row' }, seed, seedDice), note('The same seed and settings always give the same map.'))),
        h('fieldset', null, h('legend', { text: 'Land' }),
          field('Climate', climate, climateNote),
          field('Terrain', hills),
          field('Water', water)),
        h('fieldset', null, h('legend', { text: 'People and industry' }),
          field('Towns', towns),
          field('Industries', industry),
          field('Cargo found here', cargoBox)),
        h('fieldset', null, h('legend', { text: 'Era' }),
          field('Start year', year, yearNote),
          field('Transport you can build', modesBox)),
        h('fieldset', null, h('legend', { text: 'Rules' }),
          field('Difficulty', diff, diffNote),
          sandbox, tutorial,
          field('Calendar', day))),
      deviceNote,
      h('div', { class: 'wb-newgame-go' }, startBtn));

    function paint() {
      const km = (o.size * TILE / 1000).toFixed(1);
      setText(sizeNote, km + ' x ' + km + ' km, ' + num(o.size * o.size) + ' tiles.' + (o.size >= 384 ? ' Large maps want a faster computer.' : ''));
      setText(climateNote, CLIMATE_INFO[o.climate][1]);
      setText(yearNote, eraText(o.startYear));
      const d = DIFFICULTY[o.difficulty];
      setText(diffNote, 'Start with ' + money(d.startMoney) + ', borrow up to ' + money(d.maxLoan) + ' at ' + Math.round(d.interest * 100) + '% a year.');
      for (let m = 0; m < MODE_COUNT; m++) setClass(modeEls[m], 'off', o.startYear < MODE_YEAR[m]);
      const sig = o.climate + ':' + o.startYear;
      if (cargoBox._sig !== sig) {
        cargoBox._sig = sig;
        clear(cargoBox);
        let later = 0, models = 0;
        for (const c of CARGO) {
          if (c.id === 0 || !(c.climates & (1 << o.climate))) continue;
          if (cargoAvailable(c.id, o.climate, o.startYear)) cargoBox.appendChild(cargoChip(c.id)); else later++;
        }
        for (const m of VEHICLE_MODELS) if (o.startYear >= m.yearFrom && o.startYear <= m.yearTo) models++;
        cargoBox.appendChild(h('span', { class: 'wb-dim', text: (later ? later + ' more appear later. ' : '') + models + ' vehicle models on sale in ' + o.startYear + '.' }));
      }
      const q = app.core && app.core.quality;
      let low = false;
      try { low = !!(q && q.detect && q.detect() === 'low'); } catch (e) { low = false; }
      setShown(deviceNote, low && o.size > 192);
      if (low) setText(deviceNote, 'This device has modest graphics power. A small map will run most smoothly; graphics quality adjusts itself while you play.');
    }

    let busy = false;
    async function start() {
      if (busy || !(app.game && app.game.newGame)) return;
      busy = true;
      startBtn.disabled = true;
      const remember = Object.assign({}, o);
      delete remember.seed;
      ctx.setSetting('lastNewGame', JSON.stringify(remember));
      const companyName = o.company.trim(), livery = o.color;
      try {
        const sim = await app.game.newGame({
          seed: o.seed === '' ? randomSeed() : o.seed, size: o.size, climate: o.climate, hilliness: o.hilliness, water: o.water,
          townCount: o.townCount, industryDensity: o.industryDensity, startYear: o.startYear, difficulty: o.difficulty,
          sandbox: o.sandbox, tutorial: o.tutorial, dayTicks: app.settings.dayTicks,
        });
        if (sim && sim.exec) sim.exec({ type: 'company.rename', name: companyName || undefined, color: livery });
      } catch (e) {
        // main.js reports the failure and returns to the menu.
      } finally {
        busy = false;
        startBtn.disabled = false;
      }
    }

    paint();
    return panel('new', body, null, () => { o.seed = String(randomSeed()); seed.value = o.seed; paint(); });
  }

  // ---------------------------------------------------------------- campaign
  function buildCampaign() {
    let chosen = '';
    const list = h('div', { class: 'wb-missions', role: 'list' });
    const detail = h('div', { class: 'wb-mission-detail' });
    const rows = MISSIONS.slice().sort((a, b) => a.order - b.order).map((def) => {
      const medal = h('i', { class: 'wb-medal-dot' });
      const sub = h('span', { class: 'wb-dim' });
      const lock = h('span', { class: 'wb-mission-lock' }, icon('lock'));
      const b = h('button', { class: 'wb-mission', type: 'button', onclick: () => { chosen = def.id; paint(); } },
        h('span', { class: 'wb-mission-n', text: String(def.order) }), h('span', { class: 'wb-mission-main' }, h('b', { text: def.title }), sub), lock, medal);
      list.appendChild(b);
      return { def, b, medal, sub, lock };
    });

    function paint() {
      const prof = ctx.profile();
      if (!chosen) {
        // Default to the first mission not yet won.
        const next = rows.find((r) => prof.medals[r.def.id] === undefined && missionUnlocked(r.def, prof)) || rows[0];
        chosen = next ? next.def.id : '';
      }
      for (const r of rows) {
        const won = prof.medals[r.def.id];
        const open = missionUnlocked(r.def, prof);
        setClass(r.b, 'on', r.def.id === chosen);
        setClass(r.b, 'locked', !open);
        setShown(r.lock, !open);
        setShown(r.medal, won !== undefined);
        setTone(r.medal, 'wb-medal-dot wb-medal-' + (won || 'none'));
        if (r.medal._m !== won) { r.medal._m = won; r.medal.dataset.tip = won ? won.charAt(0).toUpperCase() + won.slice(1) + ' medal' : 'Completed'; }
        setText(r.sub, r.def.year + (won !== undefined ? ', completed' : !open ? ', locked' : ''));
      }
      const row = rows.find((r) => r.def.id === chosen);
      clear(detail);
      if (!row) return;
      const def = row.def, opt = def.options || {};
      const open = missionUnlocked(def, prof);
      const req = def.requires ? MISSIONS.find((m) => m.id === def.requires) : null;
      const sizeKey = Object.keys(MAP_SIZES).find((k) => MAP_SIZES[k] === opt.size);
      const facts = [
        String(def.year),
        CLIMATE_INFO[opt.climate || 0][0],
        (SIZE_LABEL[sizeKey] || opt.size) + ' map',
        (DIFFICULTY[opt.difficulty] || DIFFICULTY.medium).name,
        'Ends ' + def.deadline,
      ];
      const won = prof.medals[def.id];
      detail.append(
        h('h3', { text: def.title }),
        h('div', { class: 'wb-chips' }, facts.map((f) => h('span', { class: 'wb-tag', text: f }))),
        h('div', { class: 'wb-brief' }, def.brief.split(/\n\s*\n/).map((p) => h('p', { text: p }))),
        h('h4', { text: 'Objectives' }),
        h('ul', { class: 'wb-result-list' }, def.objectives.map((ob) => h('li', null, h('span', { class: 'wb-check' }, icon('flag')), h('span', { text: ob.text })))),
        h('h4', { text: 'Medals' }),
        h('div', { class: 'wb-medals' }, [['gold', def.medals.gold], ['silver', def.medals.silver], ['bronze', def.medals.bronze]].map(([k, y]) =>
          h('span', { class: 'wb-medal wb-medal-' + k + (won === k ? ' on' : '') }, h('i'), k.charAt(0).toUpperCase() + k.slice(1) + ' by the end of ' + y))),
        h('div', { class: 'wb-row wb-between wb-mission-go' },
          h('span', { class: 'wb-dim', text: !open ? 'Complete "' + (req ? req.title : 'the mission before') + '" to unlock this one.' : won !== undefined ? 'Your best: ' + (won || 'completed without a medal') + '.' : 'Not attempted yet.' }),
          button(won !== undefined ? 'Play again' : 'Start mission', () => { if (app.game && app.game.startMission) app.game.startMission(def.id); }, { kind: 'primary', icon: 'play', disabled: !open, class: 'wb-btn-lg' })));
    }
    return panel('campaign', h('div', { class: 'wb-campaign' }, list, detail), null, paint);
  }

  // ---------------------------------------------------------------- shared panels
  function wrap(id, made, onShow) { return panel(id, made.el, made.refresh, onShow); }

  const BUILDERS = {
    home: buildHome,
    new: buildNew,
    campaign: buildCampaign,
    load: () => { const p = buildSaveLoad(ctx); return wrap('load', p, () => p.invalidate()); },
    settings: () => wrap('settings', buildSettings(ctx)),
    achievements: () => wrap('achievements', buildAchievements(ctx)),
    help: () => wrap('help', buildHelp(ctx)),
  };

  function pick(id) {
    if (!BUILDERS[id]) id = 'home';
    current = id;
    for (const b of navBtns) setClass(b, 'on', b._id === id);
    let p = panels[id];
    if (!p) {
      try { p = BUILDERS[id](); } catch (err) {
        console.error('ui: menu panel "' + id + '" failed to build', err);
        p = { el: h('section', { class: 'wb-menu-panel' }, h('p', { class: 'wb-empty', text: 'This page could not be shown.' })) };
      }
      panels[id] = p;
      host.appendChild(p.el);
    }
    for (const k in panels) setShown(panels[k].el, k === id);
    if (p.onShow) p.onShow();
    if (p.refresh) p.refresh();
    host.scrollTop = 0;
  }

  return {
    el,
    get visible() { return visible; },
    show(section) {
      if (!built) build();
      if (!visible) { visible = true; el.classList.remove('wb-hidden'); }
      pick(section || current || 'home');
    },
    hide() {
      if (!visible) return;
      visible = false;
      el.classList.add('wb-hidden');
    },
    /** Live panels (settings read-out, save list) repaint twice a second while the menu is up. */
    update(dt) {
      clock += dt;
      if (clock < 0.5) return;
      clock = 0;
      const p = panels[current];
      if (p && p.refresh) p.refresh();
    },
  };
}

const TIPS = [
  'A stop only serves the buildings inside its reach. Switch on the station reach layer before you build.',
  'Payment grows with distance and with speed: a fast line between far towns beats a slow one between neighbours.',
  'Industries grow when their output is carried away and their inputs arrive. Ignored ones shrink.',
  'Dragging a road or track across a valley builds a bridge; through a hill, a tunnel.',
  'Signals split a railway into blocks. Without any, a train reserves the whole way to its next stop.',
  'Old vehicles break down more and cost more to run. Lines can replace them on their own.',
  'Passengers and freight give up when they wait too long. Two vehicles on a line halve the wait.',
  'Towns grow with good passenger service and the goods they ask for. Smoke and traffic hold them back.',
];

export function createLoading() {
  const title = h('h2');
  const bar = progress('wb-progress-lg');
  const tip = h('p', { class: 'wb-loading-tip wb-dim' });
  const el = h('div', { class: 'wb-loading wb-hidden', role: 'status', 'aria-live': 'polite' },
    h('div', { class: 'wb-loading-box' }, title, bar.el, tip));
  let shown = false, lastPct = -1, lastText = '', tipAt = Math.floor(Math.random() * TIPS.length);
  return {
    el,
    show(text) {
      title.textContent = text || 'Loading';
      tip.textContent = TIPS[tipAt++ % TIPS.length];
      lastPct = -1; lastText = '';
      bar.set(0, '');
      if (!shown) { shown = true; el.classList.remove('wb-hidden'); }
    },
    /** Called every ~30 ms during generation: writes to the DOM only when a whole percent or the text changed. */
    set(p, text) {
      const pct = Math.round(Math.max(0, Math.min(1, p || 0)) * 100);
      const t = text === undefined ? lastText : text;
      if (pct === lastPct && t === lastText) return;
      lastPct = pct; lastText = t;
      bar.set(pct / 100, (t ? t + ' ' : '') + pct + '%');
    },
    hide() {
      if (!shown) return;
      shown = false;
      el.classList.add('wb-hidden');
    },
  };
}
