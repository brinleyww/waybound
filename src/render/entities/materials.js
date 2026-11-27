// Shared materials and the two tiny procedural textures of the entity renderer. One material per role,
// shared by every mesh of that role, so the renderer switches programs only a handful of times per frame.

import * as THREE from 'three';

/**
 * Per-instance tinting: vertex colour x mix(1, instanceColor, tintMask.x) x mix(1, tintB.rgb, tintMask.y).
 * Lets one instanced mesh carry two independent paint colours (body + line stripe) while windows, wheels
 * and trim keep their own vertex colours. Vertices with tintMask.z collapse to the origin while
 * tintB.a is 0 (the visible load of an empty wagon).
 */
function patchTint(mat) {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <color_pars_vertex>', '#include <color_pars_vertex>\nattribute vec3 tintMask;\nattribute vec4 tintB;')
      .replace('#include <color_vertex>', [
        '#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )',
        '  vColor = vec3( 1.0 );',
        '#endif',
        '#ifdef USE_COLOR',
        '  vColor *= color;',
        '#endif',
        '#ifdef USE_INSTANCING_COLOR',
        '  vColor *= mix( vec3( 1.0 ), instanceColor, tintMask.x ) * mix( vec3( 1.0 ), tintB.rgb, tintMask.y );',
        '#endif',
      ].join('\n'))
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n#ifdef USE_INSTANCING_COLOR\n  transformed *= mix( 1.0, tintB.a, tintMask.z );\n#endif');
  };
  mat.customProgramCacheKey = () => 'waybound-tint';
  return mat;
}

/**
 * Town buildings: every building is a few instances of one unit block (four walls and a roof). The
 * vertex shader shapes the roof per instance (pitch, hip), the fragment shader draws the windows
 * procedurally from the wall coordinates, so a whole chunk of town is one draw call with no texture.
 *   instanceColor  wall colour            iRoofCol  roof colour
 *   iA  roof rise / block height, hip inset (0..0.5), window bays along x, window bays along z
 *   iB  storeys, window width (0..1 of a bay), window height (0..1 of a storey), shop-front ground floor (0|1)
 *   aBk (per vertex)  x: 1 on ridge vertices, y: ridge end sign, z/w: roof face code (slope z / hip x)
 */
function patchBlock(mat) {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', [
        '#include <common>',
        'attribute vec4 aBk;',
        'attribute vec4 iA;',
        'attribute vec4 iB;',
        'attribute vec3 iRoofCol;',
        'varying vec3 vWin;',
        'varying vec3 vWinP;',
      ].join('\n'))
      .replace('#include <beginnormal_vertex>', [
        '#include <beginnormal_vertex>',
        'if ( aBk.z != 0.0 ) objectNormal = vec3( 0.0, 0.5, aBk.z * iA.x );',
        'else if ( aBk.w != 0.0 ) objectNormal = vec3( aBk.w * iA.x, iA.y + 1e-4, 0.0 );',
      ].join('\n'))
      .replace('#include <begin_vertex>', [
        '#include <begin_vertex>',
        'transformed.y += aBk.x * iA.x;',
        'transformed.x = mix( transformed.x, aBk.y * ( 0.5 - iA.y ), aBk.x );',
        'float isRoof = step( 0.5, abs( aBk.z ) + abs( aBk.w ) );',
        'float alongX = step( 0.5, abs( normal.z ) );',
        'vWin = vec3( mix( ( position.z + 0.5 ) * iA.w, ( position.x + 0.5 ) * iA.z, alongX ), position.y * iB.x, 1.0 - isRoof );',
        'vWinP = iB.yzw;',
      ].join('\n'))
      .replace('#include <color_vertex>', [
        '#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )',
        '  vColor = vec3( 1.0 );',
        '#endif',
        '#ifdef USE_INSTANCING_COLOR',
        '  vColor = mix( instanceColor, iRoofCol, step( 0.5, abs( aBk.z ) + abs( aBk.w ) ) );',
        '#endif',
      ].join('\n'));
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWin;\nvarying vec3 vWinP;')
      .replace('#include <color_fragment>', [
        '#include <color_fragment>',
        'if ( vWin.z > 0.5 && vWinP.x > 0.0 ) {',
        '  vec2 f = fract( vWin.xy );',
        '  vec2 fw = fwidth( vWin.xy ) + 1e-4;',
        '  float shop = vWinP.z * step( vWin.y, 1.0 );',
        '  vec2 fill = mix( vWinP.xy, vec2( 0.84, 0.62 ), shop );',
        '  vec2 lo = ( 1.0 - fill ) * vec2( 0.5, mix( 0.55, 0.22, shop ) );',
        '  vec2 a = smoothstep( lo - fw, lo + fw, f ) * ( 1.0 - smoothstep( lo + fill - fw, lo + fill + fw, f ) );',
        '  float m = mix( a.x * a.y, fill.x * fill.y, clamp( max( fw.x, fw.y ) * 1.8 - 0.35, 0.0, 1.0 ) );',
        '  vec3 glass = mix( vec3( 0.035, 0.055, 0.08 ), vec3( 0.10, 0.16, 0.20 ), f.y * a.y );',
        '  diffuseColor.rgb = mix( diffuseColor.rgb, glass, m * 0.92 );',
        '}',
      ].join('\n'));
  };
  mat.customProgramCacheKey = () => 'waybound-block';
  return mat;
}

/** 64x64 tile: white wall with one dark window. Multiplied with the wall's vertex colour. */
function windowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const x = c.getContext('2d');
  x.fillStyle = '#ffffff'; x.fillRect(0, 0, 64, 64);
  x.fillStyle = '#b9b5ad'; x.fillRect(12, 9, 40, 37);      // frame
  x.fillStyle = '#2c3640'; x.fillRect(14, 11, 36, 33);     // glass
  x.fillStyle = '#44535f'; x.fillRect(14, 11, 36, 9);      // sky reflection
  x.fillStyle = '#b9b5ad'; x.fillRect(31, 11, 2, 33);      // mullion
  x.fillStyle = '#d8d4cb'; x.fillRect(11, 46, 42, 3);      // sill
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 2;
  return t;
}

/** Soft round blob for smoke points. */
function puffTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(16, 16, 1, 16, 16, 15);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.6, 'rgba(255,255,255,0.55)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 32, 32);
  return new THREE.CanvasTexture(c);
}

const OUTPUT_CHUNKS = '#include <tonemapping_fragment>\n#include <colorspace_fragment>';

/** Smoke puffs: world-space points that grow and fade with age. aData = (age 0..1, size in metres, grey). */
function puffMaterial(map) {
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: map }, uScale: { value: 600 } },
    vertexShader: [
      'attribute vec3 aData;',
      'uniform float uScale;',
      'varying vec2 vFade;',
      'void main() {',
      '  vec4 mv = modelViewMatrix * vec4( position, 1.0 );',
      '  gl_Position = projectionMatrix * mv;',
      '  gl_PointSize = aData.y * ( 0.5 + aData.x * 1.6 ) * uScale / max( 0.1, -mv.z );',
      '  vFade = vec2( ( 1.0 - aData.x ) * ( 1.0 - aData.x ) * step( aData.x, 0.999 ), aData.z );',
      '}',
    ].join('\n'),
    fragmentShader: [
      'uniform sampler2D map;',
      'varying vec2 vFade;',
      'void main() {',
      '  float a = texture2D( map, gl_PointCoord ).a * vFade.x * 0.55;',
      '  if ( a < 0.01 ) discard;',
      '  gl_FragColor = vec4( vec3( vFade.y ), a );',
      '  ' + OUTPUT_CHUNKS,
      '}',
    ].join('\n'),
    transparent: true, depthWrite: false,
  });
}

/**
 * Name labels: screen-aligned quads cut from an atlas page. Sizes are CSS pixels, so text stays readable at
 * any zoom. iFar > 0 hides the label beyond that many metres (scaled by uFar); 0 keeps it always.
 */
export function labelMaterial(map) {
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: map }, uView: { value: new THREE.Vector2(1280, 720) }, uFar: { value: 1 } },
    vertexShader: [
      'attribute vec3 iPos;',
      'attribute vec4 iUv;',
      'attribute vec3 iSize;',
      'uniform vec2 uView;',
      'uniform float uFar;',
      'varying vec2 vUv;',
      'void main() {',
      '  vec4 mv = viewMatrix * vec4( iPos, 1.0 );',
      '  vec4 clip = projectionMatrix * mv;',
      '  float hide = step( 0.5, iSize.z ) * step( iSize.z * uFar, -mv.z );',
      '  clip.xy += ( position.xy * iSize.xy + vec2( 0.0, iSize.y * 0.5 + 6.0 ) ) / uView * 2.0 * clip.w;',
      '  gl_Position = mix( clip, vec4( 2.0, 2.0, 2.0, 1.0 ), hide );',
      '  vUv = iUv.xy + ( position.xy + 0.5 ) * iUv.zw;',
      '}',
    ].join('\n'),
    fragmentShader: [
      'uniform sampler2D map;',
      'varying vec2 vUv;',
      'void main() {',
      '  vec4 c = texture2D( map, vUv );',
      '  if ( c.a < 0.03 ) discard;',
      '  gl_FragColor = c;',
      '  #include <colorspace_fragment>',
      '}',
    ].join('\n'),
    transparent: true, depthTest: false, depthWrite: false,
  });
}

export function createMaterials() {
  const win = windowTexture();
  const puff = puffTexture();
  const m = {
    win, puff,
    /** Roads, rail, bridges: drawn slightly toward the camera so they never fight with the terrain below. */
    net: new THREE.MeshLambertMaterial({ vertexColors: true, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -6 }),
    /** Stations, depots and industries (merged per chunk): vertex colours x window map. */
    site: new THREE.MeshLambertMaterial({ vertexColors: true, map: win, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -3 }),
    /** Instanced vehicles and cargo piles: vertex colours with two tints, no texture. */
    tint: patchTint(new THREE.MeshLambertMaterial({ vertexColors: true })),
    /** Instanced town building blocks. */
    block: patchBlock(new THREE.MeshLambertMaterial()),
    /** Translucent overlays with per-vertex RGBA (ghosts, catchment, highlights). */
    overlay: new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, fog: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -12 }),
    /** Overlays that must stay visible through terrain and buildings (line ribbons, flows, selection). */
    overlayTop: new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, depthTest: false, fog: false, side: THREE.DoubleSide }),
    smoke: puffMaterial(puff),
    dispose() {
      win.dispose(); puff.dispose();
      m.net.dispose(); m.site.dispose(); m.tint.dispose(); m.block.dispose(); m.overlay.dispose(); m.overlayTop.dispose(); m.smoke.dispose();
    },
  };
  return m;
}
