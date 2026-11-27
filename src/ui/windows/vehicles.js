// ui/windows/vehicles - the vehicle list, the vehicle sheet and the depot shop with the train consist builder.

import {
  MODE, MODE_NAMES, MODE_COUNT, VSTATE, VKIND, CARGO_CLASS_NAMES, CARGO_CLASS_COUNT, MAX_TRAIN_UNITS, TILE, toKmh,
} from '../../sim/core/index.js';
import {
  h, add, clear, setText, setClass, setShown, icon, button, iconButton, select, setOptions, toggle, editable, keyed, empty,
  money, signedMoney, num, pct, css, fix1, ageText, cargoChip, cargoName, meter, fact, stepper, MODE_ICONS, ratio,
} from '../dom.js';
import { virtualList, tabs } from '../widgets.js';
import {
  STATE_TONE, stateName, model, capacityText, classesText, vehicleProfit, lineTag, modeBadge, loadByCargo, unitText,
  errText, linesOfMode, stationName, section,
} from '../parts.js';

const SORTS = [
  ['name', 'Name'], ['profit', 'Profit this year'], ['age', 'Age'], ['condition', 'Condition'], ['load', 'Load'],
];

function headModel(ctx, v) { return model(ctx, v.units[0]); }
function vehicleTitle(ctx, v) {
  const m = headModel(ctx, v);
  return m ? (v.units.length > 1 ? m.name + ' + ' + (v.units.length - 1) : m.name) : 'Vehicle';
}

function tractionText(m) {
  const t = { horse: 'Horse drawn', steam: 'Steam', diesel: 'Diesel', electric: 'Electric', sail: 'Sail', jet: 'Jet', none: 'Unpowered' }[m.traction] || m.traction;
  return t + (m.electric ? ' (needs overhead wire)' : '');
}

/** Fact sheet for one catalogue model. */
function modelSheet(ctx, box, m) {
  clear(box);
  if (!m) return;
  const sim = ctx.sim;
  const rows = [
    ['Top speed', m.topSpeed + ' km/h'],
    ['Drive', tractionText(m)],
    m.power ? ['Power', num(m.power) + ' kW' + (m.te ? ', ' + num(m.te) + ' kN pull' : '')] : null,
    ['Weight', fix1(m.weight) + ' t, ' + fix1(m.lenM) + ' m long'],
    ['Carries', capacityText(m)],
    m.loadSpeed ? ['Loading', fix1(m.loadSpeed) + ' units per second'] : null,
    ['Price', money(sim.money.price(m.price))],
    ['Running cost', money(Math.round(sim.money.running(m.runCost))) + ' per year when new'],
    ['Design life', m.lifetime + ' years'],
    ['Emissions', m.emissions ? m.emissions + ' / 10' : 'None'],
    ['On sale', m.yearFrom + (m.yearTo < 9000 ? ' to ' + m.yearTo : ' onwards')],
    m.hs ? ['High speed', 'Needs high-speed track above 200 km/h'] : null,
    m.mode === MODE.AIR ? ['Runway', ['Any airfield', 'Small airport or larger', 'Large airport only'][m.runway] || ''] : null,
  ];
  for (const r of rows) if (r) box.appendChild(h('div', { class: 'wb-fact' }, h('span', { text: r[0] }), h('b', { text: r[1] })));
}

export const vehicleWindows = {
  vehicles: {
    title: 'Vehicles', width: 720, icon: 'vehicles',
    build(win, params, ctx) {
      let mode = -1, lineFilter = params.line ? String(params.line) : 'all', sort = 'name';
      let sig = '', since = 9;
      const filter = h('div', { class: 'wb-seg' });
      const fb = [];
      const addF = (m, label, ico) => {
        const b = h('button', { type: 'button', tip: label, onclick: () => { mode = m; sig = ''; paint(); refresh(); } }, ico ? icon(ico) : label);
        b._m = m; fb.push(b); filter.appendChild(b);
      };
      const paint = () => { for (const b of fb) setClass(b, 'on', b._m === mode); };
      addF(-1, 'All');
      for (let m = 0; m < MODE_COUNT; m++) addF(m, MODE_NAMES[m], MODE_ICONS[m]);
      paint();
      const lineSel = select([], lineFilter, (v) => { lineFilter = v; sig = ''; refresh(); });
      const sortSel = select(SORTS, sort, (v) => { sort = v; sig = ''; refresh(); });
      const summary = h('div', { class: 'wb-dim wb-summary' });
      const none = empty('No vehicles match. Buy vehicles in a depot, or use the + button on a line.');

      const list = virtualList({
        rowH: 42, height: 400,
        create() {
          const row = { el: null, v: null };
          row.mode = h('span', { class: 'wb-mode' });
          row.name = h('b', { class: 'wb-ell' });
          row.model = h('span', { class: 'wb-dim wb-ell' });
          row.line = lineTag(ctx, null);
          row.state = h('span', { class: 'wb-tag' });
          row.load = meter();
          row.cond = h('span', { class: 'wb-num', tip: 'Age and condition' });
          row.profit = h('span', { class: 'wb-num' });
          row.el = h('div', { class: 'wb-vrow2', onclick: () => { if (row.v) ctx.open('vehicle', { id: row.v.id }); } },
            row.mode, h('div', { class: 'wb-lrow-main' }, row.name, row.model), row.line, row.state,
            h('span', { class: 'wb-loadcell', tip: 'Load' }, row.load.el), row.cond, row.profit);
          return row;
        },
        update(row, v) {
          row.v = v;
          if (row._mode !== v.mode) { row._mode = v.mode; clear(row.mode).appendChild(icon(MODE_ICONS[v.mode])); row.mode.className = 'wb-mode wb-mode-' + v.mode; }
          setText(row.name, v.name);
          setText(row.model, vehicleTitle(ctx, v));
          row.line.set(v.line ? ctx.state.lines[v.line] : null);
          setText(row.state, stateName(v.state));
          const tone = STATE_TONE[v.state];
          if (row._tone !== tone) { row._tone = tone; row.state.className = 'wb-tag wb-tone-' + tone; }
          row.load.set(ratio(v.loadN, v.capN));
          setText(row.cond, ageText(v.age) + ' / ' + pct(v.condition));
          setClass(row.cond, 'wb-neg', v.age > v.life);
          const p = vehicleProfit(v);
          setText(row.profit, signedMoney(Math.round(p)));
          setClass(row.profit, 'wb-neg', p < 0);
        },
      });

      win.body.append(h('div', { class: 'wb-row wb-between wb-wrap' }, filter, h('span', { class: 'wb-row' }, lineSel, sortSel)), summary,
        h('div', { class: 'wb-vhead wb-dim' }, h('span', { text: 'Vehicle' }), h('span', { text: 'Line' }), h('span', { text: 'State' }), h('span', { text: 'Load' }), h('span', { text: 'Age / condition' }), h('span', { text: 'Profit' })),
        list.el, none);

      function rebuild(state) {
        const out = [];
        let broken = 0, old = 0;
        for (let i = 1; i < state.vehicles.length; i++) {
          const v = state.vehicles[i];
          if (!v) continue;
          if (mode !== -1 && v.mode !== mode) continue;
          if (lineFilter === 'none' ? v.line !== 0 : lineFilter !== 'all' && v.line !== Number(lineFilter)) continue;
          if (v.state === VSTATE.BROKEN) broken++;
          if (v.age > v.life) old++;
          out.push(v);
        }
        const cmp = {
          name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
          profit: (a, b) => vehicleProfit(b) - vehicleProfit(a),
          age: (a, b) => b.age - a.age,
          condition: (a, b) => a.condition - b.condition,
          load: (a, b) => ratio(b.loadN, b.capN) - ratio(a.loadN, a.capN),
        }[sort];
        out.sort(cmp);
        list.setItems(out);
        setShown(list.el, out.length > 0);
        setShown(none, out.length === 0);
        setText(summary, out.length + (out.length === 1 ? ' vehicle' : ' vehicles') + (broken ? ', ' + broken + ' broken down' : '') + (old ? ', ' + old + ' past their design life' : ''));
      }

      function refresh() {
        const state = ctx.state;
        const opts = [['all', 'Every line'], ['none', 'Without a line']];
        for (const l of linesOfMode(state, -1)) opts.push([l.id, l.name]);
        setOptions(lineSel, opts, lineFilter);
        since += 0.2;
        const s = state.ver.vehicles + ':' + state.ver.lines + ':' + mode + ':' + lineFilter + ':' + sort;
        // Order by profit or load drifts with time: re-sort once a second, not on every refresh.
        if (s !== sig || (since >= 1 && sort !== 'name')) { sig = s; since = 0; rebuild(state); } else list.refresh();
      }
      return { refresh, onParams(p) { if (p.line) { lineFilter = String(p.line); sig = ''; } } };
    },
  },

  vehicle: {
    title: 'Vehicle', width: 420, icon: 'vehicles',
    build(win, params, ctx) {
      const id = params.id;
      const v0 = ctx.state.vehicles[id];
      if (!v0) { win.dead = true; return null; }
      const name = editable(v0.name, (t) => ctx.exec({ type: 'vehicle.rename', vehicle: id, name: t }));
      const state = h('span', { class: 'wb-tag' });
      const unitsBox = h('div', { class: 'wb-consist wb-consist-ro' });
      let unitsSig = '';
      const lineSel = select([], v0.line, (val) => ctx.exec({ type: 'vehicle.assign', vehicle: id, line: Number(val) }, { sound: 'click' }));
      const fDest = fact('Heading to');
      const fSpeed = fact('Speed');
      const fAge = fact('Age');
      const fValue = fact('Resale value');
      const fKm = fact('Distance run');
      const fBreak = fact('Breakdowns');
      const cond = meter();
      const loadM = meter();
      const loadText = h('span', { class: 'wb-dim' });
      const loadBox = h('div', { class: 'wb-chips' });
      const syncLoad = keyed(loadBox);
      const stat = {};
      const statRow = (label, key) => {
        stat[key] = [h('td', { class: 'wb-num' }), h('td', { class: 'wb-num' })];
        return h('tr', null, h('th', { text: label }), stat[key][0], stat[key][1]);
      };
      const followBtn = button('Follow', () => {
        const on = ctx.followed !== id;
        ctx.follow(on ? id : 0);
      }, { icon: 'follow', tip: 'Keep the camera on this vehicle' });
      const goBtn = button('Send to depot', () => {
        const v = ctx.state.vehicles[id];
        if (!v) return;
        const stopped = v.state === VSTATE.IN_DEPOT || v.state === VSTATE.TO_DEPOT;
        ctx.exec({ type: stopped ? 'vehicle.start' : 'vehicle.toDepot', vehicle: id }, { sound: 'click' });
      }, { icon: 'depot' });
      const replaceBtn = button('Replace', async () => {
        const pre = ctx.sim.exec({ type: 'vehicle.replace', vehicle: id, dryRun: true });
        if (!pre.ok) { ctx.toast(errText(pre), 'bad'); return; }
        const yes = await ctx.confirm('Replace this vehicle with a new one of the same kind for ' + money(pre.cost || 0) + ' (new price less resale value)?', { okText: 'Replace' });
        if (yes) ctx.exec({ type: 'vehicle.replace', vehicle: id }, { sound: 'buy' });
      }, { icon: 'swap' });
      const sellBtn = button('Sell', async () => {
        const v = ctx.state.vehicles[id];
        if (!v) return;
        const yes = await ctx.confirm('Sell "' + v.name + '" for ' + money(Math.round(v.value)) + '? Anything on board is lost.', { okText: 'Sell vehicle', danger: true });
        if (yes && ctx.exec({ type: 'vehicle.sell', vehicle: id }, { sound: 'cash' }).ok) win.close();
      }, { icon: 'coin', kind: 'danger' });
      const auto = toggle('Replace automatically at the end of its life', v0.autoReplace, (on) => ctx.exec({ type: 'vehicle.setAutoReplace', vehicle: id, on }));
      const depotBtn = h('button', { class: 'wb-link', type: 'button', onclick: () => { const v = ctx.state.vehicles[id]; if (v) ctx.show({ kind: 'depot', id: v.depot }); } });

      win.body.append(
        h('div', { class: 'wb-row wb-head' }, modeBadge(v0.mode), name, state,
          iconButton('locate', 'Show on the map', () => { const v = ctx.state.vehicles[id]; if (v && v.state !== VSTATE.IN_DEPOT) ctx.jump(v.x, v.z); })),
        unitsBox,
        h('div', { class: 'wb-row wb-wrap' }, followBtn, goBtn, replaceBtn, sellBtn),
        section('Service', h('div', { class: 'wb-fact' }, h('span', { text: 'Line' }), lineSel), fDest.el, fSpeed.el,
          h('div', { class: 'wb-fact' }, h('span', { text: 'Home depot' }), depotBtn)),
        section('On board', h('div', { class: 'wb-row' }, loadM.el, loadText), loadBox),
        section('Condition', h('div', { class: 'wb-row' }, cond.el, h('span', { class: 'wb-dim', text: 'Worn vehicles break down more often and cost more to run.' })),
          h('div', { class: 'wb-facts' }, fAge.el, fValue.el, fKm.el, fBreak.el), auto),
        section('Results', h('table', { class: 'wb-table' },
          h('thead', null, h('tr', null, h('th'), h('th', { class: 'wb-num', text: 'This year' }), h('th', { class: 'wb-num', text: 'Last year' }))),
          h('tbody', null, statRow('Income', 'income'), statRow('Running cost', 'cost'), statRow('Profit', 'profit'), statRow('Carried', 'carried')))));

      function refresh() {
        const st = ctx.state;
        const v = st.vehicles[id];
        if (!v) { win.close(); return; }
        win.setTitle(v.name);
        name.set(v.name);
        setText(state, stateName(v.state));
        const tone = STATE_TONE[v.state];
        if (state._tone !== tone) { state._tone = tone; state.className = 'wb-tag wb-tone-' + tone; }

        const us = v.units.join(',');
        if (us !== unitsSig) {
          unitsSig = us;
          clear(unitsBox);
          const counts = new Map();
          for (const k of v.units) counts.set(k, (counts.get(k) || 0) + 1);
          for (const [k, n] of counts) {
            const m = model(ctx, k);
            unitsBox.appendChild(h('span', { class: 'wb-unit', style: m ? 'border-color:' + css(m.color) : '', tip: m ? capacityText(m) + ', ' + m.topSpeed + ' km/h' : '' }, (n > 1 ? n + ' x ' : '') + (m ? m.name : k)));
          }
        }
        const opts = [[0, 'No line (stay in depot)']];
        for (const l of linesOfMode(st, v.mode)) opts.push([l.id, l.name]);
        setOptions(lineSel, opts, v.line);

        const l = v.line ? st.lines[v.line] : null;
        const stop = l && l.stops[v.stop];
        setText(fDest.v, v.state === VSTATE.TO_DEPOT ? 'Depot' : stop ? stationName(ctx, stop.station) : '-');
        setText(fSpeed.v, Math.round(toKmh(v.speed || 0)) + ' of ' + Math.round(toKmh(v.topSpeed || 0)) + ' km/h');
        const d = st.net.depots[v.depot];
        setText(depotBtn, d ? d.name : '-');

        loadM.set(ratio(v.loadN, v.capN));
        setText(loadText, num(v.loadN) + ' of ' + num(v.capN));
        syncLoad(loadByCargo(v), (e) => e[0], (e) => {
          const row = { el: cargoChip(e[0], '') };
          row.t = row.el.lastChild;
          return row;
        }, (row, e) => { const t = e[0] === 0 ? num(e[1]) + ' passengers' : unitText(e[0], e[1]) + ' ' + cargoName(e[0]).toLowerCase(); if (row._t !== t) { row._t = t; row.t.textContent = t; } });

        cond.set(v.condition, v.condition < 0.4 ? 'bad' : v.condition < 0.7 ? 'warn' : 'good');
        setText(fAge.v, ageText(v.age) + ' of ' + ageText(v.life));
        setClass(fAge.v, 'wb-neg', v.age > v.life);
        setText(fValue.v, money(Math.round(v.value)));
        setText(fKm.v, num(v.stats.km || 0) + ' km');
        setText(fBreak.v, String(v.stats.breakdowns || 0));
        auto.set(v.autoReplace);
        const stopped = v.state === VSTATE.IN_DEPOT || v.state === VSTATE.TO_DEPOT;
        setText(goBtn.lastChild, stopped ? 'Start' : 'Send to depot');
        setClass(followBtn, 'on', ctx.followed === id);
        for (let k = 0; k < 2; k++) {
          setText(stat.income[k], money(Math.round(v.stats.income[k] || 0)));
          setText(stat.cost[k], money(Math.round(v.stats.cost[k] || 0)));
          const p = vehicleProfit(v, k);
          setText(stat.profit[k], signedMoney(Math.round(p)));
          setClass(stat.profit[k], 'wb-neg', p < 0);
          setText(stat.carried[k], num(v.stats.carried[k] || 0));
        }
      }
      return { refresh, dispose() { if (ctx.followed === id) ctx.follow(0); } };
    },
  },

  depot: {
    title: 'Depot', width: 640, icon: 'depot',
    build(win, params, ctx) {
      const id = params.id;
      const d0 = ctx.state.net.depots[id];
      if (!d0) { win.dead = true; return null; }
      const mode = d0.mode;
      const isRail = mode === MODE.RAIL;
      const vapi = ctx.sim.api.vehicles;
      let tab = 'buy';
      let kind = isRail ? VKIND.LOCO : '';
      let picked = '';
      let consist = [];
      let cursor = -1;
      let count = 1;
      let lineId = params.line || 0;
      let catSig = '', consistSig = '';

      const tabBar = tabs([['buy', isRail ? 'Compose a train' : 'Buy vehicles'], ['home', 'In this depot']], tab, (t) => { tab = t; paintTabs(); refresh(); });
      const buyPane = h('div', { class: 'wb-pane' });
      const homePane = h('div', { class: 'wb-pane' });
      const paintTabs = () => { setShown(buyPane, tab === 'buy'); setShown(homePane, tab === 'home'); };

      // ---- catalogue (left)
      const kindSeg = isRail ? h('div', { class: 'wb-seg' }) : null;
      const kindBtns = [];
      if (isRail) {
        for (const [k, label] of [[VKIND.LOCO, 'Locomotives'], [VKIND.MU, 'Multiple units'], ['coach', 'Coaches'], [VKIND.WAGON, 'Wagons']]) {
          const b = h('button', { type: 'button', text: label, onclick: () => { kind = k; catSig = ''; refresh(); } });
          b._k = k; kindBtns.push(b); kindSeg.appendChild(b);
        }
      }
      const catBox = h('div', { class: 'wb-cat' });
      const syncCat = keyed(catBox);
      const catEmpty = empty('Nothing of this kind is on sale this year.');
      const sheet = h('div', { class: 'wb-sheet' });
      let sheetKey = '';

      // ---- order (right)
      const lineSel = select([], lineId, (v) => { lineId = Number(v); refresh(); });
      const qty = stepper(1, 20, 1, (v) => { count = v; refresh(); }, (v) => v + (v === 1 ? ' copy' : ' copies'));
      const total = h('b', { class: 'wb-total' });
      const reason = h('div', { class: 'wb-reason' });
      const buyBtn = button('Buy', () => buy(), { kind: 'primary', icon: 'coin' });

      // ---- consist builder (rail)
      const strip = h('div', { class: 'wb-consist' });
      const info = h('div', { class: 'wb-facts' });
      const consistTools = h('div', { class: 'wb-row wb-wrap' },
        iconButton('left', 'Move the selected unit forward', () => moveUnit(-1)),
        iconButton('right', 'Move the selected unit back', () => moveUnit(1)),
        button('Duplicate', () => { if (cursor >= 0 && consist.length < MAX_TRAIN_UNITS) { consist.splice(cursor, 0, consist[cursor]); cursor++; consistSig = ''; refresh(); } }, { icon: 'plus' }),
        button('Remove', () => { if (cursor >= 0) { consist.splice(cursor, 1); cursor = Math.min(cursor, consist.length - 1); consistSig = ''; refresh(); } }, { icon: 'minus' }),
        button('Clear', () => { consist = []; cursor = -1; consistSig = ''; refresh(); }, { icon: 'trash' }));
      function moveUnit(d) {
        const j = cursor + d;
        if (cursor < 0 || j < 0 || j >= consist.length) return;
        const t = consist[cursor]; consist[cursor] = consist[j]; consist[j] = t;
        cursor = j; consistSig = ''; refresh();
      }

      function units() { return isRail ? consist : picked ? [picked] : []; }
      function buy() {
        const u = units();
        if (!u.length) { ctx.toast(isRail ? 'Add a locomotive and wagons first' : 'Choose a model first', 'bad'); return; }
        const r = ctx.exec({ type: 'vehicle.buy', depot: id, units: u.slice(), line: lineId || undefined, count }, { sound: 'buy' });
        if (r.ok) {
          const n = r.vehicles ? r.vehicles.length : count;
          ctx.toast('Bought ' + n + (n === 1 ? ' vehicle' : ' vehicles') + (lineId ? ' for ' + ((ctx.state.lines[lineId] || {}).name || 'the line') : '. Assign a line to put it to work'), 'good', { sound: false });
          if (!lineId) { tab = 'home'; tabBar.set('home'); paintTabs(); }
        }
      }

      add(buyPane, [
        h('div', { class: 'wb-shop' },
          h('div', { class: 'wb-shop-left' }, kindSeg, catBox, catEmpty),
          h('div', { class: 'wb-shop-right' }, sheet)),
        isRail ? section('Train', strip, consistTools, info) : null,
        h('div', { class: 'wb-order' },
          h('div', { class: 'wb-row wb-wrap' }, h('span', { class: 'wb-dim', text: 'For line' }), lineSel, qty.el),
          h('div', { class: 'wb-row wb-between' }, h('div', null, total, reason), buyBtn))]);

      // ---- home pane
      const homeBox = h('div', { class: 'wb-homelist' });
      const syncHome = keyed(homeBox);
      const homeEmpty = empty('No vehicles are standing in this depot.');
      const homeInfo = h('div', { class: 'wb-dim wb-summary' });
      const removeBtn = button('Remove depot', async () => {
        const pre = ctx.sim.exec({ type: 'depot.remove', depot: id, dryRun: true });
        if (!pre.ok) { ctx.toast(errText(pre), 'bad'); return; }
        const yes = await ctx.confirm('Remove this depot? You get back ' + money(Math.max(0, -(pre.cost || 0))) + '.', { okText: 'Remove depot', danger: true });
        if (yes && ctx.exec({ type: 'depot.remove', depot: id }, { sound: 'bulldoze' }).ok) win.close();
      }, { icon: 'trash', kind: 'danger' });
      homePane.append(homeInfo, homeBox, homeEmpty, h('div', { class: 'wb-row wb-end' }, removeBtn));

      const name = h('b', { class: 'wb-title-text' });
      win.body.append(h('div', { class: 'wb-row wb-head' }, modeBadge(mode), name,
        iconButton('locate', 'Show on the map', () => { const d = ctx.state.net.depots[id]; if (d) ctx.jump(d.x, d.z); })), tabBar.el, buyPane, homePane);
      paintTabs();

      function catalogue(year) {
        let list = vapi.available(year, { mode });
        if (isRail) {
          list = list.filter((m) => (kind === 'coach' ? m.kind === VKIND.WAGON && m.classes === 1
            : kind === VKIND.WAGON ? m.kind === VKIND.WAGON && m.classes !== 1 : m.kind === kind));
        }
        return list;
      }

      function refresh() {
        const st = ctx.state;
        const d = st.net.depots[id];
        if (!d) { win.close(); return; }
        win.setTitle(d.name);
        setText(name, d.name);
        const year = st.calendar.year;

        if (tab === 'buy') {
          if (isRail) for (const b of kindBtns) setClass(b, 'on', b._k === kind);
          const sig = year + ':' + kind + ':' + st.company.inflation;
          if (sig !== catSig) {
            catSig = sig;
            const list = catalogue(year);
            if (!isRail && !list.some((m) => m.key === picked)) picked = list.length ? list[0].key : '';
            catRows = syncCat(list, (m) => m.key, (m) => {
              const row = { el: null };
              row.price = h('span', { class: 'wb-num' });
              row.el = h('button', { class: 'wb-catrow', type: 'button', onclick: () => {
                if (isRail) {
                  if (consist.length >= MAX_TRAIN_UNITS) { ctx.toast('A train can have at most ' + MAX_TRAIN_UNITS + ' units', 'bad'); return; }
                  consist.push(m.key); cursor = consist.length - 1; consistSig = '';
                  ctx.audio.play('click');
                } else picked = m.key;
                sheetKey = ''; hover = m.key;
                refresh();
              }, onpointerenter: () => { hover = m.key; if (isRail) paintSheet(); } },
              h('i', { class: 'wb-livery', style: 'background:' + css(m.color) }),
              h('span', { class: 'wb-catrow-main' }, h('b', { text: m.name }), h('span', { class: 'wb-dim', text: m.topSpeed + ' km/h, ' + capacityText(m).toLowerCase() })),
              row.price);
              return row;
            }, (row, m) => {
              setText(row.price, money(ctx.sim.money.price(m.price)));
            });
            setShown(catEmpty, list.length === 0);
          }
          for (const [key, row] of catRows) setClass(row.el, 'on', !isRail && key === picked);
          paintSheet();

          const lopts = [[0, 'No line yet']];
          for (const l of linesOfMode(st, mode)) lopts.push([l.id, l.name]);
          setOptions(lineSel, lopts, lineId);
          if (lineId && !st.lines[lineId]) lineId = 0;

          const u = units();
          let price = 0, problem = '';
          if (isRail) paintConsist(st);
          if (u.length) {
            if (isRail) {
              const ci = vapi.consistInfo(u);
              price = ci.price || 0;
              if (!ci.ok) problem = ci.error === 'limit' ? 'This train is too long.' : ci.error === 'not_available' ? 'A unit is no longer on sale.' : 'A train needs at least one locomotive or powered unit.';
            } else {
              const m = model(ctx, u[0]);
              price = m ? ctx.sim.money.price(m.price) : 0;
            }
            if (!problem) {
              const cb = vapi.canBuy(id, u, lineId || undefined);
              if (cb && !cb.ok) problem = errText(cb);
            }
            if (!problem && !ctx.sim.money.canAfford(price * count)) problem = 'Not enough money.';
          }
          setText(total, u.length ? money(price * count) : isRail ? 'Click units in the list to build a train' : '');
          setText(reason, problem);
          buyBtn.disabled = !u.length || !!problem;
          setText(buyBtn.lastChild, count > 1 ? 'Buy ' + count : 'Buy');
        } else {
          const here = [];
          for (let i = 1; i < st.vehicles.length; i++) {
            const v = st.vehicles[i];
            if (v && v.depot === id && v.state === VSTATE.IN_DEPOT) here.push(v);
            if (here.length >= 100) break;
          }
          setText(homeInfo, vapi.depotVehicleCount(id) + ' vehicles call this depot home, ' + here.length + ' are inside now.');
          syncHome(here, (v) => v.id, (v) => {
            const row = { el: null };
            row.name = h('button', { class: 'wb-link', type: 'button', onclick: () => ctx.open('vehicle', { id: v.id }) });
            row.model = h('span', { class: 'wb-dim wb-ell' });
            row.line = select([], v.line, (val) => ctx.exec({ type: 'vehicle.assign', vehicle: v.id, line: Number(val) }, { sound: 'click' }), 'wb-select-sm');
            row.el = h('div', { class: 'wb-homerow' }, h('div', { class: 'wb-lrow-main' }, row.name, row.model), row.line,
              iconButton('play', 'Start', () => ctx.exec({ type: 'vehicle.start', vehicle: v.id }, { sound: 'click' })),
              iconButton('coin', 'Sell', async () => {
                const cur = ctx.state.vehicles[v.id];
                if (cur && await ctx.confirm('Sell "' + cur.name + '" for ' + money(Math.round(cur.value)) + '?', { okText: 'Sell vehicle', danger: true })) ctx.exec({ type: 'vehicle.sell', vehicle: v.id }, { sound: 'cash' });
              }, 'wb-danger'));
            return row;
          }, (row, v) => {
            setText(row.name, v.name);
            setText(row.model, vehicleTitle(ctx, v));
            const o = [[0, 'No line']];
            for (const l of linesOfMode(st, mode)) o.push([l.id, l.name]);
            setOptions(row.line, o, v.line);
          });
          setShown(homeEmpty, here.length === 0);
        }
      }

      let hover = '';
      let catRows = new Map();
      function paintSheet() {
        const key = isRail ? (hover || consist[cursor] || '') : picked;
        if (key === sheetKey) return;
        sheetKey = key;
        modelSheet(ctx, sheet, model(ctx, key));
        if (!key) sheet.appendChild(h('p', { class: 'wb-dim', text: isRail ? 'Point at a unit to see its figures.' : 'Choose a model.' }));
      }
      function paintConsist(st) {
        const sig = consist.join(',') + ':' + cursor + ':' + lineId;
        if (sig === consistSig) return;
        consistSig = sig;
        clear(strip);
        if (!consist.length) strip.appendChild(h('span', { class: 'wb-dim', text: 'Empty. The first powered unit leads the train.' }));
        consist.forEach((k, i) => {
          const m = model(ctx, k);
          strip.appendChild(h('button', {
            class: 'wb-unit' + (i === cursor ? ' on' : '') + (m && m.power ? ' wb-unit-power' : ''), type: 'button',
            style: (m ? 'border-color:' + css(m.color) + ';' : '') + 'flex-grow:' + (m ? Math.max(6, m.lenM) : 10),
            tip: m ? m.name + ' - ' + capacityText(m) : k,
            onclick: () => { cursor = i; hover = ''; sheetKey = ''; consistSig = ''; refresh(); },
          }, m ? m.name : k));
        });
        clear(info);
        if (!consist.length) return;
        const ci = vapi.consistInfo(consist);
        const cap = [];
        for (let c = 0; c < CARGO_CLASS_COUNT; c++) if (ci.capacity && ci.capacity[c]) cap.push(ci.capacity[c] + ' ' + CARGO_CLASS_NAMES[c].toLowerCase());
        const rows = [
          ['Length', fix1(ci.lenM) + ' m (' + consist.length + ' of ' + MAX_TRAIN_UNITS + ' units)'],
          ['Weight empty', num(ci.weight) + ' t'],
          ['Power', num(ci.power) + ' kW, ' + num(ci.te) + ' kN'],
          ['Top speed', Math.round(ci.topSpeed) + ' km/h'],
          ['0 to 50 km/h', ci.accel > 0 ? Math.round(ci.accel) + ' s' : '-'],
          ['Carries', cap.join(', ') || 'Nothing'],
          ['Running cost', money(Math.round(ci.runCost || 0)) + ' per year'],
          ['Wire', ci.electric ? 'Needs electrified track' : 'Not needed'],
        ];
        for (const r of rows) info.appendChild(h('div', { class: 'wb-fact' }, h('span', { text: r[0] }), h('b', { text: r[1] })));
        const l = lineId ? st.lines[lineId] : null;
        if (l) {
          let shortest = Infinity, where = '';
          for (const s of l.stops) {
            const stn = st.net.stations[s.station];
            if (stn && stn.lenTiles * TILE < shortest) { shortest = stn.lenTiles * TILE; where = stn.name; }
          }
          if (ci.lenM > shortest) info.appendChild(h('div', { class: 'wb-banner wb-banner-bad', text: 'Longer than the ' + shortest + ' m platforms at ' + where + ': loading will be slow.' }));
        }
      }
      return { refresh, onParams(p) { if (p.line) lineId = p.line; } };
    },
  },
};
