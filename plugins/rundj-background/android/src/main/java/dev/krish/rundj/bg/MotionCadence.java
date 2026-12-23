package dev.krish.rundj.bg;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Cadence (steps/min) from the accelerometer: a line-for-line port of MotionCadence in tools/motion.js, so the
 * background mode reads your pace exactly like the in-app "Phone motion" source.
 *
 * The step rate is the strongest rhythm in the spectrum of the last 5 s of motion (magnitude of acceleration, so
 * orientation doesn't matter). A rhythm at half or double is taken instead only when the motion says so: hard,
 * running-strength landings at a walking rhythm mean that rhythm is the arm/thigh swing (stride); soft landings with a
 * strong rhythm at half mean walking. Nothing is folded by number, so a slow walk at 70-80 reads 70-80. A jump to
 * double or half must hold for 3 s, which stops the reading flipping between your step and stride rate.
 */
public class MotionCadence {
    static final double RATE = 100;            // resample rate (Hz)
    final double win = 5000;                   // ms of motion in each spectrum
    public double minStd = 0.35;               // m/s²: quieter than this for 1.5 s = standing still
    public double runI = 4.0;                  // m/s²: motion this strong is running (walking is well below)
    final double lo = 45, hi = 235;            // steps/min we look for
    final int n = (int) Math.round(win / 1000 * RATE);
    private final double[] buf = new double[(int) Math.round(8 * RATE)];
    private int len = 0, head = 0;
    private double gt = Double.NaN, prevT = Double.NaN, prevM = 0, lastCalc = 0;
    private final List<Double> est = new ArrayList<>();
    private double cur = -1;                   // smoothed cadence; 0 = still; -1 = not known yet
    private double pendC = -1, pendSince = 0;  // a big change waiting to be confirmed
    private final List<Double> pendVals = new ArrayList<>();
    private double still = 0;                  // ms the phone has been quiet
    public double std = 0, intensity = 0, quality = 0, rhythm = 0, raw = -1;
    public String why = "";
    private final double[] hann = new double[n];

    public MotionCadence() {
        for (int i = 0; i < n; i++) hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1));
    }

    /** t: ms, monotonic; a*: m/s², gravity included */
    public synchronized void push(double t, double ax, double ay, double az) {
        double m = Math.sqrt(ax * ax + ay * ay + az * az);
        if (Double.isNaN(prevT)) { prevT = t; prevM = m; gt = t; }
        double pt = prevT, pm = prevM;
        if (t - pt > 500) gt = t;                                       // a gap in the data: don't interpolate across it
        while (gt <= t) {
            double f = t > pt ? Math.max(0, (gt - pt) / (t - pt)) : 1;
            put(pm + (m - pm) * f); gt += 1000 / RATE;
        }
        prevT = t; prevM = m;
        if (t - lastCalc >= 250 && len >= 2.5 * RATE) { calc(t, t - lastCalc); lastCalc = t; }
    }

    private void put(double v) { buf[head] = v; head = (head + 1) % buf.length; if (len < buf.length) len++; }

    private double[] last(int k) {                                       // newest k samples, oldest first
        k = Math.min(k, len); double[] out = new double[k]; int L = buf.length;
        for (int i = 0; i < k; i++) out[i] = buf[(head - k + i + L) % L];
        return out;
    }

    /** power of x at f steps/min (Goertzel) */
    private static double pow(double[] x, double[] w, double f) {
        double k = 2 * Math.cos(2 * Math.PI * f / 60 / RATE), s1 = 0, s2 = 0;
        for (int i = 0; i < x.length; i++) { double s0 = x[i] * w[i] + k * s1 - s2; s2 = s1; s1 = s0; }
        return s1 * s1 + s2 * s2 - k * s1 * s2;
    }

    /** How strongly the last 3 s repeat at any step or stride period: about 0.2 or less for noise, 0.4+ while moving */
    private double rhythm() {
        double[] x = last((int) (3 * RATE)); int m = x.length; double mean = 0;
        for (double v : x) mean += v; mean /= m;
        for (int i = 0; i < m; i++) x[i] -= mean;
        double best = 0;
        for (int L = (int) Math.round(60 / hi * RATE); L <= Math.round(60 / lo * RATE) && L < m / 2.0; L += 2) {
            double a = 0, b = 0, c = 0;
            for (int i = 0; i + L < m; i++) { a += x[i] * x[i + L]; b += x[i] * x[i]; c += x[i + L] * x[i + L]; }
            best = Math.max(best, a / Math.sqrt(b * c + 1e-12));
        }
        return best;
    }

    private static final int F0 = 20, F1 = 480;
    private double[] P;
    private double band(double c) {
        double b = 0; int a = Math.max(F0, (int) Math.round(c * 0.97)), z = Math.min(F1, (int) Math.round(c * 1.03));
        for (int f = a; f <= z; f++) b = Math.max(b, P[f]);
        return b;
    }
    private double refine(int k) { double d = P[k - 1] - 2 * P[k] + P[k + 1]; return k + (d < 0 ? 0.5 * (P[k - 1] - P[k + 1]) / d : 0); }
    private double near(double c0) {                                     // strongest rhythm within ±10 % of c0, refined
        int k = Math.max(F0 + 1, (int) Math.round(c0 * 0.9)), z = Math.min(F1, (int) Math.round(c0 * 1.1));
        for (int f = k; f <= z; f++) if (P[f] > P[k]) k = f;
        return refine(k);
    }

    private void calc(double t, double dt) {
        double[] sh = last((int) (1.5 * RATE)); double sm = 0;
        for (double v : sh) sm += v; sm /= sh.length;
        double se = 0; for (double v : sh) se += (v - sm) * (v - sm); std = Math.sqrt(se / sh.length);
        // Quiet = the phone barely moves, or moves a little with no step rhythm left in the last 3 s. 0 after 1.5 s.
        rhythm = std < minStd ? 0 : rhythm();
        if (std < minStd || (std < 1.5 && rhythm < 0.35)) {
            still += dt;
            if (still >= 1500) { cur = 0; est.clear(); pendC = -1; }
            return;
        }
        still = 0;
        double[] x = last(n); int m = x.length; double mean = 0;
        for (double v : x) mean += v; mean /= m;
        double e = 0; for (int i = 0; i < m; i++) { x[i] -= mean; e += x[i] * x[i]; }
        intensity = Math.sqrt(e / m);
        double[] w = hann;
        if (m != n) { w = new double[m]; for (int i = 0; i < m; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (m - 1)); }
        P = new double[F1 + 2];
        for (int f = F0; f <= F1 + 1; f++) P[f] = pow(x, w, f);
        int fk = (int) lo; double tot = 0; int cnt = 0;
        for (int f = (int) lo; f <= hi; f++) { if (P[f] > P[fk]) fk = f; tot += P[f]; cnt++; }
        double peak = P[fk];
        quality = peak / (tot / cnt);                                    // how clear the rhythm is (≥ 3: clear)
        if (quality < 3 || rhythm < 0.35) { why = "unclear"; return; }   // fumbling with the phone etc.: keep the last value
        double fs = refine(fk);
        boolean run = intensity >= runI;
        double half = fs / 2, dbl = fs * 2, c = fs;
        why = "strongest rhythm";
        if (fs >= 125) {
            if (!run && half >= lo && band(half) >= 0.45 * peak) { c = half; why = "soft landings, strong rhythm at half: walking"; }
        } else if (dbl <= hi && band(dbl) >= 0.1 * peak) {
            if (run && band(dbl) >= 0.12 * peak) { c = dbl; why = "hard landings at a walking rhythm: that rhythm is the stride"; }
            else if (fs < 65) { c = dbl; why = "too slow for steps: that rhythm is the arm/leg swing"; }
        }
        // Stay with the current reading while it still has real support
        double r = cur > 0 ? c / cur : 1;
        if (cur > 0 && r > 0.43 && r < 0.59 && run && band(cur) >= 0.2 * band(c)) { c = near(cur); why += " (held: still running-hard)"; }
        if (cur >= 65 && r > 1.7 && r < 2.3 && !run && band(cur) >= 0.35 * band(c)) { c = near(cur); why += " (held: landings still soft)"; }
        raw = c; accept(c, t);
    }

    private void accept(double c, double t) {
        if (cur <= 0) { est.add(c); if (est.size() >= 2) cur = median(est); return; }
        double r = c / cur;
        if (r > 0.8 && r < 1.25) {                                       // normal pace change: follow, smoothed
            pendC = -1; est.add(c); if (est.size() > 5) est.remove(0);
            cur = median(est); return;
        }
        // A big jump: double or half needs 3 s of steady agreement, any other big jump (run to walk) 1.5 s.
        boolean oct = (r > 1.7 && r < 2.3) || (r > 0.43 && r < 0.59);
        if (pendC < 0 || Math.abs(c / pendC - 1) > 0.15) { pendC = c; pendSince = t; pendVals.clear(); }
        pendVals.add(c);
        if (t - pendSince >= (oct ? 3000 : 1500)) {
            est.clear(); est.addAll(pendVals.subList(Math.max(0, pendVals.size() - 4), pendVals.size()));
            cur = median(est); pendC = -1;
        }
    }

    static double median(List<Double> a) {
        Double[] s = a.toArray(new Double[0]); Arrays.sort(s); int k = s.length;
        return k == 0 ? -1 : (k % 2 == 1 ? s[k >> 1] : (s[k / 2 - 1] + s[k / 2]) / 2);
    }

    /** Steps/min. 0 = still, -1 = not enough data yet. */
    public synchronized double cadence() { return cur; }
}
