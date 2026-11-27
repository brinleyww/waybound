// ui/windows/lines - the line manager and the single-line editor.

import { MODE, MODE_NAMES, MODE_COUNT } from '../../sim/core/index.js';
import {
  h, clear, setText, setClass, setShown, setTone, icon, button, iconButton, select, setOptions, toggle, editable, keyed, empty,
  money, signedMoney, num, css, daysOf, daysText, fix1, MODE_ICONS, fact,
} from '../dom.js';
import { virtualList, swatches, sparkBars, LINE_COLORS } from '../widgets.js';
import {
  LOAD_OPTIONS, UNLOAD_OPTIONS, STATE_TONE, stateName, lineProfit, stationFitsMode, stationLink, modeBadge,
  depotsOfMode, linesOfMode, modeYear, section, model, capacityText,
} from '../parts.js';

function headwayText(state, line) {
  if (!line.vehicles.length) return 'No vehicles';
  if (!(line.headway > 0)) return 'Measuring';
  return 'Every ' + daysText(daysOf(state, line.headway));
}

function nextColor(state) {
  let n = 0;
  for (let i = 1; i < state.lines.length; i++) if (state.lines[i]) n++;
  return LINE_COLORS[n % LINE_COLORS.length];
}

export function createLine(ctx, mode) {
  const state = ctx.state;
  if (state.calendar.year < modeYear(mode)) { ctx.toast(MODE_NAMES[mode] + ' transport starts in ' + modeYear(mode), 'bad'); return; }
  const r = ctx.exec({ type: 'line.create', mode, color: nextColor(state) }, { sound: 'success' });
  if (r.ok && r.line) ctx.open('line', { id: r.line });
}

export const linesWindows = {
  lines: {
    title: 'Lines', width: 560, icon: 'lines',
    build(win, params, ctx) {
      let mode = -1;
      let overlay = false;
      let listSig = '';
      const filter = h('div', { class: 'wb-seg' });
      const filterBtns = [];
      const addFilter = (m, label, ico) => {
        const b = h('button', { type: 'button', tip: label, onclick: () => { mode = m; listSig = ''; paintFilter(); refresh(); } }, ico ? icon(ico) : label);
        b._m = m; filterBtns.push(b); filter.appendChild(b);
      };
      const paintFilter = () => { for (const b of filterBtns) setClass(b, 'on', b._m === mode); };
      addFilter(-1, 'All');
      for (let m = 0; m < MODE_COUNT; m++) addFilter(m, MODE_NAMES[m] + ' lines', MODE_ICONS[m]);
      paintFilter();

      const mapToggle = toggle('Show on map', false, (on) => { overlay = on; ctx.entities('setLineOverlay', on ? 'all' : null); }, 'Draw every line as a coloured ribbon');
      const newRow = h('div', { class: 'wb-row wb-newline' }, h('span', { class: 'wb-dim', text: 'New line' }));
      for (let m = 0; m < MODE_COUNT; m++) {
        newRow.appendChild(button(MODE_NAMES[m], () => createLine(ctx, m), { icon: MODE_ICONS[m], tip: 'Create a ' + MODE_NAMES[m].toLowerCase() + ' line' }));
      }
      const summary = h('div', { class: 'wb-dim wb-summary' });
      const none = empty('No lines yet. A line is an ordered list of stops that vehicles serve in a loop. Create one above, add two stops, then buy vehicles for it.');

      const list = virtualList({
        rowH: 46, height: 368,
        create() {
          const row = { el: null, line: null };
          row.dot = h('i', { class: 'wb-linedot wb-linedot-lg' });
          row.name = h('b', { class: 'wb-ell' });
          row.sub = h('span', { class: 'wb-dim wb-ell' });
          row.mode = h('span', { class: 'wb-mode' });
          row.warn = h('span', { class: 'wb-warn', tip: 'Some stops are not connected: vehicles wait in the depot' }, icon('warn'));
          row.count = h('output');
          row.freq = h('span', { class: 'wb-num' });
          row.profit = h('span', { class: 'wb-num' });
          const bump = (d) => (e) => {
            e.stopPropagation();
            const l = row.line;
            if (!l) return;
            if (!l.vehicles.length && d > 0) { ctx.open('line', { id: l.id }); return; }
            ctx.exec({ type: 'line.setVehicleCount', line: l.id, count: Math.max(0, l.vehicles.length + d) }, { sound: d > 0 ? 'buy' : 'click' });
          };
          row.el = h('div', { class: 'wb-lrow', onclick: () => { if (row.line) ctx.open('line', { id: row.line.id }); } },
            row.dot,
            h('div', { class: 'wb-lrow-main' }, h('div', { class: 'wb-row' }, row.name, row.warn), row.sub),
            row.mode,
            h('div', { class: 'wb-stepper wb-stepper-sm', tip: 'Vehicles on this line' },
              h('button', { type: 'button', 'aria-label': 'Remove a vehicle', onclick: bump(-1) }, icon('minus')), row.count,
              h('button', { type: 'button', 'aria-label': 'Add a vehicle', onclick: bump(1) }, icon('plus'))),
            row.freq, row.profit);
          return row;
        },
        update(row, l) {
          row.line = l;
          if (row._col !== l.color) { row._col = l.color; row.dot.style.background = css(l.color); }
          setText(row.name, l.name);
          setText(row.sub, l.stops.length + ' stops');
          if (row._mode !== l.mode) { row._mode = l.mode; clear(row.mode).appendChild(icon(MODE_ICONS[l.mode])); row.mode.className = 'wb-mode wb-mode-' + l.mode; }
          setShown(row.warn, !l.valid && l.stops.length > 0);
          setText(row.count, String(l.vehicles.length));
          setText(row.freq, headwayText(ctx.state, l));
          const p = lineProfit(l);
          setText(row.profit, signedMoney(Math.round(p)));
          setClass(row.profit, 'wb-neg', p < 0);
        },
      });

      win.body.append(h('div', { class: 'wb-row wb-between' }, filter, mapToggle), newRow, summary,
        h('div', { class: 'wb-lhead wb-dim' }, h('span', { text: 'Line' }), h('span', { text: 'Vehicles' }), h('span', { text: 'Frequency' }), h('span', { text: 'Profit this year' })),
        list.el, none);

      function refresh() {
        const state = ctx.state;
        const sig = state.ver.lines + ':' + mode + ':' + state.lines.length;
        if (sig !== listSig) {
          listSig = sig;
          const items = linesOfMode(state, mode);
          list.setItems(items);
          setShown(list.el, items.length > 0);
          setShown(none, items.length === 0);
          let veh = 0, bad = 0;
          for (const l of items) { veh += l.vehicles.length; if (!l.valid && l.stops.length) bad++; }
          setText(summary, items.length + (items.length === 1 ? ' line, ' : ' lines, ') + veh + ' vehicles' + (bad ? ', ' + bad + ' not connected' : ''));
        } else list.refresh();
      }
      return { refresh, dispose() { if (overlay) ctx.entities('setLineOverlay', null); } };
    },
  },

  line: {
    title: 'Line', width: 500, icon: 'lines',
    build(win, params, ctx) {
      const id = params.id;
      const line0 = ctx.state.lines[id];
      if (!line0) { win.dead = true; return null; }

      const swatch = h('button', { class: 'wb-swatch-btn', type: 'button', tip: 'Line colour', onclick: () => palette.classList.toggle('wb-hidden') });
      const palette = swatches(line0.color, (c) => { ctx.exec({ type: 'line.setColor', line: id, color: c }); palette.classList.add('wb-hidden'); });
      palette.classList.add('wb-hidden');
      const name = editable(line0.name, (v) => ctx.exec({ type: 'line.rename', line: id, name: v }));
      const overlayBtn = iconButton('eye', 'Show this line on the map', () => {
        shown = !shown; setClass(overlayBtn, 'on', shown); ctx.entities('setLineOverlay', shown ? [id] : null);
      });
      let shown = false;
      const del = iconButton('trash', 'Delete line', async () => {
        const l = ctx.state.lines[id];
        if (!l) return;
        const okDel = await ctx.confirm('Delete "' + l.name + '"? Its ' + l.vehicles.length + ' vehicles return to their depots without a line.', { okText: 'Delete line', danger: true });
        if (okDel && ctx.exec({ type: 'line.delete', line: id }).ok) win.close();
      }, 'wb-danger');

      const status = h('div', { class: 'wb-banner' });
      const fFreq = fact('Frequency', '', 'Time between departures at each stop');
      const fTrip = fact('Round trip');
      const fCap = fact('Capacity per vehicle');
      const fVeh = fact('Vehicles');

      // ---- stops
      const stopsBox = h('ol', { class: 'wb-stops' });
      const syncStops = keyed(stopsBox);
      const addSel = select([], '', (v) => {
        if (!v) return;
        ctx.exec({ type: 'line.addStop', line: id, station: Number(v) }, { sound: 'click' });
        addSel.value = '';
      });
      const pickBtn = button('Pick stops on the map', () => ctx.pickStops(ctx.picking && ctx.picking.line === id ? 0 : id), { icon: 'locate', tip: 'Click stations in the world to append them to this line' });
      const stopsEmpty = empty('This line has no stops. Add at least two to make a route.');

      function makeStop() {
        const row = { el: null, index: 0 };
        row.n = h('span', { class: 'wb-stop-n' });
        row.link = stationLink(ctx, 0);
        row.term = select([], -1, (v) => ctx.exec({ type: 'line.setStop', line: id, index: row.index, terminal: Number(v) }), 'wb-select-sm');
        row.term.dataset.tip = 'Platform or bay to use';
        row.load = select(LOAD_OPTIONS, 0, (v) => ctx.exec({ type: 'line.setStop', line: id, index: row.index, load: Number(v) }), 'wb-select-sm');
        row.unload = select(UNLOAD_OPTIONS, 0, (v) => ctx.exec({ type: 'line.setStop', line: id, index: row.index, unload: Number(v) }), 'wb-select-sm');
        row.leg = h('span', { class: 'wb-dim wb-stop-leg' });
        row.el = h('li', { class: 'wb-stop' },
          row.n,
          h('div', { class: 'wb-stop-main' },
            h('div', { class: 'wb-row wb-between' }, row.link,
              h('span', { class: 'wb-row wb-tight' },
                iconButton('up', 'Earlier', () => ctx.exec({ type: 'line.moveStop', line: id, from: row.index, to: row.index - 1 })),
                iconButton('down', 'Later', () => ctx.exec({ type: 'line.moveStop', line: id, from: row.index, to: row.index + 1 })),
                iconButton('close', 'Remove stop', () => ctx.exec({ type: 'line.removeStop', line: id, index: row.index })))),
            h('div', { class: 'wb-row wb-wrap' }, row.term, row.load, row.unload),
            row.leg));
        return row;
      }

      // ---- vehicles
      const countOut = h('output');
      const bump = (d) => () => {
        const l = ctx.state.lines[id];
        if (!l) return;
        if (!l.vehicles.length && d > 0) { buyFirst(); return; }
        ctx.exec({ type: 'line.setVehicleCount', line: id, count: Math.max(0, l.vehicles.length + d) }, { sound: d > 0 ? 'buy' : 'click' });
      };
      const counter = h('div', { class: 'wb-stepper' },
        h('button', { type: 'button', 'aria-label': 'Remove a vehicle', onclick: bump(-1) }, icon('minus')), countOut,
        h('button', { type: 'button', 'aria-label': 'Add a vehicle', onclick: bump(1) }, icon('plus')));
      const depotSel = select([], '', () => refresh());
      const modelSel = select([], '', () => refresh());
      const firstPrice = h('span', { class: 'wb-dim' });
      const firstBtn = button('Buy first vehicle', () => buyFirst(), { kind: 'primary', icon: 'coin' });
      const openDepot = button('Open the depot', () => { const d = Number(depotSel.value); if (d) ctx.open('depot', { id: d, line: id }); }, { icon: 'depot' });
      const firstBox = h('div', { class: 'wb-first' });
      const autoRep = toggle('Replace vehicles automatically at the end of their life', line0.autoReplace, (on) => ctx.exec({ type: 'line.setAutoReplace', line: id, on }));
      const vehBox = h('div', { class: 'wb-vehchips' });
      const syncVeh = keyed(vehBox);
      const allVeh = button('All vehicles of this line', () => ctx.open('vehicles', { line: id }), { icon: 'vehicles' });

      function buyFirst() {
        const l = ctx.state.lines[id];
        const depot = Number(depotSel.value);
        if (!depot) { ctx.toast('Build a ' + MODE_NAMES[l.mode].toLowerCase() + ' depot first, connected to this line', 'bad'); return; }
        if (l.mode === MODE.RAIL) { ctx.open('depot', { id: depot, line: id }); return; }
        if (!modelSel.value) { ctx.toast('No vehicle model is available for this line yet', 'bad'); return; }
        ctx.exec({ type: 'line.setVehicleCount', line: id, count: 1, depot, units: [modelSel.value] }, { sound: 'buy' });
      }

      // ---- statistics
      const stat = {};
      const statRow = (label, key) => {
        stat[key] = [h('td', { class: 'wb-num' }), h('td', { class: 'wb-num' })];
        return h('tr', null, h('th', { text: label }), stat[key][0], stat[key][1]);
      };
      const statTable = h('table', { class: 'wb-table' },
        h('thead', null, h('tr', null, h('th'), h('th', { class: 'wb-num', text: 'This year' }), h('th', { class: 'wb-num', text: 'Last year' }))),
        h('tbody', null, statRow('Income', 'income'), statRow('Running cost', 'cost'), statRow('Profit', 'profit'), statRow('Carried', 'carried')));
      const spark = sparkBars(200, 40);

      win.body.append(
        h('div', { class: 'wb-row wb-head' }, swatch, name, modeBadge(line0.mode), overlayBtn, del),
        palette, status,
        h('div', { class: 'wb-facts' }, fFreq.el, fTrip.el, fCap.el, fVeh.el),
        section('Stops', stopsBox, stopsEmpty, h('div', { class: 'wb-row wb-wrap' }, pickBtn, addSel)),
        section('Vehicles', h('div', { class: 'wb-row wb-between' }, counter, allVeh), firstBox, vehBox, autoRep),
        section('Results', statTable, h('div', { class: 'wb-row wb-between' }, h('span', { class: 'wb-dim', text: 'Profit, last 12 months' }), spark)));
      firstBox.append(h('p', { class: 'wb-dim', text: 'Choose where the first vehicle is bought. More copies are added with the + button.' }),
        h('div', { class: 'wb-row wb-wrap' }, depotSel, modelSel), h('div', { class: 'wb-row wb-wrap' }, firstBtn, openDepot, firstPrice));

      function refresh() {
        const state = ctx.state;
        const l = state.lines[id];
        if (!l) { win.close(); return; }
        win.setTitle(l.name);
        name.set(l.name);
        if (swatch._c !== l.color) { swatch._c = l.color; swatch.style.background = css(l.color); palette.set(l.color); stopsBox.style.setProperty('--line', css(l.color)); }

        // status banner
        let text = '', tone = 'info';
        if (l.stops.length < 2) text = 'Add at least two stops.';
        else if (!l.valid) { text = 'Some stops are not connected for this kind of vehicle. Vehicles wait in the depot until every leg has a route.'; tone = 'bad'; }
        else if (!l.vehicles.length) text = 'The route is ready. Buy a vehicle to start the service.';
        setText(status, text);
        setShown(status, !!text);
        setTone(status, 'wb-banner wb-banner-' + tone);

        setText(fFreq.v, headwayText(state, l));
        setText(fTrip.v, l.roundTrip > 0 ? daysText(daysOf(state, l.roundTrip)) : '-');
        setText(fCap.v, l.capacity > 0 ? num(l.capacity) + ' units' : '-');
        setText(fVeh.v, String(l.vehicles.length));

        // stops
        const net = state.net;
        syncStops(l.stops, (s, i) => i + ':' + s.station, makeStop, (row, s, i) => {
          row.index = i;
          setText(row.n, String(i + 1));
          row.link.set(s.station);
          const st = net.stations[s.station];
          const terms = [[-1, 'Any free']];
          if (st) for (let t = 0; t < st.terminals.length; t++) terms.push([t, (l.mode === MODE.RAIL ? 'Platform ' : l.mode === MODE.AIR ? 'Gate ' : l.mode === MODE.WATER ? 'Dock ' : 'Bay ') + (t + 1)]);
          setOptions(row.term, terms, s.terminal);
          setShown(row.term, terms.length > 2);
          setOptions(row.load, LOAD_OPTIONS, s.load);
          setOptions(row.unload, UNLOAD_OPTIONS, s.unload);
          const d = l.legDist && l.legDist[i], t = l.legTime && l.legTime[i];
          setText(row.leg, l.stops.length < 2 ? '' : d > 0 ? 'Next leg ' + fix1(d / 1000) + ' km' + (t > 0 ? ', ' + daysText(daysOf(state, t)) : '') : 'No route to the next stop');
          setClass(row.leg, 'wb-neg', l.stops.length >= 2 && !(d > 0));
        });
        setShown(stopsEmpty, l.stops.length === 0);
        setClass(pickBtn, 'on', !!ctx.picking && ctx.picking.line === id);

        const opts = [['', 'Add a station...']];
        for (let i = 1; i < net.stations.length; i++) { const s = net.stations[i]; if (s && stationFitsMode(s, l.mode)) opts.push([s.id, s.name]); }
        if (opts.length === 1) opts[0][1] = 'No ' + MODE_NAMES[l.mode].toLowerCase() + ' stations built yet';
        setOptions(addSel, opts);

        // vehicles
        setText(countOut, String(l.vehicles.length));
        autoRep.set(l.autoReplace);
        const none = l.vehicles.length === 0;
        setShown(firstBox, none);
        setShown(vehBox, !none);
        setShown(allVeh, l.vehicles.length > 8);
        if (none) {
          const depots = depotsOfMode(state, l.mode);
          setOptions(depotSel, depots.length ? depots.map((d) => [d.id, d.name]) : [['', 'No ' + MODE_NAMES[l.mode].toLowerCase() + ' depot yet']], depotSel.value || (depots[0] && depots[0].id));
          const isRail = l.mode === MODE.RAIL;
          setShown(modelSel, !isRail);
          setShown(openDepot, depots.length > 0);
          setText(firstBtn.lastChild, isRail ? 'Compose a train' : 'Buy first vehicle');
          if (!isRail) {
            const models = ctx.sim.api.vehicles.available(state.calendar.year, { mode: l.mode });
            setOptions(modelSel, models.length ? models.map((m) => [m.key, m.name + ' - ' + capacityText(m)]) : [['', 'Nothing available yet']], modelSel.value || (models[0] && models[0].key));
            const m = model(ctx, modelSel.value);
            setText(firstPrice, m ? money(ctx.sim.money.price(m.price)) : '');
          } else setText(firstPrice, '');
        } else {
          syncVeh(l.vehicles.slice(0, 8), (v) => v, (vid) => {
            const row = { el: null };
            row.t = h('span');
            row.s = h('i', { class: 'wb-pip' });
            row.el = h('button', { class: 'wb-vehchip', type: 'button', onclick: () => ctx.open('vehicle', { id: vid }) }, row.s, row.t);
            return row;
          }, (row, vid) => {
            const v = state.vehicles[vid];
            setText(row.t, v ? v.name : 'Sold');
            const tone = v ? STATE_TONE[v.state] : 'dim';
            if (row._tone !== tone) { row._tone = tone; row.s.className = 'wb-pip wb-tone-' + tone; row.el.dataset.tip = v ? stateName(v.state) : ''; }
          });
        }

        // statistics
        for (let k = 0; k < 2; k++) {
          setText(stat.income[k], money(Math.round(l.stats.income[k] || 0)));
          setText(stat.cost[k], money(Math.round(l.stats.cost[k] || 0)));
          const p = lineProfit(l, k);
          setText(stat.profit[k], signedMoney(Math.round(p)));
          setClass(stat.profit[k], 'wb-neg', p < 0);
          setText(stat.carried[k], num(l.stats.carried[k] || 0));
        }
        spark.set(l.stats.months || []);
      }
      return {
        refresh,
        dispose() {
          if (shown) ctx.entities('setLineOverlay', null);
          if (ctx.picking && ctx.picking.line === id) ctx.pickStops(0);
        },
      };
    },
  },
};
