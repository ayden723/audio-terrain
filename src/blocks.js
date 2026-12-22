// Blocks: the terrain as a grid of square columns instead of a sheet. They share
// the height texture, colours, light, window and playhead uniforms with the
// ridges in relief.js.

import * as THREE from 'three';
import { HEIGHT_GLSL, RAMP_GLSL, MOTION_GLSL, SKY_GLSL } from './glsl.js';

const MAX_ROWS = 220;

export const BLOCK_UNIFORMS = {
  uGCols: 120, // both counts may be fractional while they glide to a new value
  uGRows: 72,
  uGStride: 120, // columns actually drawn, always whole
  uPhase: 0, // shifts the cells in time, so a change of size keeps the front still
  uGFloor: 0, // the instance after the last cell, which is the slab they stand on
  uGap: 0.18,
};

/** Rows that keep the cells about square for the terrain's proportions. */
export const blockRows = (cols, dims) => Math.max(4, Math.min(MAX_ROWS, Math.round((cols * dims.D) / dims.W)));

// Cells belong to the audio, not to the window: each covers a fixed stretch of
// time and travels with it, so scrolling moves the objects rather than making
// them flicker in place. One spare row covers the cell that is half in, half out.
const CELL_GLSL = /* glsl */ `
uniform float uGCols, uGRows, uGStride, uPhase;
uniform float uGFloor, uRowFlip, uColFlip;
uniform float uW, uHt, uD, uReverse;
uniform float uPlay, uPlayMode, uIntro, uIntroNear;

// The stretch of time a row covers: x its start in the data, y its length,
// z its centre in the window.
vec3 rowAt(float row) {
  float cell = uWinSpan / uGRows;
  float t0 = (floor((uWinStart + uPhase) / cell + 1e-3) + row) * cell - uPhase;
  return vec3(t0, cell, (t0 + 0.5 * cell - uWinStart) / uWinSpan);
}

// 0..1, how much of the cell is there: it closes up at the edges of the window.
float presence(float col, vec3 r) {
  float e = clamp(min(r.z, 1.0 - r.z) * uGRows + 0.5, 0.0, 1.0);
  e *= clamp(uGCols - col, 0.0, 1.0);
  if (uWinStart < 0.0 && uWinWrap < 0.5) e *= clamp(r.x / r.y + 1.0, 0.0, 1.0);
  if (uWinStart + uWinSpan > 1.0 && uWinNext < 0.5) e *= clamp((1.0 - r.x) / r.y, 0.0, 1.0);
  if (uPlayMode > 1.5) e *= clamp((uPlay - r.z) * uGRows + 4.5, 0.0, 1.0);
  return e;
}

// xyz: centre u, centre v, height 0..1. w: presence.
vec4 cellAt(float col, vec3 r) {
  float v = r.z;
  // the average over the cell, so nothing pops as it scrolls
  float h = 0.0;
  for (int i = 0; i < 5; i++) {
    for (int j = 0; j < 3; j++) {
      vec2 at = vec2((col + (float(i) + 0.5) / 5.0) / uGCols, r.x + r.y * (float(j) + 0.5) / 3.0);
      h += hAt(vec2(at.x, 0.5 / uDataSize.y + at.y * (1.0 - 1.0 / uDataSize.y)));
    }
  }
  h /= 15.0;

  h *= edges(v);
  if (uPlayMode > 1.5) h *= 1.0 - smoothstep(0.0, 4.0, (v - uPlay) * uGRows);
  float rank = uIntroNear > 0.5 ? 1.0 - v : v;
  h *= smoothstep(0.0, 0.35, uIntro * 1.35 - rank);
  float u = (col + 0.5) / uGCols;
  h = shore(h, u);
  // with nothing standing on them, the outermost cells shrink away
  float there = presence(col, r);
  if (uEdge > 0.0) there *= smoothstep(0.0, 0.5, min(u, 1.0 - u) / uEdge + h * 1.5);
  if (uRampIn + uRampOut > 0.0) there *= smoothstep(0.0, 0.3, edges(v) + h);
  return vec4(u, v, h, there);
}

vec3 placeCell(float u, float v) {
  return vec3((u - 0.5) * uW, 0.0, (mix(v, 1.0 - v, uReverse) - 0.5) * uD);
}

float playGlow(float v) {
  if (uPlayMode < 0.5) return 0.0;
  return 1.0 - smoothstep(0.5, 1.3, abs(v - uPlay) * uGRows);
}
`;

const COLOUR_GLSL = /* glsl */ `
uniform vec3 uBg, uShadow, uHighlight, uLine, uAccent, uLightDir;
uniform vec3 uStops[5];
uniform float uColorMode, uAmbient, uFillMix, uLineOpacity, uFog, uFogNear, uFogFar;
${RAMP_GLSL}
${MOTION_GLSL}
${SKY_GLSL}
vec3 fogged(vec3 col, float dist) {
  return mix(col, backdrop(), clamp(smoothstep(uFogNear, uFogFar, dist) * uFog, 0.0, 1.0));
}
`;

const BLOCKS_VERT = /* glsl */ `
${HEIGHT_GLSL}
${CELL_GLSL}
uniform float uGap;
attribute vec2 face;
varying vec2 vFace, vSize;
varying vec3 vN;
varying float vY, vTop, vDist, vGlow, vT, vFloor;

void main() {
  float id = float(gl_InstanceID);
  vFloor = step(uGFloor - 0.5, id);
  if (vFloor > 0.5) {
    // the slab: without it you look down the gaps and out the other side
    vec4 at = modelViewMatrix * vec4(position * vec3(uW, uHt * 0.004, uD), 1.0);
    vN = normal; vFace = face; vSize = vec2(1.0); vY = 0.0; vTop = 1.0; vGlow = 0.0;
    vT = uWinStart + (0.5 + mix(position.z, -position.z, uReverse)) * uWinSpan;
    vDist = length(at.xyz);
    gl_Position = projectionMatrix * at;
    return;
  }
  float col = mod(id, uGStride);
  float row = floor(id / uGStride);
  // nearest first, so what they hide is thrown away before it is coloured
  if (uRowFlip > 0.5) row = uGFloor / uGStride - 1.0 - row;
  if (uColFlip > 0.5) col = uGStride - 1.0 - col;
  vec3 r = rowAt(floor(row + 0.5));
  vec4 c = cellAt(col, r);
  float cw = uW / uGCols * (1.0 - uGap) * c.w;
  float cd = uD / uGRows * (1.0 - uGap) * c.w;
  float top = uHt * (c.z + 0.008);

  vec3 p = placeCell(c.x, c.y);
  p += vec3(position.x * cw, position.y * top, position.z * cd) * step(0.001, c.w);
  vN = normal;
  vFace = face;
  vSize = abs(normal.y) > 0.5 ? vec2(cw, cd) : vec2(abs(normal.x) > 0.5 ? cd : cw, max(top, 1e-4));
  vY = position.y * top;
  vTop = top;
  vT = r.x + 0.5 * r.y;
  vGlow = playGlow(c.y);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const BLOCKS_FRAG = /* glsl */ `
precision highp float;
${COLOUR_GLSL}
uniform float uHt, uLineW, uEdge;
varying vec2 vFace, vSize;
varying vec3 vN;
varying float vY, vTop, vDist, vGlow, vT, vFloor;

void main() {
  if (vFloor > 0.5) {
    vec3 ground = uMotion > 0.5 ? movingColour(vT, 0.0) * 0.6 : uShadow;
    vec2 in2 = min(vFace, 1.0 - vFace);
    float solid = uEdge > 0.0 ? smoothstep(0.0, uEdge, in2.x) * smoothstep(0.0, 0.1, in2.y) : 1.0;
    gl_FragColor = vec4(fogged(mix(backdrop(), ground, uFillMix * solid), vDist), 1.0);
    return;
  }
  float lam = max(dot(vN, normalize(uLightDir)), 0.0);
  float isTop = step(0.5, vN.y);
  float shade = uAmbient + (1.0 - uAmbient) * lam;
  // sides sink into the gaps between columns
  float sink = mix(mix(0.5, 1.0, smoothstep(0.0, 1.0, vY / max(vTop, 1e-4))), 1.0, isTop);
  float tall = clamp(vTop / uHt, 0.0, 1.0);

  vec3 col = uColorMode < 0.5
    ? mix(uShadow, uHighlight, clamp(shade * (0.7 + 0.6 * tall) + isTop * 0.25, 0.0, 1.25))
    : ramp(0.06 + 0.94 * vY / uHt) * (0.5 + 0.7 * shade);
  if (uMotion > 0.5) col = movingColour(vT, vY / uHt) * (0.55 + 0.6 * shade);
  col = mix(uShadow, col, sink * mix(0.8, 1.0, isTop));
  col = mix(backdrop(), col, uFillMix);

  vec2 d = min(vFace, 1.0 - vFace) * vSize;
  vec2 px = max(fwidth(vFace * vSize), vec2(1e-6));
  vec2 e = 1.0 - smoothstep(vec2(0.35), vec2(1.35), d / px / max(uLineW, 0.5));
  // where a block is only a few pixels wide its outline would be all there is
  float room = smoothstep(3.0, 9.0, min(vSize.x / px.x, vSize.y / px.y * 3.0));
  col = mix(col, uLine, max(e.x, e.y) * uLineOpacity * mix(0.3, 1.0, room));

  col = mix(col, uAccent, vGlow * mix(0.55, 0.95, isTop));
  gl_FragColor = vec4(fogged(col, vDist) + grainAt(gl_FragCoord.xy) / 255.0, 1.0);
}
`;

export const blockMaterial = (uniforms) =>
  new THREE.ShaderMaterial({ uniforms, vertexShader: BLOCKS_VERT, fragmentShader: BLOCKS_FRAG });

/** One block, drawn once per cell (instanced). */
export function blockGeometry() {
  const geo = new THREE.InstancedBufferGeometry();
  const pos = [];
  const nor = [];
  const face = [];
  const idx = [];
  // corner order runs anticlockwise seen from outside; the underside is never seen
  const sides = [
    [[0, 1, 0], [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]]],
    [[0, 0, 1], [[-1, 0, 1], [1, 0, 1], [1, 1, 1], [-1, 1, 1]]],
    [[0, 0, -1], [[1, 0, -1], [-1, 0, -1], [-1, 1, -1], [1, 1, -1]]],
    [[1, 0, 0], [[1, 0, 1], [1, 0, -1], [1, 1, -1], [1, 1, 1]]],
    [[-1, 0, 0], [[-1, 0, -1], [-1, 0, 1], [-1, 1, 1], [-1, 1, -1]]],
  ];
  for (const [n, corners] of sides) {
    const a = pos.length / 3;
    corners.forEach(([x, y, z], i) => {
      pos.push(x / 2, y, z / 2);
      nor.push(...n);
      face.push(...[[0, 0], [1, 0], [1, 1], [0, 1]][i]);
    });
    idx.push(a, a + 1, a + 2, a, a + 2, a + 3);
  }
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('face', new THREE.Float32BufferAttribute(face, 2));
  geo.setIndex(idx);
  return geo;
}

/**
 * How many objects to draw for the current counts. Rows run over by two, for the
 * cells half in at either end.
 */
export function countBlocks(geo, u) {
  const cols = Math.ceil(u.uGCols.value - 1e-3);
  u.uGStride.value = cols;
  u.uGFloor.value = cols * (Math.ceil(u.uGRows.value) + 2);
  geo.instanceCount = u.uGFloor.value + 1;
}
