# Waybound - technical contract

Waybound is an original 3D transport tycoon for the browser: road, tram, rail, water and air, 1850 to 2050.
This file is the contract between nine modules written in parallel. If code and this file disagree about an
interface, this file wins; if this file is silent, the JSDoc in the module's `index.js` wins. Section 17 records
how open points were read when the modules were built and what they added; it is part of the contract.

Originality rule (applies to every module): no names, vehicles, brands, art, UI layout, maps or text copied from
any existing game or real manufacturer. Every vehicle, town, company and cargo name is invented.

Performance rule (applies to every module, it is a hard requirement): the game must stay smooth on integrated
graphics and older laptops. Section 13 gives each module a budget; design for it from the first line.

## 0. Rules of engagement

- Edit only files you own (section 1). Never edit `src/sim/core/**`, `src/shared/**`, `src/sim/index.js`, `SPEC.md`.
  If you need a core change, work around it in your own folder and note it in your hand-off summary.
- Every other module already exists as a stub at its final path with the final exports. Replace bodies in your
  own stub; keep exported names and signatures. You may add files in your folder and add exports.
- You may add fields to objects you own in the state. Fields listed in section 3 must exist with the stated
  meaning, type and unit. Anything you add must be JSON-serialisable (or a typed array).
- Sim modules never import another sim module's files. They talk through `sim.api.<module>.<fn>()`, commands,
  events and the state. This keeps unit tests independent (a test can install a fake `sim.api.x`).
  Render, ui and tools may import static data from sim module index files (`VEHICLE_MODELS`, `MISSIONS`, ...).
- No build step, no dependencies. Plain ES modules. three.js 0.170.0 only via the importmap in `index.html`
  (`import * as THREE from 'three'`, addons from `'three/addons/...'`). No other downloads. No external assets:
  textures are small procedural canvases, sounds are WebAudio synthesis.
- Do not run `git commit` or `git push`. Do not create planning documents.

## 1. Layout and ownership

| Path | Owner | Notes |
|---|---|---|
| `SPEC.md`, `package.json`, `.nojekyll`, `README.md` | architect | |
| `src/shared/**` (`math.js`, `noise.js`) | architect | pure helpers for sim and render |
| `src/sim/core/**` | architect | constants, cargo tables, rng, events, ids, grid, state, commands, serialize, sim kernel, testkit |
| `src/sim/index.js` | architect | `createGame`, `newGameSteps`, `newGame`, `resumeGame` |
| `tests/core.test.mjs` | architect | |
| `src/sim/world/**`, `tests/world.test.mjs` | worldgen | |
| `src/sim/network/**`, `tests/network.test.mjs` | network | |
| `src/sim/economy/**`, `tests/economy.test.mjs` | economy | |
| `src/sim/vehicles/**`, `tests/vehicles.test.mjs` | vehicles | |
| `src/sim/company/**`, `tests/company.test.mjs` | company | |
| `src/render/core/**` | render-core | |
| `src/render/entities/**` | render-entities | |
| `src/ui/**`, `style.css` | ui | includes `src/ui/audio.js` |
| `src/tools/**`, `src/main.js`, `index.html`, `tools/**`, `tests/e2e.test.mjs` | tools-main | extend `tools/serve.mjs` and `tools/smoke.mjs`, do not break their CLI |

Import everything shared from the barrel: `import { TILE, MODE, CARGO, ok, fail, heightAt, ... } from '../core/index.js'`
(from render/ui/tools: `'../../sim/core/index.js'`). The barrel re-exports `constants.js`, `cargo.js`, `rng.js`,
`events.js`, `ids.js`, `grid.js`, `state.js`, `commands.js`, `serialize.js`, `sim.js`, `shared/math.js`,
`shared/noise.js`. Test helpers are in `src/sim/core/testkit.js` (`makeFlatWorld`, `createTestSim`).

`src/sim/**` must run unchanged in Node 24: no DOM, no three.js, no `Date`, no `Math.random`, no timers.

## 2. Units, coordinates, conventions

- **Tile** = 16 m square (`TILE`). Map is N x N tiles, N = 192 / 256 / 384 (`MAP_SIZES`; tests use 32..128).
- **World space** (metres, y up, right-handed like three.js): `x` = east, `z` = south, `y` = up. Tile `(tx,ty)` covers
  `x in [tx*16, tx*16+16)`, `z in [ty*16, ty*16+16)`. Tile centre = `((tx+0.5)*16, (ty+0.5)*16)`. Note `ty` maps to world `z`.
- **Indices**: tile index `ti = ty*N + tx`. Terrain vertex `(vx,vy)`, `0..N`, index `vi = vy*(N+1) + vx`, at world
  `(vx*16, heightV[vi], vy*16)`. Tile corners NW=(tx,ty) NE=(tx+1,ty) SW=(tx,ty+1) SE=(tx+1,ty+1).
- **Terrain triangulation**: every tile is split along the NW-SE diagonal. `heightAt(world,x,z)` in `grid.js` and the
  terrain mesh must use exactly this split (triangles NW-NE-SE and NW-SE-SW).
- **Heights** are metres, multiples of `HEIGHT_STEP` (0.25), within `MIN_HEIGHT..MAX_HEIGHT` (-40..320). Sea surface y = 0.
- **Chunk** = 16 x 16 tiles (`CHUNK`), chunk index `ci = floor(ty/16)*cps + floor(tx/16)`, `cps = N/16` (12 / 16 / 24).
- **Heading** `h` in radians: forward vector = `(cos h, 0, sin h)`. `h = 0` faces +x (east), `h = PI/2` faces +z (south).
  A three.js object modelled facing +x uses `object.rotation.y = -h`. **Pitch** positive = nose up. Roll is always 0.
- **DIR8**: 0=E 1=SE 2=S 3=SW 4=W 5=NW 6=N 7=NE; `DX8/DY8` in `shared/math.js`; heading = `dir * PI/4`.
  **DIR4 / rot** (stations, depots, buildings): 0=E 1=S 2=W 3=N = DIR8 `rot*2`.
- **Traffic drives on the right.** Lane `k` (0 = innermost) is offset `(k+0.5)*LANE_WIDTH` to the right of the centre line.
- **Time**: one tick = `DT` = 0.1 sim-seconds (`TICK_HZ` 10). At 1x one sim-second is one real second. A calendar day is
  `state.calendar.ticksPerDay` ticks (default 20 = 2 s; options 10/20/40/80). Years have 365 days, real month lengths,
  no leap years. Speeds: paused, 1x, 2x, 4x (more ticks per real second, never a bigger dt).
- **Speeds** are stored in m/s unless a field says km/h (catalogue and type tables use km/h). `kmh(v)` converts.
  Vehicles integrate motion with `DT * MOTION_SCALE` (2): a time compression private to the vehicles module.
  Everyone else measures elapsed ticks.
- **Money**: whole "crowns" (display suffix `cr`). Table prices are base prices; always pass them through
  `sim.money.price(base)` (difficulty x inflation) before charging or displaying. Income through `sim.money.income`,
  recurring costs through `sim.money.running`.
- **Ids**: positive integers per kind from `allocId(state, kind)`; entity tables are arrays with `table[id]`, slot 0
  null, removed = null. Ids are never reused (network nodes/edges are recycled by the network module).
  Vehicle models are referenced by string `key` in the state and by `idx` in render data.
- **Colours** are `0xRRGGBB` numbers.
- **No payload uses the key `type`** (it is the command name). Use `roadType`, `railType`, `kind`.
- State values are finite numbers, strings, booleans, null, arrays, plain objects, typed arrays. No NaN/Infinity/
  undefined, no Map/Set/class instances, no cycles. "No value" is `0`, `-1` or `null` as each field says.

## 3. State

`createState(options)` (`src/sim/core/state.js`) builds the whole tree with defaults; that file is the executable
version of this section. "Owner" = the only module that writes it. Everyone may read everything.

### 3.1 Top level

| Field | Owner | Meaning |
|---|---|---|
| `version` | core | `SAVE_VERSION` (1) |
| `options` | core | normalised `GameOptions`, immutable: `seed` uint32, `size` N, `climate` (`CLIMATE` 0 temperate / 1 arid / 2 tropical), `hilliness` 0..1, `water` 0..1, `townCount` 6..24, `industryDensity` 0..1, `startYear` 1850..2000, `difficulty` `'easy'|'medium'|'hard'`, `sandbox` bool, `dayTicks`, `mission` id or null, `tutorial` bool |
| `seed`, `rng` | shared | `rng` = sfc32 state `{a,b,c,d}`; draw with `rngFloat(state.rng)` etc.; worldgen uses `rngFork` per phase |
| `ids` | core | next id per kind: town, industry, station, depot, line, vehicle, node, edge, news, packet |
| `ver` | see below | global version counters |
| `dirty` | see below | per-chunk version counters |
| `calendar` | core | section 3.2 |
| `world` | worldgen | section 3.3 |
| `net` | network | section 3.4 |
| `towns`, `buildings`, `industries`, `econ` | economy | section 3.5 |
| `lines`, `vehicles`, `fleet` | vehicles | section 3.6 |
| `company`, `news`, `achievements`, `campaign`, `tutorial` | company | section 3.7 |

### 3.2 Calendar, versions, dirty chunks

`calendar = { tick, ticksPerDay, day, year, month (0..11), dom (1..31), speed (1|2|4), paused }`. `day` counts from
1 Jan of the start year. Written only by the kernel and the `game.setSpeed` / `game.pause` commands.

`ver` - bump (`++`) the counter you own whenever the thing changes; readers cache against it:

| Counter | Bumped by | When |
|---|---|---|
| `terrain` | worldgen | any vertex height, ground or water change |
| `nav` | worldgen | `world.nav` changed |
| `forest` | worldgen / core `setOcc` callers | forest density changed |
| `road` | network | road graph topology or attributes (type, lanes, one-way, bus lane, tram) |
| `rail` | network | rail graph topology, electrification, signals |
| `stations`, `depots` | network | added / removed / extended / renamed |
| `lines` | vehicles | any line's stops, vehicle set, `classMask` or `valid` changed |
| `vehicles` | vehicles | vehicle added / removed / consist changed |
| `buildings` | economy (via `buildingAdd/Remove/Touch`) | town building changed |
| `industries`, `towns` | economy | list or level/name changed |
| `routes` | economy | routing tables rebuilt |

`dirty = { terrain, net, buildings, forest }`: one `Uint32Array(cps*cps)` per layer. A chunk's value increases whenever
its content in that layer changed. Writers use `markTileDirty(state, layer, tx, ty)`, `markRectDirty`,
`markVertexDirty(state, vx, vy)` (terrain; also marks neighbours whose normals change), `markAllDirty`.
Readers keep their own copy of the last value they built. All start at 1.

### 3.3 `state.world` (owner: worldgen)

| Field | Type | Meaning |
|---|---|---|
| `size` | number | N |
| `climate` | number | `CLIMATE` |
| `seaLevel` | number | 0 |
| `heightV` | `Float32Array((N+1)^2)` | vertex heights (m) |
| `ground` | `Uint8Array(N^2)` | `GROUND` cover per tile (colouring only) |
| `water` | `Uint8Array(N^2)` | `WATER`: 0 none, 1 sea, 2 lake, 3 river |
| `waterY` | `Float32Array(N^2)` | water surface y where `water != 0` (sea = 0; lakes and rivers may be higher) |
| `nav` | `Uint8Array(N^2)` | 1 = navigable (water and depth >= `NAV_MIN_DEPTH`); keep in sync with `recomputeNav` |
| `forest` | `Uint8Array(N^2)` | tree density 0..255 (0 = none). Zeroed by `setOcc` when something is built |
| `occ` | `Uint8Array(N^2)` | `OCC`: what occupies the tile at ground level. Written by anyone through `setOcc/clearOcc` |
| `occId` | `Int32Array(N^2)` | id of the occupant (see the `OCC` comments in `constants.js`) |
| `tflags` | `Uint8Array(N^2)` | `TFLAG` bits: `BRIDGE_ABOVE`, `TUNNEL_BELOW` (network), `NO_BUILD`, `SHORE` (worldgen) |
| `heightMin`, `heightMax` | number | range of `heightV` |
| `townSites` | array | `[{name, tx, ty, size}]`, `size` 0..1, largest first, unique invented names, centre tile dry, flat-ish, >= 24 tiles apart, >= 12 tiles from the border |
| `industrySites` | array | `[{type, tx, ty, rot}]`: `type` = `INDUSTRY_TYPES` id valid for climate and start year; `tx,ty` = NW tile of the `w x h` footprint (already swapped for odd `rot`), dry, buildable, >= 4 tiles from other sites and >= 10 from town centres (`near_town` types 10..30 tiles from a town) |
| `generated` | bool | set by `generate()` |

Worldgen requirements beyond the fields: the sea must touch at least one map edge when `options.water > 0.15`; rivers
flow downhill into lakes or the sea and are navigable in their lower course; each climate has a distinct ground
palette (`GROUND` values), forest amount and tree line; industry placement balances chains (for every processor at
least one producer of each required input, for every raw producer at least one consumer, at least 2 industries per
town on average at density 0.5, scaled by `industryDensity`); every town gets, within 60 tiles, industries that can
end in at least one town good.

### 3.4 `state.net` (owner: network)

`nodes[id]` = Node, `edges[id]` = Edge, `stations[id]` = Station, `depots[id]` = Depot. Field lists: the typedefs at the
top of `src/sim/network/index.js` (authoritative). Summary:

- **Node** `{id, net (NET.ROAD|RAIL), tx, ty, y, lvl (LVL), edges[], station, term, depot, crossing, owner}`
- **Edge** `{id, net, a, b, dir (DIR8 a->b), len (m), type, lvl, bridge (-1|id), speed (m/s), lanes, oneWay, busLane, tram, elec, sigAB, sigBA, owner, year}`
- **Station** `{id, name, kind, mode, cargo, tx, ty, w, h, rot, tiles[], x, y, z, radius, capacity, terminals[], size, lenTiles, terminus, runway, town, year, owner}`
- **Terminal** `{idx, node, nodes[], tile, x, y, z, heading, lenM}`
- **Depot** `{id, name, mode, tx, ty, w, h, rot, tiles[], node, tile, station, x, y, z, heading, year}`

Other fields: `freeNodes[]`, `freeEdges[]` (recycled ids), `tileNode` / `tileRail` (`Int32Array(N^2)`: ground-level road /
rail node id per tile, 0 = none), `elevated` (`{ [tileIndex]: nodeId[] }` bridge and tunnel nodes), `maint` (yearly
upkeep per `MODE`, base prices, kept current on every build/remove), `counts`.

### 3.5 Towns, buildings, industries, economy (owner: economy)

- **`towns[id]`** = Town: `{id, name, tx, ty, pop, zoneCount[3], radius, demand[{cargo, need, got, lastGot, sat}], growth{rate, pax, goods, reach, emissions, traffic}, paxMade, paxMoved, lastPaxMade, lastPaxMoved, rating, traffic, emissions, history[]}`.
  `tx,ty` is a road tile on the town's main street. Town ids are <= 255.
- **`buildings`**: structure of arrays, one building = one tile. `count` (high-water mark), `alive`, `cap`, `free[]`, and
  per index: `tx, ty` (Uint16), `zone` (`ZONE`), `level` (1..5; **0 = unused slot, skip it**), `town` (id), `style` (0..255
  variant), `rot` (0..3 side facing its street), `pop` (Uint16: residents for RES, jobs for COM/IND), `year` (built or
  last upgraded). Mutate only with `buildingAdd(state, d)`, `buildingRemove(state, i)`, and after changing a row in
  place `buildingTouch(state, i)`. To find the buildings of a chunk scan its 256 tiles for `occ === OCC.BUILDING`.
- **`industries[id]`** = Industry: `{id, type, name, tx, ty, w, h, rot, x, y, z, level (1..4), inStock[], outStock[], made[], lastMade[], sent[], lastSent[], got[], lastGot[], shipped (0..1), supplied (0..1), trend (-1|0|1), town, year}`.
  Arrays are aligned with `INDUSTRY_TYPES[type].outputs` (`outStock, made, sent`) or `inputs` then `optional`
  (`inStock, got`). Tiles are claimed with `OCC.INDUSTRY`.
- **`econ`**: `stations[stationId]` = StationEcon `{waiting: Packet[], count, byCargo[], rating, lastVisit, in, out, lost, lastIn, lastOut, lastLost}`;
  `delivered[cargo]`, `deliveredYear[cargo]`, `deliveredLastYear[cargo]` (units delivered to final destinations;
  objectives and achievements read these); `pollution` (`Float32Array(cells^2)`, cell = `POLLUTION_CELL` 8 tiles,
  `pollutionCells` per side, 0..1 typical, decays); `flows` (`[{from, to, line, cargo, n}]` last month, for the flow
  layer); `links` (`[{a, b}]` town pairs with working passenger service); `routeLinesVer`.
- **Packet** `{cargo, n, to, next, line, sk, si, dk, di, ox, oy, dx, dy, t0, tw}`: see typedef in `src/sim/economy/index.js`.

### 3.6 Lines, vehicles, fleet (owner: vehicles)

- **`lines[id]`** = Line `{id, name, color, mode, stops[{station, terminal, load, unload}], vehicles[], valid, classMask, legTime[], legDist[], roundTrip, headway, capacity, stats{income[2], cost[2], carried[2], months[12]}, autoReplace}`.
- **`vehicles[id]`** = Vehicle `{id, name, mode, units[] (model keys, head first), line, depot, state (VSTATE), stop, x, y, z, heading, speed, lenM, weight, topSpeed, comps[{mask, cap, used}], load (Packet[]), loadN, capN, bought, age, life, condition, price, value, autoReplace, stats{income[2], cost[2], carried[2], km, breakdowns}, pos}`.
  `comps`, `load`, `loadN` are written by economy inside `loadVehicle` / `unloadVehicle` / `dropLoad` only.
- **`fleet`** `{railRes[], termOcc{}, runway{}}`: rail node reservations (index = rail node id, value = vehicle id),
  terminal occupancy (`'stationId:terminalIdx'` -> vehicle id), runway occupancy (station id -> vehicle id).

Typedefs: `src/sim/vehicles/index.js` (Model, Line, LineStop, Vehicle, VehicleRenderData, ConsistInfo).

### 3.7 Company and meta (owner: company; money and ledger only through `sim.money`)

- **`company`** `{name, color, money, loan, maxLoan, interest (yearly rate), inflation (price index, 1 at start), value, founded, bankrupt, negativeMonths, moneyVer, ledger}`.
- **`ledger`** `{month[19], year[19], lastMonth[19], lastYear[19], monthHistory[], yearHistory[]}`: arrays indexed by `LEDGER`,
  signed (+income, -expense). `sim.money.spend/earn` update `month` and `year`. On `calendar:month` company copies
  `month` to `lastMonth`, pushes `{year, month, totals, money, loan}` to `monthHistory` (max 36) and zeroes `month`; on
  `calendar:year` the same for `year` with `{year, totals, money, loan, value}` (kept for the whole game).
  Loan principal movements are not ledger entries.
- **`news`** `[{id, tick, year, month, dom, kind (NEWS), text, ref ({kind, id}|null), x, z (-1 = none), read}]`, newest last, max `MAX_NEWS`.
- **`achievements`** `{ [id]: {year, tick} }` unlocked ones.
- **`campaign`** null in free play, else `{mission, objectives[{id, done, value, target}], status ('active'|'won'|'failed'), medal (''|'bronze'|'silver'|'gold'), doneYear}`.
- **`tutorial`** `{active, step, done}`.

## 4. Sim kernel

### 4.1 Objects

```js
import { createGame, newGameSteps, newGame, resumeGame } from './src/sim/index.js';
const sim = newGame({ seed: 7, options: { size: 192, climate: 'arid', startYear: 1900 } }); // sync, Node or browser
```

`sim` (from `createSim`, `src/sim/core/sim.js`):

| Member | Meaning |
|---|---|
| `sim.state` | the state (never replaced during a sim's life; a new or loaded game is a new `sim`) |
| `sim.api` | `{ world, network, economy, vehicles, company }` runtime APIs (section 8) |
| `sim.exec(cmd)` | run a command (section 6) |
| `sim.on(name, fn)` -> unsubscribe, `sim.once`, `sim.off`, `sim.emit(name, payload)` | synchronous event bus (section 4.5); `'*'` listens to everything |
| `sim.commands.register(type, handler)`, `.registerBulldozer(key, fn)`, `.has(type)`, `.types()` | registries |
| `sim.registerSystem({name, order, interval?, phase?, update(sim, state)})` | tick systems |
| `sim.onStart(fn)` / `sim.start()` | start hooks run once, in install order, when a new or loaded game becomes live; then `'game:start'` |
| `sim.step()` | exactly one fixed tick |
| `sim.tick(dtSeconds)` -> steps | real-time driver: honours pause and speed, at most `MAX_STEPS_PER_FRAME` (6) steps and `TICK_BUDGET_MS` (10) per call, drops the backlog beyond that; sets `sim.alpha` |
| `sim.run(n)`, `sim.runDays(d)` | synchronous fast-forward, ignores pause and speed |
| `sim.alpha` | 0..1 interpolation factor between the previous and the current tick |
| `sim.money` | `price(base)`, `income(base)`, `running(base)`, `canAfford(amount)`, `spend(category, amount)`, `earn(category, amount)` |
| `sim.perf` | `{tickMs (EMA), maxTickMs, lastTickMs, ticks, dropped, systems{name: ms}}`; per-system times when `sim.profile = true` |
| `sim.strict` | true in tests: command handler exceptions are rethrown |
| `sim.difficulty` | the `DIFFICULTY` row in use |

### 4.2 Module shape

Each sim module's `index.js` exports `install(sim)`. `install` must: create `sim.api.<name>` (an object of closures over
`sim`), register its commands, bulldozers, systems, event listeners and `sim.onStart` hook. `install` runs before the
world exists and before a loaded state is "live": it must not read world data or build caches. Caches that are not in
the state (path caches, spatial indices, render data, route tables) are built in the `onStart` hook or lazily, from the
state alone, so that a loaded game behaves exactly like the game that was saved.

Install order (also start-hook order and calendar listener order): world, network, economy, vehicles, company.

New game (`newGameSteps`, a generator yielding `{phase, progress}`):
`world.generate()` -> `network.init()` -> `economy.init()` -> `vehicles.init()` -> `company.init()` -> `sim.start()`.
`generate` and `economy.init` are generators (yield at least every ~30 ms of work); the others may be plain functions.
Loaded game: `resumeGame(state)` = install, then `sim.start()`; no `init` runs.

### 4.3 Tick order

One `sim.step()`: `calendar.tick++`; if a day boundary: update date and emit `calendar:day`, then `calendar:month`,
then `calendar:year` when they roll over; then every system whose turn it is, sorted by `order`.

| order | System | Owner | Rate |
|---|---|---|---|
| - | calendar | core | every tick |
| 200 | `network.tick` (optional housekeeping) | network | as needed, O(1) per tick |
| 300 | `vehicles.move`: state machines, movement, reservations, loading; rewrites render data | vehicles | every tick, O(active vehicles) |
| 310 | `vehicles.service`: aging, condition, running cost, breakdown rolls, auto-replace, emissions | vehicles | each vehicle once per day (`sliceStart/sliceEnd` over `ticksPerDay`) |
| 320 | `vehicles.lines`: `legTime`, `headway`, `valid`, `classMask`, statistics | vehicles | `interval: 10`, plus immediately in line commands |
| 400 | `economy.generate`: passengers and cargo into station pools | economy | each town and each industry once per day, sliced |
| 410 | `economy.stations`: give-up timers, overflow, ratings | economy | each station once per day, sliced |
| 420 | `economy.routing`: incremental rebuild of route tables | economy | time-boxed job, <= 0.3 ms per tick, restarted when `ver.lines` or `ver.stations` changes |
| 430 | `economy.towns`: growth, building upgrades, new streets, demand | economy | each town once per month on day `1 + (id*5) % 28`; at most one town per tick |
| 440 | `economy.industries`: level changes, monthly counters | economy | each industry once per month, staggered the same way |
| 450 | `economy.pollution`: decay and diffusion | economy | one row of cells per tick |
| 600 | `company.watch`: objectives, achievements, tutorial conditions, vehicle availability news | company | `interval: 5` |

Monthly and yearly bookkeeping hangs on `calendar:month` / `calendar:year` listeners. Because listeners run in install
order, company closes the ledger after every other module booked its monthly items. Company charges infrastructure
upkeep (`sim.money.running(net.maint[mode] / 12)` under `LEDGER.MAINT_ROAD + mode`) and loan interest
(`loan * interest / 12` under `LEDGER.INTEREST`) in its `calendar:month` listener before closing.

Rules for systems: no allocation in every-tick paths (reuse scratch arrays and objects); loops over all tiles are
forbidden in ticks; anything O(towns), O(industries), O(stations) or O(vehicles) that is not movement is sliced so
each entity is visited once per day or month; searches (paths, routes) are cached by version counters and time-boxed.

### 4.4 Determinism

Same options and same command sequence at the same ticks must give the same state. Use `state.rng` (or forks) for
all randomness, iterate tables in id order, never iterate object keys whose insertion order depends on timing, never
read wall-clock time. `stateHash(state)` (in `serialize.js`) is the test oracle. Float math is fine (single engine).

### 4.5 Events (`sim.on`)

Events are for things that happen at most a few times per second. Never emit per vehicle per tick or per packet.
Payload objects may be reused by the emitter: copy what you keep.

| Event | Payload | Emitter |
|---|---|---|
| `game:start` | `{loaded}` | core |
| `game:speed` | `{speed, paused}` | core |
| `calendar:day` | `state.calendar` | core |
| `calendar:month` | `{year, month, endedYear, endedMonth}` | core |
| `calendar:year` | `{year, endedYear}` | core |
| `command:done` | `{cmd, result}` after every successful non-dry command | core |
| `terrain:changed` | `{x0, y0, x1, y1}` tile rect | worldgen |
| `net:changed` | `{net, x0, y0, x1, y1}` after build / upgrade / remove / signal | network |
| `station:added`, `station:changed` | `{id}` | network |
| `station:removed` | `{id, station}` (the removed object) | network |
| `depot:added`, `depot:removed` | `{id}` | network |
| `town:grew` | `{town, pop}` when a town passes a population milestone | economy |
| `industry:level` | `{industry, level, dir}` (`dir` +1 or -1) | economy |
| `industry:added`, `industry:closed` | `{industry}` | economy |
| `cargo:lost` | `{station, cargo, n}` at most once per station per day | economy |
| `vehicle:bought`, `vehicle:replaced` | `{id}` | vehicles |
| `vehicle:sold` | `{id, value}` | vehicles |
| `vehicle:arrived` | `{vehicle, station, line}` | vehicles |
| `vehicle:departed` | `{vehicle, station, line, income, loaded, unloaded, x, z}` (income earned at this stop: UI money pop-ups) | vehicles |
| `vehicle:state` | `{vehicle, state}` only for transitions into `BROKEN`, `NO_PATH` and back | vehicles |
| `vehicle:old` | `{vehicle}` once when age passes its design life | vehicles |
| `line:added`, `line:changed`, `line:removed` | `{id}` | vehicles |
| `model:available`, `model:retired` | `{key}` on the year change | vehicles |
| `news` | `{kind, text, ref?, x?, z?}`: **input** event, any module emits it to post news | any |
| `news:added` | NewsItem | company |
| `company:loan` | `{loan}` | company |
| `company:month` | `{year, month}` after the monthly close | company |
| `company:year` | `{year}` after the yearly close | company |
| `company:bankrupt` | `{}` (company also pauses the game) | company |
| `achievement:unlocked` | `{id}` | company |
| `mission:objective` | `{id, done}` | company |
| `mission:ended` | `{status, medal}` | company |
| `tutorial:step` | `{index, id}` | company |

News the modules must post through `news`: new vehicle model available and model retired (vehicles), vehicle past its
life (vehicles), industry level up/down and opening/closing (economy), town milestone (economy), line unprofitable
for 12 months (vehicles), loan and bankruptcy warnings (company), achievements and mission results (company).

## 5. Network model

Roads and rail are graphs on the tile grid. A **node** sits at a tile centre. An **edge** always joins two 8-adjacent
tiles (unit step: 16 m orthogonal, 22.63 m diagonal, plus height). Long roads are chains of unit edges, so ids stay
stable when junctions are added and a vehicle's position is `(edge, offset)`. Positions along an edge are linear
between `nodePos(a)` and `nodePos(b)`; renderers and vehicles round corners visually (fillet of up to 6 m), the sim
length is the straight sum.

- One ground node per network per tile (`tileNode`, `tileRail`). Bridge and tunnel nodes share the tile through
  `net.elevated`. A tile may hold a ground road node and a ground rail node at once only as a **level crossing**:
  both run straight through the tile in different directions, no station, signal or switch on it; `occ = CROSSING`,
  each node's `crossing` = the other node id. Trains have priority: road vehicles wait while
  `state.fleet.railRes[railNodeId] != 0`.
- **Occupancy**: ground road tile `OCC.ROAD`, ground rail tile `OCC.RAIL` (`occId` = node id). Station tiles that are
  not track or road tiles `OCC.STATION`. Bridge decks set `TFLAG.BRIDGE_ABOVE` on the tiles below instead of `occ`
  (water and roads may pass under); tunnels set `TFLAG.TUNNEL_BELOW`.
- **Heights**: a ground node's `y` equals the terrain at its tile centre after earthworks. Network conforms the
  terrain with `sim.api.world.setVertexHeights`: each vertex touching network ground tiles is set to the mean `y` of
  those tiles' nodes (vertices locked by other structures stay). Renderers draw ground roads and track at node
  heights + 0.15 m.
- **Dragging** (`road.build` / `rail.build` with a waypoint path): the grade line runs straight from the terrain
  height at the first tile to the terrain height at the last tile of each leg, then is relaxed to respect
  `maxRise` per step. Per tile: water, or terrain more than `BRIDGE_MIN_CLEARANCE` (4 m) below the grade -> bridge;
  terrain more than `TUNNEL_MIN_COVER` (7 m) above -> tunnel; otherwise cut/fill to the grade (earthwork cost).
  Bridge type: the requested one, or with `'auto'` the cheapest type available that year whose `maxHeight`, `maxSpan`
  and mode fit. Bridges and tunnels need a ground tile at both ends. Limits: `ERR.TOO_HIGH`, `ERR.TOO_LONG`,
  `ERR.TOO_STEEP`.
- **Road rules**: any turn allowed; junctions form wherever edges meet; `oneWay` edges carry traffic a -> b only;
  motorways are always one-way (build two carriageways); `lanes` per direction from the road type; `busLane` needs
  `lanes >= 2`; `tram` tracks only on types with `tramOk`. Road vehicles may turn around at stops, depots and dead ends.
  `edge.speed` = min(type speed, bridge speed), km/h converted to m/s.
- **Rail rules**: at a node a train may continue only onto an edge whose direction differs by at most 45 degrees from
  its direction of travel; a node with three or more edges is a switch (set automatically per train from its path).
  `edge.speed` = min(type speed, bridge speed, `curveSpeed` when the edge meets a 45 degree turn at either end).
  Trains reverse only at station platforms and depots.
- **Signals** sit at the middle of an edge, one per direction (`sigAB`, `sigBA`). `BLOCK`: a train passes it only after
  reserving its path to the next signal facing it (or to its platform / the end of track). `ONEWAY`: the same, and
  travel in the opposite direction over that edge is forbidden. Reservation is by rail node in
  `state.fleet.railRes`; a train holds the nodes under it and the reserved nodes ahead and releases them as its tail
  clears. With no signals at all a train reserves its whole path to the next stop. This path-reservation default
  cannot produce collisions; players add signals for capacity.
- **Stations** (all tiles levelled to one height, catchment = tiles within `radius` (Chebyshev) of any footprint tile):
  - `bus_stop`, `tram_stop`: placed on an existing straight ground road tile (two collinear edges, no junction, no
    crossing, no other stop; tram stop needs tram track). The tile stays `OCC.ROAD`; `station.tiles = [tile]`;
    one terminal with `node` = that road node. Vehicles stop on the node in their own lane.
  - `truck_station`: `w = bays, h = 2` at rot 0/2 (swapped at 1/3). The side facing `rot` is the front; a road tile
    must exist directly in front (`ERR.NEED_ROAD`). Network creates an access node and one dead-end bay node per
    terminal inside the footprint and joins them to that road. Terminal `node` = bay node.
  - `train_station`: `P` platforms of `L` tiles (`L` in 5,10,..,30 = 80..480 m). Footprint `L x (P+1)` at rot 0/2
    (tracks along x; the extra row holds the building), `(P+1) x L` at rot 1/3 (tracks along z). Each platform is a
    straight chain of rail nodes; terminal `nodes` lists them from end A (west / north) to end B (east / south),
    `node` = last, `lenM = L*16`. Through stations are open at both ends: track built to or from a platform end tile
    joins it. `terminus`: end B is a buffer stop for rot 0/1, end A for rot 2/3. `cargo` = PAX or CARGO.
  - `harbour`: `3 x 2` land or shore tiles; the front side (facing `rot`) must have navigable water within 2 tiles
    (`ERR.NEED_WATER`). One terminal per dock, `tile` = a navigable berth tile, `lenM` = 90.
  - `airport`: footprint from `AIRPORT_SIZES[size]` (rotated), `runway` = `{ax, az, bx, bz, y, len}` along the long
    axis, terminals = gates. Aircraft land A -> B and take off A -> B; taxi straight between gate and runway ends.
    `cargo` = PAX, or BOTH with the cargo terminal (+25% cost).
- **Depots**: `road_depot`, `tram_depot` 1x1 with a node on the tile, joined to a road node on the tile in front
  (direction `rot`) when there is one; `rail_depot` 2x1 with a rail node on the front tile, joined to track in front
  when aligned; roads or track built later into the depot's node tile also join. `shipyard` 2x2 on the shore, `tile` =
  navigable tile in front (`ERR.NEED_WATER`). `hangar` 2x2 within 3 tiles of an airport footprint
  (`ERR.NEED_AIRPORT`), `station` = that airport.
- **Removal**: an edge with a vehicle on it or reserved (`sim.api.vehicles.isEdgeBusy`) -> `ERR.IN_USE`. A station that
  is a stop of any line, or busy -> `ERR.IN_USE`. A depot with home vehicles -> `ERR.IN_USE`. Player assets refund
  `REFUND_FACTOR` (50%) of today's price; town roads cost 50% of today's price to remove.
- **Building over existing infrastructure**: tiles that already hold an identical road/track are skipped at no cost;
  the command still succeeds (cost may be 0). Different attributes need `road.upgrade` / `rail.upgrade`.
- **Pathfinding** (section 8.2 `findPath`, `findWaterPath`): A* with a reusable binary heap (`MinHeap`) and typed-array
  scratch; results are immutable shared `Path` objects cached per query and dropped when `ver.road` / `ver.rail` /
  `ver.nav` changes. Target cost: < 0.3 ms typical, < 3 ms worst case on a 384 map.

## 6. Commands

### 6.1 General

`sim.exec({ type, ...payload, dryRun? })` -> `{ ok, cost, error?, message?, preview?, ... }`.

1. Handlers validate first and return `fail(ERR.x)` without having changed anything.
2. `cost` is the money the player pays (negative = refund), already priced. Present on success and, where it is known,
   on `ERR.NO_MONEY` failures.
3. `dryRun: true` does everything except mutate: no state change, no rng draw, no id allocation, no events. It returns
   what the real run would (`ok`, `cost`, `preview`), ignoring affordability.
4. Unless `owner === OWNER.TOWN` (internal, free), a real run fails with `ERR.NO_MONEY` when
   `!sim.money.canAfford(cost)`.
5. A real run mutates, books money (`sim.money.spend(LEDGER.x, cost)`), bumps versions, marks dirty chunks, emits
   events and returns the ids it created.
6. Build commands are all-or-nothing and return a **Preview** on success, on dry runs and on failure when possible:
   `{ tiles: number[], bad: number[], segs: number[], boxes: number[] }`: `tiles` = affected tile indices, `bad` =
   tiles that make it invalid, `segs` = 8 numbers per segment `ax,ay,az,bx,by,bz,width,kind` (kind 0 road, 1 rail,
   2 bridge, 3 tunnel), `boxes` = 7 numbers per box `cx,cy,cz,sx,sy,sz,heading` (centre of the base, size, heading).
7. Error codes: `ERR` in `constants.js`; default texts in `ERR_TEXT` (UI shows `result.message`).
8. Booking: construction, terraforming, bulldozing and refunds -> `LEDGER.CONSTRUCTION`; vehicle purchases and sales ->
   `LEDGER.VEHICLES`.

Core commands: `game.setSpeed {speed: 0|1|2|4}` -> `{speed, paused}` (0 pauses); `game.pause {paused?}` (toggle when
omitted); `bulldoze {tx, ty, tx2?, ty2?}` -> `{cost, removed, errors{code: n}, preview}`: for each tile of the inclusive
rectangle calls the bulldozer registered for its `OCC` value, else `'elevated'` when a bridge is above, else `'forest'`
when trees stand there. A bulldozer is `fn(sim, tx, ty, dryRun, cmd) -> {ok, cost, error?, key?}`; it charges or refunds
itself on real runs and returns `key` (e.g. `'station:12'`) for multi-tile things so dry runs count them once.
Registered by: worldgen `'forest'`; network `OCC.ROAD, RAIL, CROSSING, STATION, DEPOT, 'elevated'`; economy
`OCC.BUILDING` (allowed, costs money and town rating) and `OCC.INDUSTRY` (always `ERR.NOT_OWNER`).

### 6.2 World (worldgen)

| Command | Payload | Result |
|---|---|---|
| `terraform.raise` / `terraform.lower` | `{vx, vy, radius (0..8 vertices, circular), amount? (m, default 1)}` | `{cost, volume, preview{tiles}}` |
| `terraform.level` | `{vx, vy, radius, height? (default: height of the centre vertex)}` | same |
| `terraform.smooth` | `{vx, vy, radius}` each vertex moves halfway to the mean of its 4 neighbours | same |

Vertices touching occupied tiles are skipped; `ERR.NOTHING` when nothing would change, `ERR.OCCUPIED` when every brush
vertex is locked. Steps between adjacent vertices may not exceed `TERRAFORM_MAX_STEP` (neighbours outside the brush
are dragged along and included in the cost). Land lowered below a neighbouring water surface floods (water spreads
at that `waterY`); raising the bed above the surface dries the tile. Cost = `price(volume * EARTHWORK_COST)`,
volume = sum |dy| x 256 m3.

### 6.3 Network

| Command | Payload | Result (plus `cost`, `preview`) |
|---|---|---|
| `road.build` | `{path: [[tx,ty],...], roadType: key, oneWay?, busLane?, tram?: 0|1|2, bridge?: key|'auto', owner?}` | `{tiles, bridges, tunnels, earthwork, startNode, endNode}` |
| `rail.build` | `{path, railType: 'rail'|'rail_hs', elec?, bridge?}` | same |
| `road.upgrade` | `{path, roadType?, oneWay?, busLane?, tram?}` | `{changed}` |
| `rail.upgrade` | `{path, railType?, elec?}` | `{changed}` |
| `net.remove` | `{net: NET, path}` | `{removed}` (cost negative = refund) |
| `signal.build` | `{edge, ab: boolean, kind: SIGNAL.BLOCK|SIGNAL.ONEWAY}` | `{edge}` |
| `signal.remove` | `{edge, ab: boolean}` | `{edge}` |
| `station.build` | `{kind, tx, ty, rot?, cargo?, platforms?, length?, terminus?, bays?, docks?, size?, name?}` | `{station}` |
| `station.extend` | `{station, platforms?, length?, bays?, docks?, cargo?}` (new totals, never smaller) | `{station}` |
| `station.rename` | `{station, name}` | |
| `station.remove` | `{station}` | |
| `depot.build` | `{mode: MODE, tx, ty, rot?, name?}` | `{depot}` |
| `depot.remove` | `{depot}` | |

`path` = two or more waypoints; each consecutive pair must be 8-aligned (`route8(ax,ay,bx,by)` builds a two-leg route,
`expandPath8` expands to unit steps). For `oneWay` roads traffic flows in path order. A path may start or end on
existing nodes of the same network (it joins them). `tx,ty` of stations and depots = NW tile of the rotated
footprint; `sim.api.network.footprint(kind, opts, rot)` gives `{w, h}`. `signal.build` with `ab: true` places the
signal seen by trains travelling a -> b; a second call replaces the kind. Signals are not allowed on platform edges
or level crossings. Default station names: "`<Town>` `<Kind word>`" with a numeric suffix when taken.
Era gating: `yearFrom` of the type tables and `BUS_LANE_YEAR`, `TRAM_TRACK_YEAR`, `TRAM_WIRE_YEAR`, `CATENARY_YEAR`
-> `ERR.NOT_AVAILABLE`.

### 6.4 Economy

No player commands. Economy calls `sim.exec({type:'road.build', ..., owner: OWNER.TOWN})` for town streets.

### 6.5 Vehicles and lines

| Command | Payload | Result |
|---|---|---|
| `line.create` | `{mode, name?, color?}` | `{line}` |
| `line.delete` | `{line}` vehicles return to their depots unassigned, cargo dropped | |
| `line.rename` / `line.setColor` | `{line, name}` / `{line, color}` | |
| `line.addStop` | `{line, station, index? (append), terminal? (-1 = any), load? (LOAD.AVAILABLE), unload? (UNLOAD.AUTO)}` | `{index, valid}` |
| `line.removeStop` | `{line, index}` | `{valid}` |
| `line.moveStop` | `{line, from, to}` | `{valid}` |
| `line.setStop` | `{line, index, terminal?, load?, unload?}` | |
| `line.setVehicleCount` | `{line, count, depot?, units?}` | `{vehicles (new ids), removing (ids)}` |
| `line.setAutoReplace` | `{line, on}` | |
| `vehicle.buy` | `{depot, units: [model keys], line?, count? (1..20), name?}` | `{vehicles: [ids]}` |
| `vehicle.sell` | `{vehicle}` sold where it stands, cargo dropped | cost = -value |
| `vehicle.assign` | `{vehicle, line}` (0 = unassign and return to depot) | |
| `vehicle.toDepot` / `vehicle.start` | `{vehicle}` | |
| `vehicle.replace` | `{vehicle, units?}` (default: same models, or their successors when retired) | cost = new price - resale |
| `vehicle.rename` / `vehicle.setAutoReplace` | `{vehicle, name}` / `{vehicle, on}` | |

Rules: a line's stops must match its mode (`ROAD`: `bus_stop` and `truck_station`; `TRAM`: `tram_stop`; `RAIL`:
`train_station`; `WATER`: `harbour`; `AIR`: `airport`) -> `ERR.WRONG_MODE`. A line with a leg that has no path is allowed
but `valid = false` (vehicles wait in the depot); the UI shows it. `vehicle.buy`: `units` = one model for road, tram,
ship, plane; a consist for rail (any order; at least one powered unit; `MAX_TRAIN_UNITS`). Errors: `NOT_FOUND`,
`WRONG_MODE` (depot mode), `NOT_AVAILABLE` (year), `INVALID`, `LIMIT` (`MAX_VEHICLES`), `NEED_ELECTRIC`, `NO_MONEY`. A
bought vehicle appears `IN_DEPOT`; with `line` it is assigned and leaves at once when the line is valid.
`line.setVehicleCount` buys copies of the line's first vehicle (or `units`) at its depot (or `depot`), or retires the
newest ones (they drive to the depot and are sold there). Vehicles on one line are spaced evenly when they start.

### 6.6 Company

| Command | Payload | Result |
|---|---|---|
| `loan.take` / `loan.repay` | `{amount}` (multiples of `DIFFICULTY.loanStep`; repay capped at the loan) | `{loan}` |
| `company.rename` | `{name?, color?}` | |
| `news.markRead` | `{id?}` (all when omitted) | |
| `tutorial.next` / `tutorial.skip` | `{}` | |
| `cheat.money` | `{amount}` sandbox only | |

## 7. Cargo and passenger flow (economy <-> vehicles <-> network)

### 7.1 Who is served

A town building or an industry uses a station only if a tile of its footprint is inside the station's catchment
(`sim.api.network.stationsCovering(tx, ty)`, `catchmentTiles(stationId)`). Economy caches, per station, the covered
residents and jobs per town and zone and the covered industries; rebuilt when `ver.stations`, `ver.buildings` or
`ver.industries` change (amortised, not in one tick). A station handles passengers when `station.cargo` is `PAX` or
`BOTH` and freight when it is `CARGO` or `BOTH`. A town accepts a good at a station covering at least 4 buildings of
the zone that consumes it (`CARGO[c].townZone`) when the town demands it.

### 7.2 Route graph

Nodes = stations. Edges, per cargo class:
- ride: for each valid line whose `classMask` includes the class, from each stop to every later stop of the cycle;
  cost = sum of `legTime` + `headway / 2` (expected wait) + 60 s boarding penalty;
- walk: between `transferNeighbors` (footprints within `TRANSFER_DIST_TILES`): `dist / WALK_SPEED` + 30 s.
Shortest time by Dijkstra, computed lazily per destination station, cached, rebuilt incrementally (system 420) when
`ver.lines` or `ver.stations` changes; then `ver.routes++`. The table answers "at station S, bound for station D,
class K: board line L, get off at station X".

### 7.3 Generation

- Passengers: once per day per town (sliced). Trips are proportional to covered residents and the station rating;
  destinations are other covered places (jobs in COM/IND zones, residents of other towns) weighted by size and
  distance decay; only when a route exists and its time is competitive (the implicit private car alternative gets
  better with the era and with `town.traffic`). Each trip is a Packet placed in the origin station's `waiting`.
- Freight: industries produce every day into `outStock` (level, input supply). Each day stock is offered to covering
  freight stations that have a route to a consumer with demand (industry input or town); the destination is
  chosen by need and inverse travel time. Without a route the stock piles up to two months of output, then
  production throttles.
- Every unit has a destination when it is created (`to`, `dk/di`, `dx/dy`). Identical packets are merged.

### 7.4 Loading, unloading, waiting

Vehicles call, while standing at a terminal (system 300), with `maxUnits` from their loading speed:
`economy.unloadVehicle(v, stationId, maxUnits, stop.unload)` until `remaining === 0`, then
`economy.loadVehicle(v, stationId, lineId, stopIndex, maxUnits)` until it returns 0 and the stop's `LOAD` rule is
satisfied (`AVAILABLE`: leave when nothing more waits; `FULL_ANY`: until any compartment class is full; `FULL_ALL`:
until every compartment is full; both capped at `MAX_FULL_LOAD_WAIT_DAYS`; `NONE`: do not load). Economy fills
compartments by class mask ("auto cargo-type selection": mixed cargo types share a compartment of their class).
Units that waited more than `CARGO[c].maxWaitDays` at one station give up (`lost`, rating drops, `cargo:lost`). A
station holds at most `station.capacity` units per cargo type (scaled by its size); overflow is refused at the source
(passengers are not generated, freight stays in `outStock`) and transfers that do not fit are lost.

Station rating (0..1) combines service frequency (`headway`), mean waiting time, crowding and lost units; it scales
how many passengers are generated and how much freight is offered there.

### 7.5 Payment (on arrival at the final station)

```
distKm  = max(PAY_MIN_DIST_KM, hypot(dx - ox, dy - oy) * TILE / 1000)      // straight line origin -> destination
seconds = max(1, (tick - t0) * DT)                                         // door to door, waits included
vEff    = distKm * 1000 / seconds                                          // map metres per sim second
speedF  = clamp(0.5 + 0.5 * vEff / CARGO[c].refSpeed, PAY_SPEED_MIN, PAY_SPEED_MAX)
pay     = sim.money.income(n * CARGO[c].value * distKm * speedF * PAY_SCALE)
```

`CARGO.refSpeed` is in map metres per sim second (it already includes `MOTION_SCALE`). The whole amount is credited to
the vehicle that makes the final delivery, under `LEDGER.INCOME_ROAD + vehicle.mode`. `economy.payment(cargo, n,
distM, seconds)` exposes the formula for UI estimates. Delivered units count in `econ.delivered*`, the town's
`demand[].got` / `paxMoved`, the industry's `got[]`.

### 7.6 Towns and industries

- Town growth (monthly): `rate` from passenger service (`paxMoved / paxMade`, coverage), goods satisfaction (`sat` of each
  demanded good), reachability (number and size of towns reachable by passenger service) minus emissions (mean
  `pollution` over the town) and traffic. Growth adds buildings on free tiles next to streets, upgrades levels (denser
  towards the centre), and extends the street grid (via `road.build` owner TOWN) when frontage runs out. Zones: RES
  around, COM along the main streets and centre, IND at the edge downwind. Each town demands 2 to 4 goods from
  `townGoods(climate, year)`, more as it grows. `town.traffic` rises with population per street tile and falls with
  passenger service.
- Industries: level goes up after ~12 good months (supplied >= 70% and shipped >= 70%), down after ~18 bad months
  (shipped < 20%), never below 1 unless the industry closes (rare, posts news). Output = `base *
  INDUSTRY_LEVEL_MULT[level]` batches per month, limited by the scarcest required input; optional inputs add `boost`.

## 8. Sim module APIs (`sim.api`)

Signatures and behaviour: the `@typedef {Object} <Name>Api` block in each stub is authoritative. Summary:

### 8.1 `sim.api.world`

`*generate()`, `heightAt(x, z)`, `tileHeight(tx, ty)`, `tileSlope(tx, ty)`, `isWater(tx, ty)`, `waterDepth(tx, ty)`,
`isNavigable(tx, ty)`, `isBuildable(tx, ty, maxSlope?)`, `canBuildRect(tx, ty, w, h, opts?)` -> `{ok, error?, tx?, ty?}`,
`setVertexHeights(vis, ys, {dryRun?, force?})` -> `{ok, error?, volume, cost}`, `flattenRect(tx, ty, w, h, y?, opts?)` ->
`{ok, error?, y, volume, cost}`, `nearestWater(tx, ty, r)` -> `{tx, ty}|null`.
`setVertexHeights` and `flattenRect` do not charge: the caller adds `cost` to its command.
Hot-path callers may use the equivalent pure functions of `grid.js` directly with `state.world`.

### 8.2 `sim.api.network`

`init()`, `node(id)`, `edge(id)`, `station(id)`, `depot(id)`, `nodeAt(net, tx, ty, lvl?)`, `nodesAt(tx, ty)`,
`edgeBetween(a, b)`, `otherEnd(edge, node)`, `nodePos(node, out?)`, `chunkEdges(ci)`,
`findPath(mode, fromNode, toNode, {electric?, bus?, hs?, fromDir?})` -> Path|null,
`findWaterPath(fromTile, toTile)` -> WaterPath|null, `stationAt(tx, ty)`, `depotAt(tx, ty)`, `stationsCovering(tx, ty)`,
`catchmentTiles(station)`, `catchmentGrid()`, `transferNeighbors(station)`, `maintenanceTotals()`,
`nearestEdge(net, x, z, maxDist)`, `footprint(kind, opts?, rot?)`, `blockOf(edge)`.

### 8.3 `sim.api.economy`

`*init()`, `loadVehicle(v, station, line, stopIndex, maxUnits)` -> units, `unloadVehicle(v, station, maxUnits, rule)` ->
shared `{moved, income, remaining}`, `waitingFor(station, line, classMask?)`, `stationWaiting(station)`, `dropLoad(v)`,
`payment(cargo, n, distM, seconds)`, `townAt(tx, ty)`, `industryAt(tx, ty)`, `connections(town)`, `trafficAt(tx, ty)`,
`addEmission(x, z, amount)`, `stationCargo(station)` -> `{acceptsTown, accepts, supplies}`.

### 8.4 `sim.api.vehicles`

Static exports: `VEHICLE_MODELS`, `modelByKey(key)`, `RFLAG`, `RENDER_STRIDE`.
`models`, `modelByKey(key)`, `available(year, {mode?, kind?})`, `consistInfo(units)` -> ConsistInfo, `init()`, `get(id)`,
`render` (VehicleRenderData, section 9.2), `partStart(vehicle)`, `isEdgeBusy(edge)`, `isStationBusy(station)`,
`depotVehicleCount(depot)`, `linePolyline(line)` -> `Float32Array` xyz, `canBuy(depot, units, line?)`.

Catalogue requirements: at least 90 models, every `BODY` style used, every mode covered in every era it exists
(road and rail from 1850, tram from 1860, water from 1850, air from 1920), freight bodies for every `CARGO_CLASS`
on road and rail, `yearFrom/yearTo` chained so each role always has a purchasable model from its first year to
2050, high-speed sets from 1975, aircraft `runway` matched to `AIRPORT_SIZES`. Train physics: tractive force =
min(`te`, power / speed), resistance from weight and speed, gradient from pitch, acceleration from the sum over the
consist; road, ship and aircraft use simpler power-to-weight curves.

### 8.5 `sim.api.company` and static exports

Static: `MISSIONS` (>= 6, across eras), `ACHIEVEMENTS`, `TUTORIAL_STEPS`, `formatMoney(n)`, `formatDate(cal)`,
`saveGame(state, meta)` -> text, `loadGame(text)` -> `{ok, state, meta}|{ok:false, error}`, `peekSave(text)` -> meta|null,
`shouldAutosave(secondsSinceLast, intervalMinutes, state)`.
Runtime: `init()`, `dateText()`, `value()`, `loanInfo()`, `post(kind, text, ref?, x?, z?)`, `mission()`, `tutorial()`,
`achievements()`, `inflationAt(year)`.
Company also owns: inflation (`company.inflation *= 1 + INFLATION_PER_YEAR` each year), company value (monthly),
bankruptcy (not in sandbox: `BANKRUPT_MONTHS` consecutive month ends with money below zero and no loan headroom
-> `bankrupt = true`, pause, `company:bankrupt`), mission evaluation from the state (`econ.delivered`, `towns[].pop`,
`econ.links`, ledger, `company.value`), medals by finishing year, tutorial steps advanced by conditions on state
and events.

## 9. Renderer <-> sim

### 9.1 Rules

- Render code reads `sim.state` and `sim.api`, listens to sim events, and **never writes to the state** and never calls
  `sim.exec` (tools and ui do that).
- Read once per frame, after `sim.tick(dt)`. Nothing in the state changes between ticks.
- Decide what to rebuild by comparing version counters (`state.ver.*`, `state.dirty.*`) with the values recorded at
  the last build. Do not rely on events for correctness (a loaded game emits none): events are only hints.
- Per-frame code allocates nothing: no `new THREE.Vector3` in loops, no array literals, no closures per entity.
- Everything repeated is an `InstancedMesh` with shared geometry and shared materials. Static network geometry is
  merged into one `BufferGeometry` per chunk and material. Chunk meshes get correct bounding spheres so three.js
  frustum-culls them; `core.view.chunkVisible / chunkDist` drive LOD and skipping work for hidden chunks.
- Rebuilds are budgeted: at most `quality.settings.chunkBuildsPerFrame` chunk (re)builds per system per frame, nearest
  first, so a big change never causes a hitch.

### 9.2 Vehicles

`sim.api.vehicles.render` (rewritten by system 300 every tick, not serialised):

```
count, cap
cur   Float32Array(cap * 6)   per part: x, y, z, heading, pitch, roll   at the current tick
prev  Float32Array(cap * 6)   the same at the previous tick
model Uint16Array(cap)        Model.idx (VEHICLE_MODELS[idx].body / era / lenM / color select the mesh)
veh   Int32Array(cap)         vehicle id
color Uint32Array(cap)        0xRRGGBB tint (line colour; company colour when unassigned)
flags Uint8Array(cap)         RFLAG: VISIBLE 1, MOVING 2, SMOKE 4, LOADED 8, TELEPORT 16, UNDERGROUND 32
ver                           bumps when count or the part <-> vehicle mapping changed
```

One part per consist unit; a vehicle's parts are consecutive, head first (`partStart(vehicleId)`). Position = centre of
the unit at ground/rail/water/air level. The renderer draws part `i` at `lerp(prev, cur, sim.alpha)` (shortest-arc for
heading; no interpolation when `TELEPORT` is set), skips parts without `VISIBLE`, hides `UNDERGROUND` parts (tunnels),
and culls by `vehicleDistance`. Vehicles in depots have no parts. Arrays may be reallocated when `cap` grows: re-read
the fields every frame, never cache the array references across frames.

### 9.3 What each renderer draws

- **render-core**: terrain chunks (vertex colours from `ground`, height, slope and climate; data-layer overlay texture),
  water (sea plane plus inland water at `waterY`), instanced forests from `forest` (deterministic placement via
  `hash2(seed, tx, ty)`; density and distance by quality), sky, sun, fog, shadows (high tier only).
- **render-entities**: roads (all types, lane markings by type, tram tracks, bus lanes), rail (ballast, sleepers,
  rails, catenary masts and wire), bridges by `BRIDGE_TYPES` look, tunnel portals, signals, level crossings; town
  buildings (3 zones x 5 levels x era styles from `buildings.year`, variant from `style`, facing `rot`); industries (one
  recognisable model per `INDUSTRY_TYPES` key, scaled detail by level); stations, depots, harbours, airports from
  their footprints and terminals; cargo piles at stations from `econ.stations[id].byCargo` (`CARGO.pile`,
  `CARGO.color`); vehicles (section 9.2) with smoke on the high tier; name labels; ghosts, highlights, line ribbons,
  catchment overlays.

## 10. Presentation layer

The **app context** is one plain object created by `main.js` and passed to every presentation factory:

```
app = {
  version,                 // string
  bus,                     // Events instance for presentation events (section 10.6)
  settings,                // { quality:'auto'|'low'|'medium'|'high', edgeScroll, autosaveMinutes, volume, muted,
                           //   showFps, dayTicks, uiScale, hints }  (main loads/saves it; change through app.game.setSetting)
  sim,                     // current sim or null (main menu)
  core, entities, ui, tools, audio, storage,
  game,                    // { phase:'menu'|'loading'|'playing', newGame(options) -> Promise<sim>, loadState(state),
                           //   loadSlot(slot) -> Promise, save(slot, name?) -> Promise, exitToMenu(), startMission(id),
                           //   setSetting(key, value) }   (main.js)
}
```

DOM contract: `index.html` has `<canvas id="view">` (full window, `touch-action: none`) and `<div id="ui">` above it
(`pointer-events: none`; its children enable them). The canvas receives all pointer input that the UI does not cover.
Every factory returns immediately (no awaiting) and every object has `attach(sim)` (a game became live) and
`detach()` (it ended: dispose GPU resources, DOM and listeners).

### 10.1 RenderCore - `createRenderCore(app, {canvas})`

Typedefs `RenderCore`, `CameraRig`, `Picker`, `View`, `Quality`, `QualitySettings`, `RenderStats` in
`src/render/core/index.js` are authoritative. Members: `THREE, renderer, scene, camera, groups{world, entities, overlay},
sunDir, attach, detach, resize, update(dt), render(), ready, buildProgress, rig, pick, quality, view, stats, layers,
project, texture`.

- Quality: `QUALITY_PRESETS` low / medium / high. `quality.set('auto')` picks a tier from the GPU string
  (`WEBGL_debug_renderer_info`), `hardwareConcurrency`, `deviceMemory` and screen size, then the governor refines it.
- Governor (`GOVERNOR`): EMA frame time above 22 ms for 1.5 s -> lower pixel ratio by 0.125 down to `minPixelRatio`, then
  draw distance x0.85 down to 1200 m, then shadows off, then (auto mode) one tier down; below 12 ms for 6 s -> step back
  up towards the preset. Changes mutate `quality.settings` in place, bump `quality.ver`, emit `quality:changed`.
- Low tier: no shadows, no post-processing, pixel ratio <= 1, tree density 0.35, flat water, no particles.
  No tier uses post-processing passes; anti-aliasing is MSAA on medium and high.
- Picking is an analytic heightfield ray march (no GPU readback, no scene raycast over terrain meshes).
- Camera: orbit rig, smooth, bounded to the map, follow target. The rig has no DOM listeners.

### 10.2 EntityRenderer - `createEntityRenderer(app)`

Typedef in `src/render/entities/index.js`. Members: `attach, detach, update(dt, alpha), ready, buildProgress,
setGhost(preview, valid), setHighlight(ref), setLineOverlay(lines), setCatchment(spec), pick(clientX, clientY),
vehiclePos(id, out), stats`. It adds its objects to `app.core.groups.entities` / `.overlay`, reads
`app.core.quality.settings` and `app.core.view` every frame, and reacts to `layer:changed` (`'flows'`, `'lines'`).

### 10.3 UI - `createUI(app, {root})`

Typedef and `WINDOW_KINDS` in `src/ui/index.js`. Members: `attach, detach, update(dt), showMainMenu, hideMainMenu,
showLoading(title), setLoading(progress, text), hideLoading, toast(text, kind), openWindow(kind, params), closeWindow,
closeAll, confirm(text, opts) -> Promise<boolean>, isTyping(), audio`. `createUI` also creates the audio module and
stores it in `app.audio`.

The UI must provide: main menu (new free game with every `GameOptions` field, campaign list with briefing and medals,
load, settings); HUD top bar (money, date, speed controls, total population, news ticker); build menus per mode with
era-gated items and prices (from the `constants.js` tables through `sim.money.price`); a cost preview panel fed by
`tool:preview`; every window in `WINDOW_KINDS`; tooltips; toasts; mission result and game-over dialogs; keyboard
help. Layout works from 1280x720 up and on tablets (touch targets >= 36 px).

### 10.4 Audio - `createAudio(app)` in `src/ui/audio.js`

`unlock(), play(name, opts?), setVolume(v), setMuted(m), setHum(level, mode), update(dt)`; names in `SOUNDS`.
Who plays what: ui plays `click/open/close/error/notify/success/cash/buy`; tools play `build/bulldoze/terraform/error`;
ui sets the hum once per second from the vehicles near the camera target.

### 10.5 Tools - `createTools(app, {canvas})`

Typedef, `TOOL_IDS`, `KEYMAP` in `src/tools/index.js`. Members: `attach, detach, update(dt), setTool(id, opts),
setOption(key, value), rotate(), cancel(), active`. Tool option names equal command payload names.
Preview loop per build tool: pointer move -> dry-run command (at most 20 per second, and only when the hovered tile
or the options changed) -> `app.entities.setGhost(result.preview, result.ok)` -> `tool:preview`. Commit on click or
drag release -> real command -> `tool:done` -> sound. The select tool calls `app.entities.pick()` then
`app.core.pick.ground()` and emits `select`.
Input routing (owned by tools): right-drag or two-finger drag pans, middle-drag or two-finger twist rotates/tilts,
wheel or pinch zooms toward the cursor, WASD/arrows pan, Q/E rotate, edge scroll when `settings.edgeScroll`; keyboard
shortcuts are ignored while `app.ui.isTyping()`.

### 10.6 `app.bus` events

| Event | Payload | Emitter |
|---|---|---|
| `game:attached` | `{sim}` | main |
| `game:detached` | null | main |
| `tool:changed` | `{id, opts}` | tools |
| `tool:preview` | `{ok, cost, error, message}` or null when there is nothing to preview | tools |
| `tool:done` | `{id, result}` | tools |
| `select` | `{kind, id}` or null (kinds as in `EntityRef`); ui opens the matching window, entities highlight | tools, ui |
| `layer:changed` | `{id}` | core (`layers.set`) |
| `quality:changed` | `{mode, tier}` | core |
| `settings:changed` | `{key, value}` | main (`app.game.setSetting`) |
| `camera:follow` | `{vehicle}` or null | ui |
| `ui:window` | `{kind, id, open}` | ui |

### 10.7 Boot, loop, automation handle (main.js)

Boot: build `app` -> `createRenderCore` -> `createEntityRenderer` -> `createUI` -> `createTools` -> show the main menu
(first interactive frame must not wait for anything heavy). New game: `createGame` -> drive `newGameSteps(sim)`,
yielding to the browser whenever 30 ms have passed and updating the loading bar -> `attach` all four -> hide loading
when `core.ready`.

Frame (one `requestAnimationFrame`):

```
dt = min(0.25, real seconds since last frame)
if (app.sim && phase === 'playing') app.sim.tick(dt)   // fixed steps, capped; never behind the loading bar
app.tools.update(dt)
app.core.update(dt)
if (app.sim) app.entities.update(dt, app.sim.alpha)
app.core.render()
app.ui.update(dt)
app.audio.update(dt)
```

When the tab is hidden the loop stops (rAF) and no catch-up happens on return (`dt` is capped).
`settings.fpsLimit` (0 = every display frame, else 30..240) skips rAF callbacks to cap the frame rate; main sets
`core.quality.capMs` to the capped interval so the governor does not read it as an overloaded GPU.

`window.__game` (stable, used by smoke tests and automation):

```
app                         the app context
ready                       true once a game is attached and the first frame was drawn
error                       null or the boot error text
sim, state                  getters for app.sim and app.sim.state (null in the menu)
exec(cmd)                   app.sim.exec(cmd)
fastForward(days)           run whole days synchronously -> ticks run
newGame(opts)               -> Promise<sim> (same as the menu's start button, no UI interaction needed)
stats()                     { ready, phase, frames, tick, year, money, tickMs, maxTickMs, vehicles, commands,
                              dropped, tool, loop: {frameMs, cpuMs, worstMs, simMs, limit},
                              render: {...core.stats}, entities: {...entities.stats} }
```

URL parameters honoured by main for automation: `?autostart=1` (skip the menu and start a game), `size`, `seed`,
`climate`, `year`, `towns`, `difficulty`, `sandbox`, `quality`, `fps`, `mission=<id>`, `load=<slot>`.

### 10.8 Storage (main.js)

`app.storage = { list() -> [{slot, meta}], save(slot, name?) -> Promise, load(slot) -> Promise<state>, remove(slot),
exportFile() , importFile(file) -> Promise<state>, getProfile(), setProfile(p) }`. Slots: `'auto'`, `'slot1'`..`'slot8'`.
Keys: `waybound.save.<slot>` (one header line `#waybound-slot {"enc":"gzip-base64"|"raw","meta":{...},"chars":n}`
so the slot list needs no unpacking, then the save text, gzip-compressed with `CompressionStream` and base64-encoded
when available, raw otherwise; a slot without the header still loads), `waybound.settings`, `waybound.profile` (campaign medals and achievements across games).
Export/import use the uncompressed save text as a `.json` file. Autosave: `shouldAutosave(...)`, written when the
sim is between frames; failures (quota) show a toast and never throw.

## 11. Save format

Text produced by `saveGame(state, meta)`:

```
{"format":"waybound-save","version":1,"meta":{name,savedAt,year,month,money,size,climate,mission,company},"state":{...}}
```

`state` is the whole state through `encodeState`: typed arrays become `{"$ta":"Float32Array","n":len,"d":"<base64>","rle":1?}`
(little-endian bytes; `rle` = byte run-length pairs, chosen automatically). `loadGame` rejects unknown formats and
newer versions and migrates older ones. `SAVE_VERSION` changes only when a shipped state field changes meaning.
Not saved (rebuilt from the state at start): path and route caches, catchment caches, render data, anything else in
closures. Vehicles therefore store their position as stable data (edge id + offset, node ids, tile index), never
references to cached Path objects. The company test must prove `encode -> decode -> resume -> run` equals running on.

## 12. UI <-> sim

- The UI reads the state and `sim.api` directly and changes the game only through `sim.exec`. It shows
  `result.message` when a command fails.
- Refresh policy: `ui.update(dt)` is called every frame but each widget refreshes on its own clock: HUD <= 4 Hz, open
  windows <= 5 Hz and only when visible and not minimised, charts only when `company.moneyVer` or the month changed,
  minimap <= 2 Hz (terrain layer cached, only dots redrawn). Skip the DOM write when the text did not change.
- No layout thrash: never read layout (`offsetWidth`, `getBoundingClientRect`) inside update loops; batch DOM writes;
  dragging windows uses `transform`.
- Lists longer than 100 rows are virtualised or paged (vehicle list, catalogue, news, station cargo).
- All money through `formatMoney`, dates through `formatDate`, cargo and class names from `CARGO` / `CARGO_CLASS_NAMES`.
- UI state that should survive reloads goes to `app.settings`, never into the sim state.

## 13. Performance budgets

Reference device: 4-core laptop with integrated graphics (2017 class), 1366x768 to 1920x1080.

| Area | Budget |
|---|---|
| Sim tick, 384 map, 300 vehicles, 20 towns, 1x | average < 1.5 ms, worst < 4 ms; at 4x total sim time per frame < 6 ms |
| `vehicles.move` | < 3 microseconds per moving vehicle per tick on average; no allocation |
| Path query | cached hit O(1); miss < 0.3 ms typical, < 3 ms worst; at most 4 misses per tick, the rest wait a tick |
| Route table rebuild | <= 0.3 ms per tick until done |
| Town / industry updates | sliced: no tick processes more than one town's monthly growth |
| World generation, 384 map | < 4 s total on the reference device, yielding at least every 30 ms |
| Terrain | one mesh per chunk (16x16 tiles = 512 triangles), built once, rebuilt only when its `dirty.terrain` changes |
| Draw calls | low < 150, medium < 300, high < 500 at a typical town view |
| Triangles | low < 250k, medium < 600k, high < 1.5M in view |
| Frame time target | 60 fps on medium for the reference device; low tier must hold 30 fps on anything with WebGL2 |
| Chunk rebuilds | <= `chunkBuildsPerFrame`, each < 4 ms |
| Trees | instanced per chunk; beyond `treeDistance` not drawn; low tier 35% density |
| Buildings | instanced per chunk and model; simple box LOD beyond `detailDistance`; hidden beyond `buildingDistance` |
| Vehicles | pooled instanced meshes per body style; one buffer update per pool per frame |
| Textures | procedural canvases <= 256x256 (data-layer overlay N x N), total < 16 MB GPU |
| UI | < 1 ms per frame on average; windows refresh <= 5 Hz |
| Memory | < 400 MB JS heap on a large map |
| Save | autosave of a large map < 150 ms main-thread time |
| First load | menu interactive < 2 s after scripts load; no work before the first frame except creating the renderer |

Auto quality starts at `low` on software renderers and on GPUs it cannot identify with fewer than 4 cores.

## 14. Balance guidelines

- Start money 3M / 2M / 1.2M and loan limit 8M / 5M / 3M (easy / medium / hard), `DIFFICULTY` in `constants.js`.
  Inflation 1.2% per year on prices, running costs and income alike.
- Infrastructure base prices: the tables in `constants.js` (road 600..12000 per tile, track 3500 / 14000, catenary
  2500, signals 3000, bridges 9000..60000 per tile, tunnels 26000 / 32000 per tile, stations 6000..5.2M).
- Vehicle base prices (constant money) and yearly running cost (about 12-16% of price when new, rising to about 2x
  at end of life as `condition` falls): horse coach / cart 8-10k; early motor bus / lorry 25-40k; modern bus / truck
  90-160k; trams 16k-280k; steam locomotives 90k-450k; diesel and electric locomotives 0.5-1.8M; coaches and wagons
  7k-70k; multiple units 0.6-2.5M; high-speed sets 4-9M; boats and ships 70k-2.5M; aircraft 120k-9M.
  Lifetime 20-40 years. Top speeds: horse 12-16 km/h, steam bus 25, buses 40-100, lorries 30-90, trams 16-70,
  steam locomotives 45-140, diesel 100-160, electric 110-230, high speed 250-330, boats 12-45, hydrofoil 70,
  aircraft 160-920.
- Capacity: coach 8, buses 20-90, lorries 6-30, trams 20-220, rail coach 24-90, wagons 14-70, ships 60-900,
  aircraft 10-400.
- Payment: section 7.5. Target: a sensible first passenger line (6 coaches between two towns 1.5-2.5 km apart on an
  existing road) covers its running costs within a year and repays vehicles and stops in 3-5 years on medium;
  a well-used freight train repays its track in 3-6 years.
- Towns start at 300-2500 residents (by `townSites.size`) and can reach 15000+. Trip generation about 1 trip per
  resident per 20 days at rating 1. Raw industries produce 50-80 units per month at level 1 (`INDUSTRY_TYPES.base`).
- Vehicles: breakdown chance per day rises as `condition` drops (0 above 0.7), scaled by `DIFFICULTY.breakdowns`;
  a breakdown stops the vehicle for 2-6 days. Resale value falls linearly to 10% over the design life.

## 15. Testing and tooling

- `npm test` = `node --test "tests/*.test.mjs"` (Node 24 does not accept a bare directory). Every sim module ships
  `tests/<module>.test.mjs`; all must pass together. Tests import only core, the testkit and their own module, plus
  fakes for the `sim.api` parts they need, so they do not depend on other modules being finished:

  ```js
  import { createTestSim } from '../src/sim/core/testkit.js';
  import { install } from '../src/sim/network/index.js';
  const sim = createTestSim({ size: 64, world: { height: 2, water: { x0: 40, y0: 10, x1: 60, y1: 30 } }, install: [install] });
  sim.api.world = fakeWorld(sim);  // or install the real world module once it exists
  sim.start();
  ```

  `createTestSim` gives a strict (`sim.strict`), sandbox sim on a flat hand-made world.
- `tests/core.test.mjs` also holds integration checks that must keep passing once the stubs are replaced: every
  module file exports its contracted names; `newGame({options: {size: 64}})` works (worldgen must accept any size
  that is a multiple of 16 from 32 up, with as few as 1 town); `loan.take` works on a fresh medium game; a game
  saved at tick 50 and resumed runs on to exactly the same `stateHash` as the original; two runs with the same seed
  and commands hash equal; a 384 map with no vehicles averages under 1 ms per tick.
- `tests/e2e.test.mjs` (tools-main) is the integration proof, pure sim in Node via `newGame`: generate a small world;
  pick two towns; `road.build` between them along `route8` waypoints; find straight road tiles near each centre by
  dry-running `station.build {kind:'bus_stop'}` on tiles around `town.tx, town.ty`; `depot.build {mode: MODE.ROAD}`
  next to the road; `line.create`, `line.addStop` x2; `vehicle.buy` with the first `available(year, {mode, kind:'bus'})`
  model; `sim.runDays(730)`; assert `state.econ.delivered[CARGO_ID.PAX] > 0` and positive road income in the ledger.
  Then a rail freight chain (stations covering a raw industry and its processor, `rail.build` between platform end
  tiles from `station.terminals[0].nodes`, rail depot, locomotive + wagons of the right class, assert the processor's
  `got` / `lastGot` > 0), then a ship line between two harbours and a plane line between two airports (start year
  >= 1920).
- `node tools/serve.mjs [port] [root]` static server. `node tools/smoke.mjs [cdpPort] --serve <port> [--query ..]
  [--wait-for expr] [--eval expr | --script file] [--screenshot png]` launches installed Chrome or Edge headless
  (`--headless=new --use-angle=d3d11`), collects console errors, exceptions and failed requests, prints JSON, exits
  non-zero on any error, always kills the browser. Example:
  `node tools/smoke.mjs 9333 --serve 0 --query "autostart=1&size=small" --wait-for "window.__game.ready" --eval "window.__game.stats()" --screenshot out.png`.
  Use a different CDP port per concurrent run.

## 16. Deliverables per owner

Each owner replaces its stub and delivers everything the task brief lists for its module. Cross-checks:

- **worldgen**: `generate` for all sizes, climates and option ranges; terraform commands; forest bulldozer; `world`
  API; deterministic for a seed; tests for determinism, option effects, site validity, terraform validity and cost.
- **network**: all section 5 rules and 6.3 commands with dry-run previews; pathfinding for road, tram, rail, water;
  catchment; maintenance totals; bulldozers; tests for building, junctions, bridges/tunnels, crossings, stations of
  every kind, signals/blocks, path cache invalidation, refunds.
- **economy**: `init` (towns with streets and buildings, industries), sections 7.1-7.6, the load/unload API,
  bulldozers; tests with a fake network and fake lines for routing, generation, give-up, payment, growth, levels.
- **vehicles**: catalogue (>= 90), 6.5 commands, movement for all five modes, reservations, loading, aging, statistics,
  render data; tests for catalogue validity, consist physics, line editing, movement on hand-built networks,
  no-collision on single track, load rules, replace/sell.
- **company**: ledger close, loans, interest, upkeep charging, inflation, value, bankruptcy, news, achievements,
  >= 6 missions, tutorial, save/load with round-trip and continue-identically tests, autosave policy.
- **render-core**, **render-entities**, **ui**, **tools-main**: sections 9, 10, 12, 13.

## 17. As built: readings of open points and additions

Recorded when the modules were integrated. Additions are optional for other modules unless stated; every added
state field is JSON data (or a typed array) and is saved with the game. Typedefs in each module's `index.js` list
the full field sets.

### 17.1 world
- `state.world.rivers = [{sx, sy, mx, my, len, nav, into: 'sea'|'lake'|'river'}]`.
- Brush of radius r covers vertices with `dx^2 + dy^2 <= r(r+1)` (r 1 = 3x3, r 2 = 5x5 without corners).
- Terraform commands also lock vertices touching `TFLAG.BRIDGE_ABOVE` / `TUNNEL_BELOW` tiles; `setVertexHeights` and
  `flattenRect` respect occupied tiles only. Lakes and rivers spread only into a basin the new ground closes; banks
  that would drain them stay at the water surface (a brush that can change nothing else answers `ERR.INVALID`; a
  solver that does not settle in 8 rounds `ERR.INVALID`; more than 60000 vertices `ERR.LIMIT`). The sea floods normally.
- Industry distances: from town centre to footprint (Chebyshev, at least 10-14 tiles), `near_town` and the 60-tile
  chain reach from the footprint centre; sites 4 tiles apart, 3 from water; footprints are handed over level.
- Maps below 192 tiles may get fewer towns than asked (at least one) and, when tiny or drowned, no full chains.
- Generation never advances `state.rng`; each phase uses `rngFork(state.rng, salt)`.

### 17.2 network
- API: `blockOfNode(node)`, `airRoute(from, to)` (frozen take-off / climb / cruise / descent / landing polyline,
  cached by `ver.stations`), `lanesFrom(edge, fromNode, {bus})`, `pathStats()`; static export `PART`.
- `Edge.part`: 0 ordinary, 1 inside a station, 2 free join of a depot or truck station to the network. Parts 1 and 2
  cost, refund and maintain nothing themselves and take no signals; `net.remove` refuses part 1.
  `Station.maint / access / driveRow`, `Depot.maint`.
- Upkeep is rounded per edge; town roads add none. Extra yearly base upkeep: tram track 60, wire 30, bus lane 20,
  signal 60, train station 60 per platform tile, truck station 150 per bay, harbour 800 per dock.
- Upgrades cost `max(new - old, 20% of new)` per tile; downgrades and removed add-ons refund nothing.
- Harbour footprint is 2 deep along `rot` by 3 wide. `station.extend` (train) takes over plain straight in-line track.
- Rail `findPath` without `hs` estimates times with speeds capped at 200 km/h. `edgeBetween(a, a)` is 0.

### 17.3 economy
- Event `cargo:delivered {station, n, income}` (at most once per station per day).
- Town demand rows carry `store` (up to 3 months of need); satisfaction uses `got + store`.
- `town.paxMade` counts wanted trips including those turned away by full queues or stations.
- Raw producers stop when their store is full; processors always process and lose output beyond their store;
  consumers with full stores still take a small paid trickle. Industry good/bad months use smoothed shares.
- Generation is limited by service: a line's queue at a station fills no faster than its vehicles carry it away.
- The route graph is rebuilt from a snapshot in the state under a fixed work count per tick (deterministic on load).
- Extra fields: Town `jobsCom, jobsInd, gx, gy, streets, lots, open, growAcc, milestone, rescan, penalty`; Industry
  `good, bad, idle`; StationEcon `waitEma, rv, lostDay, lostCargo, dn, dinc, acc, accR`; Packet `hop, c` (line 0 =
  walking transfer, -1 = no route); `econ.route, flowsCur, townQueue, indQueue, indListVer, wind, pollRow`.

### 17.4 vehicles
- `vehicle.x/y/z` is the front of the lead unit, `heading` the direction of travel; render parts are unit centres.
  Road and rail positions are node height + 0.15 m (the road surface); render-entities adds the rest up to the
  drawn running surface (tram +0.05, rail +0.32). Ships sit at the water surface, aircraft at flight height.
- Trains pass a signal only after reserving up to the next signal facing them (or the route end) and wait at the
  node in front of the signalled edge. Trains reverse only at platforms and depots (`pos.rev = 1`: push-pull).
  Single track with single-platform stations at both ends and two or more trains can block; the player needs a
  passing loop or a second platform.
- Terminal -1 is chosen when the leg starts; a train whose reservation keeps failing may switch platform.
- Line validity is judged for the line's first vehicle and the largest runway its aircraft need.
- `legTime` in sim seconds, departure to departure; only validity, class mask, stops and the vehicle set bump
  `ver.lines`. New vehicles of a line leave their depot spaced by the line's headway.
- `line.setVehicleCount` down removes the newest vehicles at once (returned in `removing`); they are sold in the depot.
  `vehicle.assign` to another line and `vehicle.replace` drop cargo; auto-replace runs in the depot or empty at a stop.
- `consistInfo` checks availability against the current year and still fills every number.
- Running cost is charged daily while out of the depot; breakdowns never hit airborne aircraft.
- Aircraft reserve the destination runway 1.6 km before touchdown, otherwise hold in a 700 m circle.
- Model news on the year change as `NEWS.VEHICLE_NEW` / `NEWS.INFO` with `ref {kind:'model', id:key}`.
- Budgets: at most 6 leg starts and 1 reservation-aware rail search per tick (state-driven, deterministic).
- Known limits: road vehicles queue per lane but do not yield at junctions and never overtake; ships keep apart only
  at docks; corners are rounded through unit headings only.
- Additions: vehicle fields `power, te, electric, hs, runway, classes, isBus, loadRate, runCost, emissions, steam`;
  line fields `stats.cur, rev, calc, legMeasured, warned`; API `replacementUnits`, `replaceCost`, `canBuy().message`;
  static `successorOf`, `availableModels`, `consistSummary`.

### 17.5 company
- Bankruptcy: `BANKRUPT_MONTHS` month ends in a row with a negative balance the unused credit cannot cover; overdrafts
  are charged the loan rate + 4% (not in sandbox). `maxLoan` follows inflation upward.
- Operating profit = LEDGER 0..14 (income minus running and upkeep). Objectives are checked daily and at year close;
  the year-close value counts for the ended year.
- Company value = money - loan + vehicle values + refund share of player infrastructure (rolling scan, may lag ~8 days).
- Vehicle availability news: whichever of vehicles / company posts first wins; nothing is announced twice.
- Command `tutorial.restart {}`. Mission fields `order, start {money?, loan?}, deadline, script, requires`.
- Sandbox games do not unlock money achievements. Saves are produced by `encodeGameState` (byte-identical to
  `encodeState`, faster) and validated structurally on load.

### 17.6 render
- core: `dispose()`; rig extras `eyeX/eyeY/eyeZ, targetY, eyeClear, viewH, tanHalfFov`; view `chunkMinY/chunkMaxY,
  boundsVer`; quality `frameMs, capMs, effectivePixelRatio(), govern(dt, cpuMs, active)`. The build grid shows for
  any tool but `select`. Core paints `height, slope, landuse, catchment, emissions`; for `flows` and `lines` it only
  dims the ground and render-entities draws the overlay.
- entities: label atlas pages are 512 x 512 (one draw call per page). Picking: a vehicle anywhere on the ray wins,
  else the front-most structure; on shared tiles the station is reported; stations over 6 tiles are pickable up to
  12 m above their base. `model.color` is the livery, `render.color` a stripe. Each body style is modelled once per
  era and stretched to `model.lenM`. Entities also highlight on the bus `select` event. `stats` adds `triangles,
  labels, pools`; `dispose()` frees shared materials.

### 17.7 ui, tools, main
- `ui.closeWindow()` without arguments backs out of one thing per call (stop picking, build menu, top window, then
  the game menu); repeated calls within 60 ms close only one window.
- Window shortcut keys toggle; company name and livery are set by `company.rename` after `newGame`.
- Extra sounds `hover, horn, whistle, bell`; extra settings keys `minimapDock`, `lastNewGame`, `fpsLimit`.
- Tools: at most 20 dry runs per second, only when hovered tile, options or world versions change; unaffordable
  previews are red; road / rail / upgrade build on release or click-click; Shift + drag with the bulldozer removes
  only the stretch of network; touch taps preview first and build on the second tap; T rotates or flips the bend.
- `app.game.save(slot)` rejects with a readable Error; `loadSlot` never rejects (toast + null); `quickSave()` (F5).
