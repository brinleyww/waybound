# Waybound

An original 3D transport tycoon for the browser. Found a transport company in 1850 with horse coaches and timber
trestles and carry it through two centuries of road, tram, rail, water and air transport: join towns, feed
industries, lay track across valleys and under hills, and keep the books in the black.

Every name, vehicle, town, cargo and piece of art in the game is invented and drawn in code. There are no external
assets: textures are small procedural canvases and the sounds are WebAudio synthesis.

## Features

- **Worlds**: seeded procedural maps (192, 256 or 384 tiles square, 16 m tiles) with hills, mountains, rivers,
  lakes and sea, three climates (temperate, arid, tropical) with their own colours, vegetation, industries and
  cargos, and options for hilliness, water, towns, industry density, start year (1850-2000), difficulty and sandbox.
- **Towns** with growing street grids and residential, commercial and industrial buildings that upgrade. Growth
  depends on passenger service, delivered goods and reach, and is held back by emissions and road traffic.
- **Economy**: passengers plus 23 cargos in multi-step chains across 24 industry types. Every unit has a
  destination and is routed over your network with transfers between lines and modes. Industries grow when they
  are supplied and shipped, and shrink when ignored. Payment depends on distance, speed and cargo value.
- **Infrastructure**: era-gated roads, tram track and wires, standard and high-speed rail with catenary, block and
  one-way signals, automatic junctions and level crossings. Bridges and tunnels are built when a drag crosses a
  valley or a hill. Terraforming, bulldozing with refunds and upgrade in place are all available. Stations: bus and
  tram stops, truck stations, train stations (1-8 platforms, through or terminus), harbours and airports, plus
  depots for every mode.
- **124 invented vehicles** from 1850 to 2030: horse coaches and carts, buses, trucks, trams, steam, diesel and
  electric locomotives, multiple units, wagons by cargo class, high-speed sets, river boats, steamers, cargo ships,
  hydrofoils, and propeller and jet aircraft. Trains are consists you compose, and they move with physics from
  power, weight and gradient. Vehicles age, break down and can be auto-replaced.
- **Lines** with stop lists, load rules, colours, frequency and profit statistics. Trains reserve signal blocks,
  ships sail on water, and aircraft taxi, take off, hold and land.
- **Company**: loans, interest, a monthly and yearly ledger, charts, company value, bankruptcy and difficulty.
- **Progression**: free play, a campaign of 8 scenario missions with medals, achievements, a news feed and a
  step-by-step tutorial.
- **Save and load**: 8 slots plus autosave in the browser, and export / import as a JSON file.

## Run locally

ES modules need a web server, so opening `index.html` from disk does not work. Use the static server in `tools/`:

```
node tools/serve.mjs 8080
```

Then open http://127.0.0.1:8080/. There is no build step and nothing to install. three.js 0.170.0 loads from the
jsDelivr CDN through the import map in `index.html`. Any static host works, and the repository is ready for
GitHub Pages as it is (`.nojekyll` included).

URL parameters for quick starts: `?autostart=1&size=medium&seed=7&year=1950&climate=arid&quality=low`, plus
`towns`, `difficulty`, `sandbox=1`, `mission=<id>`, `load=<slot>` and `fps=<cap>`.

## Controls

| Input | Action |
|---|---|
| W A S D / arrows, right drag, screen edge | Pan |
| Q / E, middle drag, Alt + drag | Rotate |
| R / F | Tilt |
| Mouse wheel, + / - | Zoom |
| Space / P | Pause / resume |
| 1 2 3 | Game speed 1x / 2x / 4x |
| Esc | Cancel the tool, then close the top window |
| B / Delete | Bulldozer (Shift + drag removes just a stretch of road or track) |
| T | Rotate what is being placed, or bend a road or track drag the other way |
| [ ] , Shift + wheel | Terraform brush size |
| L V M G N O | Lines, vehicles, map, finances, news, data layers |
| H / F1 | Help |
| Home | Fly to your company |
| F5 | Quick save |

Click anything in the world with the Inspect tool to open its window. A vehicle window can make the camera
follow that vehicle. On touch screens one finger uses the tool and two fingers pan, pinch-zoom and rotate. The
first tap of a station, depot or bulldozer shows the ghost and its price, and a second tap builds it.

## Settings and performance

The game has to stay smooth on integrated graphics and older laptops. Graphics quality is `auto` by default: it
picks low, medium or high from the GPU, and a frame-time governor then lowers the pixel ratio, draw distance and
shadows when frames run long. The low tier has no shadows and no post-processing, renders at a pixel ratio of 1 or
lower and draws fewer trees. Settings also offer a frame-rate cap (30 or 60 fps), edge scrolling, autosave
interval, day length, UI scale and volume.

Measured on 2026-11-27 (one desktop, headless Chrome):

| Case | Result |
|---|---|
| Sim, 384 map, 300 vehicles, Node 24 (`node tools/bench.mjs`) | 0.15 ms per tick on average, 0.9 ms p99, 2.1 ms worst; one 4x frame 0.29 ms |
| World generation, 384 map | about 0.4 s, longest step without yielding 16 ms |
| Browser, 384 map, 300 vehicles, high tier, 4x CPU slowdown | 60 fps, main thread 8 ms per frame |
| Browser, same, software renderer (SwiftShader) + 4x CPU slowdown, auto quality picks low | about 34 fps, p95 33-50 ms |

## Architecture

```
index.html        import map, boot splash, module preloads
src/main.js       boot, game flow (new / load / save / menu), fixed-step loop, autosave, window.__game
src/sim/          deterministic simulation: no DOM, no three.js, seeded RNG, runs in Node unchanged
  core/           state, ids, rng, grid, events, commands, serializer, constants, the tick scheduler
  world/          terrain, water, climate, forests, town and industry sites, terraforming
  network/        roads, rail, signals, bridges, tunnels, stations, depots, pathfinding, catchment
  economy/        towns, industries, cargo generation, routing with transfers, payment, pollution
  vehicles/       124-model catalogue, consists and physics, lines, movement for all five modes, reservations
  company/        ledger, loans, value, bankruptcy, news, achievements, missions, tutorial, save codec
src/render/       three.js presentation: reads sim state and events, never writes it
  core/           renderer, chunked terrain, water, forests, sky, camera rig, picking, data layers, quality governor
  entities/       network meshes, buildings, industries, stations, vehicles, labels, ghosts and overlays
src/ui/           DOM interface without a framework (HUD, build bar, windows, menus) and procedural audio
src/tools/        build tools and input routing (mouse, keyboard, touch), ghost previews, storage adapter
```

The sim changes only through commands (`sim.exec({type, ...}) -> {ok, error?, cost?, ...}`), which every tool and
window uses, or through the fixed 10 Hz tick. Heavy work is staggered: towns, industries, routing and vehicle
servicing run in slices across ticks, path searches are cached per network version, and the tile grid lives in
typed arrays. The renderer builds terrain and static network geometry per chunk, only when a chunk is dirty, and
draws every repeated object (trees, buildings, vehicles, signals, cargo piles) as instanced meshes with distance
LOD and per-chunk frustum culling.

`SPEC.md` is the technical contract between the modules (state, commands, events, APIs and budgets). Its section
17 records how open points were read and what each module added.

## Develop and test

```
npm test                                   # node --test "tests/*.test.mjs" (272 tests, includes the e2e playthrough)
node --test src/render/core/dev/check.mjs  # render-core logic: quality governor, rig, picking, culling
node tools/bench.mjs --size large --vehicles 300
node tools/smoke.mjs 9333 --serve 0 --query "autostart=1&size=small" --wait-for "window.__game.ready" \
  --eval "window.__game.stats()" --screenshot out.png
```

`tools/smoke.mjs` drives an installed Chrome or Edge headless over the DevTools protocol. It reports console
errors, failed requests and the value of an expression as JSON, and can throttle the CPU (`--cpu-throttle 4`) or
force the software renderer (`--gpu swiftshader`). `tools/perf-probe.js` measures frame times under load (see its
header). `tools/playbook.mjs` holds the scripted play (roads, stops, depots, freight chains, harbours, airfields,
lines) shared by the e2e test, the benchmark and the browser probe. `window.__game` exposes `exec`, `fastForward`,
`newGame` and `stats` for automation.

After adding or removing modules, run `node tools/preloads.mjs --write` to refresh the preload list in `index.html`.
