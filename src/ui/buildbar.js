// ui/buildbar - the build toolbar: one tab per transport mode plus terrain and bulldozer, each with an
// era-gated menu of things to build, their prices, and the options of the active tool.
// Menus call app.tools.setTool / setOption; the highlighted item follows the 'tool:changed' bus event.
// Once a thing is chosen the menu folds down to a strip with just that tool's options, so it does not
// cover the ground being built on; the tab (or the strip's arrow) unfolds it again.

import {
  MODE, ROAD_TYPES, RAIL_TYPES, BRIDGE_TYPES, STATION_TYPES, AIRPORT_SIZES, DEPOT_TYPES, STATION_CARGO, TRAM, SIGNAL_COST,
  BUS_LANE_YEAR, BUS_LANE_COST, TRAM_TRACK_YEAR, TRAM_TRACK_COST, TRAM_WIRE_YEAR, TRAM_WIRE_COST, CATENARY_YEAR, CATENARY_COST,
  AIRPORT_CARGO_TERMINAL_COST, EARTHWORK_COST, TILE, TUNNEL,
} from '../sim/core/index.js';
import { h, clear, setClass, setShown, icon, iconButton, button, toggle, select, setOptions, stepper, slider, segmented, money, moneyShort } from './dom.js';

const TABS = [
  ['select', 'Inspect', 'select', 'Click things in the world to open their window'],
  ['road', 'Road', 'road', 'Roads, bus stops, truck stations and road depots'],
  ['tram', 'Tram', 'tram', 'Tram tracks, stops and depots'],
  ['rail', 'Rail', 'rail', 'Track, signals, stations and engine sheds'],
  ['water', 'Water', 'water', 'Harbours and shipyards'],
  ['air', 'Air', 'air', 'Airports and hangars'],
  ['terrain', 'Terrain', 'terrain', 'Raise, lower, level and smooth the land'],
  ['bulldoze', 'Bulldoze', 'bulldoze', 'Remove roads, track, stations and trees'],
];
const TAB_YEAR = { tram: 1860, air: 1920 };

const HINTS = {
  select: 'Click a vehicle, station, town or industry to inspect it.',
  road: 'Click point to point to lay road at any angle (Draw picks the curve style). Valleys get bridges and hills get tunnels when the height difference is large enough.',
  rail: 'Click point to point to lay track at any angle (Draw picks the curve style). Trains need gentle slopes and wide curves; join track to the end of a platform.',
  signal: 'Click a piece of track to place a signal for the direction of travel. Signals split a line into blocks so more trains fit.',
  station: 'Move to choose the place, press T or the rotate button to turn it, click to build.',
  depot: 'Depots must touch their network: a road depot faces a road, an engine shed joins track.',
  terraform: 'Click or drag to shape the land. Larger brushes move more earth and cost more.',
  bulldoze: 'Drag a rectangle to clear it. Your own structures refund half their price.',
  upgrade: 'Drag along existing road or track to change it in place.',
};

export function createBuildBar(ctx) {
  const tabsEl = h('div', { class: 'wb-btabs', role: 'toolbar', 'aria-label': 'Build' });
  const fly = h('div', { class: 'wb-fly wb-hidden' });
  const preview = h('div', { class: 'wb-preview wb-hidden', role: 'status' });
  const pvCost = h('b');
  const pvNote = h('span');
  preview.append(pvCost, pvNote);
  const el = h('div', { class: 'wb-buildbar' }, preview, fly, tabsEl);

  let openTab = '';
  let compact = false;
  let builtFor = '';
  let flyBody = null, flyNote = null, flyMore = null;
  let tabText = '';
  let items = [];
  let whens = [];
  let active = { id: 'select', opts: {} };
  let lastPreview = null;

  // Choices that persist while the player switches between menus.
  const sel = {
    road: { roadType: 'country', oneWay: false, busLane: false, tram: 0, bridge: 'auto' },
    rail: { railType: 'rail', elec: false, bridge: 'auto' },
    train: { platforms: 2, length: 10, terminus: false, cargo: STATION_CARGO.PAX },
    truck: { bays: 2 },
    harbour: { docks: 1, cargo: STATION_CARGO.BOTH },
    airport: { cargo: STATION_CARGO.PAX },
    terra: { radius: 1, amount: 1 },
  };

  const tabBtns = TABS.map(([id, label, ico, tip]) => {
    const anchors = id === 'road' ? 'menu.road menu.stations' : id === 'rail' ? 'menu.rail' : '';
    const b = h('button', { type: 'button', class: 'wb-btab', tip, data: anchors ? { anchor: anchors } : null, onclick: () => clickTab(id) }, icon(ico), h('span', { text: label }));
    b._id = id;
    tabsEl.appendChild(b);
    return b;
  });

  const year = () => (ctx.state ? ctx.state.calendar.year : 1850);
  const price = (base) => (ctx.sim ? ctx.sim.money.price(base) : base);
  const setTool = (id, opts) => { ctx.tools('setTool', id, opts); ctx.audio.play('click'); };
  const setOpt = (key, value) => { if (active.opts) active.opts[key] = value; ctx.tools('setOption', key, value); };

  function clickTab(id) {
    if (TAB_YEAR[id] && year() < TAB_YEAR[id]) { ctx.toast('Available from ' + TAB_YEAR[id], 'bad'); return; }
    if (id === 'select') { openTab = ''; setTool('select', {}); paint(); return; }
    if (id === 'bulldoze') { openTab = ''; setTool('bulldoze', {}); paint(); return; }
    if (openTab === id && compact) { compact = false; ctx.audio.play('click'); paint(); return; }
    if (openTab === id) { openTab = ''; paint(); return; }
    openTab = id;
    compact = false;
    builtFor = '';
    ctx.audio.play('click');
    paint();
  }

  // ---- item helpers
  function item(o) {
    const locked = o.year && year() < o.year;
    const b = h('button', {
      type: 'button', class: 'wb-bitem' + (locked ? ' locked' : ''), tip: locked ? 'Available from ' + o.year : o.tip,
      data: o.anchor ? { anchor: o.anchor } : null,
      onclick: () => { if (locked) { ctx.toast(o.label + ' is available from ' + o.year, 'bad'); return; } compact = true; setTool(o.tool, o.opts()); paint(); },
    },
    h('span', { class: 'wb-bitem-ico' }, icon(locked ? 'lock' : o.icon || 'plus')),
    h('span', { class: 'wb-bitem-main' }, h('b', { text: o.label }), h('span', { class: 'wb-dim', text: locked ? 'From ' + o.year : o.sub || '' })));
    b._match = o.match;
    b._label = o.label;
    items.push(b);
    return b;
  }
  function group(title, ...kids) { return h('div', { class: 'wb-bgroup' }, h('h4', { text: title }), h('div', { class: 'wb-bgrid' }, kids)); }
  function options(when, ...kids) {
    const g = h('div', { class: 'wb-bopts' }, kids);
    g._when = when;
    whens.push(g);
    return g;
  }
  function field(label, control) { return h('label', { class: 'wb-bfield' }, h('span', { class: 'wb-dim', text: label }), control); }
  function bridgeSelect(store, bit) {
    const y = year();
    const opts = [['auto', 'Bridge: cheapest that fits']];
    for (const b of BRIDGE_TYPES) if ((b.modes & bit) && y >= b.yearFrom && y <= b.yearTo) opts.push([b.key, b.name + ' (' + b.speed + ' km/h, ' + moneyShort(price(b.cost)) + ')']);
    if (!opts.some((o) => o[0] === store.bridge)) store.bridge = 'auto';
    return select(opts, store.bridge, (v) => { store.bridge = v; setOpt('bridge', v); });
  }
  const LAY_MODES = [
    ['continuous', 'Continuous: each click carries on in a smooth arc'],
    ['straight', 'Straight line: two clicks'],
    ['curve', 'Curve: start, bend point, end'],
    ['complex', 'Complex curve: start, two bend points, end'],
    ['connect', 'Connect: join two existing ends smoothly'],
    ['parallel', 'Parallel: click two points on an existing one to copy it alongside'],
  ];
  const SIGNAL_MODES = [
    ['none', 'Signals: none'],
    ['oneway', 'Auto signals: one-way, every 320 m'],
    ['oneway160', 'Auto signals: one-way, every 160 m'],
    ['block', 'Auto signals: block, both ways'],
  ];
  function signalSelect(store) {
    if (!SIGNAL_MODES.some((m) => m[0] === store.sig)) store.sig = 'none';
    return select(SIGNAL_MODES, store.sig, (v) => {
      store.sig = v;
      setOpt('signalSpacing', v === 'oneway160' ? 160 : 320);
      setOpt('signals', v === 'none' ? '' : v === 'block' ? 'block' : 'oneway');
    });
  }
  function gradeToggles(store) {
    return [
      toggle('Steep grades', !!store.steep, (on) => { store.steep = on; setOpt('steep', on); }, 'Allow twice the usual slope'),
      toggle('Clear buildings', !!store.clear, (on) => { store.clear = on; setOpt('clear', on); }, 'Demolish town buildings in the way. You pay for each and the town likes you less.'),
    ];
  }
  function modeSelect(store) {
    if (!LAY_MODES.some((m) => m[0] === store.mode)) store.mode = 'continuous';
    return field('Draw', select(LAY_MODES, store.mode, (v) => { store.mode = v; setOpt('mode', v); }));
  }
  const perTile = (base) => money(price(base)) + ' per tile';
  const depotItem = (mode, anchor) => {
    const d = DEPOT_TYPES[mode];
    return item({ label: d.name, sub: money(price(d.cost)), icon: 'depot', year: d.yearFrom, tool: 'depot', anchor, opts: () => ({ mode, rot: 0 }), match: (a) => a.id === 'depot' && a.opts.mode === mode });
  };
  const stationItem = (kind, o) => {
    const t = STATION_TYPES[kind];
    return item(Object.assign({ label: t.name, icon: 'station', year: t.yearFrom, tool: 'station', match: (a) => a.id === 'station' && a.opts.kind === kind }, o));
  };
  const placing = (a) => a.id === 'station' || a.id === 'depot';
  const rotateRow = () => options(placing, button('Rotate', () => { ctx.tools('rotate'); ctx.audio.play('click'); }, { icon: 'rotate', tip: 'Turn the building (T)' }));

  // ---- menus
  const MENUS = {
    road() {
      const y = year(), s = sel.road;
      const roadOpts = (key) => {
        const t = ROAD_TYPES.find((r) => r.key === key);
        s.roadType = key;
        return { roadType: key, oneWay: t.oneWay || s.oneWay, busLane: s.busLane && t.lanes >= 2 && y >= BUS_LANE_YEAR, tram: t.tramOk ? s.tram : 0, bridge: s.bridge, mode: s.mode || 'continuous', steep: !!s.steep, clear: !!s.clear };
      };
      const roads = ROAD_TYPES.map((t) => item({
        label: t.name, sub: perTile(t.cost) + ', ' + t.speed + ' km/h', icon: 'road', year: t.yearFrom, tool: 'road',
        tip: (t.lanes > 1 ? t.lanes + ' lanes each way. ' : '') + (t.oneWay ? 'One way only: build two carriageways. ' : '') + (t.urban ? 'Town street.' : 'Country road.'),
        opts: () => roadOpts(t.key), match: (a) => a.id === 'road' && a.opts.roadType === t.key && !a.opts.tram,
      }));
      const oneWay = toggle('One way', s.oneWay, (on) => { s.oneWay = on; setOpt('oneWay', on); }, 'Traffic flows in the direction you drag');
      const busLane = toggle('Bus lane (' + perTile(BUS_LANE_COST) + ')', s.busLane, (on) => { s.busLane = on; setOpt('busLane', on); }, y < BUS_LANE_YEAR ? 'From ' + BUS_LANE_YEAR : 'Needs a road with two lanes each way');
      busLane.input.disabled = y < BUS_LANE_YEAR;
      return [
        group('Roads', roads),
        options((a) => a.id === 'road' && !a.opts.tram, modeSelect(s), oneWay, busLane, bridgeSelect(s, 1), ...gradeToggles(s)),
        group('Change existing roads',
          item({ label: 'Upgrade to the chosen road', sub: 'Drag along a road', icon: 'upgrade', tool: 'upgrade', opts: () => ({ target: 'road', roadType: s.roadType }), match: (a) => a.id === 'upgrade' && a.opts.target === 'road' && !a.opts.tram && !a.opts.busLane }),
          item({ label: 'Add bus lanes', sub: perTile(BUS_LANE_COST), icon: 'upgrade', year: BUS_LANE_YEAR, tool: 'upgrade', opts: () => ({ target: 'road', busLane: true }), match: (a) => a.id === 'upgrade' && a.opts.target === 'road' && !!a.opts.busLane })),
        group('Stops and depot',
          stationItem('bus_stop', { sub: money(price(STATION_TYPES.bus_stop.cost)) + ', on a straight road', anchor: 'menu.stations', opts: () => ({ kind: 'bus_stop', rot: 0 }) }),
          stationItem('truck_station', { sub: 'From ' + money(price(STATION_TYPES.truck_station.cost)), anchor: 'menu.stations', opts: () => ({ kind: 'truck_station', rot: 0, bays: sel.truck.bays }) }),
          depotItem(MODE.ROAD, 'window.depot')),
        options((a) => a.id === 'station' && a.opts.kind === 'truck_station',
          field('Bays', stepper(STATION_TYPES.truck_station.bays[0], STATION_TYPES.truck_station.bays[1], sel.truck.bays, (v) => { sel.truck.bays = v; setOpt('bays', v); }).el)),
        rotateRow(),
      ];
    },

    tram() {
      const y = year(), s = sel.road;
      const wire = y >= TRAM_WIRE_YEAR;
      return [
        group('Tracks',
          item({ label: 'Tram track on a road', sub: perTile(TRAM_TRACK_COST), icon: 'tram', year: TRAM_TRACK_YEAR, tool: 'upgrade', tip: 'Drag along existing streets and roads', opts: () => ({ target: 'road', tram: TRAM.TRACK }), match: (a) => a.id === 'upgrade' && a.opts.tram === TRAM.TRACK }),
          item({ label: 'Electrify tram track', sub: perTile(TRAM_WIRE_COST), icon: 'upgrade', year: TRAM_WIRE_YEAR, tool: 'upgrade', tip: 'Electric trams need overhead wire', opts: () => ({ target: 'road', tram: TRAM.ELECTRIC }), match: (a) => a.id === 'upgrade' && a.opts.tram === TRAM.ELECTRIC }),
          item({ label: 'New street with tram track', sub: perTile(ROAD_TYPES[3].cost + TRAM_TRACK_COST + (wire ? TRAM_WIRE_COST : 0)), icon: 'road', year: TRAM_TRACK_YEAR, tool: 'road', opts: () => ({ roadType: 'street_s', oneWay: false, busLane: false, tram: wire ? TRAM.ELECTRIC : TRAM.TRACK, bridge: s.bridge }), match: (a) => a.id === 'road' && !!a.opts.tram })),
        group('Stops and depot',
          stationItem('tram_stop', { sub: money(price(STATION_TYPES.tram_stop.cost)) + ', on tram track', anchor: 'menu.stations', opts: () => ({ kind: 'tram_stop', rot: 0 }) }),
          depotItem(MODE.TRAM, 'window.depot')),
        rotateRow(),
      ];
    },

    rail() {
      const y = year(), s = sel.rail, t = sel.train;
      const railOpts = (key) => { s.railType = key; return { railType: key, elec: s.elec && y >= CATENARY_YEAR, bridge: s.bridge, mode: s.mode || 'continuous', steep: !!s.steep, clear: !!s.clear, signals: !s.sig || s.sig === 'none' ? '' : s.sig === 'block' ? 'block' : 'oneway', signalSpacing: s.sig === 'oneway160' ? 160 : 320 }; };
      const elec = toggle('Electrified (' + perTile(CATENARY_COST) + ')', s.elec, (on) => { s.elec = on; setOpt('elec', on); }, y < CATENARY_YEAR ? 'From ' + CATENARY_YEAR : 'Overhead wire for electric trains');
      elec.input.disabled = y < CATENARY_YEAR;
      const st = STATION_TYPES.train_station;
      const stationOpts = () => ({ kind: 'train_station', rot: 0, platforms: t.platforms, length: t.length, terminus: t.terminus, cargo: t.cargo });
      return [
        group('Track', RAIL_TYPES.map((r) => item({
          label: r.name, sub: perTile(r.cost) + ', ' + r.speed + ' km/h', icon: 'rail', year: r.yearFrom, tool: 'rail',
          tip: 'Curves slow trains to ' + r.curveSpeed + ' km/h. Tunnels cost ' + moneyShort(price(TUNNEL.costRail)) + ' per tile.',
          opts: () => railOpts(r.key), match: (a) => a.id === 'rail' && a.opts.railType === r.key,
        }))),
        options((a) => a.id === 'rail', modeSelect(s), signalSelect(s), elec, bridgeSelect(s, 2), ...gradeToggles(s)),
        group('Signals',
          item({ label: 'Block signal', sub: money(price(SIGNAL_COST)), icon: 'signal', tool: 'signal', tip: 'A train passes only when the track to the next signal is free', opts: () => ({ kind: 'block' }), match: (a) => a.id === 'signal' && a.opts.kind === 'block' && !a.opts.remove }),
          item({ label: 'One-way signal', sub: money(price(SIGNAL_COST)), icon: 'signal', tool: 'signal', tip: 'Like a block signal, and trains may not pass it from behind', opts: () => ({ kind: 'oneway' }), match: (a) => a.id === 'signal' && a.opts.kind === 'oneway' && !a.opts.remove }),
          item({ label: 'Remove signal', sub: 'Click a signal', icon: 'close', tool: 'signal', opts: () => ({ kind: 'block', remove: true }), match: (a) => a.id === 'signal' && !!a.opts.remove })),
        group('Change existing track',
          item({ label: 'Electrify track', sub: perTile(CATENARY_COST), icon: 'upgrade', year: CATENARY_YEAR, tool: 'upgrade', opts: () => ({ target: 'rail', elec: true }), match: (a) => a.id === 'upgrade' && a.opts.target === 'rail' && !!a.opts.elec }),
          item({ label: 'Rebuild as high-speed', sub: perTile(RAIL_TYPES[1].cost), icon: 'upgrade', year: RAIL_TYPES[1].yearFrom, tool: 'upgrade', opts: () => ({ target: 'rail', railType: 'rail_hs' }), match: (a) => a.id === 'upgrade' && a.opts.railType === 'rail_hs' })),
        group('Station and depot',
          stationItem('train_station', { sub: 'From ' + money(price(st.cost)), anchor: 'menu.stations', opts: stationOpts }),
          depotItem(MODE.RAIL, 'window.depot')),
        options((a) => a.id === 'station' && a.opts.kind === 'train_station',
          field('Platforms', stepper(st.platforms[0], st.platforms[1], t.platforms, (v) => { t.platforms = v; setOpt('platforms', v); }).el),
          field('Length', select(st.lengths.map((l) => [l, (l * TILE) + ' m']), t.length, (v) => { t.length = Number(v); setOpt('length', t.length); })),
          field('Use', segmented([[STATION_CARGO.PAX, 'Passengers'], [STATION_CARGO.CARGO, 'Freight']], t.cargo, (v) => { t.cargo = v; setOpt('cargo', v); })),
          toggle('Terminus', t.terminus, (on) => { t.terminus = on; setOpt('terminus', on); }, 'One end is a buffer stop; trains reverse here')),
        rotateRow(),
      ];
    },

    water() {
      const hb = STATION_TYPES.harbour, s = sel.harbour;
      return [
        group('Harbour and shipyard',
          stationItem('harbour', { icon: 'water', sub: 'From ' + money(price(hb.cost)) + ', on the shore', anchor: 'menu.stations', opts: () => ({ kind: 'harbour', rot: 0, docks: s.docks, cargo: s.cargo }) }),
          depotItem(MODE.WATER, 'window.depot')),
        options((a) => a.id === 'station' && a.opts.kind === 'harbour',
          field('Docks', stepper(hb.docks[0], hb.docks[1], s.docks, (v) => { s.docks = v; setOpt('docks', v); }).el),
          field('Use', segmented([[STATION_CARGO.PAX, 'Passengers'], [STATION_CARGO.CARGO, 'Freight'], [STATION_CARGO.BOTH, 'Both']], s.cargo, (v) => { s.cargo = v; setOpt('cargo', v); }))),
        rotateRow(),
        h('p', { class: 'wb-dim wb-bnote', text: 'Ships sail on the sea, lakes and the deep lower reaches of rivers. The front of a harbour must face navigable water.' }),
      ];
    },

    air() {
      const s = sel.airport;
      const cargoT = toggle('Cargo terminal (+' + Math.round(AIRPORT_CARGO_TERMINAL_COST * 100) + '%)', s.cargo === STATION_CARGO.BOTH, (on) => { s.cargo = on ? STATION_CARGO.BOTH : STATION_CARGO.PAX; setOpt('cargo', s.cargo); }, 'Lets cargo planes load freight here');
      return [
        group('Airports', AIRPORT_SIZES.map((a) => item({
          label: a.name, sub: moneyShort(price(a.cost)) + ', ' + a.w + ' x ' + a.h + ' tiles', icon: 'air', year: a.yearFrom, tool: 'station', anchor: 'menu.stations',
          tip: a.gates + ' gates, ' + (a.runway * TILE) + ' m runway. Larger aircraft need larger airports.',
          opts: () => ({ kind: 'airport', rot: 0, size: a.size, cargo: s.cargo }), match: (t) => t.id === 'station' && t.opts.kind === 'airport' && t.opts.size === a.size,
        }))),
        options((a) => a.id === 'station' && a.opts.kind === 'airport', cargoT),
        group('Hangar', depotItem(MODE.AIR, 'window.depot')),
        rotateRow(),
        h('p', { class: 'wb-dim wb-bnote', text: 'A hangar must stand within three tiles of an airport. Airports need a long stretch of flat land.' }),
      ];
    },

    terrain() {
      const s = sel.terra;
      const op = (id, label, tip) => item({ label, sub: tip, icon: id === 'raise' ? 'up' : id === 'lower' ? 'down' : 'terrain', tool: 'terraform', opts: () => ({ op: id, radius: s.radius, amount: s.amount }), match: (a) => a.id === 'terraform' && a.opts.op === id });
      return [
        group('Shape the land',
          op('raise', 'Raise', 'Lift the ground'), op('lower', 'Lower', 'Dig down; below water level it floods'),
          op('level', 'Level', 'Flatten to the height you start on'), op('smooth', 'Smooth', 'Soften steps and ridges')),
        options((a) => a.id === 'terraform',
          field('Brush size', slider(0, 8, 1, s.radius, (v) => { s.radius = v; setOpt('radius', v); }, (v) => (v * 2 + 1) + ' tiles')),
          field('Step', segmented([[1, '1 m'], [2, '2 m'], [4, '4 m']], s.amount, (v) => { s.amount = v; setOpt('amount', v); }))),
        h('p', { class: 'wb-dim wb-bnote', text: 'Earth costs ' + money(price(EARTHWORK_COST * 256)) + ' for each tile corner moved by one metre.' }),
      ];
    },
  };

  function buildFly() {
    const key = openTab + ':' + year() + ':' + (ctx.state ? ctx.state.company.inflation : 1);
    if (key === builtFor) return;
    builtFor = key;
    items = [];
    whens = [];
    clear(fly);
    const tab = TABS.find((t) => t[0] === openTab);
    tabText = tab ? tab[3] : '';
    flyNote = h('span', { class: 'wb-dim' });
    flyMore = iconButton('up', 'Show everything in this menu', () => { compact = false; paint(); });
    fly.appendChild(h('div', { class: 'wb-fly-head' }, h('b', { text: tab ? tab[1] : '' }), flyNote, flyMore,
      iconButton('close', 'Close this menu', () => { openTab = ''; paint(); })));
    flyBody = h('div', { class: 'wb-fly-body' });
    for (const node of MENUS[openTab]()) flyBody.appendChild(node);
    fly.appendChild(flyBody);
  }

  function tabOfTool(a) {
    if (a.id === 'select' || a.id === 'bulldoze') return a.id;
    if (a.id === 'terraform') return 'terrain';
    if (a.id === 'rail' || a.id === 'signal') return 'rail';
    if (a.id === 'road') return a.opts.tram ? 'tram' : 'road';
    if (a.id === 'upgrade') return a.opts.target === 'rail' ? 'rail' : a.opts.tram ? 'tram' : 'road';
    if (a.id === 'depot') return ['road', 'tram', 'rail', 'water', 'air'][a.opts.mode] || 'road';
    if (a.id === 'station') {
      const t = STATION_TYPES[a.opts.kind];
      return t ? ['road', 'tram', 'rail', 'water', 'air'][t.mode] : 'road';
    }
    return '';
  }

  function paint() {
    const usedTab = tabOfTool(active);
    for (const b of tabBtns) {
      setClass(b, 'on', b._id === usedTab);
      setClass(b, 'open', b._id === openTab);
      setClass(b, 'locked', !!TAB_YEAR[b._id] && year() < TAB_YEAR[b._id]);
    }
    setShown(fly, !!openTab);
    if (openTab) {
      buildFly();
      let chosen = '', anyOpts = false;
      for (const b of items) { const on = !!b._match && b._match(active); setClass(b, 'on', on); if (on) chosen = b._label; }
      for (const g of whens) { const on = g._when(active); setShown(g, on); if (on) anyOpts = true; }
      // Folded only while the active tool comes from this menu.
      const folded = compact && !!chosen && usedTab === openTab;
      setClass(fly, 'compact', folded);
      setClass(fly, 'bare', folded && !anyOpts);
      setShown(flyMore, folded);
      const note = folded ? chosen : tabText;
      if (flyNote._t !== note) { flyNote._t = note; flyNote.textContent = note; }
    }
    paintPreview();
  }

  function paintPreview() {
    const p = lastPreview;
    const hint = ctx.app.settings.hints !== false && active.id !== 'select' ? HINTS[active.id] : '';
    if (!p && !hint) { setShown(preview, false); return; }
    setShown(preview, true);
    let costText = '', note = hint || '', bad = false;
    if (p) {
      const cost = Math.round(p.cost || 0);
      if (cost > 0) costText = 'Cost ' + money(cost);
      else if (cost < 0) costText = 'Refund ' + money(-cost);
      else if (p.ok) costText = 'No cost';
      if (!p.ok) { note = p.message || 'Not possible here'; bad = true; }
      else if (cost > 0 && ctx.sim && !ctx.sim.money.canAfford(cost)) { note = 'Not enough money: ' + money(Math.round(ctx.state.company.money)) + ' in the bank'; bad = true; }
      else if (cost > 0) note = 'Click or release to build';
    }
    if (pvCost._t !== costText) { pvCost._t = costText; pvCost.textContent = costText; }
    if (pvNote._t !== note) { pvNote._t = note; pvNote.textContent = note; }
    setClass(preview, 'bad', bad);
  }

  return {
    el,
    onTool(a) {
      active = { id: (a && a.id) || 'select', opts: (a && a.opts) || {} };
      lastPreview = null;
      if (active.id === 'select' || active.id === 'bulldoze') openTab = '';
      paint();
    },
    onPreview(p) { lastPreview = p || null; paintPreview(); },
    /** Year or prices changed: rebuild the open menu and the tab locks. */
    onYear() { paint(); },
    reset() { openTab = ''; compact = false; builtFor = ''; active = { id: 'select', opts: {} }; lastPreview = null; paint(); },
    closeMenu() { if (!openTab) return false; openTab = ''; paint(); return true; },
    openMenu(id) { if (MENUS[id]) { openTab = id; compact = false; builtFor = ''; paint(); } },
  };
}
