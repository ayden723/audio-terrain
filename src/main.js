import GUI from 'lil-gui';
import { Relief } from './relief.js';
import { PRESETS, PALETTES, TOUR, BACKDROPS, DEFAULT_STOPS, lookUniforms, shownLook, tourAt } from './presets.js';
import { makeDemo } from './demo.js';
import { imageLevels, imagePixels } from './shape.js';
import { encodeWav } from './wav.js';
import { LiveInput, FLOOR_DB } from './live.js';
import { scramble } from './shared/scramble.js';
import { wipeIn, wipeLink } from './shared/wipe.js';
import { fmtTime, saveBlob } from './shared/util.js';
import { initExplain } from './explain.js';

wipeIn();

/* --------------------------------------------------------------- state -- */

const SMALL_SCREEN = window.matchMedia('(max-width: 640px)').matches;

// The shape each material looks best in. Blocks average the sound across their own
// width, so they can show it raw and packed. Drawn as a sheet or as lines that is a
// wall of spikes, so those spread the bass out and are seen from higher up.
const ROLLING = { scale: 'log', range: 83, gamma: 2.04, cut: 0, height: 3.6, edge: 0.07, view: 'corner' };
const SHAPES = {
  blocks: { scale: 'mel', range: 68, gamma: 1.95, cut: 0.085, height: 4.5, edge: 0.12, view: 'low', smooth: 0 },
  surface: { ...ROLLING, smooth: 0.8 },
  ridges: { ...ROLLING, smooth: 2.5 },
  lines: { ...ROLLING, smooth: 4 },
};
/** What to change when going from one material to another: whatever you have not set by hand. */
const shapeChange = (s, from, to) =>
  Object.fromEntries(Object.entries(SHAPES[to]).filter(([k, v]) => s[k] === SHAPES[from][k] && s[k] !== v));

const S = {
  // analysis — time resolution is chosen automatically from the source
  quality: SMALL_SCREEN ? 'high' : 'ultra',
  cols: 900,
  fmin: 10,
  fmax: 22050,
  // shaping
  tilt: 1.5,
  // geometry
  ridges: 260,
  width: 22,
  depth: 19,
  reverse: false,
  // playback: how the audio is laid out over time: waterfall, reveal or whole
  display: 'waterfall',
  windowSec: 9.5, // seconds on screen in the waterfall
  marker: true, // the line marking the current moment on the whole track
  loop: true,
  // look — seeded from the default preset so the two can't drift apart
  stops: DEFAULT_STOPS.slice(),
  motion: false,
  palette: 'Sunset',
  backdrop: 'sky',
  loopSec: 16,
  spread: 0.45,
  preset: 'Neon Blocks',
  ...PRESETS['Neon Blocks'],
  shadowLen: 1.4,
  shadowSteps: 8,
  renderScale: 1,
  // blocks
  blockCols: SMALL_SCREEN ? 96 : 203,
  gap: 0.42,
  autoMove: false,
  motionSpeed: 1,
  // live
  liveDevice: '',
  // image
  invert: false,
  terrainFrom: 'Image pixels',
  synthDuration: 12,
  synthRange: 55,
  synthRows: 512,
  ...SHAPES[PRESETS['Neon Blocks'].mode],
};

const RENDER_MODES = { Surface: 'surface', Blocks: 'blocks', Ridges: 'ridges', Lines: 'lines' };
const blockUniforms = (s) => ({ uGCols: s.blockCols, uGap: s.gap });

const isFall = (s = S) => s.display === 'waterfall';
// Until you pick a display yourself, audio gets the waterfall and an image is
// shown whole, since a picture cut into strips is no longer the picture.
let displayPicked = false;

// Taken before anything mutates S, so Reset always has a true baseline.
const DEFAULTS = structuredClone(S);

const src = { kind: null, name: '', bitmap: null, aspect: 1, audioBuffer: null, wavBlob: null, duration: 0 };
// Bumped whenever the source changes. Analysis, synthesis and decoding all take
// a while; a result that comes back for a source that has since been replaced
// is dropped instead of being drawn over the new one.
let srcGen = 0;
let loadTicket = 0;
const live = new LiveInput();
let dataDims = null; // { slices, cols } of whatever matrix the worker is holding

/* ------------------------------------------------------------- helpers -- */

const $ = (id) => document.getElementById(id);
const relief = new Relief($('view'));
// The picture's description for screen readers follows whatever is loaded.
new MutationObserver(() => {
  const name = $('srcname').textContent;
  $('view').setAttribute('aria-label', name === 'no source'
    ? '3D terrain, empty until you open a sound or picture'
    : `3D terrain drawn from ${name}`);
}).observe($('srcname'), { childList: true });

let toastTimer = 0;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}

let busy = 0;
let drawing = false; // the draw-in keeps the loading line up after the work is done
function setBusy(on, label) {
  busy = Math.max(0, busy + (on ? 1 : -1));
  const el = $('loading');
  el.hidden = busy === 0 && !drawing;
  if (label) el.querySelector('.lbl').textContent = label;
  if (busy === 0 && !drawing) el.querySelector('.bar i').style.width = '0%';
}
const setProgress = (v) => {
  $('loading').querySelector('.bar i').style.width = `${Math.round(v * 100)}%`;
};

const showEmpty = (show) => { $('empty').hidden = !show; };

/** An image holds decoded pixels until it is closed, so the old one is let go here. */
function setBitmap(bitmap) {
  if (src.bitmap && src.bitmap !== bitmap) src.bitmap.close();
  src.bitmap = bitmap;
}

/* -------------------------------------------------------------- worker -- */

const worker = new Worker(new URL('./analysis.worker.js', import.meta.url), { type: 'module' });
let jobId = 0;
const pending = new Map();

worker.onmessage = (e) => {
  const m = e.data;
  const job = pending.get(m.id);
  if (!job) return;
  if (m.type === 'progress') { job.onProgress?.(m.value, m); return; }
  pending.delete(m.id);
  if (m.type === 'error') job.reject(new Error(m.message));
  else job.resolve(m);
};

function call(msg, transfer, onProgress) {
  const id = ++jobId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    worker.postMessage({ ...msg, id }, transfer || []);
  });
}

/* ------------------------------------------------------------ analysis -- */

const MAX_SLICES = Math.min(
  relief.renderer.capabilities.maxTextureSize,
  window.matchMedia('(pointer: coarse)').matches || navigator.deviceMemory <= 4 ? 3000 : 4500
);

/**
 * How many time slices to analyse. The full view can never show more detail than
 * the ridges it draws, so it stays cheap; a waterfall window shows only a
 * fraction of the file at a time and needs proportionally more, up to what the
 * device can comfortably hold.
 */
const fallSlices = () => Math.max(240, Math.min(MAX_SLICES, Math.ceil(((src.duration || 12) / S.windowSec) * S.ridges)));

function autoSlices() {
  if (isFall()) return fallSlices();
  // One slice per drawn ridge: each ridge then shows the average of exactly its
  // own stretch of time. Analysing more slices than ridges only aliased.
  return Math.max(24, Math.round(S.ridges));
}

const analysisParams = (s, slices) => ({
  slices, cols: s.cols, fmin: s.fmin, fmax: s.fmax, scale: s.scale, quality: s.quality,
});
const shapeParams = (s) => ({
  tilt: s.tilt, smoothF: s.smooth, smoothT: s.smooth * 0.3, range: s.range, cut: s.cut, gamma: s.gamma,
});

let analyzing = false;
let analyzeQueued = false;

async function requestAnalysis() {
  if (!src.audioBuffer) return;
  if (analyzing) { analyzeQueued = true; return; }
  analyzing = true;
  const gen = srcGen;
  setBusy(true, 'Analysing…');
  try {
    const r = await call(
      // always fine enough for the waterfall, so changing display needs no second one
      { type: 'analyze', params: { ...analysisParams(S, autoSlices()), fine: fallSlices() } },
      [],
      setProgress
    );
    if (gen !== srcGen) return; // the source changed while this ran
    dataDims = { slices: r.slices, cols: r.cols };
    await applyShape();
    prepareOther();
  } catch (err) {
    if (gen === srcGen) toast(`Analysis failed: ${err.message}`);
  } finally {
    setBusy(false);
    analyzing = false;
    if (analyzeQueued) { analyzeQueued = false; requestAnalysis(); }
  }
}

/** Have the pitch scale the other looks use worked out too, so picking one is quick. */
function prepareOther() {
  if (SMALL_SCREEN || src.kind !== 'audio') return;
  const scale = S.scale === 'log' ? 'mel' : 'log';
  worker.postMessage({ type: 'prepare', params: { ...analysisParams({ ...S, scale }, fallSlices()), fine: fallSlices() } });
}

function buildImageTerrain() {
  if (!src.bitmap) return;
  const slices = autoSlices();
  const values = imageLevels(src.bitmap, slices, S.cols, S.invert);
  dataDims = { slices, cols: S.cols };
  worker.postMessage({ type: 'setLevels', values, slices, cols: S.cols }, [values.buffer]);
  applyShape();
}

/** Re-run whichever source feeds the terrain. */
function rebuildTerrain() {
  if (src.kind === 'live') { resetLive(); return; }
  if (src.kind === 'image' && S.terrainFrom === 'Image pixels') buildImageTerrain();
  else requestAnalysis();
}

// A newly loaded source draws itself in, ridge by ridge, nearest first. Later
// reshapes (dragging a slider) update in place instead.
let introPending = false;

async function drawIn() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const el = $('loading');
  const bar = el.querySelector('.bar i');
  drawing = true;
  el.hidden = false;
  el.querySelector('.lbl').textContent = `Drawing ${relief.disp.ridges} ridges`;
  bar.style.width = '0%';
  const done = relief.playIntro();
  const tick = () => {
    if (!relief.intro) return;
    bar.style.width = `${Math.round(relief.intro.progress * 100)}%`;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  await done;
  drawing = false;
  if (busy === 0) {
    el.hidden = true;
    bar.style.width = '0%';
  }
}

// Shaping runs in the worker against the resident matrix, so dragging a slider
// never blocks the main thread and nothing large is copied between them.
let shaping = false;
let shapeQueued = false;

async function applyShape() {
  // live shapes each column as it arrives, so sliders take effect on the next one
  if (src.kind === 'live') return;
  if (!dataDims) return;
  if (shaping) { shapeQueued = true; return; }
  shaping = true;
  try {
    const r = await call({ type: 'shape', params: shapeParams(S) });
    if (src.kind === 'live' || !src.kind) return; // switched away while this ran
    // the worker says what it shaped, which is what the texture has to match
    dataDims = { slices: r.slices, cols: r.cols };
    relief.setData(r.heights, r.slices, r.cols);
    if (introPending) { introPending = false; drawIn(); }
  } catch (err) {
    toast(`Shaping failed: ${err.message}`);
  } finally {
    shaping = false;
    if (shapeQueued) { shapeQueued = false; applyShape(); }
  }
}

// A long waterfall takes a third of a second to reshape, which makes a slider
// feel stuck. So while one is being dragged only the stretch on screen is redone,
// and the rest follows once it settles.
const PART_MIN_SLICES = 700;
let parting = false;
let partQueued = false;
let settleTimer = 0;

async function reshape() {
  const tex = relief.tex?.image;
  if (!isFall() || !src.audioBuffer || !dataDims || dataDims.slices < PART_MIN_SLICES || tex?.height !== dataDims.slices) {
    applyShape();
    return;
  }
  clearTimeout(settleTimer);
  if (parting) { partQueued = true; return; }
  parting = true;
  try {
    const { uWinStart, uWinSpan } = relief.uniforms;
    const from = Math.max(0, uWinStart.value);
    // a little beyond the window, for what scrolls in before the rest is ready
    const r = await call({ type: 'shape', params: shapeParams(S), part: [from, uWinStart.value + uWinSpan.value * 1.4] });
    const now = relief.tex.image;
    if (src.kind !== 'live' && now.height === r.slices && now.width === r.cols) relief.patchData(r.heights, r.from);
  } catch (err) {
    toast(`Shaping failed: ${err.message}`);
  } finally {
    parting = false;
    if (partQueued) { partQueued = false; reshape(); }
    else settleTimer = setTimeout(applyShape, 220);
  }
}

/* ------------------------------------------------------------- auto-fit -- */

// The settings the auto-fit may change. Everything else stays as you set it.
const FIT_KEYS = ['ridges', 'depth', 'view'];

// Geometry a source chose for itself rather than you: `source` is 'audio' (the
// fit below) or 'image' (depth from the picture's proportions). `base` holds the
// values it replaced and `owned` the keys it still controls; a key you change by
// hand stops being owned, so it is never overridden. Switching source hands the
// owned keys back, so neither an image's shape nor a song's fit leaks into the
// next file or into live input.
let fit = null;

const pickKeys = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

/** Seconds of audio the terrain shows at once. */
function visibleSpan(settings = S) {
  if (!src.duration) return 0;
  return isFall(settings) ? Math.min(settings.windowSec, src.duration) : src.duration;
}

/**
 * Presentation for a span of audio. Up to ~20 s the defaults already look right.
 * Past that, a fixed ridge count makes each ridge average ever more time and a
 * fixed depth crams the song together, so both grow -- sub-linearly, so that a
 * ten-minute track does not turn into a corridor -- and long spans switch to the
 * timeline view, where the song reads left to right.
 */
function fitFor(span, base) {
  const r = Math.max(1, span / 20);
  return {
    ridges: Math.round(Math.min(600, base.ridges * Math.pow(r, 0.22))),
    depth: +Math.min(48, base.depth * Math.pow(r, 0.55)).toFixed(1),
    view: span > 45 ? 'timeline' : base.view,
  };
}

/** Fit the geometry to the loaded audio file. Live input and images are never fitted. */
function applyFit() {
  if (src.kind !== 'audio' || !src.duration) return;
  if (fit && fit.source !== 'audio') releaseFit();
  if (!fit) fit = { source: 'audio', base: pickKeys(S, FIT_KEYS), owned: new Set(FIT_KEYS) };
  if (!fit.owned.size) return;
  const next = fitFor(visibleSpan(), { ...pickKeys(S, FIT_KEYS), ...fit.base });
  for (const k of fit.owned) S[k] = next[k];
  applyLook();
  refreshGui();
  if (fit.owned.has('view')) relief.setView(S.view, false);
  else relief.reframe(false);
}

/** Hand the fitted keys back to their pre-fit values (switching to live or an image). */
function releaseFit() {
  if (!fit) return;
  const restore = pickKeys(fit.base, [...fit.owned]);
  fit = null;
  Object.assign(S, restore);
  applyLook();
  refreshGui();
  relief.setView(S.view, false);
}

/** A setting changed by hand is yours from then on. */
function own(key) {
  if (!fit) return;
  fit.owned.delete(key);
  delete fit.base[key];
}

/* ------------------------------------------------------------- sources -- */

let actx = null;
const ensureCtx = () => (actx ||= new (window.AudioContext || window.webkitAudioContext)());

function monoMix(buffer) {
  const n = buffer.length;
  const out = new Float32Array(n);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const d = buffer.getChannelData(ch);
    for (let i = 0; i < n; i++) out[i] += d[i];
  }
  if (buffer.numberOfChannels > 1) {
    const g = 1 / buffer.numberOfChannels;
    for (let i = 0; i < n; i++) out[i] *= g;
  }
  return out;
}

function adoptAudio(buffer, name) {
  stopPlayback();
  player.offset = 0;
  player.laps = 0;
  opened = 0;
  src.audioBuffer = buffer;
  src.duration = buffer.duration;
  if (name) src.name = name;
  const mono = monoMix(buffer);
  // an image's sound is its whole width, dark margins and all
  loopSpan = src.kind === 'image' ? [0, buffer.duration] : audibleSpan(mono, buffer.sampleRate);
  relief.uniforms.uLoop.value.set(loopSpan[0] / buffer.duration, loopSpan[1] / buffer.duration);
  worker.postMessage({ type: 'setAudio', samples: mono, sampleRate: buffer.sampleRate }, [mono.buffer]);
  updateTransportEnabled();
}

function samplesToBuffer(samples, sampleRate) {
  const buf = ensureCtx().createBuffer(1, samples.length, sampleRate);
  buf.copyToChannel(samples, 0);
  return buf;
}

// Kept for development and the test hook; deliberately not in the UI.
function loadDemo() {
  showEmpty(false);
  const { samples, sampleRate } = makeDemo();
  endLive();
  loadTicket++;
  srcGen++;
  src.kind = 'audio';
  setBitmap(null);
  src.wavBlob = null;
  src.name = 'demo tone bed';
  $('srcname').textContent = src.name;
  adoptAudio(samplesToBuffer(samples, sampleRate), src.name);
  showImageControls(false);
  autoDisplay();
  applyFit();
  introPending = true;
  requestAnalysis();
}

async function loadAudioFile(file) {
  const ticket = ++loadTicket;
  setBusy(true, `Decoding ${file.name}`);
  try {
    const ab = await file.arrayBuffer();
    const buffer = await ensureCtx().decodeAudioData(ab);
    if (ticket !== loadTicket) return; // another file was opened meanwhile
    endLive();
    srcGen++;
    src.kind = 'audio';
    setBitmap(null);
    src.wavBlob = null;
    src.name = file.name;
    $('srcname').textContent = `${file.name} · ${fmtTime(buffer.duration)}`;
    adoptAudio(buffer, file.name);
    showImageControls(false);
    autoDisplay();
    applyFit();
    syncInert();
    introPending = true;
    await requestAnalysis();
  } catch (err) {
    if (ticket !== loadTicket) return;
    toast(`Could not decode ${file.name}: ${err.message}`);
    showEmpty(!src.kind); // nothing replaced what was there
  } finally {
    setBusy(false);
  }
}

async function loadImageFile(file) {
  const ticket = ++loadTicket;
  setBusy(true, 'Reading image…');
  try {
    let bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const { width, height } = bitmap;
    // Nothing here samples an image finer than this, and a phone cannot hold a
    // 50-megapixel photo plus the scaled copies made from it.
    const over = Math.max(width, height) / MAX_IMAGE_SIDE;
    if (over > 1) {
      const small = await createImageBitmap(bitmap, {
        resizeWidth: Math.max(1, Math.round(width / over)),
        resizeHeight: Math.max(1, Math.round(height / over)),
        resizeQuality: 'high',
      });
      bitmap.close();
      bitmap = small;
    }
    if (ticket !== loadTicket) { bitmap.close(); setBusy(false); return; } // another file was opened meanwhile
    endLive();
    stopPlayback();
    releaseFit();
    // seen from low down a picture cannot be made out
    fit = { source: 'image', base: { depth: S.depth, view: S.view }, owned: new Set(['depth', 'view']) };
    if (S.view === SHAPES[S.mode].view) S.view = 'reference';
    srcGen++;
    src.kind = 'image';
    setBitmap(bitmap);
    src.audioBuffer = null;
    src.wavBlob = null;
    src.name = file.name;
    src.duration = 0;
    $('srcname').textContent = `${file.name} · ${width}×${height}`;
    // keep the picture's proportions: image height -> frequency (width), image width -> time (depth)
    src.aspect = width / height; // of the file itself, before any downscaling
    S.depth = Math.min(60, Math.max(3, (S.width * width) / height));
    relief.setDims({ D: S.depth });
    relief.setView(S.view, false);
    showImageControls(true);
    autoDisplay();
    updateTransportEnabled();
    refreshGui();
    introPending = true;
    buildImageTerrain();
  } catch (err) {
    setBusy(false);
    if (ticket !== loadTicket) return;
    toast(`Could not read image: ${err.message}`);
    showEmpty(!src.kind); // nothing replaced what was there
    return;
  }
  setBusy(false);
  // an image is always given a voice, so it can be played back straight away
  await synthesize();
}

const MAX_IMAGE_SIDE = 4096;

function handleFile(file) {
  if (!file) return;
  showEmpty(false);
  const t = file.type || '';
  const ext = file.name.split('.').pop().toLowerCase();
  if (t.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'].includes(ext)) loadImageFile(file);
  else loadAudioFile(file);
}

/* ----------------------------------------------------------- synthesis -- */

async function synthesize() {
  if (!src.bitmap) { toast('Load an image first'); return; }
  const gen = srcGen;
  setBusy(true, 'Synthesizing audio…');
  try {
    const rows = S.synthRows;
    const cols = Math.max(64, Math.min(4000, Math.round(S.synthDuration * 120)));
    const pixels = imagePixels(src.bitmap, rows, cols, S.invert);
    const r = await call(
      {
        type: 'synth',
        rows,
        cols,
        pixels,
        params: {
          duration: S.synthDuration,
          fmin: S.fmin,
          fmax: S.fmax,
          scale: S.scale,
          sampleRate: 44100,
          dbRange: S.synthRange,
          threshold: 0.015,
        },
      },
      [],
      setProgress
    );
    if (gen !== srcGen) return; // the image was replaced while this ran
    src.wavBlob = encodeWav(r.samples, r.sampleRate);
    adoptAudio(samplesToBuffer(r.samples, r.sampleRate), src.name);
    if (S.terrainFrom === 'Synthesized audio') await requestAnalysis();
  } catch (err) {
    if (gen === srcGen) toast(`Synthesis failed: ${err.message}`);
  } finally {
    setBusy(false);
  }
}

function downloadWav() {
  if (!src.wavBlob) { toast('Synthesize the audio first'); return; }
  saveBlob(src.wavBlob, `${src.name.replace(/\.[^.]+$/, '')}.wav`);
}

/* ----------------------------------------------------------------- live -- */

let liveRing = null;   // [slices][cols] heights, oldest row first
let liveDb = null;     // newest raw column, dB
let liveSm = null;     // time-smoothed column, dB
let liveTmp = null;
let liveOct = null;    // log2(f / 1000) per column, for tilt
let liveTop = -40;     // running reference level (auto-gain)
let liveTurn = 0;      // how far round the palette the live color has gone
let liveAccum = 0;
let liveLast = 0;

function allocLive() {
  const slices = Math.max(8, Math.round(S.ridges));
  const cols = S.cols;
  liveRing = new Float32Array(slices * cols);
  liveDb = new Float32Array(cols);
  liveSm = new Float32Array(cols).fill(-140);
  liveTmp = new Float32Array(cols);
  liveTop = -40;
  liveAccum = 0;
  liveLast = performance.now();
  dataDims = { slices, cols };

  mapLive();
  relief.setData(liveRing, slices, cols);
  relief.setWindow(0, 1);
}

/** Lay the live spectrum out along the pitch axis. */
function mapLive() {
  const { cols } = dataDims;
  live.buildMap(cols, S.fmin, S.fmax, S.scale);
  const centers = live.map ? live.map.centers : null;
  liveOct = new Float32Array(cols);
  for (let c = 0; c < cols; c++) {
    liveOct[c] = Math.log2(Math.max(centers ? centers[c] : 1000, 1) / 1000);
  }
}

function resetLive() {
  if (src.kind === 'live' && live.active) allocLive();
}

function smoothColumn(arr, cols, sigma) {
  if (sigma < 0.3) return;
  const r = Math.max(1, Math.round(sigma));
  liveTmp.set(arr.subarray(0, cols));
  for (let c = 0; c < cols; c++) {
    let sum = 0;
    let n = 0;
    for (let i = -r; i <= r; i++) {
      const j = c + i;
      if (j >= 0 && j < cols) { sum += liveTmp[j]; n++; }
    }
    arr[c] = sum / n;
  }
}

/** Roll the ring back one row and shape the newest spectrum into the front. */
function pushLiveColumn() {
  if (!live.read(liveDb)) return;
  const slices = dataDims.slices;
  const cols = dataDims.cols;

  // time smoothing, as a one-pole toward the new reading
  const a = 1 / (1 + S.smooth * 0.9);
  for (let c = 0; c < cols; c++) liveSm[c] += (liveDb[c] - liveSm[c]) * a;

  smoothColumn(liveSm, cols, S.smooth);

  // auto-gain: jump to peaks, fall back slowly, so quiet passages still read
  let mx = -200;
  for (let c = 0; c < cols; c++) if (liveSm[c] > mx) mx = liveSm[c];
  liveTop = Math.max(mx, liveTop - 0.06);
  // With nothing coming in, every column sits on the analyser's floor and the
  // auto-gain would stretch that floor up to full height. Silence is flat.
  const silent = mx <= FLOOR_DB + 0.5;

  const lo = liveTop - S.range;
  const span = Math.max(1e-6, S.range);
  const cut = Math.min(0.95, Math.max(0, S.cut));
  const g = Math.max(0.05, S.gamma);

  liveRing.copyWithin(0, cols); // drop the oldest row
  relief.uniforms.uPhase.value += 1 / slices; // the cells ride along with it
  const base = (slices - 1) * cols;
  if (silent) liveRing.fill(0, base, base + cols);
  else for (let c = 0; c < cols; c++) {
    let h = (liveSm[c] + S.tilt * liveOct[c] - lo) / span;
    h = h < 0 ? 0 : h > 1 ? 1 : h;
    if (cut > 0) h = Math.max(0, (h - cut) / (1 - cut));
    liveRing[base + c] = Math.pow(h, g);
  }
  relief.setData(liveRing, slices, cols);
  liveTurn = (liveTurn + S.windowSec / slices / S.loopSec) % 1;
}

async function startLive(mode, deviceId) {
  if (!LiveInput.supported) { toast('This browser has no audio capture API'); return; }
  try {
    setBusy(true, mode === 'share' ? 'Waiting for you to pick a source...' : 'Requesting microphone...');
    const label = await live.start(mode, deviceId);
    loadTicket++; // a file still decoding must not take over from the live input
    srcGen++;
    stopPlayback();
    src.kind = 'live';
    setBitmap(null);
    worker.postMessage({ type: 'clear' }); // the file's samples are no longer needed
    src.audioBuffer = null;
    src.wavBlob = null;
    src.duration = 0;
    src.name = label;
    showEmpty(false);
    showImageControls(false);
    updateTransportEnabled();
    $('srcname').textContent = 'live · ' + label;
    live.onended = () => stopLive();
    releaseFit();
    allocLive();
    syncDisplay();
    await populateDevices();
    showLiveControls(true);
  } catch (err) {
    const denied = /denied|NotAllowed/i.test(String(err.name) + String(err.message));
    toast(denied ? 'Permission denied for audio capture' : err.message);
  } finally {
    setBusy(false);
  }
}

/** Let go of the capture device. What the terrain shows next is up to the caller. */
function endLive() {
  live.stop();
  live.onended = null;
  showLiveControls(false);
}

function stopLive() {
  endLive();
  if (src.kind === 'live') {
    srcGen++;
    src.kind = null;
    src.name = '';
    $('srcname').textContent = 'no source';
    dataDims = null;
    showEmpty(true);
    relief.setData(new Float32Array(4), 2, 2);
    syncDisplay();
  }
}

/* ------------------------------------------------------------ playback -- */

const player = { node: null, startedAt: 0, offset: 0, playing: false, laps: 0, base: 0 };

// Most songs end on a few seconds of silence and many open on some. Played on
// repeat that empties the terrain, so a loop runs from the first sound to the
// last. The first time through still starts at the very beginning.
let loopSpan = [0, 1]; // seconds
const QUIET = 0.004; // share of the peak, about -48 dB

function audibleSpan(samples, rate) {
  const step = Math.max(1, Math.round(rate * 0.02));
  const n = Math.ceil(samples.length / step);
  const peaks = new Float32Array(n);
  let top = 0;
  for (let b = 0; b < n; b++) {
    let m = 0;
    for (let i = b * step, e = Math.min(samples.length, i + step); i < e; i++) m = Math.max(m, Math.abs(samples[i]));
    peaks[b] = m;
    if (m > top) top = m;
  }
  const secs = samples.length / rate;
  let a = 0;
  let z = n - 1;
  while (a < n && peaks[a] <= top * QUIET) a++;
  while (z > a && peaks[z] <= top * QUIET) z--;
  const from = Math.max(0, (a * step) / rate - 0.05);
  const to = Math.min(secs, ((z + 1) * step) / rate + 0.2);
  return to - from > 0.5 ? [from, to] : [0, secs];
}

// The audio clock only moves on every few milliseconds, in uneven steps, which
// shows as a judder in something that scrolls. The picture runs on the screen's
// clock instead and is held to the audio's.
const clock = { at: 0, t: 0 };

function audioNow() {
  const real = actx.currentTime;
  const now = performance.now() / 1000;
  const guess = clock.t + (now - clock.at);
  const off = real - guess;
  clock.t = actx.state !== 'running' || Math.abs(off) > 0.08 ? real : Math.max(clock.t, guess + off * 0.08);
  clock.at = now;
  return clock.t;
}

/** Where playback is, and how many times it has started over. */
function playerAt() {
  if (!src.audioBuffer) return { t: 0, laps: 0 };
  if (!player.playing) return { t: player.offset, laps: player.laps };
  const t = Math.max(0, player.base + audioNow() - player.startedAt);
  const [from, to] = loopSpan;
  if (!S.loop || t < to) return { t: Math.min(src.duration, t), laps: player.laps };
  const past = t - to;
  return { t: from + (past % (to - from)), laps: player.laps + 1 + Math.floor(past / (to - from)) };
}
const playerTime = () => playerAt().t;

function startPlayback() {
  if (!src.audioBuffer) return;
  const ctx = ensureCtx();
  ctx.resume();
  if (S.loop && player.offset >= loopSpan[1] - 0.01) player.offset = loopSpan[0];
  else if (player.offset >= src.duration - 0.01) player.offset = 0;
  const node = ctx.createBufferSource();
  node.buffer = src.audioBuffer;
  // The audio engine does the looping, so there is no gap and nothing to restart.
  [node.loopStart, node.loopEnd] = loopSpan;
  node.loop = S.loop;
  node.connect(ctx.destination);
  node.onended = () => {
    if (player.node !== node) return;
    player.node = null;
    player.playing = false;
    player.offset = 0;
    player.laps = 0;
    $('play').classList.remove('playing');
  };
  player.base = player.offset;
  player.startedAt = ctx.currentTime;
  node.start(player.startedAt, player.offset);
  player.node = node;
  player.playing = true;
  $('play').classList.add('playing');
}

function stopPlayback() {
  if (player.playing) {
    const { t, laps } = playerAt();
    player.offset = t;
    player.laps = laps;
  }
  if (player.node) {
    player.node.onended = null;
    try { player.node.stop(); } catch { /* already stopped */ }
    player.node = null;
  }
  player.playing = false;
  $('play').classList.remove('playing');
}

function setLoop(on) {
  if (S.loop === on) return;
  // read off the position before the rule for finding it changes
  const was = player.playing;
  if (was) stopPlayback();
  S.loop = on;
  if (was) startPlayback();
  syncLoop();
}

function togglePlay() {
  if (!src.audioBuffer) return;
  if (player.playing) stopPlayback();
  else startPlayback();
}

function seek(t) {
  const was = player.playing;
  if (was) stopPlayback();
  player.laps = 0;
  player.offset = Math.max(0, Math.min(src.duration, t));
  if (was) startPlayback();
}

function syncLoop() {
  $('loop').setAttribute('aria-pressed', String(S.loop));
}

function updateTransportEnabled() {
  $('transport').classList.toggle('disabled', !src.audioBuffer);
  $('tdur').textContent = fmtTime(src.duration);
}

// Where the waterfall window sits. Before playback it rests on the opening
// seconds, so there is something to look at; pressing play slides that back to
// the start and the sound rolls in from the front edge.
// It also shows a moment of what is coming, so it can swell out of
// the floor and be at its full height just as it is heard.
const LEAD = 0.13; // share of the window
let shownSec = S.windowSec; // glides to the setting
let opened = 0; // 0 resting on the opening, 1 following the playhead
let lastTick = performance.now();
const OPEN_MS = 650;
const lessMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function fallWindow(dataV, active) {
  const now = performance.now();
  const step = lessMotion.matches ? 1 : Math.min(100, now - lastTick) / OPEN_MS;
  shownSec = lessMotion.matches ? S.windowSec : S.windowSec + (shownSec - S.windowSec) * Math.exp(-(now - lastTick) / 90);
  if (Math.abs(shownSec - S.windowSec) < 0.01) shownSec = S.windowSec;
  lastTick = now;
  opened = active ? Math.min(1, opened + step) : Math.max(0, opened - step);
  const span = Math.min(1, shownSec / src.duration);
  const follow = dataV - span * (1 - LEAD);
  // Past the opening there is nothing to slide from, so go straight there.
  if (follow >= 0) opened = active ? 1 : opened;
  const e = opened * opened * (3 - 2 * opened);
  return { start: follow * e, span };
}

// Color moves by each row keeping the color of its own moment, which the
// waterfall carries past. With the whole track in view the rows stand still, so
// there the palette turns instead.
let turned = 0;
let toured = 0; // how many palettes in, when they take turns
let turnTick = performance.now();
const loopsIn = (secs, loopSec) => Math.max(1, Math.round(secs / loopSec));
/**
 * Trips through the palette from the start of the track to its end. In the
 * waterfall a whole number of them fits between the loop points, so they join
 * up. Seen whole that many would be stripes, so there it is a single trip.
 */
function cyclesFor(s) {
  if (src.kind === 'live') return s.windowSec / s.loopSec;
  if (!isFall(s) || !src.duration) return 1;
  const lap = loopSpan[1] - loopSpan[0];
  return (loopsIn(lap, s.loopSec) * src.duration) / lap;
}

function driveColor() {
  const now = performance.now();
  const dt = Math.min(0.1, (now - turnTick) / 1000);
  turnTick = now;
  if (!S.motion) return;
  const u = relief.uniforms;
  const isLive = src.kind === 'live';
  const still = !isLive && !isFall();
  const running = isLive || player.playing;
  u.uCycles.value = cyclesFor(S);
  if (still && running) turned = (turned + dt / S.loopSec) % 1;
  u.uCycleOff.value = isLive ? liveTurn : still ? -turned : 0;
  if (S.palette !== TOUR) return;
  if (running) toured += dt / (S.loopSec * 1.5);
  relief.blendPalette(...tourAt(toured));
}

let seeking = false;
relief.onFrame = () => {
  driveColor();
  relief.scrolling = src.kind === 'live';
  const rolling = relief.scrolling || (isFall() && src.audioBuffer);
  // live sound cannot be seen coming, so there it has to rise quickly
  relief.uniforms.uRampIn.value = !rolling ? 0 : relief.scrolling ? 0.05 : LEAD;
  relief.uniforms.uRampOut.value = rolling ? 0.1 : 0;
  // a whole song gets soft ends as well; a picture keeps its corners
  if (!rolling && src.audioBuffer && !fromPixels()) relief.uniforms.uRampIn.value = relief.uniforms.uRampOut.value = 0.02;
  relief.uniforms.uEdge.value = fromPixels() ? 0 : S.edge;
  if (src.kind === 'live' && live.active && dataDims) {
    const now = performance.now();
    const dt = Math.min(0.25, (now - liveLast) / 1000);
    liveLast = now;
    liveAccum += dt * (dataDims.slices / Math.max(0.2, S.windowSec));
    let n = Math.min(6, Math.floor(liveAccum)); // cap catch-up after a stall
    liveAccum -= n;
    while (n-- > 0) pushLiveColumn();
    relief.setWindow(0, 1);
    relief.setPlayhead(1, 0);
    return;
  }
  if (!src.audioBuffer || src.duration <= 0) {
    relief.setWindow(0, 1);
    relief.setPlayhead(0, 0);
    return;
  }
  const { t, laps } = playerAt();
  const dataV = t / src.duration;
  if (!seeking) {
    $('seek').value = String(Math.round(dataV * 1000));
    $('tcur').textContent = fmtTime(t);
  }
  const active = player.playing || t > 0.001;
  const mode = S.display === 'reveal' ? 2 : S.marker ? 1 : 0;

  if (isFall()) {
    const { start, span } = fallWindow(dataV, active);
    // once looped, the end of the track is still rolling away as it starts over
    relief.setWindow(start, span, laps > 0, S.loop && t < loopSpan[1]);
    // in waterfall the leading edge *is* the playhead, so no cursor is drawn
    relief.setPlayhead(1, 0);
  } else {
    lastTick = performance.now();
    opened = active ? 1 : 0;
    relief.setWindow(0, 1);
    relief.setPlayhead(dataV, active ? mode : 0);
  }
};

/* ---------------------------------------------------------------- look -- */

let pageBg = null;
let pageAccent = null;
let madeOf = S.mode; // what was last drawn, to know when it changes

/** Take on the shape that suits a new material. */
function reshapeFor(mode) {
  const from = madeOf;
  madeOf = mode;
  const change = shapeChange(S, from, mode);
  if (!Object.keys(change).length && fit?.base.view !== SHAPES[from].view) return;
  // the camera a song goes back to after being seen whole
  if (fit?.base.view === SHAPES[from].view) fit.base.view = SHAPES[mode].view;
  Object.assign(S, change);
  refreshGui();
  if (change.view && !relief.moved) relief.setView(S.view);
  if (!src.kind) return;
  if (change.scale && src.kind === 'live') mapLive(); // what is on screen rolls away as it was
  else if (change.scale && !fromPixels()) requestAnalysis();
  else reshape();
}

/** Push the current look and geometry settings to the renderer and the page. */
function applyLook() {
  if (S.mode !== madeOf) reshapeFor(S.mode);
  relief.setMode(S.mode);
  relief.setRidges(S.ridges);
  relief.set(lookUniforms(S));
  relief.setGrid(blockUniforms(S));
  relief.setReverse(S.reverse);
  relief.setLight(S.lightAz, S.lightEl);
  relief.setDims({ W: S.width, H: S.height, D: S.depth });
  // Page colours restyle the whole document, and this runs on every slider
  // step, so they are only written when they change.
  const root = document.documentElement.style;
  const { bg, accent } = shownLook(S);
  if (bg !== pageBg) {
    pageBg = bg;
    root.setProperty('--paper', bg);
    const c = bg.replace('#', '');
    const lum =
      (0.2126 * parseInt(c.slice(0, 2), 16) + 0.7152 * parseInt(c.slice(2, 4), 16) + 0.0722 * parseInt(c.slice(4, 6), 16)) / 255;
    root.setProperty('--ink', lum > 0.5 ? '#2b2925' : '#efe7d8');
  }
  if (accent !== pageAccent) {
    pageAccent = accent;
    root.setProperty('--accent', accent);
  }
  $('grain').classList.toggle('off', !S.grain);
}

/** A preset is a whole look: what the terrain is made of, its color and its light. */
const withPreset = (s, p) => ({ ...s, stops: DEFAULT_STOPS.slice(), motion: false, ...p });

function applyPreset(name) {
  const p = PRESETS[name];
  if (!p) return;
  Object.assign(S, withPreset(S, p));
  applyLook();
  refreshGui();
}

/* ------------------------------------------------------------- what-if -- */

// The explainer card shows a setting's effect by drawing the terrain with that
// one setting changed. These work out what such a drawing needs.

const ANALYSIS_KEYS = ['quality', 'cols', 'fmin', 'fmax', 'scale'];
const SHAPE_KEYS = ['tilt', 'smooth', 'range', 'cut', 'gamma'];
// Everything Lines mode paints over with the background colour.
const SHADING_KEYS = ['colorMode', 'shadow', 'ambient', 'shadowStr', 'crestShade', 'lightAz', 'lightEl'];
const STILL_COLOR_KEYS = ['colorMode', 'bg', 'shadow', 'highlight', 'line', 'accent'];
const PITCH_KEYS = ['fmin', 'fmax', 'scale'];
const PREVIEW_MAX_SLICES = 512;

const fromPixels = () => src.kind === 'image' && S.terrainFrom === 'Image pixels';

/** The stretch of the track a what-if drawing should show, as start + span. */
function previewWindow(s) {
  if (src.kind === 'live' || !src.duration || !isFall(s)) return [0, 1];
  const span = Math.min(1, s.windowSec / src.duration);
  return [Math.max(0, Math.min(1 - span, playerTime() / src.duration - span)), span];
}

/** Why a setting changes nothing right now, or null when it does. */
function inertReason(key) {
  if (S.mode === 'blocks' && ['cols', 'crestShade', 'shadowStr', 'rim'].includes(key)) return 'No effect on Blocks.';
  if (S.motion && STILL_COLOR_KEYS.includes(key)) return 'Moving color is on and stands in for this.';
  if (S.mode === 'surface' && (key === 'skirt' || key === 'crestShade')) return 'No effect in Surface mode, which has no ribbons.';
  if (S.mode === 'lines' && SHADING_KEYS.includes(key)) return 'No effect in Lines mode, which draws no shading.';
  if (key === 'motionSpeed' && !S.autoMove) return 'Only used while Auto move is on.';
  if (fromPixels()) {
    if (['range', 'tilt', 'quality'].includes(key)) return 'No effect on terrain built from image pixels.';
    if (key === 'edge') return 'A picture keeps its own edges.';
    if (PITCH_KEYS.includes(key)) return 'With image pixels this changes the sound, not the terrain.';
  }
  return null;
}

/** Grey out whatever does nothing right now. Pitch still shapes an image's sound, so it stays live. */
function syncInert() {
  gui?.controllersRecursive().forEach((c) => {
    c.enable(PITCH_KEYS.includes(c.property) || !inertReason(c.property));
  });
  // The everyday settings that only belong to one mode are hidden instead, so
  // the panel shows just what applies.
  if (!playbackCtrls) return;
  const live = src.kind === 'live';
  const shown = {
    windowSec: live || isFall(),
    marker: !live && S.display === 'whole',
    motionSpeed: S.autoMove,
    blockCols: S.mode === 'blocks',
    gap: S.mode === 'blocks',
    ridges: S.mode !== 'blocks',
    skirt: S.mode === 'ridges' || S.mode === 'lines',
    palette: S.motion,
    backdrop: S.motion,
    loopSec: S.motion,
    spread: S.motion,
  };
  for (const [key, on] of Object.entries(shown)) playbackCtrls[key].show(on);
}

function canPreview(key) {
  if (key === 'windowSec') return !!dataDims && src.duration > 0 && isFall();
  if (!src.kind) return true;
  if (!dataDims) return false;
  // live input is shaped as it arrives and then forgotten, so it cannot be redone
  if (src.kind === 'live') return !ANALYSIS_KEYS.includes(key) && !SHAPE_KEYS.includes(key);
  return true;
}

let specimenSent = false;

/**
 * Heights for the settings `s`, when `changed` is something only the worker can
 * answer. Null means the texture already on screen will do.
 */
function whatIfHeights(s, changed) {
  const shape = shapeParams(s);
  if (!src.kind) {
    // nothing loaded: show the effect on the built-in demo instead
    if (!specimenSent) {
      const { samples, sampleRate } = makeDemo();
      worker.postMessage({ type: 'setSpecimen', samples, sampleRate }, [samples.buffer]);
      specimenSent = true;
    }
    return call({ type: 'preview', specimen: true, analysis: analysisParams(s, Math.max(24, Math.round(s.ridges))), shape });
  }
  if (src.kind === 'live') return null;
  const win = previewWindow(s);
  if (fromPixels()) {
    if (changed === 'cols' || changed === 'invert') {
      const values = imageLevels(src.bitmap, dataDims.slices, s.cols, s.invert);
      return call({ type: 'preview', levels: { values, slices: dataDims.slices, cols: s.cols }, shape }, [values.buffer]);
    }
  } else if (ANALYSIS_KEYS.includes(changed)) {
    const slices = Math.min(Math.max(24, Math.round(s.ridges)), PREVIEW_MAX_SLICES);
    return call({ type: 'preview', win, analysis: analysisParams(s, slices), shape });
  }
  if (SHAPE_KEYS.includes(changed)) return call({ type: 'preview', win, shape });
  return null;
}

/** Draw the terrain as it would look with one setting changed. Resolves to whether it could. */
async function renderWhatIf(canvas, key, value, spec) {
  const preset = key === 'preset' && PRESETS[value];
  const s = { ...(preset ? withPreset(S, preset) : { ...S, [key]: value }), ...spec.also };
  const change = shapeChange(S, S.mode, s.mode);
  Object.assign(s, change);
  const redo = change.scale && !fromPixels() ? 'scale' : Object.keys(change).some((k) => SHAPE_KEYS.includes(k)) ? 'smooth' : key;
  try {
    const r = await whatIfHeights(s, redo);
    return relief.snapshot(canvas, {
      uniforms: { ...lookUniforms(s), ...blockUniforms(s), uCycles: cyclesFor(s), uEdge: fromPixels() ? 0 : s.edge },
      heights: r && { data: r.heights, slices: r.slices, cols: r.cols },
      // heights made for the drawing already cover just the stretch it shows
      window: r && !r.whole ? [0, 1] : previewWindow(s),
      moment: r && !r.whole ? previewWindow(s) : [0, 1],
      mode: s.mode,
      ridges: s.ridges,
      dims: { W: s.width, H: s.height, D: s.depth },
      light: [s.lightAz, s.lightEl],
      reverse: s.reverse,
      view: key === 'view' ? value : change.view && !relief.moved ? s.view : null,
      reframe: spec.reframe,
      zoom: spec.zoom,
      play: spec.play,
    });
  } catch {
    return false;
  }
}

/* ----------------------------------------------------------------- GUI -- */

let gui;
let imgControllers = [];
let stopCtrl = null;
let deviceCtrl = null;
let presetCtrl = null;
let playbackCtrls = null;
let liveFolder = null;
let imageFolder = null;

/** Pick how the track is laid out over time. */
function setDisplay(mode, picked = true) {
  if (picked) displayPicked = true;
  if (S.display === mode) { syncDisplay(); return; }
  const wasFall = isFall();
  S.display = mode;
  syncDisplay();
  if (wasFall === isFall()) return;
  if (!src.kind) return;
  applyFit(); // a few seconds and a whole song want different framing
  rebuildTerrain();
}

/** Audio opens as a waterfall and images whole, unless you have picked one. */
function autoDisplay() {
  if (!displayPicked) S.display = src.kind === 'image' ? 'whole' : DEFAULTS.display;
  syncDisplay();
}

function syncDisplay() {
  const live = src.kind === 'live';
  document.querySelectorAll('#display button').forEach((b) => {
    const mode = b.dataset.display;
    b.setAttribute('aria-pressed', String(live ? mode === 'waterfall' : mode === S.display));
    b.disabled = live && mode !== 'waterfall'; // live sound has no whole track to show
  });
  syncInert();
}

function showLiveControls(show) {
  if (show) liveFolder?.open();
  [stopCtrl, deviceCtrl].forEach((c) => c && (show ? c.show() : c.hide()));
}

/** Device labels are blank until capture permission is granted, so the list is
 *  refreshed after a successful start rather than up front. */
async function populateDevices() {
  if (!deviceCtrl) return;
  const list = await live.listInputs();
  const opts = { 'System default': '' };
  list.forEach((d, i) => { opts[d.label || ('Input ' + (i + 1))] = d.deviceId; });
  deviceCtrl = deviceCtrl
    .options(opts)
    .name('Input device')
    .onChange((v) => startLive('device', v));
}

function refreshGui() {
  gui?.controllersRecursive().forEach((c) => c.updateDisplay());
  syncInert();
}

// An image's sound is built from these, so changing one rebuilds the sound too;
// otherwise the terrain and what you hear drift apart.
function invertChanged() {
  if (fromPixels()) buildImageTerrain();
  synthesize();
}
function pitchChanged() {
  if (src.kind === 'image') synthesize();
  else rebuildTerrain();
}

// Everything a preset sets. Changing one by hand means the look is no longer that
// preset, except for what it is made of: Blueprint in blocks is still Blueprint.
const PRESET_KEYS = new Set([...Object.values(PRESETS).flatMap(Object.keys), 'motion', 'palette', 'backdrop']);
PRESET_KEYS.delete('mode');
let explain = null;

function onGuiChange(e) {
  if (PRESET_KEYS.has(e.property) && S.preset !== 'Custom') {
    S.preset = 'Custom';
    presetCtrl.updateDisplay();
  }
  syncInert();
  explain?.changed(e.controller);
}
function showImageControls(show) {
  imageFolder?.show(show);
  imgControllers.forEach((c) => (show ? c.show() : c.hide()));
}

/** Ridge count and window size feed autoSlices(), so they can need a re-analysis. */
function maybeReanalyze() {
  if (src.kind === 'live') { resetLive(); return; }
  if (isFall()) rebuildTerrain();
}

// Laid out by how often a setting is reached for and how much it changes: what
// the picture is made of, its color, its shape, then how you look at it. Rows
// that only serve the choice above them appear with it. Fine tuning is under
// Advanced, sorted the same way.
function buildGui() {
  gui = new GUI({ container: $('panel'), title: 'Controls' });

  // Only there while an image is loaded.
  imageFolder = gui.addFolder('Image');
  imgControllers = [
    imageFolder.add(S, 'terrainFrom', ['Image pixels', 'Synthesized audio']).name('Terrain from').onChange(() => { rebuildTerrain(); syncInert(); }),
    imageFolder.add(S, 'invert').name('Invert image').onChange(invertChanged),
    imageFolder.add(S, 'synthDuration', 2, 60, 0.5).name('Audio length (s)').onFinishChange(synthesize),
    imageFolder.add({ d: downloadWav }, 'd').name('Download WAV'),
  ];
  const fSyn = imageFolder.addFolder('Sound');
  fSyn.add(S, 'synthRange', 20, 90, 1).name('Synth dynamics (dB)').onFinishChange(synthesize);
  fSyn.add(S, 'synthRows', 128, 1024, 32).name('Synth partials').onFinishChange(synthesize);
  fSyn.add({ s: synthesize }, 's').name('Re-synthesize audio');
  showImageControls(false);

  const fLook = gui.addFolder('Look');
  presetCtrl = fLook.add(S, 'preset', Object.keys(PRESETS)).name('Preset').onChange(applyPreset);
  fLook.add(S, 'mode', RENDER_MODES).name('Made of').onChange(applyLook);
  const blockCtrl = fLook.add(S, 'blockCols', 16, 240, 1).name('Blocks across').onChange(applyLook);
  const gapCtrl = fLook.add(S, 'gap', 0, 0.7, 0.01).name('Gap').onChange(applyLook);
  const ridgeCtrl = fLook.add(S, 'ridges', 24, 600, 1).name('Ridge count').onChange(() => { own('ridges'); applyLook(); }).onFinishChange(maybeReanalyze);
  const skirtCtrl = fLook.add(S, 'skirt', 0, 1.2, 0.01).name('Ridge depth').onChange(applyLook);

  const fMove = gui.addFolder('Moving color');
  fMove.add(S, 'motion').name('Colors move').onChange(applyLook);
  const paletteCtrl = fMove.add(S, 'palette', [...Object.keys(PALETTES), TOUR]).name('Palette').onChange(applyLook);
  const backdropCtrl = fMove.add(S, 'backdrop', BACKDROPS).name('Background').onChange(applyLook);
  const loopCtrl = fMove.add(S, 'loopSec', 4, 60, 1).name('Loop length (s)').onChange(applyLook);
  const spreadCtrl = fMove.add(S, 'spread', 0, 1, 0.01).name('Color by height').onChange(applyLook);

  const fShape = gui.addFolder('Shape');
  fShape.add(S, 'height', 0.2, 9, 0.05).name('Height').onChange(applyLook);
  fShape.add(S, 'smooth', 0, 8, 0.1).name('Smoothing').onChange(reshape);
  fShape.add(S, 'edge', 0, 0.3, 0.01).name('Soft edges').onChange(applyLook);
  fShape.add(S, 'gamma', 0.3, 3, 0.01).name('Contrast').onChange(reshape);
  fShape.add(S, 'range', 20, 120, 1).name('Quiet detail (dB)').onChange(reshape);

  const fView = gui.addFolder('View');
  const windowCtrl = fView.add(S, 'windowSec', 0.5, 30, 0.5).name('Seconds on screen')
    .onFinishChange(() => { if (isFall()) applyFit(); maybeReanalyze(); });
  const markerCtrl = fView.add(S, 'marker').name('Playhead marker');
  fView.add(S, 'view', {
    Reference: 'reference', Corner: 'corner', Timeline: 'timeline', Front: 'front', Side: 'side', 'Low angle': 'low', 'Top down': 'top',
  }).name('Camera angle').onChange((v) => { own('view'); relief.setView(v); });
  fView.add(S, 'autoMove').name('Auto move').onChange((v) => relief.setAutoMove(v, S.motionSpeed));
  const speedCtrl = fView.add(S, 'motionSpeed', 0.25, 3, 0.05).name('Move speed').onChange((v) => relief.setAutoMove(S.autoMove, v));

  playbackCtrls = {
    windowSec: windowCtrl, marker: markerCtrl, motionSpeed: speedCtrl, blockCols: blockCtrl, gap: gapCtrl,
    ridges: ridgeCtrl, skirt: skirtCtrl, palette: paletteCtrl, loopSec: loopCtrl, backdrop: backdropCtrl, spread: spreadCtrl,
  };

  liveFolder = gui.addFolder('Live input');
  liveFolder.add({ mic: () => startLive('device') }, 'mic').name('Use a microphone or input');
  liveFolder.add({ share: () => startLive('share') }, 'share').name('Share a tab or system sound');
  deviceCtrl = liveFolder.add(S, 'liveDevice', { 'System default': '' }).name('Input device');
  stopCtrl = liveFolder.add({ stop: stopLive }, 'stop').name('Stop live input');
  showLiveControls(false);
  liveFolder.close();

  const fAdv = gui.addFolder('Advanced');

  const fCol = fAdv.addFolder('Colors');
  fCol.addColor(S, 'bg').name('Background').onChange(applyLook);
  fCol.addColor(S, 'highlight').name('Highlight').onChange(applyLook);
  fCol.addColor(S, 'shadow').name('Shadow').onChange(applyLook);
  fCol.addColor(S, 'line').name('Lines').onChange(applyLook);
  fCol.add(S, 'lineOpacity', 0, 1, 0.01).name('Line strength').onChange(applyLook);
  fCol.addColor(S, 'accent').name('Playhead').onChange(applyLook);
  fCol.add(S, 'colorMode', { 'By light': 'lit', 'By loudness': 'ramp' }).name('Shading').onChange(applyLook);

  const fLight = fAdv.addFolder('Light');
  fLight.add(S, 'lightAz', -180, 179, 1).name('Light angle').onChange(applyLook);
  fLight.add(S, 'lightEl', 2, 88, 1).name('Light height').onChange(applyLook);
  fLight.add(S, 'ambient', 0, 1, 0.01).name('Ambient light').onChange(applyLook);
  fLight.add(S, 'shadowStr', 0, 1, 0.01).name('Cast shadows').onChange(applyLook);
  fLight.add(S, 'crestShade', 0, 1, 0.01).name('Crest shading').onChange(applyLook);
  fLight.add(S, 'rim', 0, 0.6, 0.01).name('Rim light').onChange(applyLook);
  fLight.add(S, 'fog', 0, 1, 0.01).name('Depth fade').onChange(applyLook);

  const fSize = fAdv.addFolder('Size & direction');
  fSize.add(S, 'width', 3, 36, 0.1).name('Width').onChange(applyLook).onFinishChange(() => relief.reframe());
  fSize.add(S, 'depth', 2, 60, 0.1).name('Depth').onChange(() => { own('depth'); applyLook(); }).onFinishChange(() => relief.reframe());
  fSize.add(S, 'reverse').name('Reverse time').onChange(applyLook);

  const fAna = fAdv.addFolder('Sound analysis');
  fAna.add(S, 'fmin', 10, 500, 1).name('Min Hz').onFinishChange(pitchChanged);
  fAna.add(S, 'fmax', 1000, 22050, 100).name('Max Hz').onFinishChange(pitchChanged);
  fAna.add(S, 'scale', { Logarithmic: 'log', Mel: 'mel', Linear: 'linear' }).name('Frequency scale').onChange(pitchChanged);
  fAna.add(S, 'tilt', -6, 9, 0.1).name('Treble lift (dB/oct)').onChange(reshape);
  fAna.add(S, 'cut', 0, 0.6, 0.005).name('Noise cut').onChange(reshape);
  fAna.add(S, 'cols', 128, 2048, 16).name('Frequency detail').onFinishChange(rebuildTerrain);
  fAna.add(S, 'quality', { Standard: 'standard', High: 'high', 'Ultra (slow)': 'ultra' }).name('Analysis quality').onChange(rebuildTerrain);

  const fRender = fAdv.addFolder('Rendering');
  fRender.add(S, 'renderScale', 0.5, 2, 0.25).name('Render quality').onChange((v) => relief.setRenderScale(v));
  fRender.add(S, 'grain').name('Paper grain').onChange(applyLook);

  // on a phone the open panel would cover the terrain it controls
  if (SMALL_SCREEN) gui.close();
  gui.onChange(onGuiChange);

  [fSyn, fAdv, fCol, fLight, fSize, fAna, fRender].forEach((f) => f.close());
}

/* -------------------------------------------------------------- events -- */

$('file').addEventListener('change', (e) => {
  handleFile(e.target.files[0]);
  e.target.value = '';
});
$('btn-open').addEventListener('click', () => $('file').click());
$('empty-open').addEventListener('click', () => $('file').click());
$('play').addEventListener('click', togglePlay);
$('btn-reset').addEventListener('click', resetSettings);
$('btn-present').addEventListener('click', enterPresentation);
document.querySelectorAll('#display button').forEach((b) => {
  b.addEventListener('click', () => setDisplay(b.dataset.display));
});
$('empty-mic').addEventListener('click', () => startLive('device'));
$('empty-share').addEventListener('click', () => startLive('share'));
// phones cannot share a tab's sound
$('empty-share-wrap').hidden = !navigator.mediaDevices?.getDisplayMedia;
$('loop').addEventListener('click', () => setLoop(!S.loop));
$('seek').addEventListener('pointerdown', () => { seeking = true; });
$('seek').addEventListener('pointerup', () => { seeking = false; });
$('seek').addEventListener('input', (e) => {
  const t = (Number(e.target.value) / 1000) * src.duration;
  $('tcur').textContent = fmtTime(t);
  seek(t);
});

// Only files are for dropping here. Nothing on the page is meant to be carried
// off, and a drag that starts on highlighted text would take over from a slider.
window.addEventListener('dragstart', (e) => e.preventDefault());
const hasFiles = (e) => !!e.dataTransfer?.types.includes('Files');

let dragDepth = 0;
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  if (!hasFiles(e)) return;
  dragDepth++;
  $('drop').hidden = false;
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('drop').hidden = true;
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  handleFile(e.dataTransfer.files[0]);
});

// Only fields you actually type into keep their keys. Checkboxes, sliders,
// dropdowns and buttons do not, which is what used to swallow the space bar.
const TYPING_INPUTS = new Set(['text', 'search', 'email', 'number', 'password', 'url', 'tel']);
function isTyping(el) {
  if (!el) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && TYPING_INPUTS.has(el.type);
}

window.addEventListener('keydown', (e) => {
  if (isTyping(e.target)) return;
  if (e.code === 'Space') {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) togglePlay();
    // Drop focus from whatever was clicked last (often the play button itself),
    // otherwise the browser also "presses" it and the toggle cancels out.
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  } else if (e.code === 'KeyP' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (presenting) exitPresentation();
    else enterPresentation();
  } else if (e.code === 'Escape' && presenting) {
    exitPresentation();
  }
}, true);

// Buttons and checkboxes activate on keyup, so that has to be stopped too.
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && !isTyping(e.target)) e.preventDefault();
}, true);

/* ---------------------------------------------------------------- reset -- */

// A reset is to how it looks, not what it is showing, so these stay put.
const SOURCE_KEYS = ['liveDevice', 'terrainFrom', 'synthDuration', 'synthRange', 'synthRows'];
// Changing any of these means the terrain has to be re-derived, not just reshaped.
const REBUILD_KEYS = ['quality', 'cols', 'fmin', 'fmax', 'scale', 'windowSec', 'ridges', 'invert'];

let undoSnapshot = null;
let noticeTimer = 0;

function applySettings(next) {
  const rebuild = REBUILD_KEYS.some((k) => S[k] !== next[k]) || isFall() !== isFall(next);
  const resynth = src.kind === 'image' && ['invert', ...PITCH_KEYS].some((k) => S[k] !== next[k]);
  const { loop } = next;
  Object.assign(S, next, { loop: S.loop });
  setLoop(loop);
  applyLook();
  relief.setRenderScale(S.renderScale);
  relief.setAutoMove(S.autoMove, S.motionSpeed);
  syncLoop();
  refreshGui();
  syncDisplay();
  if (rebuild) rebuildTerrain();
  else applyShape();
  if (resynth) synthesize();
}

function resetSettings() {
  undoSnapshot = {
    fit: fit && { source: fit.source, base: { ...fit.base }, owned: [...fit.owned] },
    settings: structuredClone(S),
    displayPicked,
    cam: relief.camera.position.clone(),
    target: relief.controls.target.clone(),
  };
  const next = structuredClone(DEFAULTS);
  madeOf = next.mode; // its smoothing comes with it
  for (const k of SOURCE_KEYS) next[k] = S[k];
  displayPicked = false;
  if (src.kind === 'image') next.display = 'whole';
  // an image keeps its own proportions rather than the default depth
  fit = null;
  if (src.kind === 'image' && src.bitmap) {
    fit = { source: 'image', base: { depth: next.depth, view: next.view }, owned: new Set(['depth', 'view']) };
    next.view = 'reference';
    next.depth = Math.min(60, Math.max(3, next.width * src.aspect));
  }
  if (src.kind === 'audio' && src.duration) {
    fit = { source: 'audio', base: pickKeys(next, FIT_KEYS), owned: new Set(FIT_KEYS) };
    Object.assign(next, fitFor(visibleSpan(next), fit.base));
  }
  applySettings(next);
  relief.setView(S.view);
  showNotice('Settings reset', 'Undo', undoReset);
}

function undoReset() {
  if (!undoSnapshot) return;
  const { settings, cam, target, fit: savedFit } = undoSnapshot;
  madeOf = settings.mode;
  displayPicked = undoSnapshot.displayPicked;
  undoSnapshot = null;
  fit = savedFit && { source: savedFit.source, base: savedFit.base, owned: new Set(savedFit.owned) };
  applySettings(settings);
  relief.setView(S.view, false); // restores the view's time direction before the camera
  relief.tween = null;
  relief.camera.position.copy(cam);
  relief.controls.target.copy(target);
  relief.controls.update();
  hideNotice();
}

function showNotice(text, action, fn) {
  const el = $('notice');
  el.querySelector('.txt').textContent = text;
  const btn = el.querySelector('button');
  btn.textContent = action;
  btn.onclick = fn;
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(hideNotice, 6000);
}

function hideNotice() {
  $('notice').hidden = true;
}

/* --------------------------------------------------------- presentation -- */

let presenting = false;
let wakeLock = null;
let cursorTimer = 0;
let hintTimer = 0;

async function acquireWakeLock() {
  // keeps a projector laptop from dimming or sleeping mid-show
  try {
    wakeLock = navigator.wakeLock ? await navigator.wakeLock.request('screen') : null;
  } catch {
    wakeLock = null;
  }
}

function hideCursorSoon() {
  document.body.classList.remove('cursor-hidden');
  clearTimeout(cursorTimer);
  if (presenting) cursorTimer = setTimeout(() => document.body.classList.add('cursor-hidden'), 2000);
}

async function enterPresentation() {
  if (presenting) return;
  presenting = true;
  syncInset();
  hideNotice();
  document.body.classList.add('presenting');
  try {
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
  } catch {
    /* fullscreen refused (e.g. embedded) -- the UI is still hidden */
  }
  acquireWakeLock();
  const hint = $('present-hint');
  hint.hidden = false;
  hint.classList.remove('fade');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => hint.classList.add('fade'), 2200);
  hideCursorSoon();
}

function exitPresentation() {
  if (!presenting) return;
  presenting = false;
  syncInset();
  document.body.classList.remove('presenting', 'cursor-hidden');
  clearTimeout(cursorTimer);
  clearTimeout(hintTimer);
  $('present-hint').hidden = true;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

// The browser swallows Esc to leave fullscreen, so follow that rather than the key.
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) exitPresentation();
});
// A wake lock is dropped whenever the tab is hidden; take it back on return.
document.addEventListener('visibilitychange', () => {
  if (presenting && document.visibilityState === 'visible') acquireWakeLock();
});
window.addEventListener('pointermove', () => {
  if (presenting) hideCursorSoon();
});

/** The open panel covers the right of the picture, unless there is little else. */
function syncInset() {
  const covers = !presenting && !gui._closed && window.innerWidth >= 1000;
  relief.setInset(covers ? $('panel').offsetWidth + 12 : 0);
}
window.addEventListener('resize', syncInset);

/* ----------------------------------------------------------------- go --- */

// Level-meter scramble on the top bar's labels
scramble(document.querySelector('.brand-txt'), document.querySelector('.brand'));
scramble($('btn-open'));
scramble($('btn-reset'));
scramble($('btn-present'));
wipeLink(document.querySelector('.brand'));

// Starts empty on purpose: no sample audio is loaded until you give it one.
buildGui();
explain = initExplain({ gui, panel: $('panel'), card: $('explain'), hint: $('hint'), inert: inertReason, canPreview, render: renderWhatIf });
gui.onOpenClose((g) => { if (g === gui) syncInset(); });
syncInset();
applyLook();
relief.setView(S.view, false);
syncDisplay();
syncLoop();
updateTransportEnabled();
showEmpty(true);

// Test hook: drives the app without going through file dialogs.
window.__app = {
  handleFile,
  synthesize,
  loadDemo,
  togglePlay,
  requestAnalysis,
  seek,
  autoSlices,
  setDisplay,
  resetSettings,
  applyFit,
  fitFor,
  get fit() { return fit; },
  get gui() { return gui; },
  undoReset,
  enterPresentation,
  exitPresentation,
  get presenting() { return presenting; },
  startLive,
  stopLive,
  live,
  S,
  relief,
  get loopSpan() { return loopSpan; },
  get player() { return { ...player, ...playerAt() }; },
  applyLook,
  applyPreset,
  refreshGui,
  drawLook: renderWhatIf,
  get dims() { return dataDims; },
  get src() { return src; },
};
