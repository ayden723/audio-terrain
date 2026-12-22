// Shader code shared by the ridges (relief.js) and the blocks (blocks.js).

export const HEIGHT_GLSL = /* glsl */ `
uniform sampler2D uHeights;
uniform vec2 uDataSize;
uniform float uWinStart, uWinSpan, uWinWrap, uWinNext;
uniform float uRampIn, uRampOut; // share of the window over which sound rises and settles
uniform float uEdge; // share of the width over which each side comes down to the ground
uniform vec2 uLoop; // where the track starts over from and at, in the data

float again(float y) { return uLoop.x + mod(y - uLoop.x, max(uLoop.y - uLoop.x, 1e-4)); }

float hAt(vec2 uv) {
  float e = 0.25 / uDataSize.y;
  // Before the track: silence, or its end still rolling away once it has looped.
  if (uWinWrap > 0.5) { if (uv.y < uLoop.x - e) uv.y = again(uv.y); }
  else if (uWinStart < 0.0 && uv.y < -e) return 0.0;
  // After it: silence, or its beginning coming round again.
  if (uWinNext > 0.5) { if (uv.y > uLoop.y + e) uv.y = again(uv.y); }
  else if (uWinStart + uWinSpan > 1.0 && uv.y > 1.0 + e) return 0.0;
  return texture2D(uHeights, clamp(uv, vec2(0.0005), vec2(0.9995))).r;
}

// Sound swells out of the floor on its way in and settles back on its way out.
float edges(float v) {
  float e = 1.0;
  if (uRampIn > 0.0) e *= smoothstep(0.0, uRampIn, 1.0 - v);
  if (uRampOut > 0.0) e *= smoothstep(0.0, uRampOut, v);
  return e;
}

// The sides come down to the ground too, rather than being sliced off. Loud
// sounds hold out longer, which leaves a coastline and not a bevel.
float shore(float h, float u) {
  if (uEdge <= 0.0) return h;
  return h * smoothstep(0.0, uEdge * (1.35 - 0.85 * h), min(u, 1.0 - u));
}
`;

export const RAMP_GLSL = /* glsl */ `
vec3 ramp(float t) {
  t = clamp(t, 0.0, 1.0) * 4.0;
  float i = floor(min(t, 3.0));
  float f = t - i;
  vec3 a = uStops[0], b = uStops[1];
  if (i > 2.5) { a = uStops[3]; b = uStops[4]; }
  else if (i > 1.5) { a = uStops[2]; b = uStops[3]; }
  else if (i > 0.5) { a = uStops[1]; b = uStops[2]; }
  return mix(a, b, f);
}
`;

// Colour that moves with the song: through a palette and back, at a steady pace.
// Each row takes its colour from its own place in the track, so in the waterfall
// it carries that colour away with it. The backdrop follows the same turn.
export const MOTION_GLSL = /* glsl */ `
uniform float uMotion, uCycles, uCycleOff, uSpread, uFloorLift;
uniform vec2 uColMap;
uniform vec3 uPal[5];

vec3 paletteAt(float p) {
  float x = clamp(p, 0.0, 1.0) * 4.0;
  int i = int(min(floor(x), 3.0));
  return mix(uPal[i], uPal[i + 1], smoothstep(0.0, 1.0, x - float(i)));
}

// There and back again: jumping from the last colour to the first would pass
// through mud, since they are usually opposites.
vec3 turnAt(float turn) { return paletteAt(1.0 - abs(2.0 * fract(turn) - 1.0)); }

vec3 movingColour(float t, float h) {
  float lift = mix(uFloorLift, 1.12, smoothstep(0.0, 0.85, h));
  vec3 c = turnAt((uColMap.x + t * uColMap.y) * uCycles + uCycleOff + h * uSpread * 0.5);
  // richer as it darkens, or shaded yellow turns to khaki
  return pow(c, vec3(1.0 + 2.4 * max(0.0, 1.0 - lift))) * lift;
}
`;

// What is behind the terrain, and what its far side fades into. Needs uBg and
// MOTION_GLSL.
//   uSky 1 tint      a deep shade of the colour at the front
//   uSky 2 contrast  the same, half a trip ahead of the terrain
//   uSky 3 sky       colour rolls off the back of the terrain and up the sky
//   uSky 4 horizon   the colour at the back, lying along the horizon
export const SKY_GLSL = /* glsl */ `
uniform float uSky;
uniform vec2 uRes;
uniform vec4 uSkyline; // screen height of the back and front edge, turn at each

float grainAt(vec2 p) { return fract(sin(dot(p, vec2(41.0, 289.0))) * 43758.5453) - 0.5; }

// Dark shades of a palette. Yellow and lime have none that are not brown or
// khaki, so this stops short of the bright end.
vec3 deepAt(float turn) {
  vec3 c = paletteAt(0.66 * (1.0 - abs(2.0 * fract(turn) - 1.0)));
  return pow(c, vec3(2.4)) * (1.25 - 0.8 * dot(c, vec3(0.3, 0.59, 0.11)));
}

vec3 backdrop() {
  if (uSky < 0.5) return uBg;
  if (uSky < 1.5) return uBg + deepAt(uSkyline.w) * 0.2;
  if (uSky < 2.5) return uBg + deepAt(uSkyline.w + 0.5) * 0.24;
  // 0 at the back edge, -1 at the front, on up into the sky above
  float y = gl_FragCoord.y / uRes.y;
  float a = (y - uSkyline.x) / max(uSkyline.x - uSkyline.y, 0.05);
  if (uSky < 3.5) {
    float turn = uSkyline.z - a * 0.45 * (uSkyline.w - uSkyline.z);
    return uBg + deepAt(turn) * 0.34 * exp(-max(a, 0.0) * 0.9) * mix(1.0, 0.25, smoothstep(0.0, 0.9, -a));
  }
  float d = y - uSkyline.x;
  return uBg + deepAt(uSkyline.z) * 0.5 * exp(-abs(d) * (d > 0.0 ? 4.0 : 9.0));
}
`;
