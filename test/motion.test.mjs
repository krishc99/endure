// Tests for the step tracker in tools/motion.js. Run: npm test
// Mostly simulated phone motion (test/gait_sim.mjs), plus real recordings from the app's "Record run" button in
// test/fixtures (replay any recording with tools/replay_run.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { simulate, still } from './gait_sim.mjs';
const { StepTracker } = createRequire(import.meta.url)('../tools/motion.js');

function run(sim) {
  const st = new StepTracker(), steps = [], cads = [];
  st.onStep = (t, v) => steps.push([t, v]);
  for (const [t, x, y, z] of sim.samples) {
    st.push(t, x, y, z);
    if (!cads.length || t - cads[cads.length - 1][0] >= 250) cads.push([t, st.cadence(t)]);
  }
  return { steps, cads };
}
function timing(sim, res, from = 3000) {
  const L = sim.landings.filter(t => t >= from), D = res.steps.filter(s => s[0] >= from), used = new Set(), errs = [];
  for (const l of L) {
    let best = -1, bd = 1e9;
    D.forEach((d, i) => { if (!used.has(i) && Math.abs(d[0] - l) < bd) { bd = Math.abs(d[0] - l); best = i; } });
    if (best >= 0 && bd < 200) { used.add(best); errs.push(Math.abs(D[best][0] - l)); }
  }
  errs.sort((a, b) => a - b);
  return { truth: L.length, found: D.length, matched: errs.length, median: errs[errs.length >> 1] };
}
// seconds until the reading is within 3% of the new pace and then stays within 5% (natural step-to-step variation)
const settleTime = (res, from, target) => {
  const c = res.cads.filter(x => x[0] >= from), off = (x, p) => !(x[1] && Math.abs(x[1] - target) / target < p);
  for (let i = 0; i < c.length; i++) if (!off(c[i], 0.03) && !c.slice(i).some(x => off(x, 0.05))) return (c[i][0] - from) / 1000;
  return Infinity;
};

for (const carry of ['held', 'pocket', 'hand']) {
  test(`${carry}: counts each landing at running pace and times it within 40 ms`, () => {
    for (const cad of [170, 150]) {
      const sim = simulate({ cadence: cad, dur: 30, carry, seed: cad + carry.length }), r = timing(sim, run(sim));
      assert.ok(Math.abs(r.found - r.truth) <= 2, `${cad}: found ${r.found} of ${r.truth}`);
      assert.ok(r.matched >= r.truth - 2, `${cad}: matched ${r.matched} of ${r.truth}`);
      assert.ok(r.median <= 40, `${cad}: median timing error ${r.median} ms`);
    }
  });
  test(`${carry}: follows a change of pace within 4.5 s, without dropping to 0`, () => {
    for (const [a, b] of [[140, 172], [170, 150]]) {
      const res = run(simulate({ cadence: t => t < 15 ? a : b, dur: 35, carry, seed: a + b }));
      assert.ok(settleTime(res, 15000, b) <= 4.5, `${a}->${b}: settled after ${settleTime(res, 15000, b)} s`);
      assert.equal(res.cads.filter(c => c[0] > 15000 && c[1] === 0).length, 0, `${a}->${b}: read 0 while running`);
    }
  });
  test(`${carry}: slowing from a run to a walk never reads 0`, () => {
    const res = run(simulate({ cadence: t => t < 15 ? 165 : 112, dur: 35, carry, seed: 9 }));
    assert.equal(res.cads.filter(c => c[0] > 10000 && c[1] === 0).length, 0);
    assert.ok(settleTime(res, 15000, 112) <= 10, `settled after ${settleTime(res, 15000, 112)} s`);
  });
  test(`${carry}: says 0 within 5 s of stopping, with no steps counted while standing`, () => {
    const sim = simulate({ cadence: 160, dur: 30, carry, seed: 11, stopAt: 18 }), res = run(sim), last = sim.landings[sim.landings.length - 1];
    const z = res.cads.find(c => c[0] > last && c[1] === 0);
    assert.ok(z && z[0] - last <= 5000, `0 after ${z ? z[0] - last : 'never'} ms`);
    assert.equal(res.steps.filter(s => s[0] > last + 700).length, 0);
  });
  // The bug seen on real runs: a steady pace read as every other step (79 instead of 158) and flipping between the two.
  test(`${carry}: a steady run with a left/right difference is never read as half (or double)`, () => {
    for (const lr of [{ time: 0.1, amp: 0.7 }, { time: 0.12, amp: 0.5 }]) {
      const sim = simulate({ cadence: 158, dur: 40, carry, seed: 5, lr }), res = run(sim);
      const bad = res.cads.filter(c => c[0] > 6000 && !(c[1] && Math.abs(c[1] - 158) / 158 < 0.05));
      assert.equal(bad.length, 0, `${JSON.stringify(lr)}: read ${bad.slice(0, 5).map(c => Math.round(c[1])).join(', ')}`);
      const found = res.steps.filter(s => s[0] > 8000).length, truth = sim.landings.filter(t => t > 8000).length;
      assert.ok(Math.abs(found - truth) <= 3, `${JSON.stringify(lr)}: ${found} steps for ${truth} landings`);
    }
  });
  // Nothing is folded by number: a slow walk at 70-80 steps/min reads 70-80.
  test(`${carry}: a slow walk at 70-80 steps/min reads 70-80, not double`, () => {
    for (const cad of [70, 75, 80]) {
      const res = run(simulate({ cadence: cad, dur: 30, carry, seed: cad * 7 }));
      const bad = res.cads.filter(c => c[0] > 6000 && !(c[1] && Math.abs(c[1] - cad) / cad < 0.05));
      assert.equal(bad.length, 0, `${cad}: read ${bad.slice(0, 5).map(c => Math.round(c[1])).join(', ')}`);
    }
  });
  test(`${carry}: a real switch between walking and running (half / double the steps) is followed`, () => {
    for (const [a, b, within] of [[80, 160, 6], [160, 80, 10], [75, 150, 6]]) {
      const res = run(simulate({ cadence: t => t < 15 ? a : b, dur: 35, carry, seed: a + b }));
      assert.ok(settleTime(res, 15000, b) <= within, `${a}->${b}: settled after ${settleTime(res, 15000, b)} s`);
    }
  });
}
// A real run (phone swinging in the hand, Android, Nov 2026) at a steady 155-165 steps/min. The old detector read it
// as 158, 79, 158, 79, ... The cadence must stay in the running range and the steps must come once per footfall.
test('real recording: hand-held steady run stays at the step rate, one even step event per footfall', () => {
  const r = JSON.parse(fs.readFileSync(new URL('./fixtures/run_hand_20261129.json', import.meta.url), 'utf8'));
  const st = new StepTracker({ minAmp: r.settings.mmin }), steps = [], cads = [];
  st.onStep = (t, v) => steps.push([t, v]);
  for (const [t, x, y, z] of r.m) { st.push(t, x, y, z); if (!cads.length || t - cads[cads.length - 1][0] >= 500) cads.push([t, st.cadence(t)]); }
  const end = r.m[r.m.length - 1][0];
  const bad = cads.filter(c => c[0] > 4000 && c[0] < end - 4000 && !(c[1] >= 145 && c[1] <= 175));
  assert.equal(bad.length, 0, `read ${bad.slice(0, 5).map(c => Math.round(c[1])).join(', ')}`);
  const iv = steps.slice(1).map((s, i) => s[0] - steps[i][0]);
  assert.ok(iv.every(d => d > 280 && d < 500), `uneven steps: ${iv.filter(d => d <= 280 || d >= 500).join(', ')}`);
  assert.ok(steps.length >= 215 && steps.length <= 232, `${steps.length} steps`);
  assert.ok(steps.filter(s => s[1]).length <= 10, `${steps.filter(s => s[1]).length} filled in`);
});
test('a phone lying still or held still counts no steps', () => {
  for (const tremor of [0.1, 0.2]) assert.equal(run(still({ dur: 20, tremor })).steps.length, 0, `tremor ${tremor}`);
});
