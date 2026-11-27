// ui/windows/places - station, town and industry sheets.

import {
  CARGO, INDUSTRY_TYPES, STATION_TYPES, STATION_CARGO, AIRPORT_SIZES, MAX_INDUSTRY_LEVEL, TILE,
  ZONE_KEYS, consumersOf, producersOf, industryAvailable,
} from '../../sim/core/index.js';
import {
  h, add, clear, setText, setClass, setShown, icon, button, iconButton, editable, keyed, empty, toggle,
  money, num, pct, cargoChip, meter, fact, stepper, select, MODE_ICONS, ratio,
} from '../dom.js';
import { sparkLine } from '../widgets.js';
import { stationLink, lineTag, linesAt, errText, section, modeBadge, unitText } from '../parts.js';

const ZONE_LABEL = ['Homes', 'Shops and offices', 'Workshops'];

function chipList(box, ids, emptyText) {
  const sig = ids.join(',');
  if (box._sig === sig) return;
  box._sig = sig;
  clear(box);
  if (!ids.length) box.appendChild(h('span', { class: 'wb-dim', text: emptyText }));
  for (const c of ids) box.appendChild(cargoChip(c));
}

function stationKindText(s) {
  const t = STATION_TYPES[s.kind];
  if (s.kind === 'train_station') return s.size + (s.size === 1 ? ' platform, ' : ' platforms, ') + (s.lenTiles * TILE) + ' m' + (s.terminus ? ', terminus' : '');
  if (s.kind === 'truck_station') return 'Truck station, ' + s.size + ' bays';
  if (s.kind === 'harbour') return 'Harbour, ' + s.size + (s.size === 1 ? ' dock' : ' docks');
  if (s.kind === 'airport') return (AIRPORT_SIZES[s.size] || AIRPORT_SIZES[0]).name;
  return t ? t.name : s.kind;
}

export const placeWindows = {
  station: {
    title: 'Station', width: 440, icon: 'station',
    build(win, params, ctx) {
      const id = params.id;
      const s0 = ctx.state.net.stations[id];
      if (!s0) { win.dead = true; return null; }
      const sim = ctx.sim;
      let catchment = false;
      let slow = 9;
      const name = editable(s0.name, (v) => ctx.exec({ type: 'station.rename', station: id, name: v }));
      const eye = iconButton('eye', 'Show the area this station serves', () => {
        catchment = !catchment; setClass(eye, 'on', catchment); ctx.entities('setCatchment', catchment ? id : null);
      });
      const fKind = fact('Type');
      const fHandles = fact('Handles');
      const fCap = fact('Room per cargo', '', 'Units of each cargo that can wait here before the surplus is turned away');
      const rating = meter();
      const ratingText = h('span', { class: 'wb-dim' });
      const fMonth = fact('Last month', '', 'Arrived, left on vehicles, gave up waiting');

      const waitBox = h('div', { class: 'wb-waiting' });
      const syncWait = keyed(waitBox);
      const waitEmpty = empty('Nothing is waiting here.');
      const waitMore = h('div', { class: 'wb-dim' });
      const linesBox = h('div', { class: 'wb-chips' });
      const syncLines = keyed(linesBox);
      const linesEmpty = h('span', { class: 'wb-dim', text: 'No line calls here yet. Add this station to a line.' });
      const acceptsBox = h('div', { class: 'wb-chips' });
      const suppliesBox = h('div', { class: 'wb-chips' });

      // ---- extend
      const type = STATION_TYPES[s0.kind];
      const ext = { platforms: s0.size, length: s0.lenTiles, bays: s0.size, docks: s0.size, cargo: s0.cargo };
      const extRows = h('div', { class: 'wb-facts' });
      const extCost = h('span', { class: 'wb-dim' });
      const extBtn = button('Extend', () => {
        const r = ctx.exec(extendCmd(false), { sound: 'build' });
        if (r.ok) slow = 9;
      }, { kind: 'primary', icon: 'upgrade' });
      const addExt = (label, control) => { extRows.appendChild(h('div', { class: 'wb-fact' }, h('span', { text: label }), control)); };
      if (s0.kind === 'train_station') {
        const p = stepper(s0.size, type.platforms[1], s0.size, (v) => { ext.platforms = v; slow = 9; });
        const lens = type.lengths.filter((l) => l >= s0.lenTiles).map((l) => [l, (l * TILE) + ' m']);
        const l = select(lens, s0.lenTiles, (v) => { ext.length = Number(v); slow = 9; });
        addExt('Platforms', p.el); addExt('Platform length', l);
        if (s0.free) addExt('Lengthen at', select([['b', 'Far end'], ['a', 'Near end']], 'b', (v) => { ext.end = v; slow = 9; }));
      } else if (s0.kind === 'truck_station') {
        const b = stepper(s0.size, type.bays[1], s0.size, (v) => { ext.bays = v; slow = 9; });
        addExt('Bays', b.el);
      } else if (s0.kind === 'harbour') {
        const d = stepper(s0.size, type.docks[1], s0.size, (v) => { ext.docks = v; slow = 9; });
        addExt('Docks', d.el);
      } else if (s0.kind === 'airport') {
        addExt('Cargo terminal', toggle('Handle freight too', s0.cargo === STATION_CARGO.BOTH, (on) => { ext.cargo = on ? STATION_CARGO.BOTH : s0.cargo; slow = 9; }));
      }
      const canExtend = extRows.children.length > 0;
      function extendCmd(dryRun) {
        const s = ctx.state.net.stations[id];
        const cmd = { type: 'station.extend', station: id, dryRun };
        if (s.kind === 'train_station') { cmd.platforms = Math.max(ext.platforms, s.size); cmd.length = Math.max(ext.length, s.lenTiles); if (ext.end) cmd.end = ext.end; }
        else if (s.kind === 'truck_station') cmd.bays = Math.max(ext.bays, s.size);
        else if (s.kind === 'harbour') cmd.docks = Math.max(ext.docks, s.size);
        else if (s.kind === 'airport') cmd.cargo = ext.cargo;
        return cmd;
      }
      function extendChanged(s) {
        if (s.kind === 'train_station') return ext.platforms > s.size || ext.length > s.lenTiles;
        if (s.kind === 'truck_station') return ext.bays > s.size;
        if (s.kind === 'harbour') return ext.docks > s.size;
        if (s.kind === 'airport') return ext.cargo !== s.cargo;
        return false;
      }

      const removeBtn = button('Remove station', async () => {
        const pre = sim.exec({ type: 'station.remove', station: id, dryRun: true });
        if (!pre.ok) { ctx.toast(pre.error === 'in_use' ? 'Lines still call here. Remove this stop from them first.' : errText(pre), 'bad'); return; }
        const yes = await ctx.confirm('Remove this station? You get back ' + money(Math.max(0, -(pre.cost || 0))) + '.', { okText: 'Remove station', danger: true });
        if (yes && ctx.exec({ type: 'station.remove', station: id }, { sound: 'bulldoze' }).ok) win.close();
      }, { icon: 'trash', kind: 'danger' });

      add(win.body, [
        h('div', { class: 'wb-row wb-head' }, modeBadge(s0.mode), name, eye, iconButton('locate', 'Show on the map', () => { const s = ctx.state.net.stations[id]; if (s) ctx.jump(s.x, s.z); })),
        h('div', { class: 'wb-facts' }, fKind.el, fHandles.el, fCap.el, fMonth.el),
        h('div', { class: 'wb-row', tip: 'Frequent service, short waits and room on the platform raise the rating. A higher rating brings more passengers and freight.' }, h('span', { class: 'wb-dim', text: 'Rating' }), rating.el, ratingText),
        section('Waiting, by destination', waitBox, waitEmpty, waitMore),
        section('Lines calling here', linesBox, linesEmpty),
        section('Takes in', acceptsBox),
        section('Offers', suppliesBox),
        canExtend ? section('Extend', extRows, h('div', { class: 'wb-row wb-between' }, extCost, extBtn)) : null,
        h('div', { class: 'wb-row wb-end' }, removeBtn)]);

      function makeWait(e) {
        const row = { el: null };
        row.n = h('b', { class: 'wb-num' });
        row.to = stationLink(ctx, e.to);
        row.via = lineTag(ctx, null);
        row.el = h('div', { class: 'wb-waitrow' }, cargoChip(e.cargo), row.n, h('span', { class: 'wb-dim', text: 'to' }), row.to, row.via);
        return row;
      }

      function refresh() {
        const st = ctx.state;
        const s = st.net.stations[id];
        if (!s) { win.close(); return; }
        win.setTitle(s.name);
        name.set(s.name);
        setText(fKind.v, stationKindText(s));
        setText(fHandles.v, s.cargo === STATION_CARGO.PAX ? 'Passengers' : s.cargo === STATION_CARGO.CARGO ? 'Freight' : 'Passengers and freight');
        setText(fCap.v, num(s.capacity));
        const e = st.econ.stations[id];
        const r = e ? e.rating : 0;
        rating.set(r, r < 0.35 ? 'bad' : r < 0.6 ? 'warn' : 'good');
        setText(ratingText, pct(r));
        setText(fMonth.v, e ? num(e.lastIn) + ' in, ' + num(e.lastOut) + ' out, ' + num(e.lastLost) + ' lost' : '-');

        syncLines(linesAt(st, id), (l) => l.id, (l) => ({ el: lineTag(ctx, l) }), (row, l) => row.el.set(l));
        setShown(linesEmpty, linesBox.children.length === 0);

        // The aggregated waiting list and the catchment summary allocate: refresh them once a second.
        slow += 0.2;
        if (slow < 1) return;
        slow = 0;
        const list = sim.api.economy.stationWaiting(id) || [];
        list.sort((a, b) => a.cargo - b.cargo || b.n - a.n);
        const shown = list.length > 60 ? list.slice(0, 60) : list;
        syncWait(shown, (w) => w.cargo + ':' + w.to + ':' + w.line, makeWait, (row, w) => {
          setText(row.n, unitText(w.cargo, w.n));
          row.to.set(w.to);
          row.via.set(w.line ? st.lines[w.line] : null);
          setShown(row.via, !!w.line);
        });
        setShown(waitEmpty, list.length === 0);
        setText(waitMore, list.length > 60 ? 'and ' + (list.length - 60) + ' smaller groups' : '');
        const sc = sim.api.economy.stationCargo(id) || { accepts: [], supplies: [] };
        chipList(acceptsBox, sc.accepts || [], 'Nothing in reach consumes cargo.');
        chipList(suppliesBox, sc.supplies || [], 'Nothing in reach produces cargo.');

        if (canExtend) {
          const changed = extendChanged(s);
          let text = 'Choose a larger size.';
          if (changed) {
            const pre = sim.exec(extendCmd(true));
            text = pre.ok ? 'Costs ' + money(pre.cost || 0) : errText(pre);
            extBtn.disabled = !pre.ok;
          } else extBtn.disabled = true;
          setText(extCost, text);
        }
      }
      return { refresh, dispose() { if (catchment) ctx.entities('setCatchment', null); } };
    },
  },

  town: {
    title: 'Town', width: 420, icon: 'people',
    build(win, params, ctx) {
      const id = params.id;
      const t0 = ctx.state.towns[id];
      if (!t0) { win.dead = true; return null; }
      let slow = 9;
      const pop = h('b', { class: 'wb-big' });
      const rate = h('span', { class: 'wb-dim' });
      const hist = sparkLine(150, 36);
      const zones = h('div', { class: 'wb-facts' });
      const zoneV = ZONE_LABEL.map((label) => { const f = fact(label); zones.appendChild(f.el); return f.v; });
      const factors = [
        ['pax', 'Passenger service', 'Share of trips your lines carry, and how much of the town your stops cover', false],
        ['goods', 'Goods supplied', 'How well the goods the town asks for are delivered', false],
        ['reach', 'Reach', 'Other towns its people can travel to on your lines', false],
        ['emissions', 'Emissions', 'Smoke and exhaust around the town hold growth back', true],
        ['traffic', 'Road traffic', 'Crowded streets hold growth back; good public transport eases them', true],
      ].map(([key, label, tip, bad]) => {
        const m = meter();
        const v = h('span', { class: 'wb-num' });
        return { key, bad, m, v, el: h('div', { class: 'wb-factor', tip }, h('span', { text: label }), m.el, v) };
      });
      const fPax = fact('Trips last month', '', 'Trips carried to their destination, of all trips people wanted to make');
      const fRating = fact('Service rating');
      const demandBox = h('div', { class: 'wb-demand' });
      const syncDemand = keyed(demandBox);
      const connBox = h('div', { class: 'wb-conn' });
      const syncConn = keyed(connBox);
      const connEmpty = h('span', { class: 'wb-dim', text: 'No passenger line reaches another town yet.' });
      const stBox = h('div', { class: 'wb-chips' });
      const syncSt = keyed(stBox);
      const stEmpty = h('span', { class: 'wb-dim', text: 'No stations here.' });

      win.body.append(
        h('div', { class: 'wb-row wb-head wb-between' },
          h('div', null, pop, h('span', { class: 'wb-dim', text: ' residents' }), h('div', null, rate)),
          h('div', { class: 'wb-row' }, hist, iconButton('locate', 'Show on the map', () => { const t = ctx.state.towns[id]; if (t) ctx.jump((t.tx + 0.5) * TILE, (t.ty + 0.5) * TILE); }))),
        zones,
        section('What drives growth', factors.map((f) => f.el)),
        h('div', { class: 'wb-facts' }, fPax.el, fRating.el),
        section('Goods wanted', demandBox),
        section('Connections', connBox, connEmpty),
        section('Stations', stBox, stEmpty));

      function refresh() {
        const st = ctx.state;
        const t = st.towns[id];
        if (!t) { win.close(); return; }
        win.setTitle(t.name);
        setText(pop, num(t.pop));
        const g = t.growth || {};
        const r = (g.rate || 0) * 100;
        setText(rate, r > 0.005 ? 'Growing ' + r.toFixed(2) + '% a month' : r < -0.005 ? 'Shrinking ' + (-r).toFixed(2) + '% a month' : 'Not growing');
        setClass(rate, 'wb-neg', r < -0.005);
        hist.set((t.history || []).concat(t.pop));
        for (let z = 0; z < 3; z++) setText(zoneV[z], num(t.zoneCount ? t.zoneCount[z] : 0));
        for (const f of factors) {
          const v = g[f.key] || 0;
          f.m.set(v, f.bad ? (v > 0.5 ? 'bad' : v > 0.25 ? 'warn' : 'good') : (v < 0.25 ? 'bad' : v < 0.5 ? 'warn' : 'good'));
          setText(f.v, pct(v));
        }
        setText(fPax.v, num(t.lastPaxMoved) + ' of ' + num(t.lastPaxMade));
        setText(fRating.v, pct(t.rating));

        syncDemand(t.demand || [], (d) => d.cargo, (d) => {
          const row = { el: null, m: meter() };
          row.t = h('span', { class: 'wb-num' });
          row.el = h('div', { class: 'wb-factor', tip: 'Delivered this month of the monthly need. The bar is the smoothed satisfaction.' }, cargoChip(d.cargo), row.m.el, row.t);
          return row;
        }, (row, d) => {
          row.m.set(d.sat, d.sat < 0.25 ? 'bad' : d.sat < 0.6 ? 'warn' : 'good');
          setText(row.t, num(d.got) + ' / ' + num(d.need));
        });
        if (!(t.demand && t.demand.length) && !demandBox._e) { demandBox._e = true; demandBox.appendChild(h('span', { class: 'wb-dim', text: 'This town asks for nothing yet.' })); }

        slow += 0.2;
        if (slow < 1) return;
        slow = 0;
        const conns = (ctx.sim.api.economy.connections(id) || []).slice(0, 40);
        syncConn(conns, (c) => c.town + ':' + c.line, (c) => {
          const row = { el: null };
          row.town = h('button', { class: 'wb-link', type: 'button', onclick: () => ctx.show({ kind: 'town', id: c.town }) });
          row.line = lineTag(ctx, null);
          row.el = h('div', { class: 'wb-connrow' }, h('span', { class: 'wb-mode wb-mode-' + c.mode }, icon(MODE_ICONS[c.mode] || 'road')), row.town, row.line);
          return row;
        }, (row, c) => {
          const o = st.towns[c.town];
          setText(row.town, o ? o.name + ' (' + num(o.pop) + ')' : '-');
          row.line.set(st.lines[c.line] || null);
        });
        setShown(connEmpty, conns.length === 0);
        const here = [];
        for (let i = 1; i < st.net.stations.length; i++) { const s = st.net.stations[i]; if (s && s.town === id) here.push(s.id); }
        syncSt(here, (sid) => sid, (sid) => ({ el: stationLink(ctx, sid) }), (row, sid) => row.el.set(sid));
        setShown(stEmpty, here.length === 0);
      }
      return { refresh };
    },
  },

  industry: {
    title: 'Industry', width: 430, icon: 'depot',
    build(win, params, ctx) {
      const id = params.id;
      const i0 = ctx.state.industries[id];
      if (!i0) { win.dead = true; return null; }
      const def = INDUSTRY_TYPES[i0.type];
      const climate = ctx.state.world.climate;
      let slow = 9;
      const pips = h('span', { class: 'wb-pips' });
      for (let i = 0; i < MAX_INDUSTRY_LEVEL; i++) pips.appendChild(h('i'));
      const trend = h('span', { class: 'wb-tag' });
      const shipped = meter();
      const shippedT = h('span', { class: 'wb-num' });
      const supplied = meter();
      const suppliedT = h('span', { class: 'wb-num' });
      const hint = h('p', { class: 'wb-dim' });

      const ioRow = (c, label) => {
        const row = { el: null, a: h('td', { class: 'wb-num' }), b: h('td', { class: 'wb-num' }), c: h('td', { class: 'wb-num' }) };
        row.el = h('tr', null, h('th', null, cargoChip(c), label ? h('span', { class: 'wb-dim', text: ' ' + label }) : null), row.a, row.b, row.c);
        return row;
      };
      const outs = def.outputs.map((o) => ioRow(o.cargo));
      const ins = def.inputs.map((o) => ioRow(o.cargo)).concat(def.optional.map((o) => ioRow(o.cargo, 'optional, +' + Math.round(o.boost * 100) + '% output')));

      const year = ctx.state.calendar.year;
      const names = (ids) => ids.filter((t) => industryAvailable(t, climate, year)).map((t) => INDUSTRY_TYPES[t].name);
      const chain = h('div', { class: 'wb-chain' });
      for (const o of def.outputs) {
        const users = names(consumersOf(o.cargo));
        const z = CARGO[o.cargo].townZone;
        if (z >= 0) users.push('towns (' + ZONE_KEYS[z] + ' districts)');
        chain.appendChild(h('p', null, cargoChip(o.cargo), ' goes to ' + (users.join(', ') || 'no one in this region') + '.'));
      }
      for (const o of def.inputs.concat(def.optional)) {
        chain.appendChild(h('p', null, cargoChip(o.cargo), ' comes from ' + (names(producersOf(o.cargo)).join(', ') || 'no one in this region') + '.'));
      }
      const stBox = h('div', { class: 'wb-chips' });
      const syncSt = keyed(stBox);
      const stEmpty = h('span', { class: 'wb-dim', text: 'No freight station covers this site. Build one within reach and add it to a line.' });

      add(win.body, [
        h('div', { class: 'wb-row wb-head wb-between' },
          h('div', null, h('b', { class: 'wb-title-text', text: def.name }), h('div', { class: 'wb-row' }, h('span', { class: 'wb-dim', text: 'Level' }), pips, trend)),
          iconButton('locate', 'Show on the map', () => { const n = ctx.state.industries[id]; if (n) ctx.jump(n.x, n.z); })),
        section('Produces', h('table', { class: 'wb-table' },
          h('thead', null, h('tr', null, h('th'), h('th', { class: 'wb-num', text: 'Made last month' }), h('th', { class: 'wb-num', text: 'Shipped' }), h('th', { class: 'wb-num', text: 'In stock' }))),
          h('tbody', null, outs.map((r) => r.el))),
          h('div', { class: 'wb-factor', tip: 'Share of the output that left on your vehicles' }, h('span', { text: 'Shipped' }), shipped.el, shippedT)),
        ins.length ? section('Needs', h('table', { class: 'wb-table' },
          h('thead', null, h('tr', null, h('th'), h('th', { class: 'wb-num', text: 'Got last month' }), h('th', { class: 'wb-num', text: 'This month' }), h('th', { class: 'wb-num', text: 'In stock' }))),
          h('tbody', null, ins.map((r) => r.el))),
          h('div', { class: 'wb-factor', tip: 'How well the required inputs are supplied' }, h('span', { text: 'Supplied' }), supplied.el, suppliedT)) : null,
        hint,
        section('Supply chain', chain),
        section('Stations in reach', stBox, stEmpty)]);

      function refresh() {
        const st = ctx.state;
        const n = st.industries[id];
        if (!n) { win.close(); return; }
        win.setTitle(n.name);
        for (let i = 0; i < pips.children.length; i++) setClass(pips.children[i], 'on', i < n.level);
        setText(trend, n.trend > 0 ? 'Growing' : n.trend < 0 ? 'Shrinking' : 'Steady');
        const tone = n.trend > 0 ? 'good' : n.trend < 0 ? 'bad' : 'dim';
        if (trend._tone !== tone) { trend._tone = tone; trend.className = 'wb-tag wb-tone-' + tone; }
        outs.forEach((r, i) => {
          setText(r.a, num(n.lastMade[i] || 0));
          setText(r.b, num(n.lastSent[i] || 0));
          setText(r.c, num(n.outStock[i] || 0));
        });
        ins.forEach((r, i) => {
          setText(r.a, num(n.lastGot[i] || 0));
          setText(r.b, num(n.got[i] || 0));
          setText(r.c, num(n.inStock[i] || 0));
        });
        shipped.set(n.shipped, n.shipped < 0.2 ? 'bad' : n.shipped < 0.7 ? 'warn' : 'good');
        setText(shippedT, pct(n.shipped));
        supplied.set(n.supplied, n.supplied < 0.3 ? 'bad' : n.supplied < 0.7 ? 'warn' : 'good');
        setText(suppliedT, pct(n.supplied));
        const needIn = def.inputs.length > 0;
        setText(hint, n.level >= MAX_INDUSTRY_LEVEL ? 'Working at its highest level.'
          : n.shipped >= 0.7 && (!needIn || n.supplied >= 0.7) ? 'On course to grow: keep this up for about a year.'
            : 'Grows after about a year with at least 70% of its output shipped' + (needIn ? ' and 70% of its inputs supplied.' : '.') + ' Shrinks when under 20% is shipped for long.');

        slow += 0.2;
        if (slow < 1) return;
        slow = 0;
        const seen = new Set();
        const net = ctx.sim.api.network;
        for (let y = 0; y < n.h; y++) for (let x = 0; x < n.w; x++) {
          const ids = net.stationsCovering(n.tx + x, n.ty + y);
          for (let k = 0; k < ids.length; k++) {
            const s = st.net.stations[ids[k]];
            if (s && s.cargo !== STATION_CARGO.PAX) seen.add(ids[k]);
          }
        }
        const here = Array.from(seen);
        syncSt(here, (sid) => sid, (sid) => ({ el: stationLink(ctx, sid) }), (row, sid) => row.el.set(sid));
        setShown(stEmpty, here.length === 0);
      }
      return { refresh };
    },
  },
};

