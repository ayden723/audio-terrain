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

function analyze(source, p, id) {
  const { samples, sampleRate: sr } = source;
  const slices = Math.max(2, p.slices | 0);
  const cols = Math.max(8, p.cols | 0);
  const { edges, centers } = bandAxis(cols, p.scale, p.fmin, p.fmax, sr);

  const q = QUALITY[p.quality] || QUALITY.high;
  const L = samples.length / slices;
  const capPerSlice = Math.max(1, Math.floor(MAX_FRAMES_PER_SIZE / slices));

  const plans = q.sizes.map((N) => {
    let m = Math.max(1, Math.ceil(L / (N / q.overlap)));
    m = Math.min(m, capPerSlice, MAX_FRAMES_PER_SLICE);
    if (m > 1 && m % 2) m++;
    return { N, m, map: columnMap(N, sr, edges, centers, cols) };
  });

  const totalFrames = plans.reduce((s, pl) => s + pl.m * slices, 0);
  let done = 0;
  let lastPost = 0;

  const results = [];
  for (const plan of plans) {
    const { N, m, map } = plan;
    const win = getWindow(N);
    const norm = N / (win.sum * win.sum);
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    const nb = N >> 1;
    const pa = new Float64Array(nb + 1);
    const pb = new Float64Array(nb + 1);
    const acc = new Float64Array(cols);
    const out = new Float32Array(slices * cols);

    for (let k = 0; k < slices; k++) {
      acc.fill(0);
      const s0 = k * L;
      let count = 0;
      for (let j = 0; j < m; j += 2) {
        fillFrame(re, samples, Math.round(s0 + ((j + 0.5) * L) / m - N / 2), win.arr, N);
        const paired = j + 1 < m;
        if (paired) fillFrame(im, samples, Math.round(s0 + ((j + 1.5) * L) / m - N / 2), win.arr, N);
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

        done += paired ? 2 : 1;
        const now = performance.now();
        if (id != null && now - lastPost > 120) {
          lastPost = now;
          self.postMessage({ type: 'progress', id, value: done / totalFrames, size: N });
        }
      }
      const base = k * cols;
      for (let c = 0; c < cols; c++) out[base + c] = 10 * Math.log10(acc[c] / count + 1e-30);
    }
    results.push(out);
  }

  // Blend the resolutions: wide FFTs where columns are narrow (low frequencies),
  // short FFTs where columns are wide (high frequencies).
  const db = new Float32Array(slices * cols);
  const blend = sizeBlend(q.sizes, sr, edges, cols);
  for (let c = 0; c < cols; c++) {
    const i0 = Math.floor(blend[c]);
    const t = blend[c] - i0;
    const A = results[i0];
    const B = results[Math.min(results.length - 1, i0 + 1)];
    for (let k = 0; k < slices; k++) {
      const idx = k * cols + c;
      db[idx] = A[idx] * (1 - t) + B[idx] * t;
    }
  }

  return { values: db, slices, cols, freqs: centers, isDb: true };
}

function specimenData(p) {
  const key = JSON.stringify(p);
  let d = specimenCache.get(key);
  if (!d) {
    if (specimenCache.size >= 8) specimenCache.delete(specimenCache.keys().next().value);
    d = analyze(specimen, p, null);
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

self.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'setAudio') {
      audio = { samples: m.samples, sampleRate: m.sampleRate };
      return;
    }
    if (m.type === 'clear') {
      // the source went away (live input took over): let its samples go
      audio = null;
      data = null;
      return;
    }
    if (m.type === 'analyze') {
      if (!audio) throw new Error('no audio loaded');
      data = analyze(audio, m.params, m.id);
      self.postMessage({ type: 'analyzed', id: m.id, slices: data.slices, cols: data.cols });
      return;
    }
    if (m.type === 'setLevels') {
      data = { values: m.values, slices: m.slices, cols: m.cols, isDb: false };
      return;
    }
    if (m.type === 'shape') {
      const heights = shapeHeights(data, m.params);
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
      else if (m.specimen) d = specimenData(m.analysis);
      else if (m.analysis) {
        if (!audio) throw new Error('no audio loaded');
        const n = audio.samples.length;
        const samples = part ? audio.samples.subarray(Math.floor(start * n), Math.ceil((start + span) * n)) : audio.samples;
        d = analyze({ samples, sampleRate: audio.sampleRate }, m.analysis, null);
        if (part && data?.isDb) ref = pickRows(data, 0, 1, REFERENCE_ROWS);
      } else if (part && d) {
        if (d.isDb) ref = pickRows(d, 0, 1, REFERENCE_ROWS);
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
};
