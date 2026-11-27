// render/core - renderer, scene, sky and light, camera rig, terrain, water, forests, quality governor,
// picking, data layers. OWNER: render-core.
// Contract: SPEC.md sections 9 (renderer <-> sim), 10.1 (RenderCore API), 13 (performance budgets).
// Browser only. Reads sim state, never writes it.
//
// Files: quality.js (tiers, detection, governor) - rig.js (orbit camera) - picking.js (heightfield ray cast) -
// view.js (per-chunk culling data) - palette.js (climate colours) - textures.js (procedural canvases) -
// sky.js (sky, sun, fog, shadow) - terrain.js / water.js / forest.js (world meshes) - layers.js (data overlay).

import * as THREE from 'three';
import { TILE } from '../../sim/core/constants.js';
import { QUALITY_PRESETS, GOVERNOR, createQuality, detectTier } from './quality.js';
import { createRig } from './rig.js';
import { raycastTerrain } from './picking.js';
import { createView, viewAttach, viewDetach, viewUpdate, frustumPlanes } from './view.js';
import { paletteFor } from './palette.js';
import { createTextures } from './textures.js';
import { createSky } from './sky.js';
import { createTerrain } from './terrain.js';
import { createWater } from './water.js';
import { createForest } from './forest.js';
import { createLayers } from './layers.js';

/**
 * Quality presets (values in quality.js). Keys are contract: render-entities reads them every frame from
 * core.quality.settings.
 * @typedef {Object} QualitySettings
 * @property {'low'|'medium'|'high'} tier
 * @property {number} pixelRatio        upper bound for renderer pixel ratio (actual = min(this, devicePixelRatio) x governor scale)
 * @property {number} minPixelRatio     governor never goes below this
 * @property {number} drawDistance      metres: fog end, camera far plane basis and chunk cull distance
 * @property {boolean} shadows
 * @property {number} shadowMapSize     0 | 1024 | 2048
 * @property {number} shadowDistance    metres around the camera target covered by the sun shadow frustum
 * @property {boolean} antialias        MSAA (context option: applied at startup only)
 * @property {number} treeDensity       0..1 fraction of forest instances drawn
 * @property {number} treeDistance      metres beyond which trees are not drawn
 * @property {number} detailDistance    metres beyond which buildings/industries use their simple LOD
 * @property {number} buildingDistance  metres beyond which town buildings are not drawn
 * @property {number} vehicleDistance   metres beyond which vehicles are not drawn
 * @property {number} labelDistance     metres beyond which station/industry labels are hidden (town labels always show)
 * @property {boolean} particles        smoke puffs
 * @property {number} water             0 flat colour, 1 animated shimmer, 2 shimmer + sky fresnel
 * @property {number} chunkBuildsPerFrame  max chunk mesh (re)builds per frame per system
 */
export { QUALITY_PRESETS, GOVERNOR };

/**
 * @typedef {Object} CameraRig          orbit camera over the ground. No DOM listeners: src/tools routes input here.
 * @property {number} x                 target on the ground (world m)
 * @property {number} z
 * @property {number} yaw               radians; camera sits at target + dist * (cos(pitch)*sin(yaw), sin(pitch), cos(pitch)*cos(yaw))
 * @property {number} pitch             radians above the horizon, clamped 0.2 .. 1.5
 * @property {number} dist              metres from the target, clamped 30 .. 1.2 * map width
 * @property {number} ver               bumps whenever the camera pose changed this frame
 * @property {(x:number, z:number, snap?:boolean) => void} setTarget
 * @property {(dxPx:number, dyPx:number) => void} panScreen      drag-pan by screen pixels (ground stays under the cursor)
 * @property {(dx:number, dz:number) => void} panLocal          keyboard/edge pan: metres right / forward relative to yaw
 * @property {(dYaw:number) => void} rotate
 * @property {(dPitch:number) => void} tilt
 * @property {(factor:number, clientX?:number, clientY?:number) => void} zoom   factor < 1 zooms in, toward the cursor when given
 * @property {(x:number, z:number, dist?:number, yaw?:number) => void} flyTo    smooth move (0.6 s ease)
 * @property {(getPos:((out:{x:number,y:number,z:number,heading:number}) => boolean)|null) => void} follow
 *           keep the target on a moving thing (return false from getPos to stop); any pan cancels it
 * @property {boolean} following
 * @property {() => {x:number,z:number,yaw:number,pitch:number,dist:number}} getState
 * @property {(s:{x?:number,z?:number,yaw?:number,pitch?:number,dist?:number}) => void} setState
 *
 * @typedef {Object} GroundHit
 * @property {number} x  @property {number} y  @property {number} z   world position hit (water surface over water)
 * @property {number} tx @property {number} ty                        tile under the cursor (clamped inside the map)
 * @property {number} vx @property {number} vy                        nearest terrain vertex
 * @property {boolean} water                                          the hit is on a water surface
 *
 * @typedef {Object} Picker
 * @property {(clientX:number, clientY:number, out?:GroundHit) => GroundHit|null} ground   null when the ray misses the map
 * @property {(clientX:number, clientY:number, out?:{ox:number,oy:number,oz:number,dx:number,dy:number,dz:number}) => {ox:number,oy:number,oz:number,dx:number,dy:number,dz:number}} ray
 *
 * @typedef {Object} View               culling data recomputed in update(), shared with render-entities
 * @property {number} cps               chunks per side
 * @property {Uint8Array} chunkVisible  per chunk: 1 = inside the frustum and within drawDistance
 * @property {Float32Array} chunkDist   per chunk: metres from the camera eye to the chunk centre
 * @property {number} camX @property {number} camY @property {number} camZ   camera eye
 * @property {number} frame             frame counter
 * @property {number} drawDistance      metres culled at this frame (settings.drawDistance, stretched when zoomed far out)
 * @property {number} visibleCount      chunks with chunkVisible = 1
 *
 * @typedef {Object} Quality
 * @property {'auto'|'low'|'medium'|'high'} mode     what the player chose
 * @property {QualitySettings} settings              live values (mutated in place; governor lowers pixelRatio/drawDistance/shadows)
 * @property {number} ver                            bumps on every change of settings
 * @property {(mode:'auto'|'low'|'medium'|'high') => void} set   also emits app.bus 'quality:changed'
 * @property {() => 'low'|'medium'|'high'} detect    GPU string / cores / memory heuristic used by 'auto'
 *
 * @typedef {Object} RenderStats
 * @property {number} fps @property {number} frameMs @property {number} drawCalls @property {number} triangles
 * @property {number} pixelRatio @property {string} tier @property {number} chunksVisible @property {number} geometries @property {number} textures
 * @property {number} cpuMs             main-thread milliseconds from core.update() to the end of core.render() (EMA)
 * @property {number} drawDistance      metres, as in View
 * @property {number} trees             tree instances drawn this frame
 * @property {number} chunkBuilds       terrain chunk meshes built since attach
 * @property {string} gpu               renderer string the auto detection saw
 *
 * @typedef {Object} RenderCore
 * @property {object|null} THREE        the three namespace (same module instance everyone gets from the importmap)
 * @property {object|null} renderer     THREE.WebGLRenderer
 * @property {object|null} scene
 * @property {object|null} camera       THREE.PerspectiveCamera
 * @property {{world:object|null, entities:object|null, overlay:object|null}} groups
 *           THREE.Group parents: world (terrain, water, trees - core), entities (everything render-entities adds),
 *           overlay (ghosts, highlights, line ribbons: no fog, drawn last)
 * @property {{x:number,y:number,z:number}} sunDir   unit vector from the ground toward the sun
 * @property {(sim:object) => void} attach           build the scene for a started sim (progressively, nearest chunks first)
 * @property {() => void} detach                     dispose everything built for the sim
 * @property {() => void} resize                     read the canvas CSS size and update renderer + camera
 * @property {(dt:number) => void} update            rig smoothing, governor, View, budgeted terrain/forest rebuilds, overlay refresh
 * @property {() => void} render                     draw one frame and update stats
 * @property {boolean} ready                         all terrain chunks near the camera exist
 * @property {number} buildProgress                  0..1 while the scene is first being built
 * @property {CameraRig} rig
 * @property {Picker} pick
 * @property {Quality} quality
 * @property {View} view
 * @property {RenderStats} stats
 * @property {{current:string, set:(id:string) => void, refresh:() => void}} layers
 *           terrain data overlay; ids from LAYERS. core paints height|slope|landuse|catchment|emissions into an
 *           N x N texture; 'flows' and 'lines' are drawn by render-entities. set() emits app.bus 'layer:changed'.
 * @property {(x:number, y:number, z:number, out?:{x:number,y:number,visible:boolean}) => {x:number,y:number,visible:boolean}} project
 *           world -> CSS pixels relative to the canvas
 * @property {(name:string) => object|null} texture  shared small procedural canvas texture by name
 *           ('noise', 'grain', 'blob', 'hatch', 'white': see textures.js)
 */

const FOV_DEG = 40;
/** Milliseconds per frame spent on (re)building world meshes: while loading, and during play. */
const BUILD_MS_LOADING = 14;
const BUILD_MS_PLAY = 4;
/** Seconds after the scene is first complete before the governor judges frame times (shader warm-up). */
const GOVERNOR_GRACE_S = 3;

/**
 * GPU name of a context. Without one a throwaway context is made: auto detection runs before the real
 * context exists, because that context's MSAA option depends on the answer.
 */
function readGpuName(gl) {
  try {
    const own = !gl;
    if (own) {
      const c = document.createElement('canvas');
      gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return '';
    }
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = (ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || '';
    if (own) {
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    }
    return String(name);
  } catch (e) {
    return '';
  }
}

/**
 * @param {object} app              the application context (SPEC 10)
 * @param {{canvas: HTMLCanvasElement}} opts
 * @returns {RenderCore}
 */
export function createRenderCore(app, opts) {
  const canvas = opts.canvas;
  const bus = app.bus;

  // ------------------------------------------------------------------ hardware and quality
  let renderer = null;
  let hardware = null, gpuName = null;
  function readHardware() {
    if (hardware) return hardware;
    if (gpuName === null) gpuName = readGpuName(renderer ? renderer.getContext() : null);
    const dpr = window.devicePixelRatio || 1;
    hardware = {
      gpu: gpuName,
      cores: navigator.hardwareConcurrency || 0,
      memory: navigator.deviceMemory || 0,
      pixels: (window.screen ? window.screen.width * window.screen.height : 0) * dpr * dpr,
    };
    return hardware;
  }
  const quality = createQuality({
    emit: (name, payload) => { if (bus) bus.emit(name, payload); },
    env: readHardware,
    dpr: () => window.devicePixelRatio || 1,
  });
  const wanted = app.settings && app.settings.quality;
  const startMode = wanted === 'low' || wanted === 'medium' || wanted === 'high' ? wanted : 'auto';
  const startTier = startMode === 'auto' ? detectTier(readHardware()) : startMode;

  // ------------------------------------------------------------------ renderer, scene, camera
  try {
    renderer = new THREE.WebGLRenderer({
      canvas, antialias: QUALITY_PRESETS[startTier].antialias, alpha: false, stencil: false, depth: true,
      powerPreference: 'high-performance', failIfMajorPerformanceCaveat: false,
    });
  } catch (e) {
    throw new Error('This browser or device cannot start WebGL 2, which Waybound needs to draw the world. (' + ((e && e.message) || e) + ')');
  }
  if (gpuName === null) gpuName = readGpuName(renderer.getContext());
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.shadowMap.enabled = true;       // costs nothing until the sun casts shadows (high tier)
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.setClearColor(0xbcd6e6, 1);

  const scene = new THREE.Scene();
  const groups = { world: new THREE.Group(), entities: new THREE.Group(), overlay: new THREE.Group() };
  groups.world.name = 'world'; groups.entities.name = 'entities'; groups.overlay.name = 'overlay';
  groups.overlay.renderOrder = 10;
  scene.add(groups.world, groups.entities, groups.overlay);

  const camera = new THREE.PerspectiveCamera(FOV_DEG, 16 / 9, 2, 4000);
  const tanHalfFov = Math.tan(FOV_DEG * Math.PI / 360);
  const projScreen = new THREE.Matrix4();
  const planes = new Float32Array(24);

  const sunLen = Math.hypot(0.45, 0.8, 0.4);
  const sunDir = Object.freeze({ x: 0.45 / sunLen, y: 0.8 / sunLen, z: 0.4 / sunLen });

  const textures = createTextures(THREE);
  const noise = textures.get('noise');
  const layers = createLayers(THREE, { emit: (name, payload) => { if (bus) bus.emit(name, payload); } });
  const sky = createSky(THREE, { scene, noiseTexture: noise, sunDir });
  const terrain = createTerrain(THREE, { group: groups.world, detailTexture: noise, overlayTexture: layers.texture });
  const forest = createForest(THREE, { group: groups.world });
  const water = createWater(THREE, { group: groups.world, noiseTexture: noise, overlayTexture: layers.texture, sunDir });
  const view = createView();

  // ------------------------------------------------------------------ picking and projection
  let state = null, world = null;
  let cssW = 1, cssH = 1, rectLeft = 0, rectTop = 0;
  const rayScratch = { ox: 0, oy: 0, oz: 0, dx: 0, dy: -1, dz: 0 };

  const pick = {
    ray(clientX, clientY, out = { ox: 0, oy: 0, oz: 0, dx: 0, dy: -1, dz: 0 }) {
      const m = camera.matrixWorld.elements;
      const px = (((clientX - rectLeft) / cssW) * 2 - 1) * tanHalfFov * camera.aspect;
      const py = (1 - ((clientY - rectTop) / cssH) * 2) * tanHalfFov;
      const dx = m[0] * px + m[4] * py - m[8], dy = m[1] * px + m[5] * py - m[9], dz = m[2] * px + m[6] * py - m[10];
      const inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
      out.ox = m[12]; out.oy = m[13]; out.oz = m[14];
      out.dx = dx * inv; out.dy = dy * inv; out.dz = dz * inv;
      return out;
    },
    ground(clientX, clientY, out) {
      if (!world) return null;
      const r = pick.ray(clientX, clientY, rayScratch);
      if (!out) out = { x: 0, y: 0, z: 0, tx: 0, ty: 0, vx: 0, vy: 0, water: false };
      return raycastTerrain(world, r.ox, r.oy, r.oz, r.dx, r.dy, r.dz, out) ? out : null;
    },
  };

  function project(x, y, z, out = { x: 0, y: 0, visible: false }) {
    const e = projScreen.elements;
    const w = e[3] * x + e[7] * y + e[11] * z + e[15];
    if (w <= 1e-6) { out.x = -1e5; out.y = -1e5; out.visible = false; return out; }
    const nx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w, ny = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
    out.x = (nx * 0.5 + 0.5) * cssW;
    out.y = (0.5 - ny * 0.5) * cssH;
    out.visible = nx >= -1 && nx <= 1 && ny >= -1 && ny <= 1;
    return out;
  }

  const rig = createRig({ pickGround: pick.ground });
  rig.tanHalfFov = tanHalfFov;

  // ------------------------------------------------------------------ quality application
  const stats = {
    fps: 0, frameMs: 0, drawCalls: 0, triangles: 0, pixelRatio: 1, tier: startTier, chunksVisible: 0, geometries: 0, textures: 0,
    cpuMs: 0, drawDistance: 0, trees: 0, chunkBuilds: 0, gpu: '',
  };
  let appliedVer = -1;

  function applyQuality() {
    appliedVer = quality.ver;
    const s = quality.settings;
    const pr = quality.effectivePixelRatio();
    if (Math.abs(renderer.getPixelRatio() - pr) > 1e-4) renderer.setPixelRatio(pr);
    stats.pixelRatio = pr;
    stats.tier = s.tier;
    stats.gpu = gpuName;
    menuDirty = true;
  }

  // ------------------------------------------------------------------ frame state
  let menuDirty = true, menuTime = 0, menuFrame = 0;
  let frameT0 = 0, lastDt = 0, cpuEma = 0;
  let pendingMax = 0, grace = 0;
  let gridTarget = 0;
  let camNear = 0, camFar = 0;

  const offTool = bus ? bus.on('tool:changed', (t) => { gridTarget = t && t.id && t.id !== 'select' ? 1 : 0; }) : null;

  function resize() {
    const w = Math.max(1, canvas.clientWidth || window.innerWidth || 1);
    const h = Math.max(1, canvas.clientHeight || window.innerHeight || 1);
    const rect = canvas.getBoundingClientRect();
    rectLeft = rect.left; rectTop = rect.top;
    if (w !== cssW || h !== cssH) {
      cssW = w; cssH = h;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      rig.viewH = h;
    }
    applyQuality();   // devicePixelRatio may have changed with the window (zoom, other monitor)
  }

  function placeCamera() {
    camera.position.set(rig.eyeX, rig.eyeY, rig.eyeZ);
    camera.lookAt(rig.x, rig.targetY, rig.z);
  }

  function attach(sim) {
    if (state) detach();
    state = sim.state; world = state.world;
    const pal = paletteFor(world.climate);
    sky.setPalette(pal);
    renderer.setClearColor(pal.hex.fog, 1);
    viewAttach(view, state);
    layers.attach(sim);
    terrain.attach(state, pal);
    terrain.uniforms.uOverlay.value = layers.texture;
    water.uniforms.uOverlay.value = layers.texture;
    water.attach(state, pal);
    forest.attach(state);
    rig.setWorld(world);
    const mid = world.size * TILE * 0.5;
    rig.setState({ x: mid, z: mid, dist: 600, pitch: 0.9, yaw: 0.6 });
    core.ready = false;
    core.buildProgress = 0;
    pendingMax = 0;
    grace = GOVERNOR_GRACE_S;
  }

  function detach() {
    if (!state) return;
    terrain.detach(); water.detach(); forest.detach(); layers.detach();
    terrain.uniforms.uOverlay.value = layers.texture;
    terrain.uniforms.uOverlayMix.value = 0;
    water.uniforms.uOverlay.value = layers.texture;
    water.uniforms.uOverlayMix.value = 0;
    viewDetach(view);
    rig.follow(null);
    rig.setWorld(null);
    state = null; world = null;
    core.ready = false;
    core.buildProgress = 0;
    stats.chunksVisible = 0; stats.trees = 0; stats.chunkBuilds = 0;
    menuDirty = true;
  }

  function update(dt) {
    frameT0 = performance.now();
    lastDt = dt;
    if (quality.ver !== appliedVer) applyQuality();
    const s = quality.settings;

    if (!state) {
      // Main menu: a slow turn under the sky.
      menuTime += dt;
      camera.position.set(0, 120, 0);
      camera.lookAt(Math.sin(menuTime * 0.01) * 100, 150, -Math.cos(menuTime * 0.01) * 100);
      sky.update(dt, s, s.drawDistance, 0, 0, 0, 1e9);
      return;
    }

    rig.update(dt);
    placeCamera();
    // Stretch the cull distance when zoomed far out, so the place being looked at is never in the fog.
    const stretch = rig.dist * 2.2;
    const drawDistance = s.drawDistance > stretch ? s.drawDistance : stretch;
    // The near plane stays well inside both the orbit distance and the clearance over the ground below the eye.
    let near = rig.dist * 0.04;
    if (near > rig.eyeClear * 0.4) near = rig.eyeClear * 0.4;
    if (near < 1.5) near = 1.5; else if (near > 60) near = 60;
    const far = drawDistance * 1.02;
    if (Math.abs(near - camNear) > camNear * 0.05 || far !== camFar) {
      camNear = near; camFar = far;
      camera.near = near; camera.far = far;
      camera.updateProjectionMatrix();
    }
    camera.updateMatrixWorld();
    projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustumPlanes(projScreen.elements, planes);
    viewUpdate(view, state, planes, rig.eyeX, rig.eyeY, rig.eyeZ, drawDistance);

    // One time budget for all world mesh work this frame, generous only while the loading screen is up.
    const loading = !core.ready;
    const budget = loading ? BUILD_MS_LOADING : BUILD_MS_PLAY;
    const builds = loading ? 1e9 : s.chunkBuildsPerFrame;
    terrain.update(view, s, builds, budget);
    let left = budget - (performance.now() - frameT0);
    water.update(view, s, loading ? 1e9 : 1, left > 0.5 ? left : 0.5, dt);
    left = budget - (performance.now() - frameT0);
    forest.update(view, s, builds, left > 0.5 ? left : 0.5);

    layers.update(dt, 1.5);
    const u = terrain.uniforms;
    u.uOverlayMix.value = layers.mix;
    water.uniforms.uOverlayMix.value = layers.mix;
    const dg = gridTarget - u.uGrid.value;
    if (dg !== 0) u.uGrid.value = Math.abs(dg) < 0.02 ? gridTarget : u.uGrid.value + dg * (1 - Math.exp(-dt * 10));

    sky.update(dt, s, drawDistance, rig.x, rig.targetY, rig.z, rig.dist);

    const pending = terrain.pending + water.pending + (loading ? forest.pending : 0);
    if (pending > pendingMax) pendingMax = pending;
    if (loading) {
      core.buildProgress = pendingMax > 0 ? 1 - pending / pendingMax : 1;
      if (pending === 0) { core.ready = true; core.buildProgress = 1; }
    }
    if (grace > 0 && core.ready) grace -= dt;

    stats.chunksVisible = view.visibleCount;
    stats.drawDistance = drawDistance;
    stats.trees = forest.stats.drawn;
    stats.chunkBuilds = terrain.stats.chunkBuilds;
  }

  function render() {
    if (!state) {
      // Nothing moves on the low tier's sky; with clouds a few frames per second are plenty behind a menu.
      menuFrame++;
      if (!menuDirty && (quality.settings.tier === 'low' || menuFrame % 4 !== 0)) return;
      menuDirty = false;
    }
    renderer.render(scene, camera);
    const cpu = performance.now() - frameT0;
    cpuEma += (cpu - cpuEma) * 0.1;
    quality.govern(lastDt, cpu, state !== null && core.ready && grace <= 0 && !document.hidden);
    const info = renderer.info;
    stats.frameMs = quality.frameMs;
    stats.fps = 1000 / quality.frameMs;
    stats.cpuMs = cpuEma;
    stats.drawCalls = info.render.calls;
    stats.triangles = info.render.triangles;
    stats.geometries = info.memory.geometries;
    stats.textures = info.memory.textures;
  }

  /** @type {RenderCore} */
  const core = {
    THREE, renderer, scene, camera, groups, sunDir,
    attach, detach, resize, update, render,
    ready: false, buildProgress: 0,
    rig, pick, quality, view, stats, layers, project,
    texture: (name) => textures.get(name),
    /** Free every GPU resource and listener (the page is going away or the renderer is being replaced). */
    dispose() {
      detach();
      if (offTool) offTool();
      terrain.dispose(); water.dispose(); forest.dispose(); layers.dispose(); sky.dispose(); textures.dispose();
      renderer.dispose();
    },
  };

  quality.set(startMode);
  resize();
  return core;
}
