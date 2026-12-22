// Multi-resolution STFT analysis + additive image-to-audio synthesis.
// Everything here runs off the main thread.

import { fft } from './shared/fft.js';
import { freqMap, bandAxis, columnMap, sizeBlend } from './shared/freq.js';

const QUALITY = {
  standard: { sizes: [4096], overlap: 4 },
  high: { sizes: [2048, 8192], overlap: 4 },
  ultra: { sizes: [1024, 4096, 16384], overlap: 8 },
};
const MAX_FRAMES_PER_SIZE = 100000;
// Averaging more than a handful of frames per slice is visually indistinguishable
// but scales the cost linearly, which is what made long songs slow.
const MAX_FRAMES_PER_SLICE = 10;
// Empty bins come out at -300 dB; nothing real, however quiet, gets near this.
const SILENCE_DB = -200;

let audio = null; // { samples: Float32Array, sampleRate }
let data = null;  // { values: Float32Array, slices, cols, freqs, isDb }
// Stand-in audio for what-if previews while nothing is loaded, with its analyses
// cached by parameters so hovering a setting twice costs nothing.
let specimen = null;
const specimenCache = new Map();

/* ------------------------------------------------------------- window --- */

const winCache = new Map();

// Blackman-Harris: very low sidelobes, so the noise floor stays clean.
function getWindow(n) {
  let w = winCache.get(n);
  if (!w) {
    const a = [0.35875, 0.48829, 0.14128, 0.01168];
    const arr = new Float64Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const x = (2 * Math.PI * i) / (n - 1);
      const v = a[0] - a[1] * Math.cos(x) + a[2] * Math.cos(2 * x) - a[3] * Math.cos(3 * x);
      arr[i] = v;
      sum += v;
    }
    w = { arr, sum };
    winCache.set(n, w);
  }
  return w;
}

function fillFrame(dst, samples, start, win, N) {
  const n = samples.length;
  for (let i = 0; i < N; i++) {
    const j = start + i;
    dst[i] = j >= 0 && j < n ? samples[j] * win[i] : 0;
  }
}

function accumulate(power, map, acc, cols) {
  const { lo, hi, frac } = map;
  for (let c = 0; c < cols; c++) {
    if (frac[c] < 0) {
      let s = 0;
      const a = lo[c];
      const b = hi[c];
      for (let i = a; i <= b; i++) s += power[i];
      acc[c] += s / (b - a + 1);
    } else {
      const f = frac[c];
      acc[c] += power[lo[c]] * (1 - f) + power[hi[c]] * f;
    }
  }
}

/* ------------------------------------------------------------- analyse --- */

/**
 * Levels in dB for slices `from`..`to` of `total`. `samples` only has to hold the
 * audio those slices look at; `offset` is where it sits in the track, which is
 * `length` samples long.
 */
function analyzeRows({ samples, offset, length, sampleRate: sr, params: p, total, from, to }) {
  const rows = to - from;
  const cols = Math.max(8, p.cols | 0);
  const { edges, centers } = bandAxis(cols, p.scale, p.fmin, p.fmax, sr);
  const q = QUALITY[p.quality] || QUALITY.high;
  const L = length / total;
  const capPerSlice = Math.max(1, Math.floor(MAX_FRAMES_PER_SIZE / total));

  const results = q.sizes.map((N) => {
    let m = Math.max(1, Math.ceil(L / (N / q.overlap)));
    m = Math.min(m, capPerSlice, MAX_FRAMES_PER_SLICE);
    if (m > 1 && m % 2) m++;
    const map = columnMap(N, sr, edges, centers, cols);
    const win = getWindow(N);
    const norm = N / (win.sum * win.sum);
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    const nb = N >> 1;
    const pa = new Float64Array(nb + 1);
    const pb = new Float64Array(nb + 1);
    const acc = new Float64Array(cols);
    const out = new Float32Array(rows * cols);

    for (let k = 0; k < rows; k++) {
      acc.fill(0);
      const s0 = (from + k) * L;
      const at = (j) => Math.round(s0 + ((j + 0.5) * L) / m - N / 2) - offset;
      let count = 0;
      for (let j = 0; j < m; j += 2) {
        fillFrame(re, samples, at(j), win.arr, N);
        const paired = j + 1 < m;
        if (paired) fillFrame(im, samples, at(j + 1), win.arr, N);
        else im.fill(0);

        fft(re, im);

        // Two real frames packed into one complex transform.
        for (let b = 0; b <= nb; b++) {
          const nbk = (N - b) & (N - 1);
          const sr1 = re[b] + re[nbk];
          const dr = re[b] - re[nbk];
          const si = im[b] + im[nbk];
          const di = im[b] - im[nbk];
          pa[b] = (sr1 * sr1 + di * di) * 0.25 * norm;
          if (paired) pb[b] = (si * si + dr * dr) * 0.25 * norm;
        }

        accumulate(pa, map, acc, cols);
        count++;
        if (paired) { accumulate(pb, map, acc, cols); count++; }
      }
      const base = k * cols;
      for (let c = 0; c < cols; c++) out[base + c] = 10 * Math.log10(acc[c] / count + 1e-30);
    }
    return out;
  });

  // Blend the resolutions: wide FFTs where columns are narrow (low frequencies),
  // short FFTs where columns are wide (high frequencies).
  const db = new Float32Array(rows * cols);
  const blend = sizeBlend(q.sizes, sr, edges, cols);
  for (let k = 0; k < rows; k++) {
    for (let c = 0; c < cols; c++) {
      const i0 = Math.floor(blend[c]);
      const t = blend[c] - i0;
      const idx = k * cols + c;
      db[idx] = results[i0][idx] * (1 - t) + results[Math.min(results.length - 1, i0 + 1)][idx] * t;
    }
  }
  return db;
}

// The slices do not depend on each other, so they are shared out between copies
// of this worker, one per spare core. Without them (an old browser, or one core)
// it is all done here.
const HELPERS = typeof Worker === 'undefined' ? 0 : Math.min(6, (self.navigator?.hardwareConcurrency || 1) - 2);
let helpers = null;

function getHelpers() {
  if (helpers) return helpers;
  helpers = [];
  try {
    for (let i = 0; i < HELPERS; i++) helpers.push(new Worker(self.location.href, { type: 'module' }));
  } catch {
    helpers.forEach((h) => h.terminate());
    helpers = [];
  }
  return helpers;
}

/** Have a helper do one chunk, or do it here if that fails. */
function chunkOn(helper, job) {
  return new Promise((resolve) => {
    const pad = Math.max(...(QUALITY[job.params.quality] || QUALITY.high).sizes);
    const L = job.length / job.total;
    const offset = Math.max(0, Math.floor(job.from * L) - pad);
    const samples = job.samples.slice(offset, Math.ceil(job.to * L) + pad);
    helper.onmessage = (e) => resolve(e.data.values || analyzeRows(job));
    helper.onerror = (e) => {
      e.preventDefault();
      helper.dead = true;
      resolve(analyzeRows(job));
    };
    helper.postMessage({ type: 'rows', job: { ...job, samples, offset } }, [samples.buffer]);
  });
}

/** Two analyses can be going at once, so each helper takes its chunks one by one. */
function inTurn(helper, job) {
  const mine = (helper.turn || Promise.resolve()).then(() => (helper.dead ? analyzeRows(job) : chunkOn(helper, job)));
  helper.turn = mine;
  return mine;
}

async function analyze(source, p, id) {
  const slices = Math.max(2, p.slices | 0);
  const cols = Math.max(8, p.cols | 0);
  const { centers } = bandAxis(cols, p.scale, p.fmin, p.fmax, source.sampleRate);
  const whole = { samples: source.samples, offset: 0, length: source.samples.length, sampleRate: source.sampleRate, params: p, total: slices };
  const values = new Float32Array(slices * cols);
  // small enough to be done before helpers would have started
  const crew = slices * Math.min(8, source.samples.length / slices / 512) < 1500 ? [] : getHelpers().filter((h) => !h.dead);
  const size = crew.length ? Math.ceil(slices / (crew.length * 4)) : Math.max(64, Math.ceil(slices / 12));
  let next = 0;
  let done = 0;
  // each takes another chunk as it finishes one, so a slow core holds nobody up
  const work = async (run) => {
    while (next < slices) {
      const from = next;
      const to = (next = Math.min(slices, from + size));
      values.set(await run({ ...whole, from, to }), from * cols);
      done += to - from;
      if (id != null) self.postMessage({ type: 'progress', id, value: done / slices });
    }
  };
  if (crew.length) await Promise.all(crew.map((h) => work((job) => inTurn(h, job))));
  else await work(analyzeRows);
  return { values, slices, cols, freqs: centers, isDb: true };
}

/** The same analysis in fewer slices, each the average power of the ones it covers. */
function regroup(d, slices) {
  if (slices >= d.slices) return d;
  const { cols } = d;
  const values = new Float32Array(slices * cols);
  const acc = new Float64Array(cols);
  const step = d.slices / slices;
  for (let k = 0; k < slices; k++) {
    acc.fill(0);
    const a = k * step;
    const b = a + step;
    for (let s = Math.floor(a); s < b && s < d.slices; s++) {
      const share = Math.min(b, s + 1) - Math.max(a, s);
      if (share <= 0) continue;
      const base = s * cols;
      for (let c = 0; c < cols; c++) acc[c] += Math.exp(d.values[base + c] * DB_TO_LN) * share;
    }
    const base = k * cols;
    for (let c = 0; c < cols; c++) values[base + c] = Math.log(acc[c] / step + 1e-30) / DB_TO_LN;
  }
  return { ...d, values, slices };
}
const DB_TO_LN = Math.LN10 / 10;

// The finest analyses of the loaded audio, newest last. The waterfall and the
// whole track are the same sound cut into more or fewer slices, so going between
// them only regroups one of these. Two are kept, one per pitch scale in use.
const KEEP = 2;
let fine = []; // { key, slices, data: a promise }

function fineFor(p, id) {
  const { slices, fine: most, ...rest } = p;
  const key = JSON.stringify(rest);
  let hit = fine.find((f) => f.key === key && f.slices >= slices);
  fine = fine.filter((f) => f !== hit && f.key !== key);
  if (!hit) {
    const n = Math.max(slices, most || 0);
    hit = { key, slices: n, data: analyze(audio, { ...rest, slices: n }, id) };
  }
  fine = [...fine, hit].slice(-KEEP);
  return hit.data;
}

const analysisFor = async (p, id) => regroup(await fineFor(p, id), p.slices);

async function specimenData(p) {
  const key = JSON.stringify(p);
  let d = specimenCache.get(key);
  if (!d) {
    if (specimenCache.size >= 8) specimenCache.delete(specimenCache.keys().next().value);
    d = await analyze(specimen, p, null);
    specimenCache.set(key, d);
  }
  return d;
}

/* ------------------------------------------------------------ synthesis -- */

function synth(msg, id) {
  const p = msg.params;
  const rows = msg.rows;
  const cols = msg.cols;
  const px = msg.pixels;
  const sr = p.sampleRate;
  const n = Math.max(1, Math.round(p.duration * sr));
  const out = new Float64Array(n);
  const toF = freqMap(p.scale, p.fmin, Math.min(p.fmax, sr * 0.47));
  const thr = p.threshold;
  const amps = new Float64Array(cols);

  for (let r = 0; r < rows; r++) {
    const u = 1 - (r + 0.5) / rows;
    const f = toF(u);
    if (!(f > 0) || f >= sr * 0.49) continue;

    let any = false;
    for (let x = 0; x < cols; x++) {
      const b = px[r * cols + x];
      const a = b <= thr ? 0 : Math.pow(10, ((b - 1) * p.dbRange) / 20);
      amps[x] = a;
      if (a > 0) any = true;
    }
    if (!any) continue;

    const w = (2 * Math.PI * f) / sr;
    const cw = Math.cos(w);
    const sw = Math.sin(w);
    const phi = Math.random() * Math.PI * 2;
    let yr = Math.cos(phi);
    let yi = Math.sin(phi);

    // One segment per pixel column, amplitude ramped linearly across it.
    for (let x = 0; x <= cols; x++) {
      const c0 = (x - 0.5) / cols;
      const c1 = (x + 0.5) / cols;
      const s0 = Math.max(0, Math.round(c0 * n));
      const s1 = Math.min(n, Math.round(c1 * n));
      if (s1 <= s0) continue;
      const a0 = amps[Math.min(cols - 1, Math.max(0, x - 1))];
      const a1 = amps[Math.min(cols - 1, Math.max(0, x))];
      const segA = x === 0 ? 0 : a0;
      const segB = x === cols ? 0 : a1;

      if (segA === 0 && segB === 0) {
        const ph = w * (s1 - s0);
        const c = Math.cos(ph);
        const s = Math.sin(ph);
        const nr = yr * c - yi * s;
        yi = yr * s + yi * c;
        yr = nr;
        continue;
      }
      const inv = 1 / (s1 - s0);
      for (let i = s0; i < s1; i++) {
        const t = (i - s0) * inv;
        out[i] += (segA + (segB - segA) * t) * yi;
        const nr = yr * cw - yi * sw;
        yi = yr * sw + yi * cw;
        yr = nr;
      }
      const mag = Math.hypot(yr, yi) || 1;
      yr /= mag;
      yi /= mag;
    }

    if (r % 8 === 0) self.postMessage({ type: 'progress', id, value: r / rows });
  }

  const res = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
  const g = peak > 0 ? 0.89 / peak : 0;
  const fade = Math.min(Math.round(sr * 0.008), n >> 1);
  for (let i = 0; i < n; i++) {
    let v = out[i] * g;
    if (i < fade) v *= i / fade;
    if (i > n - fade) v *= (n - i) / fade;
    res[i] = v;
  }
  return res;
}


/* -------------------------------------------------------------- shape --- */

function gaussKernel(sigma) {
  const r = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(r * 2 + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    k[i + r] = v;
    sum += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return { k, r };
}

function blur2d(a, slices, cols, sigmaCols, sigmaSlices) {
  if (sigmaCols > 0.05) {
    const { k, r } = gaussKernel(sigmaCols);
    const row = new Float32Array(cols);
    for (let s = 0; s < slices; s++) {
      const base = s * cols;
      row.set(a.subarray(base, base + cols));
      for (let c = 0; c < cols; c++) {
        let v = 0;
        for (let i = -r; i <= r; i++) v += row[Math.min(cols - 1, Math.max(0, c + i))] * k[i + r];
        a[base + c] = v;
      }
    }
  }
  if (sigmaSlices > 0.05 && slices > 2) {
    const { k, r } = gaussKernel(sigmaSlices);
    const col = new Float32Array(slices);
    for (let c = 0; c < cols; c++) {
      for (let s = 0; s < slices; s++) col[s] = a[s * cols + c];
      for (let s = 0; s < slices; s++) {
        let v = 0;
        for (let i = -r; i <= r; i++) v += col[Math.min(slices - 1, Math.max(0, s + i))] * k[i + r];
        a[s * cols + c] = v;
      }
    }
  }
  return a;
}

function percentile(a, p) {
  const step = Math.max(1, Math.floor(a.length / 40000));
  const n = Math.floor(a.length / step);
  const s = new Float32Array(n);
  for (let i = 0; i < n; i++) s[i] = a[i * step];
  s.sort();
  return s[Math.min(n - 1, Math.max(0, Math.round(p * (n - 1))))];
}

const PREVIEW_ROWS = 512;   // most rows a what-if thumbnail can use
const REFERENCE_ROWS = 256; // enough of the track to find its loudest level

/** Rows of a matrix, `n` of them spread evenly between two positions (0..1). */
function pickRows(d, from, to, n) {
  const a = Math.min(d.slices - 2, Math.max(0, Math.floor(from * d.slices)));
  const b = Math.min(d.slices, Math.max(a + 2, Math.ceil(to * d.slices)));
  const slices = Math.min(n, b - a);
  if (slices === d.slices) return d;
  const values = new Float32Array(slices * d.cols);
  for (let i = 0; i < slices; i++) {
    const s = a + Math.floor((i * (b - a)) / slices);
    values.set(d.values.subarray(s * d.cols, (s + 1) * d.cols), i * d.cols);
  }
  return { ...d, values, slices };
}

/** What to take the loudest level from: a sample of the track, if it is long. */
const reference = (d) => (d?.isDb && d.slices > REFERENCE_ROWS ? pickRows(d, 0, 1, REFERENCE_ROWS) : null);

/** Heights for just the rows between two positions, as they come out of the whole. */
function shapePart(d, p, [from, to]) {
  const a = Math.max(0, Math.min(d.slices - 1, Math.floor(from * d.slices)));
  const b = Math.max(a + 1, Math.min(d.slices, Math.ceil(to * d.slices)));
  const pad = Math.ceil(p.smoothT * 3) + 1; // what smoothing across time reaches for
  const a0 = Math.max(0, a - pad);
  const b0 = Math.min(d.slices, b + pad);
  const rows = { ...d, slices: b0 - a0, values: d.values.subarray(a0 * d.cols, b0 * d.cols) };
  const heights = shapeHeights(rows, p, reference(d) || d).slice((a - a0) * d.cols, (b - a0) * d.cols);
  return { heights, from: a };
}

/** The level that draws at full height, or null for digital silence. */
function loudest(a) {
  let top = percentile(a, 0.995);
  // Digital silence has no loudest part to measure the rest against: it would
  // all sit at the reference level and draw as one full-height slab. A file
  // that is silent but for a blip is measured against the blip instead.
  if (top < SILENCE_DB) {
    top = -Infinity;
    for (let i = 0; i < a.length; i++) if (a[i] > top) top = a[i];
    if (top < SILENCE_DB) return null;
  }
  return top;
}

/** Treble lift and smoothing, on a copy. */
function levels(d, p) {
  const { slices, cols } = d;
  const a = d.values.slice();
  if (d.isDb && p.tilt && d.freqs) {
    for (let c = 0; c < cols; c++) {
      const t = p.tilt * Math.log2(Math.max(d.freqs[c], 1) / 1000);
      for (let s = 0; s < slices; s++) a[s * cols + c] += t;
    }
  }
  return blur2d(a, slices, cols, p.smoothF, p.smoothT);
}

/**
 * dB (or image luminance) -> 0..1 heights. `ref` is the whole track when `d` is
 * only a stretch of it, so a quiet stretch stays quiet.
 */
function shapeHeights(d, p, ref) {
  if (!d) throw new Error('nothing to shape yet');
  const { isDb } = d;
  const a = levels(d, p);

  let lo = 0;
  let span = 1;
  if (isDb) {
    const top = loudest(ref ? levels(ref, { ...p, smoothT: 0 }) : a);
    if (top === null) return new Float32Array(a.length);
    lo = top - p.range;
    span = Math.max(1e-6, p.range);
  }

  const cut = Math.min(0.95, Math.max(0, p.cut));
  const g = Math.max(0.05, p.gamma);
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) {
    let h = (a[i] - lo) / span;
    h = h < 0 ? 0 : h > 1 ? 1 : h;
    if (cut > 0) h = Math.max(0, (h - cut) / (1 - cut));
    out[i] = Math.pow(h, g);
  }
  return out;
}

/* -------------------------------------------------------------- router -- */

// One message at a time, in the order they came, though some have to wait.
let queue = Promise.resolve();
self.onmessage = (e) => {
  const m = e.data;
  // Worked out on the side, and only where that holds nothing else up.
  if (m.type === 'prepare') {
    queue = queue.then(() => { if (audio && getHelpers().length) fineFor(m.params, null).catch(() => {}); });
  } else queue = queue.then(() => handle(m));
};

async function handle(m) {
  try {
    if (m.type === 'rows') {
      const values = analyzeRows(m.job);
      self.postMessage({ values }, [values.buffer]);
      return;
    }
    if (m.type === 'setAudio') {
      audio = { samples: m.samples, sampleRate: m.sampleRate };
      fine = [];
      return;
    }
    if (m.type === 'clear') {
      // the source went away (live input took over): let its samples go
      audio = null;
      data = null;
      fine = [];
      return;
    }
    if (m.type === 'analyze') {
      if (!audio) throw new Error('no audio loaded');
      data = await analysisFor(m.params, m.id);
      self.postMessage({ type: 'analyzed', id: m.id, slices: data.slices, cols: data.cols });
      return;
    }
    if (m.type === 'setLevels') {
      data = { values: m.values, slices: m.slices, cols: m.cols, isDb: false };
      return;
    }
    if (m.type === 'shape') {
      if (m.part && data) {
        const { heights, from } = shapePart(data, m.params, m.part);
        self.postMessage({ type: 'part', id: m.id, heights, from, slices: data.slices, cols: data.cols }, [heights.buffer]);
        return;
      }
      const heights = shapeHeights(data, m.params, reference(data));
      // sized by the matrix they came from, which may be newer than the caller thinks
      self.postMessage({ type: 'heights', id: m.id, heights, slices: data.slices, cols: data.cols }, [heights.buffer]);
      return;
    }
    if (m.type === 'setSpecimen') {
      specimen = { samples: m.samples, sampleRate: m.sampleRate };
      specimenCache.clear();
      return;
    }
    if (m.type === 'preview') {
      // A what-if for the explainer card. It never replaces the resident matrix.
      const [start, span] = m.win || [0, 1];
      const part = span < 1;
      let d = data;
      let ref = null;
      if (m.levels) d = { ...m.levels, isDb: false };
      else if (m.specimen) d = await specimenData(m.analysis);
      else if (m.analysis) {
        if (!audio) throw new Error('no audio loaded');
        const n = audio.samples.length;
        const samples = part ? audio.samples.subarray(Math.floor(start * n), Math.ceil((start + span) * n)) : audio.samples;
        d = await analyze({ samples, sampleRate: audio.sampleRate }, m.analysis, null);
        if (part) ref = reference(data);
      } else if (part && d) {
        ref = reference(d);
        d = pickRows(d, start, start + span, PREVIEW_ROWS);
      }
      const heights = shapeHeights(d, m.shape, ref);
      // `whole` heights cover the full track, so the window still applies to them
      const whole = !!m.levels;
      self.postMessage({ type: 'preview', id: m.id, heights, slices: d.slices, cols: d.cols, whole }, [heights.buffer]);
      return;
    }
    if (m.type === 'synth') {
      const samples = synth(m, m.id);
      self.postMessage(
        { type: 'audio', id: m.id, samples, sampleRate: m.params.sampleRate },
        [samples.buffer]
      );
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: String((err && err.message) || err) });
  }
}
