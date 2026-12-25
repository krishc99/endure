// The Mac analyser (tools/dj_live.py analyse()) on the phone, step for step: librosa's onset envelope, tempo, beat
// tracker, features and bar structure are ported here; Essentia is essentia.js. Keep in step with dj_live.py.
// y22 = mono 22050 Hz, y44 = mono 44100 Hz (both at most 600 s). e = an Essentia instance.
const SR = 22050, HOP = 512, NFFT = 2048, BINS = NFFT / 2 + 1;

function fft(re, im) {                                    // in-place radix-2
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j |= b; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, half = len >> 1;
    for (let k = 0; k < half; k++) { const wr = Math.cos(a * k), wi = Math.sin(a * k);
      for (let i = k; i < n; i += len) { const j = i + half, tr = re[j] * wr - im[j] * wi, ti = re[j] * wi + im[j] * wr; re[j] = re[i] - tr; im[j] = im[i] - ti; re[i] += tr; im[i] += ti; } }
  }
}
const hann = n => Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));
const mean = a => { let s = 0; for (const v of a) s += v; return a.length ? s / a.length : 0; };
const std = (a, ddof = 0) => { const m = mean(a); let s = 0; for (const v of a) s += (v - m) ** 2; return Math.sqrt(s / Math.max(1, a.length - ddof)); };
const median = a => { const s = Array.from(a).sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const percentile = (a, p) => { const s = Array.from(a).sort((x, y) => x - y), i = (s.length - 1) * p / 100, l = Math.floor(i); return s[l] + (s[Math.min(l + 1, s.length - 1)] - s[l]) * (i - l); };
const clip = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, d = 0) => Math.round(v * 10 ** d) / 10 ** d;

// Slaney mel filter bank (librosa default)
const hz2mel = f => f < 1000 ? f / (200 / 3) : 15 + Math.log(f / 1000) / (Math.log(6.4) / 27);
const mel2hz = m => m < 15 ? m * 200 / 3 : 1000 * Math.exp((m - 15) * Math.log(6.4) / 27);
function melBank(fmax, nMels = 128) {
  const top = hz2mel(fmax), pts = Array.from({ length: nMels + 2 }, (_, i) => mel2hz(top * i / (nMels + 1))), out = [];
  for (let m = 0; m < nMels; m++) {
    const [a, b, c] = [pts[m], pts[m + 1], pts[m + 2]], w = []; let start = -1;
    for (let k = 0; k < BINS; k++) { const f = k * SR / NFFT, v = Math.max(0, Math.min((f - a) / (b - a), (c - f) / (c - b))); if (v > 0) { if (start < 0) start = k; w[k - start] = v * 2 / (c - a); } else if (start >= 0) break; }
    out.push({ start: Math.max(0, start), w });
  }
  return out;
}

// One pass over the STFT (centred, zero padded): both mel spectrograms, spectral centroid and frame RMS
function frames(y) {
  const n = 1 + Math.floor(y.length / HOP), win = hann(NFFT), full = melBank(SR / 2), low = melBank(200);
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT), pw = new Float64Array(BINS);
  const M = [], L = [], rms = new Float64Array(n); let cen = 0;
  for (let t = 0; t < n; t++) {
    const off = t * HOP - NFFT / 2; let sq = 0;
    for (let i = 0; i < NFFT; i++) { const j = off + i, v = j >= 0 && j < y.length ? y[j] : 0; sq += v * v; re[i] = v * win[i]; im[i] = 0; }
    rms[t] = Math.sqrt(sq / NFFT); fft(re, im);
    let num = 0, den = 0;
    for (let k = 0; k < BINS; k++) { pw[k] = re[k] * re[k] + im[k] * im[k]; const a = Math.sqrt(pw[k]); num += a * k * SR / NFFT; den += a; }
    if (den > 0) cen += num / den;
    for (const [bank, dst] of [[full, M], [low, L]]) { const row = new Float32Array(bank.length); bank.forEach((f, m) => { let s = 0; for (let i = 0; i < f.w.length; i++) s += f.w[i] * pw[f.start + i]; row[m] = s; }); dst.push(row); }
  }
  return { n, M, L, rms, centroid: cen / n };
}
function toDb(S) {                                        // power_to_db(ref=1, amin=1e-10, top_db=80), in place
  let max = -Infinity;
  for (const r of S) for (let m = 0; m < r.length; m++) { r[m] = 10 * Math.log10(Math.max(1e-10, r[m])); if (r[m] > max) max = r[m]; }
  for (const r of S) for (let m = 0; m < r.length; m++) r[m] = Math.max(r[m], max - 80);
  return S;
}
function onsetStrength(db) {
  const n = db.length, out = new Float64Array(n), pad = 1 + Math.floor(NFFT / (2 * HOP));
  for (let t = 1; t < n && t - 1 + pad < n; t++) { let s = 0; for (let m = 0; m < db[t].length; m++) s += Math.max(0, db[t][m] - db[t - 1][m]); out[t - 1 + pad] = s / db[t].length; }
  return out;
}
// mean autocorrelation tempogram (librosa.feature.tempogram(...).mean(axis=1))
function tempogram(oe, win) {
  const n = oe.length, h = hann(win), pad = win >> 1, x = new Float64Array(n + 2 * pad), acc = new Float64Array(win);
  for (let i = 0; i < pad; i++) { x[i] = oe[0] * i / pad; x[pad + n + i] = oe[n - 1] * (pad - 1 - i) / pad; }
  x.set(oe, pad);
  let size = 1; while (size < 2 * win) size <<= 1;
  const re = new Float64Array(size), im = new Float64Array(size);
  for (let t = 0; t < n; t++) {
    re.fill(0); im.fill(0);
    for (let i = 0; i < win; i++) re[i] = x[t + i] * h[i];
    fft(re, im);
    for (let k = 0; k < size; k++) { re[k] = re[k] * re[k] + im[k] * im[k]; im[k] = 0; }
    fft(re, im);                                          // real, even input: forward FFT = size * inverse
    let max = 0; for (let l = 0; l < win; l++) max = Math.max(max, Math.abs(re[l]));
    if (max > 1e-30) for (let l = 0; l < win; l++) acc[l] += re[l] / max;
  }
  for (let l = 0; l < win; l++) acc[l] /= n;
  return acc;
}
const lagBpm = l => 60 * SR / (HOP * l);
function tempo(oe) {
  const win = Math.floor(8 * SR / HOP), tg = tempogram(oe, win); let best = -Infinity, bl = 0, started = false;
  for (let l = 1; l < win; l++) {
    const b = lagBpm(l); if (!started && b < 320) started = true; if (!started) continue;
    const v = Math.log1p(1e6 * Math.max(0, tg[l])) - 0.5 * (Math.log2(b) - Math.log2(120)) ** 2;
    if (v > best) { best = v; bl = l; }
  }
  return bl ? lagBpm(bl) : 0;
}
function beatTrack(oe, bpm, tightness = 100) {
  const n = oe.length; if (!bpm || !oe.some(v => v)) return [];
  const fpb = Math.round(SR / HOP * 60 / bpm), sd = std(oe, 1) + 1e-30, x = Float64Array.from(oe, v => v / sd);
  const w = Array.from({ length: 2 * fpb + 1 }, (_, i) => Math.exp(-0.5 * ((i - fpb) * 32 / fpb) ** 2)), K = w.length, half = K >> 1;
  const ls = new Float64Array(n);
  for (let i = 0; i < n; i++) for (let k = Math.max(0, i + half - n + 1); k < Math.min(i + half, K); k++) ls[i] += w[k] * x[i + half - k];
  let mx = -Infinity; for (const v of ls) mx = Math.max(mx, v);
  const back = new Int32Array(n), cum = new Float64Array(n); let first = true; back[0] = -1; cum[0] = ls[0];
  const h2 = fpb % 4 === 1 ? (fpb - 1) / 2 : Math.round(fpb / 2);        // Python rounds .5 to even
  for (let i = 0; i < n; i++) {
    let best = -Infinity, loc = -1, p = i - h2;
    for (; p >= i - 2 * fpb; p--) { if (p < 0) break; const s = cum[p] - tightness * (Math.log(i - p) - Math.log(fpb)) ** 2; if (s > best) { best = s; loc = p; } }
    cum[i] = loc >= 0 ? ls[i] + best : ls[i];
    if (first && ls[i] < 0.01 * mx) back[i] = -1; else { back[i] = loc; first = false; }
  }
  const peaks = []; for (let i = 1; i < n; i++) if (cum[i] > cum[i - 1] && (i === n - 1 || cum[i] >= cum[i + 1])) peaks.push(i);
  if (!peaks.length) return [];
  const thr = 0.5 * median(peaks.map(i => cum[i])); let tail = n - 1;
  for (let j = peaks.length - 1; j >= 0; j--) if (cum[peaks[j]] >= thr) { tail = peaks[j]; break; }
  const beats = []; for (let i = tail; i >= 0; i = back[i]) beats.push(i); beats.reverse();
  // trim weak leading / trailing beats
  const han = [0, 0.5, 1, 0.5, 0], v = beats.map(i => ls[i]), conv = new Float64Array(v.length + 4);
  v.forEach((a, i) => han.forEach((b, j) => { conv[i + j] += a * b; }));
  const sm = conv.subarray(2, n + 2), t = 0.5 * Math.sqrt(mean(sm.map(a => a * a)));
  let lo = 0; while (lo < n && ls[lo] <= t) lo++; let hi = n - 1; while (hi >= 0 && ls[hi] <= t) hi--;
  return beats.filter(i => i >= lo && i <= hi);
}
function onsetCount(oe) {                                 // librosa.onset.onset_detect defaults
  let lo = Infinity, hi = -Infinity; for (const v of oe) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  if (!(hi > lo)) return 0;
  const x = Float64Array.from(oe, v => (v - lo) / (hi - lo)), n = x.length, fr = SR / HOP;
  const preMax = Math.ceil(0.03 * fr), postMax = 1, preAvg = Math.ceil(0.10 * fr), postAvg = Math.ceil(0.10 * fr + 1), wait = Math.ceil(0.03 * fr);
  let count = 0, last = -Infinity;
  for (let i = 0; i < n; i++) {
    let m = -Infinity; for (let k = Math.max(0, i - preMax); k < Math.min(n, i + postMax); k++) m = Math.max(m, x[k]);
    if (x[i] !== m) continue;
    let s = 0, c = 0; for (let k = Math.max(0, i - preAvg); k < Math.min(n, i + postAvg); k++) { s += x[k]; c++; }
    if (x[i] >= s / c + 0.07 && i > last + wait) { count++; last = i; }
  }
  return count;
}
function structure(f, db, oe, beats, len) {
  if (beats.length < 24) return null;
  const per = median(beats.slice(1).map((b, i) => b - beats[i])), total = len / HOP, head = [], tail = [];
  for (let v = beats[0] - per; v > -1; v -= per) head.unshift(v);
  for (let v = beats[beats.length - 1] + per; v < total - per; v += per) tail.push(v);
  const grid = [...head, ...beats, ...tail].map(Math.round).filter(b => b >= 0 && b < Math.floor(len / HOP) - 2);
  const low = onsetStrength(toDb(f.L));
  const st = grid.map(b => low[clip(b, 0, low.length - 1)]), sums = [0, 1, 2, 3].map(p => st.reduce((s, v, i) => i % 4 === p ? s + v : s, 0));
  const bf = grid.filter((_, i) => i >= sums.indexOf(Math.max(...sums)) && (i - sums.indexOf(Math.max(...sums))) % 4 === 0), n = bf.length;
  if (n < 8) return null;
  // 13 MFCCs (orthonormal DCT-II of the dB mel spectrum), each standardised over the song
  const NM = 128, basis = Array.from({ length: 13 }, (_, k) => Float64Array.from({ length: NM }, (_, m) => Math.cos(Math.PI * k * (2 * m + 1) / (2 * NM)) * Math.sqrt((k ? 2 : 1) / NM)));
  const mf = basis.map(b => { const row = Float64Array.from(db, r => { let s = 0; for (let m = 0; m < NM; m++) s += b[m] * r[m]; return s; }); const mu = mean(row), sd = std(row) + 1e-9; return row.map(v => (v - mu) / sd); });
  const ends = [...bf.slice(1), bf[n - 1] + Math.floor(median(bf.slice(1).map((b, i) => b - bf[i])))];
  const per_bar = arr => bf.map((a, i) => mean(arr.slice(a, Math.max(ends[i], a + 1))));
  const loud = per_bar(f.rms), timb = bf.map((a, i) => mf.map(r => mean(r.slice(a, Math.max(ends[i], a + 1))))), W = 4;
  const nov = new Array(n).fill(0), drop = new Array(n).fill(0), maxLoud = Math.max(...loud);
  for (let k = W; k <= n - W; k++) {
    let d = 0; for (let c = 0; c < 13; c++) d += (mean(timb.slice(k - W, k).map(r => r[c])) - mean(timb.slice(k, k + W).map(r => r[c]))) ** 2;
    nov[k] = Math.sqrt(d); drop[k] = (mean(loud.slice(k - 2, k)) - mean(loud.slice(k, k + 2))) / (maxLoud + 1e-9);
  }
  const norm = (a, p) => { const pos = a.filter(v => v > 0); if (!pos.length) return a; const q = percentile(pos, p) + 1e-9; return a.map(v => v / q); };
  const nn = norm(nov, 95), dd = norm(drop.map(v => Math.max(0, v)), 90);
  const score = nn.map((v, i) => clip(0.5 * clip(v, 0, 1) + 0.25 * clip(dd[i], 0, 1) + 0.25 * (i % 8 === 0), 0, 1));
  const p95 = a => percentile(a, 95) + 1e-9, ons = per_bar(oe), kick = per_bar(low), pl = p95(loud), po = p95(ons), pk = p95(kick);
  let lvl = loud.map((v, i) => Math.max(0, 0.6 * v / pl + 0.4 * ons[i] / po));
  lvl = lvl.map((v, i) => 0.25 * lvl[Math.max(0, i - 1)] + 0.5 * v + 0.25 * lvl[Math.min(n - 1, i + 1)]);
  const plv = p95(lvl);
  const bars = bf.map((b, i) => [round(b * HOP / SR, 2), round(score[i], 2), i % 8 === 0 ? 1 : 0, round(clip(lvl[i] / plv, 0, 1), 2), round(clip(0.6 * kick[i] / pk + 0.4 * ons[i] / po, 0, 1), 2)]);
  const idx = Array.from({ length: 241 }, (_, i) => Math.floor(f.rms.length * i / 240));
  const wv = idx.slice(0, -1).map((a, i) => mean(f.rms.slice(a, Math.max(idx[i + 1], a + 1)))), q = percentile(wv, 98) + 1e-9;
  return { bars, wave: wv.map(v => Math.round(clip(v / q, 0, 1) * 100)) };
}

function essentiaTempo(e, y44) {
  const v = e.arrayToVector(y44);
  try {
    const r = e.RhythmExtractor2013(v, 208, 'multifeature', 40), pc = e.PercivalBpmEstimator(v, 1024, 2048, 128, 128, 210, 50, 44100);
    let lufs = null;
    try { const l = e.LoudnessEBUR128(v, v, 0.1, 44100, false).integratedLoudness; lufs = l > -70 ? l + 6.0 : -70; } catch (x) { }            // the Mac's EasyLoader(replayGain=0) adds 6 dB
    return { bpm: r.bpm, conf: r.confidence, pc: pc.bpm, lufs };
  } catch (x) { return null; } finally { try { v.delete && v.delete(); } catch (x) { } }
}

// 44.1 → 22.05 kHz with a sharp low-pass (flat to about 10 kHz), close to librosa's resampler; the browser's is duller
export function halve(x) {
  const T = 127, i0 = v => { let s = 1, t = 1; for (let k = 1; k < 30; k++) { t *= (v / (2 * k)) ** 2; s += t; } return s; };
  const h = Float64Array.from({ length: 2 * T + 1 }, (_, i) => { const n = i - T, fc = 0.239, a = 9;
    return (n ? Math.sin(2 * Math.PI * fc * n) / (Math.PI * n) : 2 * fc) * i0(a * Math.sqrt(1 - (n / T) ** 2)) / i0(a); });
  const out = new Float32Array(Math.ceil(x.length / 2));
  for (let m = 0; m < out.length; m++) { const c = 2 * m; let s = 0; for (let i = Math.max(0, T - c); i <= Math.min(2 * T, x.length - 1 - c + T); i++) s += h[i] * x[c + i - T]; out[m] = s; }
  return out;
}

export function analyseMac(y44, e) {
  const y22 = halve(y44);
  const f = frames(y22), db = toDb(f.M), oe = onsetStrength(db);
  let bpm = tempo(oe); const beats = beatTrack(oe, bpm);
  if (beats.length > 8) { const ref = 60 / median(beats.slice(1).map((b, i) => (b - beats[i]) * HOP / SR)); if (Math.abs(ref - bpm) / bpm < 0.05) bpm = ref; }
  const et = e ? essentiaTempo(e, y44) : null;
  let src = 'librosa', conf = null, agree = null, dbl = false;
  if (et) {
    conf = round(Math.min(1, et.conf / 5.32), 2);
    const lb = bpm;
    if (et.conf >= 3.0) { bpm = et.bpm; src = 'essentia'; }
    agree = [lb, et.bpm, et.pc].filter(v => Math.abs(v - bpm) / bpm < 0.03).length;
    dbl = [lb, et.bpm, et.pc].some(v => Math.abs(v - 2 * bpm) / (2 * bpm) < 0.03);
  }
  if (!(bpm > 0)) return null;
  const tg = tempogram(oe, 384);
  const strength = b => {                                  // linear interpolation on the lag-bpm axis
    for (let l = 1; l < 383; l++) { const hi = lagBpm(l), lo = lagBpm(l + 1); if (b <= hi && b >= lo) return tg[l + 1] + (tg[l] - tg[l + 1]) * (b - lo) / (hi - lo); }
    return b > lagBpm(1) ? tg[1] : tg[383];
  };
  const base = Math.max(strength(bpm), 1e-9);
  const alts = [bpm * 2].filter(b => b >= 55 && b <= 220).map(b => ({ bpm: round(b, 1), conf: round(Math.min(1, strength(b) / base), 2) }));
  if (dbl) alts.forEach(a => { a.conf = Math.max(a.conf, 0.8); });
  const feats = { loud: et && et.lufs != null ? et.lufs : 20 * Math.log10(mean(f.rms) + 1e-9), rate: onsetCount(oe) / (y22.length / SR), bright: f.centroid };
  let s = null; try { s = structure(f, db, oe, beats, y22.length); } catch (x) { }
  return { bpm: round(bpm, 1), alts, feats, bars: s ? s.bars : null, wave: s ? s.wave : null, tempo_src: src, tempo_conf: conf, tempo_agree: agree };
}
