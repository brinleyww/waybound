// Sky, sun, ambient light, fog and the sun shadow.
// The sky is one cube pinned to the far plane and drawn after everything opaque, so pixels covered by
// the ground cost nothing. Its horizon colour is the fog colour: distant terrain dissolves into it.
// Shadows are a single map around the camera target; the light moves in whole shadow texels so edges
// do not crawl while the camera pans.

const SKY_VERT = `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
  gl_Position = p.xyww;
}`;

const SKY_FRAG = `
uniform vec3 uZenith; uniform vec3 uHorizon; uniform vec3 uSunDir; uniform vec3 uSunColor;
uniform float uTime; uniform sampler2D uNoise;
varying vec3 vDir;
void main() {
  vec3 d = normalize(vDir);
  float up = max(d.y, 0.0);
  vec3 col = mix(uHorizon, uZenith, pow(up, 0.5));
  float s = max(dot(d, uSunDir), 0.0);
  col += uSunColor * (pow(s, 6.0) * 0.12 + pow(s, 90.0) * 0.35 + smoothstep(0.9993, 0.9997, s));
  #if SKY_CLOUDS == 1
    vec2 uv = d.xz / (d.y + 0.16);
    float n = texture2D(uNoise, uv * 0.11 + vec2(uTime * 0.0016, uTime * 0.0007)).r * 0.62
            + texture2D(uNoise, uv * 0.31 - vec2(uTime * 0.0011, 0.0)).g * 0.38;
    float cover = smoothstep(0.44, 0.64, n) * smoothstep(0.03, 0.3, d.y);
    col = mix(col, mix(uHorizon, vec3(1.0), 0.75), cover * 0.82);
  #endif
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/**
 * @param {object} THREE
 * @param {object} env { scene, noiseTexture, sunDir: {x,y,z} unit vector toward the sun }
 */
export function createSky(THREE, env) {
  const sunDir = new THREE.Vector3(env.sunDir.x, env.sunDir.y, env.sunDir.z).normalize();
  const uniforms = {
    uZenith: { value: new THREE.Color(0x3d7fc9) },
    uHorizon: { value: new THREE.Color(0xbcd6e6) },
    uSunDir: { value: sunDir },
    uSunColor: { value: new THREE.Color(0xfff2d9) },
    uTime: { value: 0 },
    uNoise: { value: env.noiseTexture },
  };
  const materials = [0, 1].map((clouds) => new THREE.ShaderMaterial({
    name: 'sky' + clouds,
    defines: { SKY_CLOUDS: clouds },
    uniforms, vertexShader: SKY_VERT, fragmentShader: SKY_FRAG,
    side: THREE.BackSide, depthWrite: false, depthFunc: THREE.LessEqualDepth, fog: false,
  }));
  const dome = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), materials[0]);
  dome.frustumCulled = false;
  dome.matrixAutoUpdate = false;
  dome.renderOrder = 900;
  env.scene.add(dome);

  const fog = new THREE.Fog(0xbcd6e6, 1500, 3600);
  env.scene.fog = fog;
  env.scene.background = null;

  const hemi = new THREE.HemisphereLight(0xcfe2f5, 0x6b6a50, 1.25);
  env.scene.add(hemi);

  const sun = new THREE.DirectionalLight(0xfff2d9, 2.6);
  sun.castShadow = false;
  sun.shadow.bias = -0.0004;
  env.scene.add(sun);
  env.scene.add(sun.target);

  // Light-space axes for texel snapping.
  const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), sunDir).normalize();
  const upL = new THREE.Vector3().crossVectors(sunDir, right).normalize();
  let shadowSize = 0, shadowHalf = 0;

  const sky = {
    sun, hemi, fog, uniforms,

    /** Colours of a climate palette (see palette.js). */
    setPalette(pal) {
      const m = pal.hex;
      uniforms.uZenith.value.setHex(m.skyZenith);
      uniforms.uHorizon.value.setHex(m.skyHorizon);
      uniforms.uSunColor.value.setHex(m.sun);
      fog.color.setHex(m.fog);
      hemi.color.setHex(m.hemiSky); hemi.groundColor.setHex(m.hemiGround); hemi.intensity = pal.hemiIntensity;
      sun.color.setHex(m.sun); sun.intensity = pal.sunIntensity;
    },

    /**
     * @param {number} dt
     * @param {object} settings quality settings
     * @param {number} drawDistance metres (fog end)
     * @param {number} tx @param {number} ty @param {number} tz  camera target
     * @param {number} camDist metres from the eye to the target
     */
    update(dt, settings, drawDistance, tx, ty, tz, camDist) {
      uniforms.uTime.value = (uniforms.uTime.value + dt) % 8192;
      const clouds = settings.tier === 'low' ? 0 : 1;
      if (dome.material !== materials[clouds]) dome.material = materials[clouds];
      fog.near = drawDistance * 0.5;
      fog.far = drawDistance;

      // Shadows only matter (and only resolve) while the camera is reasonably close.
      const want = settings.shadows && settings.shadowMapSize > 0 && camDist < settings.shadowDistance * 2.5;
      if (want !== sun.castShadow) sun.castShadow = want;
      if (!want) {
        sun.position.set(tx + sunDir.x * 1000, ty + sunDir.y * 1000, tz + sunDir.z * 1000);
        sun.target.position.set(tx, ty, tz);
        return;
      }
      if (shadowSize !== settings.shadowMapSize) {
        shadowSize = settings.shadowMapSize;
        sun.shadow.mapSize.set(shadowSize, shadowSize);
        if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
      }
      // Half extent follows the zoom in coarse steps (a change re-fits the whole map once, not every frame).
      let half = settings.shadowDistance;
      while (half * 0.5 > camDist * 0.9 && half > 150) half *= 0.5;
      const cam = sun.shadow.camera;
      if (half !== shadowHalf) {
        shadowHalf = half;
        cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
        cam.near = 10; cam.far = half * 4 + 400;
        cam.updateProjectionMatrix();
        sun.shadow.normalBias = (2 * half / shadowSize) * 1.6;
      }
      const texel = 2 * half / shadowSize;
      const a = tx * right.x + ty * right.y + tz * right.z, b = tx * upL.x + ty * upL.y + tz * upL.z;
      const da = Math.round(a / texel) * texel - a, db = Math.round(b / texel) * texel - b;
      const sx = tx + right.x * da + upL.x * db, sy = ty + right.y * da + upL.y * db, sz = tz + right.z * da + upL.z * db;
      const back = half * 2 + 200;
      sun.position.set(sx + sunDir.x * back, sy + sunDir.y * back, sz + sunDir.z * back);
      sun.target.position.set(sx, sy, sz);
    },

    dispose() {
      env.scene.remove(dome); env.scene.remove(hemi); env.scene.remove(sun); env.scene.remove(sun.target);
      env.scene.fog = null;
      dome.geometry.dispose();
      for (const m of materials) m.dispose();
      if (sun.shadow.map) sun.shadow.map.dispose();
    },
  };
  return sky;
}
