// Look presets. These only touch appearance (colours, lighting, render mode) —
// never the analysis or shaping parameters.
//
// `skirt` is how far each ridge hangs below its own crest, as a fraction of the
// height scale. 0 means the ribbon is extruded all the way down to the floor.

// Light and lines for a look whose colours move; the palette does the rest.
const moving = (look) => ({
  motion: true,
  colorMode: 'lit',
  bg: '#130c1c',
  shadow: '#130c1c',
  highlight: '#ffc85c',
  line: '#ffffff',
  accent: '#ffffff',
  backdrop: 'sky',
  loopSec: 16,
  spread: 0.45,
  skirt: 0.3,
  lineWidth: 0.9,
  lineOpacity: 0.14,
  fog: 0.45,
  baseFade: 0.04,
  crestShade: 0,
  crestLen: 0.3,
  ambient: 0.4,
  rim: 0.08,
  shadowStr: 0.35,
  lightAz: -35,
  lightEl: 42,
  grain: false,
  ...look,
});

export const PRESETS = {
  'Neon Blocks': moving({ mode: 'blocks', palette: 'Neon', loopSec: 14 }),
  'Sunset Blocks': moving({ mode: 'blocks', palette: 'Sunset' }),
  'Ember Ridges': moving({ mode: 'ridges', palette: 'Ember', backdrop: 'horizon', skirt: 0.34, crestShade: 0.55, crestLen: 0.35, lineOpacity: 0.2 }),
  'Neon Lines': moving({ mode: 'lines', palette: 'Neon', backdrop: 'still', skirt: 0, lineWidth: 1.4, lineOpacity: 1, fog: 0.4, baseFade: 0, rim: 0, shadowStr: 0 }),
  Inferno: {
    mode: 'surface',
    colorMode: 'ramp',
    bg: '#0b0912',
    shadow: '#0b0912',
    highlight: '#ffffff',
    line: '#000000',
    accent: '#6ad0ff',
    stops: ['#1a1038', '#5f1470', '#b32a5a', '#f06f2b', '#fdf3a6'],
    skirt: 0.3,
    lineWidth: 0.8,
    lineOpacity: 0.1,
    fog: 0.35,
    baseFade: 0.04,
    crestShade: 0,
    crestLen: 0.3,
    ambient: 0.5,
    rim: 0.06,
    shadowStr: 0.4,
    lightAz: -40,
    lightEl: 40,
    grain: false,
  },
  'Ink on Paper': {
    mode: 'ridges',
    colorMode: 'lit',
    bg: '#efe9dd',
    shadow: '#1b1917',
    highlight: '#d9d3c6',
    line: '#0d0c0b',
    accent: '#c23a1b',
    skirt: 0.3,
    lineWidth: 0.9,
    lineOpacity: 0.5,
    fog: 0.62,
    baseFade: 0.06,
    crestShade: 0.4,
    crestLen: 0.32,
    ambient: 0.3,
    rim: 0.1,
    shadowStr: 0.5,
    lightAz: -48,
    lightEl: 34,
    grain: true,
  },
  'Unknown Pleasures': {
    mode: 'lines',
    colorMode: 'lit',
    bg: '#0a0a0a',
    shadow: '#0a0a0a',
    highlight: '#0a0a0a',
    line: '#f4f1ea',
    accent: '#ff5a36',
    skirt: 0, // filled to the floor so the lines behind stay hidden
    lineWidth: 1.4,
    lineOpacity: 1,
    fog: 0.45,
    baseFade: 0,
    crestShade: 0,
    crestLen: 0.3,
    ambient: 1,
    rim: 0,
    shadowStr: 0,
    lightAz: 0,
    lightEl: 45,
    grain: false,
  },
};

export const DEFAULT_STOPS = ['#120c2a', '#59136b', '#a5265b', '#e8642a', '#fcf6a8'];

// Palettes for moving colour. Each brings its own dark background.
export const PALETTES = {
  Sunset: { bg: '#130c1c', colours: ['#4b3bbd', '#a336a8', '#e8436f', '#ff7b45', '#ffc85c'] },
  Aurora: { bg: '#07131a', colours: ['#6b4fd8', '#2b7fd0', '#17b3a6', '#3fdc8c', '#c4f08a'] },
  Neon: { bg: '#0b0a18', colours: ['#3a4bff', '#00b8ff', '#19e6b4', '#ff3fa4', '#ffd23f'] },
  Ember: { bg: '#130b09', colours: ['#6b1f3a', '#b02a30', '#e2521f', '#ff9a2e', '#ffe08a'] },
  Candy: { bg: '#160f1f', colours: ['#6a5cff', '#b46bff', '#ff74c5', '#ff9f8a', '#ffe59a'] },
};

/** The choice that goes through all of them. */
export const TOUR = 'All, in turn';
const EACH = Object.values(PALETTES);

/** Which two palettes a tour is between, `n` palettes in, and how far. */
export function tourAt(n) {
  const i = Math.floor(n) % EACH.length;
  const f = Math.max(0, ((n % 1) - 0.6) / 0.4);
  return [EACH[i], EACH[(i + 1) % EACH.length], f * f * (3 - 2 * f)];
}

export const BACKDROPS = {
  Still: 'still', Tint: 'tint', Contrast: 'contrast', 'Rolling sky': 'sky', Horizon: 'horizon',
};
const SKY = ['still', 'tint', 'contrast', 'sky', 'horizon'];
const paletteOf = (s) => PALETTES[s.palette] || EACH[0];

/** The colours actually drawn: moving colour stands in for the preset's own. */
export function shownLook(s) {
  if (!s.motion) return s;
  const { bg, colours } = paletteOf(s);
  return {
    ...s,
    bg,
    shadow: bg,
    highlight: colours[4],
    line: '#ffffff',
    lineOpacity: s.mode === 'lines' ? s.lineOpacity : Math.min(s.lineOpacity, 0.22),
    accent: '#ffffff',
  };
}

/** A look (preset fields plus stops / shadowLen / shadowSteps) as Relief uniforms. */
export function lookUniforms(settings) {
  const s = shownLook(settings);
  return {
    uBg: s.bg,
    uShadow: s.shadow,
    uHighlight: s.highlight,
    uLine: s.line,
    uAccent: s.accent,
    uStops: s.stops,
    uColorMode: s.colorMode === 'ramp' ? 1 : 0,
    uAmbient: s.ambient,
    uFillMix: s.mode === 'lines' ? 0 : 1,
    uSkirt: s.skirt,
    uLineW: s.lineWidth,
    uLineOpacity: s.lineOpacity,
    uCrestShade: s.crestShade,
    uCrestLen: s.crestLen,
    uBaseFade: s.baseFade,
    uRim: s.rim,
    uShadowStr: s.shadowStr,
    uShadowLen: s.shadowLen,
    uShadowSteps: s.shadowSteps,
    uFog: s.fog,
    uEdge: s.edge ?? 0,
    uMotion: s.motion ? 1 : 0,
    uFloorLift: s.mode === 'lines' ? 0.75 : 0.4,
    uSky: s.motion ? SKY.indexOf(s.backdrop) : 0,
    ...(s.motion && { uPal: paletteOf(s).colours, uSpread: s.spread }),
  };
}
