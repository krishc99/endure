// Cadence and foot landings from the phone's accelerometer.
//
// Why it works this way (learned from real recordings, see tools/replay_run.mjs):
// A phone swinging in your hand or riding in a pocket moves at TWO rhythms: every step (the body bounces once per foot
// landing) and every stride (the arm or thigh swings once per two steps). The old detectors looked for individual
// jolts or for the shortest strong repeat, and on real runs they kept sliding to every other step: a hand-held run at a
// steady 158 steps/min read 158, then 79, then 158 again. Once they had skipped one step they kept skipping (the
// "too soon after the last step" guard grew with the slower reading), so the error held itself in place.
//
// So the two jobs are now separate:
//  1. MotionCadence: HOW OFTEN your feet land. The spectrum of the last 5 s of motion. The step rate is the strongest
//     rhythm; a rhythm at half of it (stride) or twice it (an echo of each landing) is only taken instead when the
//     motion itself says so. Nothing is "folded" by number: 78 steps/min stays 78 when you walk that slowly. The
//     evidence used: (a) how much of the motion repeats every step vs every other step, (b) how hard the landings
//     are (running lands with several times the force of walking, so hard landings at a walking rhythm mean the
//     rhythm is the stride, not the step). A switch to double or half needs 3 s of agreement; a normal change of
//     pace follows in about 3 s.
//  2. StepTracker: WHEN each foot lands. A step clock ticking at that cadence, pulled onto the real landings it
//     sees (the sharp jolt nearest each tick). One event per step, evenly spaced, so the beat lock gets a steady
//     rhythm on your footfalls. A landing too soft to see (the far leg in a pocket) is filled in by the clock.
// Orientation doesn't matter (magnitude of acceleration), so pocket, hand and armband all work.

const RATE = 100;                                  // resample rate (Hz)
function median(a) { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; }

class MotionCadence {
  constructor(o = {}) {
    this.win = o.win || 5000;          // ms of motion in each spectrum
    this.minStd = o.minStd || 0.35;    // m/s²: quieter than this for 1.5 s = standing still
    this.runI = o.runI || 4.0;         // m/s²: motion this strong is running (walking is well below)
    this.lo = 45; this.hi = 235;       // steps/min we look for
    this.n = Math.round(this.win / 1000 * RATE);
    this.buf = new Float64Array(Math.round(8 * RATE)); this.len = 0; this.head = 0;   // ring of |a| at 100 Hz
    this.gt = null; this.prev = null; this.lastCalc = 0;
    this.est = [];                     // recent accepted estimates (steps/min)
    this.cur = null;                   // smoothed cadence; 0 = still; null = not known yet
    this.pend = null;                  // a big change waiting to be confirmed: {c, since, vals}
    this.still = 0;                    // ms the phone has been quiet
    this.std = 0; this.intensity = 0; this.quality = 0; this.raw = null; this.why = '';
    const w = new Float64Array(this.n); for (let i = 0; i < this.n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (this.n - 1));
    this.hann = w;
  }
  push(t, ax, ay, az) {
    const m = Math.sqrt(ax * ax + ay * ay + az * az);
    if (this.prev == null) { this.prev = [t, m]; this.gt = t; }
    const [pt, pm] = this.prev;
    if (t - pt > 500) this.gt = t;                                  // a gap in the data: don't interpolate across it
    while (this.gt <= t) {
      const f = t > pt ? Math.max(0, (this.gt - pt) / (t - pt)) : 1;
      this._put(pm + (m - pm) * f); this.gt += 1000 / RATE;
    }
    this.prev = [t, m];
    if (t - this.lastCalc >= 250 && this.len >= 2.5 * RATE) { this._calc(t, t - this.lastCalc); this.lastCalc = t; }
  }
  _put(v) { this.buf[this.head] = v; this.head = (this.head + 1) % this.buf.length; if (this.len < this.buf.length) this.len++; }
  _last(n) {                                                         // newest n samples, oldest first
    n = Math.min(n, this.len); const out = new Float64Array(n), L = this.buf.length;
    for (let i = 0; i < n; i++) out[i] = this.buf[(this.head - n + i + L) % L];
    return out;
  }
  // power of x at f steps/min (Goertzel)
  _pow(x, w, f) {
    const k = 2 * Math.cos(2 * Math.PI * f / 60 / RATE); let s1 = 0, s2 = 0;
    for (let i = 0; i < x.length; i++) { const s0 = x[i] * w[i] + k * s1 - s2; s2 = s1; s1 = s0; }
    return s1 * s1 + s2 * s2 - k * s1 * s2;
  }
  // How strongly the last 3 s repeat at any step or stride period: about 0.2 or less for noise, 0.4+ while moving
  _rhythm() {
    const x = this._last(3 * RATE), n = x.length; let mean = 0; for (const v of x) mean += v; mean /= n;
    for (let i = 0; i < n; i++) x[i] -= mean;
    let best = 0;
    for (let L = Math.round(60 / this.hi * RATE); L <= Math.round(60 / this.lo * RATE) && L < n / 2; L += 2) {
      let a = 0, b = 0, c = 0; for (let i = 0; i + L < n; i++) { a += x[i] * x[i + L]; b += x[i] * x[i]; c += x[i + L] * x[i + L]; }
      best = Math.max(best, a / Math.sqrt(b * c + 1e-12));
    }
    return best;
  }
  _calc(t, dt) {
    // standing still? (last 1.5 s quiet)
    const sh = this._last(1.5 * RATE); let sm = 0; for (const v of sh) sm += v; sm /= sh.length;
    let se = 0; for (const v of sh) se += (v - sm) ** 2; this.std = Math.sqrt(se / sh.length);
    // Quiet = the phone barely moves, or it moves a little but with no step rhythm left in the last 3 s
    // (shifting your weight, putting the phone away). Cadence goes to 0 after 1.5 s of quiet.
    this.rhythm = this.std < this.minStd ? 0 : this._rhythm();
    if (this.std < this.minStd || (this.std < 1.5 && this.rhythm < 0.35)) {
      this.still += dt;
      if (this.still >= 1500) { this.cur = 0; this.est = []; this.pend = null; }
      return;
    }
    this.still = 0;
    const x = this._last(this.n), n = x.length;
    let mean = 0; for (const v of x) mean += v; mean /= n;
    let e = 0; for (let i = 0; i < n; i++) { x[i] -= mean; e += x[i] * x[i]; }
    this.intensity = Math.sqrt(e / n);
    const w = n === this.n ? this.hann : Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
    // spectrum on a 1 step/min grid from 20 to 480 (so half and double of every candidate are on it)
    const F0 = 20, F1 = 480, P = new Float64Array(F1 + 2);
    for (let f = F0; f <= F1 + 1; f++) P[f] = this._pow(x, w, f);
    const band = c => { let b = 0; const a = Math.max(F0, Math.round(c * 0.97)), z = Math.min(F1, Math.round(c * 1.03)); for (let f = a; f <= z; f++) b = Math.max(b, P[f]); return b; };
    const near = c0 => {                                             // strongest rhythm within ±10 % of c0, refined
      let k = Math.max(F0 + 1, Math.round(c0 * 0.9)); const z = Math.min(F1, Math.round(c0 * 1.1));
      for (let f = k; f <= z; f++) if (P[f] > P[k]) k = f;
      const d = P[k - 1] - 2 * P[k] + P[k + 1]; return k + (d < 0 ? 0.5 * (P[k - 1] - P[k + 1]) / d : 0);
    };
    let fk = this.lo, tot = 0, cnt = 0;
    for (let f = this.lo; f <= this.hi; f++) { if (P[f] > P[fk]) fk = f; tot += P[f]; cnt++; }
    const peak = P[fk];
    this.quality = peak / (tot / cnt);                               // how clear the rhythm is (≥ 3: clear)
    if (this.quality < 3 || this.rhythm < 0.35) { this.why = 'unclear'; return; }          // fumbling with the phone etc.: keep the last value
    const d = P[fk - 1] - 2 * P[fk] + P[fk + 1];
    const fs = fk + (d < 0 ? 0.5 * (P[fk - 1] - P[fk + 1]) / d : 0); // sub-grid peak
    // Which rhythm is the step? fs, half of it, or double it.
    // Running lands hard (here ≥ runI); walking, even fast, much more softly.
    const run = this.intensity >= this.runI, half = fs / 2, dbl = fs * 2;
    let c = fs; this.why = 'strongest rhythm';
    if (fs >= 125) {
      // A walk's landings echo at twice its rate. Soft motion with a real rhythm at half: that half is the step.
      if (!run && half >= this.lo && band(half) >= 0.45 * peak) { c = half; this.why = 'soft landings, strong rhythm at half: walking'; }
    } else if (dbl <= this.hi && band(dbl) >= 0.1 * peak) {
      // The strongest rhythm is slow. It's the stride (arm or thigh swing, one per two steps) if the landings are
      // running-hard, or if it's slower than anyone walks step by step (< 65/min) and steps show at twice it.
      if (run && band(dbl) >= 0.12 * peak) { c = dbl; this.why = 'hard landings at a walking rhythm: that rhythm is the stride'; }
      else if (fs < 65) { c = dbl; this.why = 'too slow for steps: that rhythm is the arm/leg swing'; }
    }
    // Stay with the current reading while it still has real support. Halving needs soft (walking) landings;
    // doubling needs hard (running) landings or a clear win.
    const cur = this.cur, r = cur ? c / cur : 1;
    if (cur && r > 0.43 && r < 0.59 && run && band(cur) >= 0.2 * band(c)) { c = near(cur); this.why += ' (held: still running-hard)'; }
    if (cur && cur >= 65 && r > 1.7 && r < 2.3 && !run && band(cur) >= 0.35 * band(c)) { c = near(cur); this.why += ' (held: landings still soft)'; }
    this.raw = c; this._accept(c, t);
  }
  _accept(c, t) {
    const cur = this.cur;
    if (!cur) { this.est.push(c); if (this.est.length >= 2) this.cur = median(this.est); return; }
    const r = c / cur;
    if (r > 0.8 && r < 1.25) {                                       // normal pace change: follow, smoothed
      this.pend = null; this.est.push(c); if (this.est.length > 5) this.est.shift();
      this.cur = median(this.est); return;
    }
    // A big jump. Twice or half the current pace is almost always the rhythm being misread, not you, so it needs
    // 3 s of steady agreement; any other big jump (run to walk) needs 1.5 s.
    const oct = (r > 1.7 && r < 2.3) || (r > 0.43 && r < 0.59);
    if (!this.pend || Math.abs(c / this.pend.c - 1) > 0.15) this.pend = { c, since: t, vals: [] };
    this.pend.vals.push(c);
    if (t - this.pend.since >= (oct ? 3000 : 1500)) { this.est = this.pend.vals.slice(-4); this.cur = median(this.est); this.pend = null; }
  }
  // Steps/min. 0 = still, null = not enough data yet.
  cadence() { return this.cur; }
}

class StepTracker {
  constructor(o = {}) {
    this.minAmp = o.minAmp != null ? o.minAmp : 0.5;   // m/s²: smallest jolt that can count as a landing
    this.ac = new MotionCadence({ minStd: o.minStd || 0.35, runI: o.runI });
    this.raw = []; this.sm = []; this.base = null; this.lastT = 0;
    this.minSince = Infinity; this.cand = null;
    this.hits = [];              // recent landings seen: [t, height]
    this.heights = [];           // heights of landings the clock locked onto
    this.next = null;            // the step clock: time the next foot is expected to land
    this.adj = 0;                // the clock's small learned correction to the period (fraction)
    this.miss = 0;               // ticks in a row with no landing seen
    this.steps = []; this.count = 0;
    this.onStep = null;          // callback(t, virtual): t = time the foot landed. Comes ~0.5 s after the landing,
                                 // once it is confirmed; use t, not the time of the call
    this.onTick = null;          // callback(t): the clock's expected landing, called right when it is due (for display)
    this._ticked = null;
  }
  push(t, ax, ay, az) {
    this.ac.push(t, ax, ay, az);
    const m = Math.sqrt(ax * ax + ay * ay + az * az);
    const dt = this.lastT ? Math.min(0.1, Math.max(0.001, (t - this.lastT) / 1000)) : 0.016; this.lastT = t;
    this.base = this.base == null ? m : this.base + (m - this.base) * (1 - Math.exp(-dt / 0.5));
    this.raw.push([t, m - this.base]);
    while (this.raw.length && this.raw[0][0] < t - 200) this.raw.shift();
    const H = 35;                                                    // centred ±35 ms average
    for (let k = this.raw.length - 1; k >= 0; k--) {
      const tk = this.raw[k][0];
      if (tk > t - H) continue;
      if (this.sm.length && tk <= this.sm[this.sm.length - 1][0]) break;
      let s = 0, n = 0; for (const [ti, v] of this.raw) if (Math.abs(ti - tk) <= H) { s += v; n++; }
      this._sample(tk, s / n);
      break;
    }
    this._clock(t);
  }
  // Landings: peaks of the smoothed jolt, confirmed by 80 ms of signal after them. Every reasonable peak is kept;
  // the clock decides which one is the foot.
  _sample(t, v) {
    this.sm.push([t, v]); while (this.sm.length && this.sm[0][0] < t - 500) this.sm.shift();
    this.minSince = Math.min(this.minSince, v);
    if (this.cand && v > this.cand[1]) this.cand = [t, v];
    else if (!this.cand && v >= this.minAmp) this.cand = [t, v];
    if (this.cand && t - this.cand[0] >= 80) {
      const [pt, ph] = this.cand; this.cand = null;
      if (this.minSince < ph - 0.5 * this.minAmp) {
        this.hits.push([this._landing(pt, ph), ph]); while (this.hits.length > 30) this.hits.shift();
        this.minSince = Infinity;
      }
    }
  }
  // The peak is the hardest push, mid-stance; the foot landed earlier, where the jolt was rising through the middle
  // of its range. That's the time reported.
  _landing(pt, ph) {
    const lo = Math.min(this.minSince, 0), level = lo + 0.45 * (ph - lo), sm = this.sm;
    let i = sm.length - 1; while (i > 0 && sm[i][0] > pt) i--;
    for (; i > 0 && pt - sm[i][0] < 300; i--) {
      const [t1, v1] = sm[i - 1], [t2, v2] = sm[i];
      if (v1 < level && v2 >= level) return t1 + (t2 - t1) * (level - v1) / (v2 - v1 || 1);
    }
    return pt - 40;
  }
  _clock(now) {
    const c = this.ac.cadence();
    if (!c) { this.next = null; this.adj = 0; this.miss = 0; return; }
    const T0 = 60000 / c, T = T0 * (1 + this.adj), W = 0.4 * T;   // each landing is searched for within ±40 % of a step
    const typ = this.heights.length >= 3 ? median(this.heights) : 0, floor = Math.max(this.minAmp, 0.3 * typ);
    if (this.next == null) {                                         // start: lock onto the strongest recent landing
      const recent = this.hits.filter(h => h[0] > now - 400 - 1.2 * T && h[0] < now - 400 && h[1] >= floor);
      if (!recent.length) return;
      const b = recent.reduce((p, q) => q[1] > p[1] ? q : p);
      this.next = b[0] + T; this.heights.push(b[1]); return;
    }
    if (this.next < now - 3 * T) { this.next = null; return; }       // data gap: re-lock
    if (now >= this.next && this._ticked !== this.next) { this._ticked = this.next; if (this.onTick) this.onTick(this.next); }
    // wait until this landing's window has passed and any landing in it has been confirmed (a landing is timed up
    // to 0.3 s before its peak, and the peak is confirmed 0.08 s after it)
    if (now < this.next + W + 400) return;
    const tp = this.next, cand = this.hits.filter(h => h[0] >= tp - W && h[0] <= tp + W && h[1] >= floor);
    if (cand.length) {
      const b = cand.reduce((p, q) => q[1] > p[1] ? q : p), err = b[0] - tp;
      const at = tp + 0.5 * err;                                     // half-way: steadies left/right differences
      this.adj = Math.max(-0.08, Math.min(0.08, this.adj + 0.1 * err / T0));
      this.heights.push(b[1]); if (this.heights.length > 8) this.heights.shift();
      this.miss = 0; this._emit(at, false); this.next = at + T;
    } else {
      this.miss++;
      if (this.miss === 1) this._emit(tp, true);                     // one soft landing (far leg): fill it in
      if (this.miss >= 3) { this.heights = this.heights.map(h => h * 0.7); this.next = null; this.adj = 0; return; }   // lost: re-lock
      this.next = tp + T;
    }
  }
  _emit(t, virt) {
    this.steps.push([t, virt]); if (this.steps.length > 40) this.steps.shift();
    this.count++;
    if (this.onStep) this.onStep(t, virt);
  }
  // Steps/min. 0 = stopped, null = not enough data yet.
  cadence() { return this.ac.cadence(); }
  lastStep() { return this.steps.length ? this.steps[this.steps.length - 1][0] : null; }
}
if (typeof module !== 'undefined') module.exports = { MotionCadence, StepTracker, median };
