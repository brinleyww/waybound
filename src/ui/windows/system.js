// ui/windows/system - settings, save/load, news, achievements, mission, tutorial and help.
// The panel builders are exported so the main menu can show the same panels without a running game.

import { NEWS, MONTH_NAMES, CLIMATE_KEYS, DAY_TICKS_OPTIONS } from '../../sim/core/index.js';
import { ACHIEVEMENTS, formatDate } from '../../sim/company/index.js';
import {
  h, clear, setText, setClass, setShown, setTone, icon, button, iconButton, select, toggle, slider, segmented, keyed, empty, money, num,
} from '../dom.js';
import { progress } from '../widgets.js';
import { section } from '../parts.js';
import { restartTutorial } from '../dialogs.js';

const SLOTS = ['auto', 'slot1', 'slot2', 'slot3', 'slot4', 'slot5', 'slot6', 'slot7', 'slot8'];
const NEWS_ICON = {
  [NEWS.INFO]: 'news', [NEWS.WARNING]: 'warn', [NEWS.VEHICLE_NEW]: 'vehicles', [NEWS.VEHICLE_OLD]: 'vehicles', [NEWS.INDUSTRY]: 'depot',
  [NEWS.TOWN]: 'people', [NEWS.LINE]: 'lines', [NEWS.FINANCE]: 'coin', [NEWS.ACHIEVEMENT]: 'trophy', [NEWS.MISSION]: 'flag',
};
const NEWS_LABEL = {
  [NEWS.INFO]: 'General', [NEWS.WARNING]: 'Warnings', [NEWS.VEHICLE_NEW]: 'New vehicles', [NEWS.VEHICLE_OLD]: 'Old vehicles', [NEWS.INDUSTRY]: 'Industry',
  [NEWS.TOWN]: 'Towns', [NEWS.LINE]: 'Lines', [NEWS.FINANCE]: 'Finance', [NEWS.ACHIEVEMENT]: 'Achievements', [NEWS.MISSION]: 'Missions',
};
export function newsIcon(kind) { return NEWS_ICON[kind] || 'news'; }

const NEWS_ROWS = 100;
const DAY_LABEL = { 10: 'Short (1 s)', 20: 'Normal (2 s)', 40: 'Long (4 s)', 80: 'Very long (8 s)' };

// ---------------------------------------------------------------------------------- settings
export function buildSettings(ctx) {
  const s = ctx.app.settings;
  const set = (k) => (v) => ctx.setSetting(k, v);
  const quality = segmented([['auto', 'Auto'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']], s.quality, set('quality'));
  const live = h('p', { class: 'wb-dim' });
  const limit = select([[0, 'Every screen frame'], [60, '60 frames a second'], [30, '30 frames a second']], s.fpsLimit || 0, (v) => ctx.setSetting('fpsLimit', Number(v)));
  const edge = toggle('Scroll the map when the pointer touches the screen edge', s.edgeScroll, set('edgeScroll'));
  const fps = toggle('Show frame rate', s.showFps, set('showFps'));
  const hints = toggle('Show hints while building', s.hints, set('hints'));
  const auto = select([[0, 'Off'], [2, 'Every 2 minutes'], [5, 'Every 5 minutes'], [10, 'Every 10 minutes'], [20, 'Every 20 minutes']], s.autosaveMinutes, (v) => ctx.setSetting('autosaveMinutes', Number(v)));
  const vol = slider(0, 100, 5, Math.round((s.volume === undefined ? 0.6 : s.volume) * 100), (v) => { ctx.setSetting('volume', v / 100); ctx.audio.play('click'); }, (v) => v + '%');
  const mute = toggle('Mute all sound', s.muted, set('muted'));
  const day = select(DAY_TICKS_OPTIONS.map((d) => [d, DAY_LABEL[d] || d + ' ticks']), s.dayTicks || 20, (v) => ctx.setSetting('dayTicks', Number(v)));
  const scale = slider(80, 130, 5, Math.round((s.uiScale || 1) * 100), (v) => ctx.setSetting('uiScale', v / 100), (v) => v + '%');
  const row = (label, control, note) => h('div', { class: 'wb-setting' }, h('div', null, h('b', { text: label }), note ? h('span', { class: 'wb-dim', text: note }) : null), control);
  const el = h('div', { class: 'wb-settings' },
    section('Graphics',
      row('Quality', quality, 'Auto measures frame time and lowers resolution, view distance and shadows until the game runs smoothly.'), live,
      row('Frame rate limit', limit, 'A lower limit keeps a laptop cool and quiet and saves battery.'),
      fps),
    section('Sound', row('Volume', vol), mute),
    section('Game',
      row('Autosave', auto),
      row('Length of a day', day, 'Applies to games started from now on.'),
      edge, hints),
    section('Interface', row('Size', scale)));
  return {
    el,
    refresh() {
      const cur = ctx.app.settings;
      quality.set(cur.quality);
      if (document.activeElement !== limit) { const v = String(cur.fpsLimit || 0); if (limit.value !== v) limit.value = v; }
      edge.set(cur.edgeScroll); fps.set(cur.showFps); hints.set(cur.hints); mute.set(cur.muted);
      const core = ctx.app.core;
      const st = core && core.stats;
      const q = core && core.quality;
      let text = '';
      if (st && st.fps > 0) {
        text = 'Running at ' + Math.round(st.fps) + ' frames a second on ' + (st.tier || (q && q.settings && q.settings.tier) || 'medium') + ' detail, '
          + 'resolution scale ' + (Math.round((st.pixelRatio || 1) * 100) / 100) + ', ' + num(st.drawCalls || 0) + ((st.drawCalls || 0) === 1 ? ' draw call.' : ' draw calls.');
      }
      setText(live, text);
    },
  };
}

// ---------------------------------------------------------------------------------- save / load
function metaText(meta) {
  if (!meta) return 'Empty';
  const when = meta.savedAt ? new Date(meta.savedAt) : null;
  const stamp = when && !Number.isNaN(when.getTime()) ? when.toLocaleDateString() + ' ' + when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return MONTH_NAMES[meta.month || 0] + ' ' + meta.year + ', ' + money(meta.money || 0) + ', ' + meta.size + ' tiles ' + (CLIMATE_KEYS[meta.climate] || '')
    + (meta.mission ? ', mission' : '') + (stamp ? ' - saved ' + stamp : '');
}

export function buildSaveLoad(ctx, opts = {}) {
  const listBox = h('div', { class: 'wb-slots' });
  const sync = keyed(listBox);
  const file = h('input', { type: 'file', accept: '.json,application/json', class: 'wb-hidden', onchange: () => importFile() });
  const storage = () => ctx.app.storage;
  const game = () => ctx.app.game || {};
  let dirty = true;

  async function run(label, fn, done) {
    try {
      const r = await fn();
      if (done) ctx.toast(done, 'good');
      dirty = true;
      refresh();
      return r;
    } catch (err) {
      console.error(err);
      ctx.toast(label + ' failed: ' + ((err && err.message) || 'unknown error'), 'bad');
      return undefined;
    }
  }
  async function save(slot, meta) {
    if (!ctx.sim) return;
    if (meta && !(await ctx.confirm('Overwrite "' + (meta.name || slot) + '"?', { okText: 'Overwrite' }))) return;
    const st = ctx.state;
    const name = await ctx.prompt('Name this save', (meta && meta.name) || st.company.name + ' ' + st.calendar.year, { okText: 'Save game' });
    if (!name) return;
    await run('Saving', () => (game().save ? game().save(slot, name) : storage().save(slot, name)), 'Game saved');
  }
  async function load(slot) {
    if (ctx.sim && !(await ctx.confirm('Load this save? Progress since your last save is lost.', { okText: 'Load game' }))) return;
    if (opts.onLoad) opts.onLoad();
    await run('Loading', async () => {
      if (game().loadSlot) return game().loadSlot(slot);
      const state = await storage().load(slot);
      return game().loadState(state);
    });
  }
  async function remove(slot, meta) {
    if (!(await ctx.confirm('Delete "' + ((meta && meta.name) || slot) + '"? This cannot be undone.', { okText: 'Delete save', danger: true }))) return;
    await run('Deleting', () => storage().remove(slot), 'Save deleted');
  }
  async function importFile() {
    const f = file.files && file.files[0];
    file.value = '';
    if (!f) return;
    if (ctx.sim && !(await ctx.confirm('Load "' + f.name + '"? Progress since your last save is lost.', { okText: 'Load file' }))) return;
    if (opts.onLoad) opts.onLoad();
    await run('Import', async () => { const state = await storage().importFile(f); return game().loadState(state); });
  }

  const exportBtn = button('Export to a file', () => run('Export', () => storage().exportFile(), 'Save file written'), { icon: 'save', tip: 'Download the running game as a .json file' });
  const importBtn = button('Import from a file', () => file.click(), { icon: 'upgrade' });
  const note = h('p', { class: 'wb-dim', text: 'Saves live in this browser. Export a file to keep a copy or move a game to another computer.' });
  const el = h('div', { class: 'wb-saveload' }, listBox, h('div', { class: 'wb-row wb-wrap' }, exportBtn, importBtn, file), note);

  function refresh() {
    exportBtn.disabled = !ctx.sim;
    if (!dirty) return;
    dirty = false;
    let found = [];
    try { found = (storage() && storage().list()) || []; } catch (err) { console.error(err); }
    const bySlot = new Map(found.map((e) => [e.slot, e.meta]));
    const items = SLOTS.map((slot) => ({ slot, meta: bySlot.get(slot) || null }));
    sync(items, (it) => it.slot, (it) => {
      const row = { el: null, it };
      row.name = h('b', { class: 'wb-ell' });
      row.meta = h('span', { class: 'wb-dim wb-ell' });
      row.save = button('Save', () => save(row.it.slot, row.it.meta), { icon: 'save' });
      row.load = button('Load', () => load(row.it.slot), { kind: 'primary' });
      row.del = iconButton('trash', 'Delete this save', () => remove(row.it.slot, row.it.meta), 'wb-danger');
      row.el = h('div', { class: 'wb-slot' }, h('div', { class: 'wb-lrow-main' }, row.name, row.meta), row.save, row.load, row.del);
      return row;
    }, (row, it) => {
      row.it = it;
      const label = it.slot === 'auto' ? 'Autosave' : 'Slot ' + it.slot.slice(4);
      setText(row.name, it.meta && it.meta.name ? it.meta.name : label);
      setText(row.meta, (it.meta && it.meta.name ? label + ': ' : '') + metaText(it.meta));
      setShown(row.save, !!ctx.sim && it.slot !== 'auto');
      row.load.disabled = !it.meta;
      setShown(row.del, !!it.meta);
      setClass(row.el, 'wb-slot-empty', !it.meta);
    });
  }
  return { el, refresh, invalidate() { dirty = true; } };
}

// ---------------------------------------------------------------------------------- achievements
export function buildAchievements(ctx) {
  const box = h('div', { class: 'wb-achs' });
  const sync = keyed(box);
  const count = h('div', { class: 'wb-dim wb-summary' });
  return {
    el: h('div', null, count, box),
    refresh() {
      let list;
      if (ctx.sim) list = ctx.sim.api.company.achievements();
      else {
        const prof = ctx.profile();
        list = ACHIEVEMENTS.map((def) => ({ def, unlocked: !!prof.achievements[def.id], year: (prof.achievements[def.id] || {}).year || 0 }));
      }
      const prof = ctx.profile();
      let got = 0;
      sync(list, (a) => a.def.id, (a) => {
        const row = { el: null };
        row.when = h('span', { class: 'wb-dim' });
        row.el = h('div', { class: 'wb-ach' }, h('span', { class: 'wb-ach-ico' }, icon('star')), h('div', null, h('b', { text: a.def.title }), h('p', { text: a.def.text }), row.when));
        return row;
      }, (row, a) => {
        const ever = a.unlocked || !!prof.achievements[a.def.id];
        if (ever) got++;
        setClass(row.el, 'on', ever);
        setText(row.when, a.unlocked ? 'Earned in ' + a.year : ever ? 'Earned in an earlier game' : 'Not earned yet');
      });
      setText(count, got + ' of ' + list.length + ' earned');
    },
  };
}

// ---------------------------------------------------------------------------------- help
// Shown until the tools module's full key list has loaded (and if it cannot be loaded at all).
const UI_KEYS = [
  { keys: 'H / F1', action: 'Keyboard help' },
  { keys: 'L', action: 'Line manager' },
  { keys: 'V', action: 'Vehicle list' },
  { keys: 'G', action: 'Finances' },
  { keys: 'M', action: 'Map' },
  { keys: 'O', action: 'Data layers' },
  { keys: 'N', action: 'News' },
];
const GUIDE = [
  ['Connect two places', 'Towns already have streets. Join two towns with a road, or lay track between two stations. Dragging across a valley builds a bridge, through a hill a tunnel.'],
  ['Build stops and a depot', 'A stop only serves buildings and industries inside its reach. Put a depot of the same kind on the same network.'],
  ['Create a line', 'Open Lines, create a line and add the stops in order. Vehicles serve them in a loop.'],
  ['Buy vehicles', 'In the line window pick a depot and a model, then use + to add more. Trains are composed in the engine shed.'],
  ['Follow the money', 'Payment depends on distance, speed and the cargo. Industries grow when supplied and shipped; towns grow with good service and goods.'],
];

export function buildHelp(ctx) {
  const keys = h('table', { class: 'wb-table wb-keys' });
  const fill = (map) => {
    clear(keys);
    for (const k of map) keys.appendChild(h('tr', null, h('th', null, h('kbd', { text: k.keys })), h('td', { text: k.action })));
  };
  fill(UI_KEYS);
  import('../../tools/index.js').then((m) => { if (m && m.KEYMAP) fill(Array.from(m.KEYMAP)); }).catch(() => {});
  const guide = h('ol', { class: 'wb-guide' }, GUIDE.map(([t, d]) => h('li', null, h('b', { text: t }), h('p', { text: d }))));
  // In a running game the step-by-step tutorial can be started again, also after it was skipped or finished.
  let tut = null, tutNote = null, tutBtn = null;
  if (ctx && ctx.sim) {
    tutNote = h('p', { class: 'wb-dim' });
    tutBtn = button('Run the tutorial again', () => restartTutorial(ctx), { icon: 'star', kind: 'primary' });
    tut = section('Step-by-step tutorial', tutNote, h('div', { class: 'wb-row' }, tutBtn));
  }
  function refresh() {
    if (!tut || !ctx.sim) return;
    const t = ctx.sim.api.company.tutorial();
    setText(tutNote, t ? 'The tutorial is running: step ' + (t.index + 1) + ' of ' + t.total + '. Starting again goes back to the first step.'
      : 'The tutorial walks you through your first road, stops, depot, line and vehicle, one step at a time.');
    setText(tutBtn.lastChild, t ? 'Start the tutorial over' : 'Run the tutorial again');
  }
  refresh();
  return {
    el: h('div', { class: 'wb-help' }, tut, section('Your first line', guide), section('Keys and mouse', keys),
      section('Touch', h('p', { class: 'wb-dim', text: 'Drag with one finger to use the current tool, two fingers to move the map, pinch to zoom and twist to turn.' }))),
    refresh,
  };
}

// ---------------------------------------------------------------------------------- windows
export const systemWindows = {
  settings: {
    title: 'Settings', width: 460, icon: 'settings',
    build(win, params, ctx) { const p = buildSettings(ctx); win.body.appendChild(p.el); return { refresh: p.refresh }; },
  },
  saveload: {
    title: 'Save and load', width: 560, icon: 'save',
    build(win, params, ctx) {
      const p = buildSaveLoad(ctx, { onLoad: () => win.close() });
      win.body.appendChild(p.el);
      let age = 0;
      return { refresh() { age += 0.2; if (age > 3) { age = 0; p.invalidate(); } p.refresh(); } };
    },
  },
  achievements: {
    title: 'Achievements', width: 480, icon: 'trophy',
    build(win, params, ctx) { const p = buildAchievements(ctx); win.body.appendChild(p.el); return { refresh: p.refresh }; },
  },
  help: {
    title: 'Help', width: 500, icon: 'help',
    build(win, params, ctx) { const p = buildHelp(ctx); win.body.appendChild(p.el); return { refresh: p.refresh }; },
  },

  news: {
    title: 'News', width: 480, icon: 'news', side: 'right',
    build(win, params, ctx) {
      let kind = 'all';
      let sig = '';
      const kindSel = select([['all', 'Everything']].concat(Object.keys(NEWS_LABEL).map((k) => [k, NEWS_LABEL[k]])), kind, (v) => { kind = v; sig = ''; refresh(); });
      const box = h('div', { class: 'wb-news' });
      const sync = keyed(box);
      const none = empty('No news yet. New vehicles, growing towns and trouble on your lines are reported here.');
      win.body.append(h('div', { class: 'wb-row wb-between' }, kindSel, button('Mark all as read', () => ctx.exec({ type: 'news.markRead' }, { silent: true }), { icon: 'check' })), box, none);

      function openItem(n) {
        if (!n.read) ctx.exec({ type: 'news.markRead', id: n.id }, { silent: true });
        if (n.x >= 0 && n.z >= 0) ctx.jump(n.x, n.z);
        const r = n.ref;
        if (!r) return;
        if (r.kind === 'line' || r.kind === 'vehicle') ctx.open(r.kind, { id: r.id });
        else if (r.kind === 'station' || r.kind === 'town' || r.kind === 'industry') ctx.show({ kind: r.kind, id: r.id }, n.x >= 0);
      }
      function refresh() {
        const news = ctx.state.news;
        const last = news.length ? news[news.length - 1].id : 0;
        let unread = 0;
        for (const n of news) if (!n.read) unread++;
        const s = last + ':' + news.length + ':' + unread + ':' + kind;
        if (s === sig) return;
        sig = s;
        const items = [];
        for (let i = news.length - 1; i >= 0 && items.length < NEWS_ROWS; i--) if (kind === 'all' || news[i].kind === kind) items.push(news[i]);
        sync(items, (n) => n.id, (n) => {
          const row = { el: null, n };
          row.el = h('button', { class: 'wb-newsrow', type: 'button', onclick: () => openItem(row.n) },
            h('span', { class: 'wb-news-ico wb-news-' + n.kind }, icon(newsIcon(n.kind))),
            h('span', null, h('span', { class: 'wb-dim', text: formatDate(n) }), h('p', { text: n.text })));
          return row;
        }, (row, n) => { row.n = n; setClass(row.el, 'unread', !n.read); });
        setShown(none, items.length === 0);
      }
      return { refresh };
    },
  },

  mission: {
    title: 'Mission', width: 440, icon: 'flag',
    build(win, params, ctx) {
      const m = ctx.sim.api.company.mission();
      if (!m) {
        win.body.appendChild(empty('This is a free game: there are no objectives. Build the company you like. Campaign missions start from the main menu.'));
        return {};
      }
      win.setTitle(m.def.title);
      const status = h('div', { class: 'wb-banner' });
      const objBox = h('div', { class: 'wb-objectives' });
      const rows = m.def.objectives.map((o) => {
        const p = progress();
        const check = h('span', { class: 'wb-check' }, icon('check'));
        const el = h('div', { class: 'wb-objective' }, check, h('div', null, h('b', { text: o.text }), p.el));
        objBox.appendChild(el);
        return { id: o.id, el, p };
      });
      const md = m.def.medals;
      const medals = h('div', { class: 'wb-medals' },
        [['gold', md.gold], ['silver', md.silver], ['bronze', md.bronze]].map(([k, y]) => h('span', { class: 'wb-medal wb-medal-' + k }, h('i'), k.charAt(0).toUpperCase() + k.slice(1) + ' by the end of ' + y)));
      win.body.append(status, section('Objectives', objBox), section('Medals', medals),
        section('Briefing', m.def.brief.split(/\n\s*\n/).map((p) => h('p', { text: p }))));
      return {
        refresh() {
          const cur = ctx.sim.api.company.mission();
          if (!cur) return;
          const cs = cur.state;
          for (const r of rows) {
            const o = cs.objectives.find((x) => x.id === r.id);
            if (!o) continue;
            setClass(r.el, 'done', !!o.done);
            r.p.set(o.target > 0 ? o.value / o.target : o.done ? 1 : 0, num(Math.min(o.value, o.target)) + ' of ' + num(o.target));
          }
          const text = cs.status === 'won' ? 'Mission complete' + (cs.medal ? ' with a ' + cs.medal + ' medal' : '') + '. You can keep playing.'
            : cs.status === 'failed' ? 'Mission failed.' : 'In progress. It is ' + ctx.state.calendar.year + '.';
          setText(status, text);
          const tone = cs.status === 'won' ? 'good' : cs.status === 'failed' ? 'bad' : 'info';
          setTone(status, 'wb-banner wb-banner-' + tone);
        },
      };
    },
  },

  tutorial: {
    title: 'Tutorial', width: 360, icon: 'help', anchor: 'bl',
    build(win, params, ctx) {
      const step = h('span', { class: 'wb-dim' });
      const title = h('b', { class: 'wb-title-text' });
      const text = h('p');
      const bar = progress();
      const next = button('Next', () => ctx.exec({ type: 'tutorial.next' }, { sound: 'click' }), { kind: 'primary', icon: 'right' });
      const skip = button('Skip the tutorial', async () => {
        if (await ctx.confirm('Skip the rest of the tutorial?', { okText: 'Skip' })) { ctx.exec({ type: 'tutorial.skip' }); ctx.focusAnchor(''); }
      });
      const actions = h('div', { class: 'wb-row wb-between' }, skip, next);
      win.body.append(h('div', { class: 'wb-row wb-between' }, title, step), bar.el, text, actions);
      return {
        refresh() {
          const t = ctx.sim.api.company.tutorial();
          if (!t) {
            setText(title, 'Tutorial finished');
            setText(step, '');
            setText(text, 'You know the basics. The Help window lists every key, and hints appear while you build if they are switched on in Settings.');
            bar.set(1, '');
            setShown(actions, false);
            ctx.focusAnchor('');
            return;
          }
          setShown(actions, true);
          setText(title, t.step.title);
          setText(step, 'Step ' + (t.index + 1) + ' of ' + t.total);
          setText(text, t.step.text);
          bar.set((t.index + 1) / t.total, '');
          ctx.focusAnchor(t.step.focus || '');
        },
        dispose() { ctx.focusAnchor(''); },
      };
    },
  },
};

