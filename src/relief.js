import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { HEIGHT_GLSL, RAMP_GLSL, MOTION_GLSL, SKY_GLSL } from './glsl.js';
import { BLOCK_UNIFORMS, blockRows, blockMaterial, blockGeometry, countBlocks } from './blocks.js';

// Colours are authored in sRGB and written straight out; no working-space conversion.
THREE.ColorManagement.enabled = false;

// Heights live in a float texture rather than vertex attributes. That makes the
// waterfall window a single uniform, lets the display density differ from the
// analysis density, and gives the shader neighbour lookups for normals + shadows.
const VERT = /* glsl */ `
${HEIGHT_GLSL}
uniform float uW, uHt, uD, uReverse, uSkirt;
uniform vec3 uLightDir;
uniform float uShadowStr, uShadowLen, uShadowSteps;
uniform float uIntro, uIntroNear;
uniform float uRidges, uInstLast, uRowFlip;

varying vec3 vN, vView;
varying float vH, vCrest, vY, vV, vU, vDist, vShadow;

float landAt(float u, float dv, float ramp) { return shore(hAt(vec2(u, dv)) * ramp, u); }

void main() {
  float u = position.x;
  float top = position.y;
  // One strip is drawn once per ridge. uRowFlip runs the ridges in the other
  // order so the nearest is always drawn first (see Relief.orderFor).
  float k = float(gl_InstanceID);
  k = mix(k, uInstLast - k, uRowFlip);
  float v = (k + position.z) / max(uRidges - 1.0, 1.0);
  // Sample texel centres: when ridges and slices line up 1:1, each ridge reads
  // exactly its own slice instead of straddling two, which is what aliased.
  float dv = 0.5 / uDataSize.y + (uWinStart + v * uWinSpan) * (1.0 - 1.0 / uDataSize.y);

  float ramp = edges(v);
  float h = landAt(u, dv, ramp);
  // Draw-in: ridges rise one after another, starting with the one nearest the
  // camera. At uIntro = 1 every ridge is at full height.
  float rank = uIntroNear > 0.5 ? 1.0 - v : v;
  float grow = clamp((uIntro * 1.35 - rank) / 0.35, 0.0, 1.0);
  grow = grow * grow * (3.0 - 2.0 * grow);
  float crest = h * uHt * grow;
  float baseY = uSkirt > 0.0 ? max(0.0, crest - uSkirt * uHt) : 0.0;
  float y = mix(baseY, crest, top);

  float vv = mix(v, 1.0 - v, uReverse);
  float zs = mix(1.0, -1.0, uReverse);
  vec3 p = vec3((u - 0.5) * uW, y, (vv - 0.5) * uD);

  float du = 1.0 / uDataSize.x;
  float dvv = 1.0 / uDataSize.y;
  float gu = (landAt(u + du, dv, ramp) - landAt(u - du, dv, ramp)) * 0.5 * uDataSize.x;
  float gv = (landAt(u, dv + dvv, ramp) - landAt(u, dv - dvv, ramp)) * 0.5 * uDataSize.y;
  float dhdx = gu / max(uW, 1e-4);
  float dhdz = gv * uWinSpan * zs / max(uD, 1e-4);
  vN = normalize(vec3(-dhdx * uHt, 1.0, -dhdz * uHt));

  // march toward the light and see if the terrain occludes this crest
  float occ = 0.0;
  if (uShadowStr > 0.001) {
    vec3 L = normalize(uLightDir);
    for (int i = 1; i <= 12; i++) {
      if (float(i) > uShadowSteps) break;
      float t = uShadowLen * float(i) / uShadowSteps;
      vec2 sp = vec2(u + L.x * t / max(uW, 1e-4), dv + L.z * t * uWinSpan * zs / max(uD, 1e-4));
      float hh = landAt(sp.x, sp.y, ramp) * uHt;
      float ry = crest + L.y * t;
      occ = max(occ, clamp((hh - ry) / (0.3 * uHt + 1e-4), 0.0, 1.0));
    }
  }
  vShadow = 1.0 - occ * uShadowStr;

  vH = h;
  vCrest = crest - y;
  vY = y;
  vV = v;
  vU = u;

  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vDist = length(mv.xyz);
  vView = cameraPosition - p;
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
precision highp float;

uniform vec3 uBg, uShadow, uHighlight, uLine, uAccent, uLightDir;
uniform vec3 uStops[5];
uniform float uColorMode, uAmbient, uFillMix, uLineW, uLineOpacity, uRim;
uniform float uCrestShade, uCrestLen, uBaseFade, uFog, uFogNear, uFogFar;
uniform float uPlay, uPlayMode, uRidges, uSurface, uHt, uWinStart, uWinSpan, uEdge;

varying vec3 vN, vView;
varying float vH, vCrest, vY, vV, vU, vDist, vShadow;

${RAMP_GLSL}
${MOTION_GLSL}
${SKY_GLSL}
void main() {
  float rg = max(uRidges, 2.0);
  vec3 behind = backdrop();
  if (uPlayMode > 1.5 && vV > uPlay + 0.5 / rg) discard;

  vec3 n = normalize(vN);
  float lam = max(dot(n, normalize(uLightDir)), 0.0) * vShadow;
  float shade = uAmbient + (1.0 - uAmbient) * lam;

  vec3 col = (uColorMode < 0.5)
    ? mix(uShadow, uHighlight, shade)
    : ramp(vH) * (0.45 + 0.75 * shade);
  vec3 moving = uMotion > 0.5 ? movingColour(uWinStart + vV * uWinSpan, vH) : uLine;
  if (uMotion > 0.5) col = moving * (0.5 + 0.75 * shade);

  // darker the further a fragment sits below its crest (self-shadowing feel)
  float below = clamp(vCrest / max(uCrestLen * uHt, 1e-4), 0.0, 1.0);
  col = mix(col, uShadow, below * uCrestShade);

  col = mix(behind, col, uFillMix);

  // grazing-angle sheen picks the crests out of the mass
  if (uRim > 0.0) {
    float rim = pow(1.0 - clamp(dot(n, normalize(vView)), 0.0, 1.0), 3.0);
    col = mix(col, uHighlight, rim * uRim);
  }

  float d, px;
  if (uSurface > 0.5) {
    float s = vV * (rg - 1.0);
    d = abs(fract(s + 0.5) - 0.5);
    px = max(fwidth(s), 1e-5);
  } else {
    d = vCrest;
    px = max(fwidth(vCrest), 1e-6);
  }
  float lw = max(uLineW, 0.0) * 0.5;
  float line = 1.0 - smoothstep(max(lw - 0.5, 0.0) * px, (lw + 0.5) * px, d);
  // Lines mode has no faces to colour, so there the lines take it
  col = mix(col, uFillMix < 0.5 ? moving * (uMotion > 0.5 ? 1.25 : 1.0) : uLine, line * uLineOpacity);

  // the cursor rides the crest only, so a near ribbon can't flood the frame
  if (uPlayMode > 0.5) {
    float dd = abs(vV - uPlay) * (rg - 1.0);
    float near = 1.0 - smoothstep(0.5, 1.8, dd);
    float atCrest = 1.0 - smoothstep(0.0, 0.12 * uHt, vCrest);
    col = mix(col, uAccent, near * atCrest * 0.9);
  }

  // ground melts into the backdrop, and sooner toward the sides
  float melt = uBaseFade;
  if (uEdge > 0.0) melt = max(melt, 0.14 * (1.0 - smoothstep(0.0, uEdge, min(vU, 1.0 - vU))));
  if (melt > 0.0) col = mix(behind, col, smoothstep(0.0, melt * uHt, vY));

  col = mix(col, behind, clamp(smoothstep(uFogNear, uFogFar, vDist) * uFog, 0.0, 1.0));
  col += grainAt(gl_FragCoord.xy) / 255.0;

  gl_FragColor = vec4(col, 1.0);
}
`;

// The backdrop on its own, drawn first and behind everything.
const SKY_VERT = /* glsl */ `void main() { gl_Position = vec4(position.xy, 1.0, 1.0); }`;
const SKY_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uBg;
${MOTION_GLSL}
${SKY_GLSL}
void main() { gl_FragColor = vec4(backdrop() + grainAt(gl_FragCoord.xy) / 255.0, 1.0); }
`;

function makeSky(uniforms) {
  const mat = new THREE.ShaderMaterial({ uniforms, vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, depthTest: false, depthWrite: false });
  const sky = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  sky.frustumCulled = false;
  sky.renderOrder = -1;
  return sky;
}

// A view is an orbit direction plus, optionally, a flip of the time axis. The
// distance is always solved from the terrain's bounds (see solveFit), so any
// width, depth or window shape gets framed instead of guessed at.
const VIEWS = {
  reference: { az: -3, el: 21 },
  front: { az: 0, el: 9 },
  side: { az: 90, el: 20 },
  low: { az: -36, el: 7 },
  corner: { az: -49, el: 22.5 },
  // Time runs left to right across the screen with the bass range behind it:
  // the readable way to show a whole song at once. Seen from this side the time
  // axis would otherwise run right to left, hence the flip.
  timeline: { az: 72, el: 34, flip: true },
  top: { top: true },
};

// What-if snapshots are drawn larger than they are shown and scaled down, so a
// thumbnail reads like the full view shrunk rather than a mush of 1px lines.
const SNAP_WIDTH = 720;
const SNAP_COLS = 512;

const copyUniform = (dst, v) => {
  if (Array.isArray(v)) v.forEach((c, i) => dst.value[i].copy(c));
  else if (v && v.copy && !v.isTexture) dst.value.copy(v);
  else dst.value = v;
};

const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

export class Relief {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.linearFloat = this.renderer.extensions.has('OES_texture_float_linear');
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(30, 1, 0.05, 1000);

    this.dims = { W: 10, H: 3.4, D: 6 };
    this.disp = { ridges: 260, cols: 0 };
    this.renderScale = 1;
    this.inset = 0; // pixels on the right that the controls cover
    this.mode = 'ridges';
    this.tex = null;
    this.mesh = null;
    this.strips = null;
    this.dirty = true;   // something changed that the next frame has to draw
    this.visible = true; // false while the canvas has no size (a hidden pane)
    this.tween = null;
    this.onFrame = null;
    this.viewFlip = false;    // set by the view (timeline flips time)
    this.userReverse = false; // the Reverse time setting

    // Auto move: a steady orbit with elevation sway and a slow zoom. It is applied
    // as per-frame deltas, so it drifts around the framing you chose instead of
    // snapping to a preset path.
    this.auto = { on: false, speed: 1, ramp: 0, t: 0, idleUntil: 0, last: performance.now() };
    this.userActive = false;
    this.moved = false; // the camera has been taken off its named view by hand
    this._off = new THREE.Vector3();
    this._sph = new THREE.Spherical();
    this._col = new THREE.Color();

    this.uniforms = {
      uHeights: { value: null },
      uDataSize: { value: new THREE.Vector2(1, 1) },
      uWinStart: { value: 0 },
      uWinSpan: { value: 1 },
      uWinWrap: { value: 0 },
      uWinNext: { value: 0 },
      uEdge: { value: 0 },
      uRampIn: { value: 0 },
      uRampOut: { value: 0 },
      uFloorLift: { value: 0.4 },
      uLoop: { value: new THREE.Vector2(0, 1) },
      uSkirt: { value: 0 },
      uW: { value: 10 },
      uHt: { value: 3.4 },
      uD: { value: 6 },
      uReverse: { value: 0 },
      uRidges: { value: 260 },
      uInstLast: { value: 259 },
      uRowFlip: { value: 0 },
      uColFlip: { value: 0 },
      uSurface: { value: 0 },
      uBg: { value: new THREE.Color('#cdb697') },
      uShadow: { value: new THREE.Color('#4a4740') },
      uHighlight: { value: new THREE.Color('#dcd6c9') },
      uLine: { value: new THREE.Color('#2f2c27') },
      uAccent: { value: new THREE.Color('#8a3b12') },
      uLightDir: { value: new THREE.Vector3(-0.5, 0.6, 0.6) },
      uStops: { value: [0, 1, 2, 3, 4].map(() => new THREE.Color('#ffffff')) },
      uColorMode: { value: 0 },
      uAmbient: { value: 0.42 },
      uFillMix: { value: 1 },
      uLineW: { value: 0.9 },
      uLineOpacity: { value: 0.16 },
      uCrestShade: { value: 0.35 },
      uCrestLen: { value: 0.45 },
      uBaseFade: { value: 0.1 },
      uRim: { value: 0.12 },
      uShadowStr: { value: 0.45 },
      uShadowLen: { value: 1.4 },
      uShadowSteps: { value: 8 },
      uFog: { value: 0.62 },
      uFogNear: { value: 1 },
      uFogFar: { value: 40 },
      uPlay: { value: 0 },
      uPlayMode: { value: 0 },
      uIntro: { value: 1 },
      uIntroNear: { value: 1 },
      uMotion: { value: 0 },
      uCycles: { value: 1 },
      uCycleOff: { value: 0 },
      uSpread: { value: 0.25 },
      uColMap: { value: new THREE.Vector2(0, 1) },
      uSky: { value: 0 },
      uRes: { value: new THREE.Vector2(1, 1) },
      uSkyline: { value: new THREE.Vector4(0.6, 0.1, 0, 0) },
      uPal: { value: [0, 1, 2, 3, 4].map(() => new THREE.Color('#ffffff')) },
      ...Object.fromEntries(Object.entries(BLOCK_UNIFORMS).map(([k, value]) => [k, { value }])),
    };
    this.intro = null;
    this.stillness = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.scrolling = false; // live input: the data itself moves under the grid
    this.blockMat = blockMaterial(this.uniforms);
    this.sky = makeSky(this.uniforms);
    this.scene.add(this.sky);
    this.glide = {}; // grid sizes on their way to a new value
    this.cells = null; // the window the cells were last laid out for

    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: VERT,
      fragmentShader: FRAG,
      side: THREE.DoubleSide,
    });

    this.makeControls(new THREE.Vector3(0, 1, 0));
    this.resize(); // aspect must be known before the view is framed
    this.setView('reference', false);
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.renderer.setAnimationLoop(() => this.frame());
  }

  makeControls(up) {
    const prev = this.controls;
    const target = prev ? prev.target.clone() : new THREE.Vector3(0, 1, 0);
    if (prev) prev.dispose();
    this.camera.up.copy(up);
    const c = new OrbitControls(this.camera, this.canvas);
    c.enableDamping = true;
    c.dampingFactor = 0.08;
    c.screenSpacePanning = true;
    c.rotateSpeed = 0.75;
    c.zoomSpeed = 0.9;
    c.minDistance = 0.6;
    c.maxDistance = 300;
    c.target.copy(target);
    // Give the camera back the moment it is touched, and only ease auto move
    // back in once the user has let go for a moment.
    c.addEventListener('change', () => { this.dirty = true; });
    c.addEventListener('start', () => { this.userActive = true; this.moved = true; this.auto.ramp = 0; });
    c.addEventListener('end', () => {
      this.userActive = false;
      this.auto.idleUntil = performance.now() + 1800;
    });
    this.controls = c;
  }

  /* ------------------------------------------------------------ data --- */

  makeTexture(h, slices, cols) {
    const fit = this.linearFloat ? THREE.LinearFilter : THREE.NearestFilter;
    const tex = new THREE.DataTexture(h, cols, slices, THREE.RedFormat, THREE.FloatType);
    tex.minFilter = fit;
    tex.magFilter = fit;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    return tex;
  }

  setData(h, slices, cols) {
    if (!this.tex || this.tex.image.width !== cols || this.tex.image.height !== slices) {
      if (this.tex) this.tex.dispose();
      this.tex = this.makeTexture(h, slices, cols);
      this.uniforms.uHeights.value = this.tex;
      this.uniforms.uDataSize.value.set(cols, slices);
    } else {
      this.tex.clearUpdateRanges();
      this.tex.image.data.set(h);
    }
    this.tex.needsUpdate = true;
    this.dirty = true;
    if (this.disp.cols !== cols || !this.mesh) {
      this.disp.cols = cols;
      this.rebuild();
    }
  }

  /** Replace some of the slices, from row `from` on. */
  patchData(h, from) {
    const cols = this.tex.image.width;
    this.tex.image.data.set(h, from * cols);
    this.tex.addUpdateRange(from * cols, h.length);
    this.tex.needsUpdate = true;
    this.dirty = true;
  }

  /** Ridge count is the display density, independent of the analysis. */
  setRidges(n) {
    n = Math.max(2, Math.round(n));
    if (n === this.disp.ridges) return;
    this.disp.ridges = n;
    this.syncRidges();
  }

  /**
   * Visible slice of the data, as normalised start + span. A negative start
   * shows flat ground before the data, or its own end when `wrap` is set; `next`
   * does the same past the end, with the beginning.
   */
  setWindow(start, span, wrap = false, next = false) {
    const u = this.uniforms;
    const w = wrap ? 1 : 0;
    const x = next ? 1 : 0;
    if (u.uWinStart.value === start && u.uWinSpan.value === span && u.uWinWrap.value === w && u.uWinNext.value === x) return;
    u.uWinWrap.value = w;
    u.uWinNext.value = x;
    u.uWinStart.value = start;
    u.uWinSpan.value = span;
    this.dirty = true;
  }

  setMode(mode) {
    if (mode === this.mode) return;
    const was = shapeOf(this.mode);
    this.mode = mode;
    this.uniforms.uSurface.value = mode === 'surface' ? 1 : 0;
    this.uniforms.uFillMix.value = mode === 'lines' ? 0 : 1;
    this.dirty = true;
    if (was !== shapeOf(mode)) this.rebuild();
  }

  /** The strip only depends on the column count and on ribbons vs sheet. */
  rebuild() {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh = null;
    }
    if (this.strips) {
      disposeStrips(this.strips);
      this.strips = null;
    }
    if (this.grid) {
      this.grid.dispose();
      this.grid = null;
    }
    const cols = this.disp.cols;
    if (!cols || !this.tex) return;

    if (this.mode === 'blocks') {
      this.grid = blockGeometry();
      this.mesh = new THREE.Mesh(this.grid, this.blockMat);
      this.mesh.frustumCulled = false;
      this.scene.add(this.mesh);
      this.syncGrid(true);
      return;
    }

    this.strips = makeStrips(cols, this.mode !== 'surface');
    this.mesh = new THREE.Mesh(this.strips.fwd, this.material);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
    this.syncRidges();
  }

  /**
   * Fit the grid to the settings. Sizes glide to their new values rather than
   * jump, so dragging a slider looks like one thing changing shape.
   */
  syncGrid(jump = false) {
    this.dirty = true;
    if (!this.grid) return;
    const u = this.uniforms;
    const want = this.gridWant || {};
    const cols = want.uGCols ?? u.uGCols.value;
    this.glide = {
      ...want, uGRows: blockRows(cols, this.dims), uW: this.dims.W, uHt: this.dims.H, uD: this.dims.D,
    };
    if (jump || this.stillness.matches) this.stepGlide(1);
  }

  /** Move the gliding sizes a share `k` of the way. Says whether any is still moving. */
  stepGlide(k) {
    const u = this.uniforms;
    let moving = false;
    for (const [key, to] of Object.entries(this.glide)) {
      const from = u[key].value;
      if (from === to) continue;
      const near = k >= 1 || Math.abs(to - from) <= Math.abs(to) * 0.0015 + 1e-4;
      u[key].value = near ? to : from + (to - from) * k;
      moving = true;
    }
    if (moving) this.dirty = true;
    return moving;
  }

  /** Block settings: uGCols and uGap. */
  setGrid(values) {
    this.gridWant = values;
    this.syncGrid();
  }

  /**
   * Keep the cells still when their length changes or the track loops: whatever
   * is at the front stays at the front, and the rest close up behind it.
   */
  anchorCells() {
    const u = this.uniforms;
    const start = u.uWinStart.value;
    const span = u.uWinSpan.value;
    const cell = span / u.uGRows.value;
    const end = start + span;
    const was = this.cells;
    const lap = u.uLoop.value.y - u.uLoop.value.x;
    let phase = u.uPhase.value;
    if (start === 0 && span === 1 && !this.scrolling) phase = 0; // the whole track: cells fit it exactly
    else if (was && was.cell !== cell) {
      const x = (was.end + phase) / was.cell;
      const frac = x - Math.floor(x);
      phase = (frac + Math.round(end / cell - frac)) * cell - end;
    } else if (was && was.end - end > 0.5 * lap) phase += lap; // looped back round
    u.uPhase.value = phase - Math.floor(phase / cell + 0.5) * cell;
    this.cells = { cell, end };
  }

  /** Changing the ridge count is a draw count and two uniforms, not a new mesh. */
  syncRidges() {
    this.uniforms.uRidges.value = this.disp.ridges;
    if (this.strips) this.uniforms.uInstLast.value = setRows(this.strips, this.disp.ridges) - 1;
    this.dirty = true;
  }

  /**
   * Draw order. Nearest first lets the depth test throw hidden ridges away
   * before they are shaded, which is most of the work in a stack of ribbons;
   * the picture is the same either way. Rows run along z and columns along x,
   * so which end is nearer is the sign of the camera's position on each axis.
   */
  orderFor(camera, u, mesh, strips) {
    const highVNear = camera.position.z > 0 !== u.uReverse.value > 0.5;
    u.uRowFlip.value = highVNear ? 1 : 0;
    u.uColFlip.value = camera.position.x > 0 ? 1 : 0;
    if (strips) mesh.geometry = camera.position.x > 0 ? strips.rev : strips.fwd;
  }

  /** Where the terrain's back and front edges fall on screen, and how far round the palette each is. */
  syncSky(camera, u) {
    camera.updateMatrixWorld();
    let hi = -Infinity;
    let lo = Infinity;
    for (const x of [-0.5, 0.5]) {
      for (const z of [-0.5, 0.5]) {
        const y = this._off.set(x * u.uW.value, 0, z * u.uD.value).project(camera).y * 0.5 + 0.5;
        hi = Math.max(hi, y);
        lo = Math.min(lo, y);
      }
    }
    const [from, share] = u.uColMap.value;
    const turn = (v) => (from + v * share) * u.uCycles.value + u.uCycleOff.value;
    const back = turn(u.uWinStart.value);
    // a whole track holds many trips through the palette, too many for the sky
    const run = Math.min(0.6, turn(u.uWinStart.value + u.uWinSpan.value) - back);
    u.uSkyline.value.set(Math.min(1.2, hi), Math.max(-0.4, lo), back, back + run);
  }

  /* ---------------------------------------------------------- look ----- */

  set(values, u = this.uniforms) {
    for (const [key, val] of Object.entries(values)) {
      const uni = u[key];
      if (!uni) continue;
      if (uni.value && uni.value.isColor) uni.value.set(val);
      else if (Array.isArray(val) && uni.value[0] && uni.value[0].isColor) {
        val.forEach((v, i) => uni.value[i] && uni.value[i].set(v));
      } else uni.value = val;
    }
    if (u === this.uniforms) {
      this.dirty = true;
      if (values.uBg !== undefined) this.renderer.setClearColor(u.uBg.value, 1);
    }
  }

  setDims({ W, H, D }) {
    for (const [key, uni, v] of [['W', 'uW', W], ['H', 'uHt', H], ['D', 'uD', D]]) {
      if (v === undefined) continue;
      this.dims[key] = v;
      if (!this.grid) this.uniforms[uni].value = v; // a grid glides there instead
    }
    this.syncGrid();
  }

  /** Colours part way from one palette to another. */
  blendPalette(from, to, k) {
    const u = this.uniforms;
    from.colours.forEach((c, i) => u.uPal.value[i].set(c).lerp(this._col.set(to.colours[i]), k));
    u.uBg.value.set(from.bg).lerp(this._col.set(to.bg), k);
    this.renderer.setClearColor(u.uBg.value, 1);
    this.dirty = true;
  }

  setLight(azDeg, elDeg, u = this.uniforms) {
    const az = (azDeg * Math.PI) / 180;
    const el = (elDeg * Math.PI) / 180;
    u.uLightDir.value.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
    if (u === this.uniforms) this.dirty = true;
  }

  setPlayhead(v, mode) {
    const u = this.uniforms;
    if (u.uPlay.value === v && u.uPlayMode.value === mode) return;
    u.uPlay.value = v;
    u.uPlayMode.value = mode;
    this.dirty = true;
  }

  /** Keep the terrain clear of controls that cover this much of the right side. */
  setInset(px) {
    if (px === this.inset) return;
    this.inset = px;
    this.resize();
    this.reframe(false);
  }

  setRenderScale(s) {
    this.renderScale = s;
    this.resize();
  }

  /* -------------------------------------------------------- camera ----- */

  setView(name, animate = true) {
    const v = VIEWS[name] || VIEWS.reference;
    this.viewFlip = !!v.flip;
    this.moved = false;
    this.applyReverse();
    const up = v.top ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    if (!this.camera.up.equals(up)) {
      this.makeControls(up);
      animate = false;
    }
    const { pos, tgt } = v.top ? this.solveTop() : this.solveOrbit(v.az, v.el);
    this.moveCamera(pos, tgt, animate);
  }

  /** Refit the distance to the current bounds, keeping the angle you look from. */
  reframe(animate = true) {
    if (this.camera.up.x > 0.5) {
      const { pos, tgt } = this.solveTop();
      this.moveCamera(pos, tgt, animate);
      return;
    }
    const { az, el } = this.orbitAngles();
    const { pos, tgt } = this.solveOrbit(az, el);
    this.moveCamera(pos, tgt, animate);
  }

  /** The direction the camera currently looks from, in degrees. */
  orbitAngles() {
    const sph = new THREE.Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target));
    return { az: THREE.MathUtils.radToDeg(sph.theta), el: 90 - THREE.MathUtils.radToDeg(sph.phi) };
  }

  solveOrbit(azDeg, elDeg, dims, aspect) {
    const az = THREE.MathUtils.degToRad(azDeg);
    const el = THREE.MathUtils.degToRad(elDeg);
    const dir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
    const right = new THREE.Vector3(0, 1, 0).cross(dir).normalize();
    const up = dir.clone().cross(right).normalize();
    return this.solveFit(dir, right, up, false, dims, aspect);
  }

  solveTop(dims, aspect) {
    // looking straight down with +x as screen-up, so +z is screen-right
    return this.solveFit(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0), true, dims, aspect);
  }

  /**
   * Smallest distance along `dir` at which every corner of the terrain's bounds
   * sits inside the frustum, for the current aspect ratio.
   */
  solveFit(dir, right, up, top, dims = this.dims, aspect = this.freeAspect) {
    const { W, H, D } = dims;
    const tgt = new THREE.Vector3(0, top ? 0 : H * 0.3, 0);
    const tv = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const th = tv * aspect;
    const q = new THREE.Vector3();
    let dist = 0;
    for (const x of [-W / 2, W / 2]) {
      for (const y of [0, H]) {
        for (const z of [-D / 2, D / 2]) {
          q.set(x, y, z).sub(tgt);
          const need = q.dot(dir) + Math.max(Math.abs(q.dot(right)) / th, Math.abs(q.dot(up)) / tv);
          if (need > dist) dist = need;
        }
      }
    }
    return { pos: tgt.clone().addScaledVector(dir, dist * 1.08), tgt };
  }

  moveCamera(pos, tgt, animate) {
    if (animate) {
      this.tween = {
        p0: this.camera.position.clone(),
        t0: this.controls.target.clone(),
        p1: pos,
        t1: tgt,
        start: performance.now(),
        dur: 650,
      };
    } else {
      this.tween = null;
      this.camera.position.copy(pos);
      this.controls.target.copy(tgt);
      this.controls.update();
    }
    this.dirty = true;
  }

  setReverse(on) {
    this.userReverse = !!on;
    this.applyReverse();
  }

  applyReverse() {
    this.uniforms.uReverse.value = this.userReverse !== this.viewFlip ? 1 : 0;
    this.dirty = true;
  }

  setAutoMove(on, speed) {
    if (on && !this.auto.on) this.auto.ramp = 0;
    this.auto.on = on;
    if (speed !== undefined) this.auto.speed = speed;
  }

  driftCamera(dt) {
    const a = this.auto;
    a.ramp = Math.min(1, a.ramp + dt / 1.6);
    const ease = a.ramp * a.ramp * (3 - 2 * a.ramp); // velocity eases in, so nothing lurches
    const step = dt * a.speed * ease;
    const t0 = a.t;
    const t1 = (a.t += step);

    const TAU = Math.PI * 2;
    const sway = (t) => 0.17 * Math.sin((t * TAU) / 21); // elevation, about +/-10 degrees
    const breathe = (t) => 0.12 * Math.sin((t * TAU) / 29 + 1.3); // distance, +/-12%

    // Differences of bounded curves telescope, so the camera can never wander off.
    const off = this._off.copy(this.camera.position).sub(this.controls.target);
    const sph = this._sph.setFromVector3(off);
    sph.theta += step * (TAU / 30); // one full orbit every 30s at speed 1
    sph.phi = Math.min(Math.PI - 0.05, Math.max(0.05, sph.phi - (sway(t1) - sway(t0))));
    sph.radius *= (1 + breathe(t1)) / (1 + breathe(t0));
    off.setFromSpherical(sph);
    this.camera.position.copy(this.controls.target).add(off);
  }

  /* ------------------------------------------------------ draw-in ----- */

  /** Raise the ridges one after another, nearest first. Resolves when done. */
  playIntro(duration = 1100) {
    // which end of the terrain faces the camera: v = 1 lies at +z unless time is reversed
    const dz = this.camera.position.z - this.controls.target.z;
    const v1z = this.uniforms.uReverse.value > 0.5 ? -1 : 1;
    this.uniforms.uIntroNear.value = dz * v1z >= 0 ? 1 : 0;
    this.uniforms.uIntro.value = 0;
    this.dirty = true;
    if (this.intro) this.intro.resolve();
    return new Promise((resolve) => {
      this.intro = { start: performance.now(), duration, resolve, progress: 0 };
    });
  }

  /* ----------------------------------------------------- snapshot ----- */

  /**
   * Draw a what-if of the terrain into a 2D canvas, with the real shader and from
   * the angle the camera is at now. Nothing on screen changes. `o` carries the
   * look to draw: uniforms, mode, ridges, dims, light, reverse, and optionally
   * heights (other data than what is showing), a named view, reframe (fit the
   * camera to o.dims, as the app does after a resize), zoom, play (show the
   * playhead) and window (start and span of the data to show). Returns false when there is nothing to draw.
   */
  snapshot(canvas, o) {
    const tex = o.heights ? this.makeTexture(o.heights.data, o.heights.slices, o.heights.cols) : this.tex;
    if (!tex) return false;
    const w = canvas.width;
    const h = canvas.height;
    const ss = Math.max(1, Math.round(SNAP_WIDTH / w));
    const sw = w * ss;
    const sh = h * ss;

    if (!this.snap) {
      const uniforms = {};
      for (const [k, { value: v }] of Object.entries(this.uniforms)) {
        uniforms[k] = { value: Array.isArray(v) ? v.map((c) => c.clone()) : v && v.clone && !v.isTexture ? v.clone() : v };
      }
      const material = new THREE.ShaderMaterial({ uniforms, vertexShader: VERT, fragmentShader: FRAG, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
      mesh.frustumCulled = false;
      this.snap = {
        uniforms,
        material,
        mesh,
        scene: new THREE.Scene().add(mesh, makeSky(uniforms)),
        camera: new THREE.PerspectiveCamera(this.camera.fov, 1, 0.05, 1000),
        target: new THREE.WebGLRenderTarget(sw, sh, { samples: 4 }),
        strips: new Map(),
        px: null,
        canvas: document.createElement('canvas'),
      };
    }
    const { uniforms: u, mesh, scene, camera, target, strips } = this.snap;

    for (const k in u) copyUniform(u[k], this.uniforms[k].value);
    this.set(o.uniforms, u);
    this.setLight(o.light[0], o.light[1], u);
    const rows = Math.max(2, Math.round(o.ridges));
    const ridge = o.mode !== 'surface';
    u.uHeights.value = tex;
    u.uDataSize.value.set(tex.image.width, tex.image.height);
    u.uW.value = o.dims.W;
    u.uHt.value = o.dims.H;
    u.uD.value = o.dims.D;
    u.uRidges.value = rows;
    u.uSurface.value = ridge ? 0 : 1;
    u.uFillMix.value = o.mode === 'lines' ? 0 : 1;
    u.uIntro.value = 1;
    // heights made for one stretch still take their colours from their own moment
    u.uColMap.value.set(...(o.moment || [0, 1]));
    u.uRes.value.set(sw, sh);
    if (o.window) [u.uWinStart.value, u.uWinSpan.value] = o.window;
    u.uPlay.value = 0.5;
    u.uPlayMode.value = o.play ? 1 : 0;

    const view = o.view ? VIEWS[o.view] || VIEWS.reference : null;
    const flip = view ? !!view.flip : this.viewFlip;
    u.uReverse.value = !!o.reverse !== flip ? 1 : 0;

    const top = view ? !!view.top : this.camera.up.x > 0.5;
    const fitDims = o.reframe ? o.dims : this.dims;
    const aspect = w / h;
    const { az, el } = view && !top ? view : this.orbitAngles();
    const { pos, tgt } = top ? this.solveTop(fitDims, aspect) : this.solveOrbit(az, el, fitDims, aspect);
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    camera.up.set(top ? 1 : 0, top ? 0 : 1, 0);
    camera.position.copy(tgt).addScaledVector(pos.sub(tgt), 1 / (o.zoom || 1));
    camera.lookAt(tgt);
    const ext = Math.max(o.dims.W, o.dims.D);
    const dist = camera.position.distanceTo(tgt);
    u.uFogNear.value = dist - ext * 0.3;
    u.uFogFar.value = dist + ext * 0.8;

    camera.updateMatrixWorld();
    this.syncSky(camera, u);

    const grid = o.mode === 'blocks';
    if (grid) {
      const b = (this.snap.blocks ||= { geo: blockGeometry(), mat: blockMaterial(u) });
      mesh.geometry = b.geo;
      mesh.material = b.mat;
      u.uGRows.value = blockRows(u.uGCols.value, o.dims);
      u.uPhase.value = 0;
      countBlocks(b.geo, u);
    } else mesh.material = this.snap.material;

    const cols = Math.min(tex.image.width, SNAP_COLS);
    const key = `${cols}:${ridge}`;
    let strip = strips.get(key);
    if (!strip) {
      if (strips.size >= 4) {
        const oldest = strips.keys().next().value;
        disposeStrips(strips.get(oldest));
        strips.delete(oldest);
      }
      strip = makeStrips(cols, ridge);
      strips.set(key, strip);
    }
    if (!grid) u.uInstLast.value = setRows(strip, rows) - 1;
    this.orderFor(camera, u, mesh, grid ? null : strip);

    const r = this.renderer;
    if (target.width !== sw || target.height !== sh) target.setSize(sw, sh);
    r.setRenderTarget(target);
    r.setClearColor(u.uBg.value, 1);
    r.clear();
    r.render(scene, camera);
    if (!this.snap.px || this.snap.px.length !== sw * sh * 4) this.snap.px = new Uint8ClampedArray(sw * sh * 4);
    const px = this.snap.px;
    r.readRenderTargetPixels(target, 0, 0, sw, sh, px);
    r.setRenderTarget(null);
    r.setClearColor(this.uniforms.uBg.value, 1);
    if (o.heights) tex.dispose();
    this.dirty = true; // the shared renderer was used: draw the screen again

    const big = this.snap.canvas;
    if (big.width !== sw || big.height !== sh) {
      big.width = sw;
      big.height = sh;
    }
    big.getContext('2d').putImageData(new ImageData(px, sw, sh), 0, 0);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.setTransform(1, 0, 0, -1, 0, h); // GL rows run bottom-up
    ctx.drawImage(big, 0, 0, w, h);
    return true;
  }

  resize() {
    const el = this.canvas.parentElement;
    const w = Math.max(1, el.clientWidth);
    const h = Math.max(1, el.clientHeight);
    this.visible = el.clientWidth > 0 && el.clientHeight > 0;
    const pr = Math.min(window.devicePixelRatio || 1, 2) * this.renderScale;
    this.renderer.setPixelRatio(Math.min(pr, 3));
    this.renderer.setSize(w, h, false);
    this.renderer.getDrawingBufferSize(this.uniforms.uRes.value);
    this.camera.aspect = w / h;
    this.freeAspect = (w - this.inset) / h;
    // centre the picture in what the controls leave free
    if (this.inset) this.camera.setViewOffset(w, h, this.inset / 2, 0, w, h);
    else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  frame() {
    let moving = false;
    if (this.tween) {
      const t = Math.min(1, (performance.now() - this.tween.start) / this.tween.dur);
      const e = easeInOut(t);
      this.camera.position.lerpVectors(this.tween.p0, this.tween.p1, e);
      this.controls.target.lerpVectors(this.tween.t0, this.tween.t1, e);
      if (t >= 1) this.tween = null;
      moving = true;
    }

    const now = performance.now();
    const dt = Math.min(0.1, (now - this.auto.last) / 1000);
    this.auto.last = now;
    const canDrift =
      this.auto.on && !this.tween && !this.userActive && now >= this.auto.idleUntil && this.camera.up.y > 0.5;
    if (canDrift) {
      this.driftCamera(dt);
      moving = true;
    } else this.auto.ramp = 0;

    // update() says whether the camera moved, damping included
    if (this.controls.update()) moving = true;

    if (this.intro) {
      const p = Math.min(1, (now - this.intro.start) / this.intro.duration);
      this.intro.progress = p;
      this.uniforms.uIntro.value = 1 - Math.pow(1 - p, 2); // ease out
      if (p >= 1) {
        this.intro.resolve();
        this.intro = null;
      }
      moving = true;
    }

    if (this.onFrame) this.onFrame();

    if (this.grid) {
      this.stepGlide(1 - Math.exp(-dt * 13));
      this.anchorCells();
      countBlocks(this.grid, this.uniforms);
    }

    // A still picture is not drawn again: the canvas keeps the last frame, so an
    // idle page costs the graphics card nothing.
    if (!this.visible || !(moving || this.dirty)) return;
    this.dirty = false;

    const ext = Math.max(this.dims.W, this.dims.D);
    const dist = this.camera.position.distanceTo(this.controls.target);
    this.uniforms.uFogNear.value = dist - ext * 0.3;
    this.uniforms.uFogFar.value = dist + ext * 0.8;
    if (this.mesh) this.orderFor(this.camera, this.uniforms, this.mesh, this.strips);
    this.sky.visible = this.uniforms.uSky.value > 0;
    if (this.sky.visible) this.syncSky(this.camera, this.uniforms);
    this.renderer.render(this.scene, this.camera);
  }
}

/** Which kind of mesh a mode is drawn with. */
const shapeOf = (mode) => (mode === 'surface' || mode === 'blocks' ? mode : 'ribbon');

/**
 * One strip of the terrain, drawn once per ridge (instanced): a ribbon (crest +
 * skirt) for Ridges and Lines, or the band between two neighbouring rows for
 * Surface. `fwd` and `rev` hold the same triangles in opposite order along the
 * strip, so whichever end is nearer the camera can be drawn first.
 */
function makeStrips(cols, ridge) {
  const pos = new Float32Array(cols * 2 * 3);
  let p = 0;
  for (let c = 0; c < cols; c++) {
    const u = cols > 1 ? c / (cols - 1) : 0.5;
    pos[p++] = u; pos[p++] = 1; pos[p++] = 0;                // crest of this row
    if (ridge) { pos[p++] = u; pos[p++] = 0; pos[p++] = 0; } // its skirt
    else { pos[p++] = u; pos[p++] = 1; pos[p++] = 1; }       // crest of the next row
  }
  const quads = Math.max(0, cols - 1);
  const Index = cols * 2 > 65535 ? Uint32Array : Uint16Array;
  const fwd = new Index(quads * 6);
  const rev = new Index(quads * 6);
  for (let c = 0; c < quads; c++) {
    const a = c * 2;
    const tri = [a, a + 1, a + 2, a + 2, a + 1, a + 3];
    fwd.set(tri, c * 6);
    rev.set(tri, (quads - 1 - c) * 6);
  }
  const position = new THREE.BufferAttribute(pos, 3);
  const make = (idx) => {
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', position);
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    return geo;
  };
  return { fwd: make(fwd), rev: make(rev), ridge };
}

/** Draw `rows` ridges with these strips. Returns how many strips that takes. */
function setRows(strips, rows) {
  const n = strips.ridge ? rows : rows - 1;
  strips.fwd.instanceCount = n;
  strips.rev.instanceCount = n;
  return n;
}

function disposeStrips(strips) {
  strips.fwd.dispose();
  strips.rev.dispose();
}
