// In-place radix-2 complex FFT (forward, e^{-i}). Tables are cached per size.

const tables = new Map();

function table(n) {
  let t = tables.get(n);
  if (t) return t;
  const levels = Math.log2(n) | 0;
  if (1 << levels !== n) throw new Error(`FFT size must be a power of two, got ${n}`);
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < levels; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  t = { cos, sin, rev };
  tables.set(n, t);
  return t;
}

export function fft(re, im) {
  const n = re.length;
  const { cos, sin, rev } = table(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  // Two stages at a time: half the passes over memory of doing them singly.
  let size = 1;
  if (Math.log2(n) & 1) {
    for (let i = 0; i < n; i += 2) {
      const r = re[i + 1];
      const m = im[i + 1];
      re[i + 1] = re[i] - r;
      im[i + 1] = im[i] - m;
      re[i] += r;
      im[i] += m;
    }
    size = 2;
  }
  for (; size < n; size <<= 2) {
    const s2 = size * 2;
    const s3 = size * 3;
    const s4 = size * 4;
    const step = n / s4;
    for (let k = 0; k < size; k++) {
      const c1 = cos[k * step];
      const s1 = sin[k * step];
      const c2 = cos[k * step * 2];
      const n2 = sin[k * step * 2];
      const c3 = c1 * c2 - s1 * n2;
      const n3 = s1 * c2 + c1 * n2;
      for (let a = k; a < n; a += s4) {
        const b = a + size;
        const c = a + s2;
        const d = a + s3;
        const br = re[b] * c2 + im[b] * n2;
        const bi = im[b] * c2 - re[b] * n2;
        const cr = re[c] * c1 + im[c] * s1;
        const ci = im[c] * c1 - re[c] * s1;
        const dr = re[d] * c3 + im[d] * n3;
        const di = im[d] * c3 - re[d] * n3;
        const pr = re[a] + br;
        const pi = im[a] + bi;
        const qr = re[a] - br;
        const qi = im[a] - bi;
        const rr = cr + dr;
        const ri = ci + di;
        const tr = cr - dr;
        const ti = ci - di;
        re[a] = pr + rr;
        im[a] = pi + ri;
        re[c] = pr - rr;
        im[c] = pi - ri;
        re[b] = qr + ti;
        im[b] = qi - tr;
        re[d] = qr - ti;
        im[d] = qi + tr;
      }
    }
  }
}
