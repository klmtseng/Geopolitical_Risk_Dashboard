// Regression tests for stroke and footwork analysis.
//
// The property that matters most is scale invariance: every number is divided
// by the player's own body height, so the same motion performed by someone
// filling half the frame and someone filling a sixth of it must produce the
// same statistics. If that breaks, every metric silently becomes a measure of
// how far away the phone was.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MotionAnalyzer, heatColor, GRID_W, GRID_H } from '../static/badminton/js/analysis.js';
import { LM } from '../static/badminton/js/geometry.js';

const AR = 16 / 9;
const DT = 1 / 30;

/**
 * A standing figure of a given body height, centred on (cx), feet on groundY.
 * Proportions are rough but anatomically ordered, which is all the analyser
 * reads.
 */
function makePerson(id, { cx = 0.5, groundY = 0.9, bodyHeight = 0.5, wrist = null } = {}) {
  const h = bodyHeight;
  const y = (f) => groundY - h * f;          // f = fraction of body height up
  const lms = Array.from({ length: 33 }, () => ({ x: cx, y: groundY, z: 0, visibility: 0.95 }));
  const set = (i, x, yy) => { lms[i] = { x, y: yy, z: 0, visibility: 0.95 }; };

  set(LM.nose, cx, y(0.94));
  set(LM.leftEar, cx - h * 0.04, y(0.93));
  set(LM.rightEar, cx + h * 0.04, y(0.93));
  set(LM.leftShoulder, cx - h * 0.10, y(0.82));
  set(LM.rightShoulder, cx + h * 0.10, y(0.82));
  set(LM.leftElbow, cx - h * 0.13, y(0.65));
  set(LM.rightElbow, cx + h * 0.13, y(0.65));
  set(LM.leftHip, cx - h * 0.07, y(0.50));
  set(LM.rightHip, cx + h * 0.07, y(0.50));
  set(LM.leftKnee, cx - h * 0.07, y(0.27));
  set(LM.rightKnee, cx + h * 0.07, y(0.27));
  set(LM.leftAnkle, cx - h * 0.06, groundY);
  set(LM.rightAnkle, cx + h * 0.06, groundY);

  const w = wrist ?? { x: cx + h * 0.15, y: y(0.50) };
  set(LM.rightWrist, w.x, w.y);
  set(LM.leftWrist, cx - h * 0.15, y(0.50));

  return {
    id,
    color: { name: `球員 ${id}`, line: '#4fd1c5' },
    lms,
    anchor: { x: cx, y: y(0.50) },
    scale: h * 0.32,
    bodyHeight: h,
  };
}

/**
 * Drive one swing and the recovery that follows it.
 *
 * The arm accelerates from `fromH` to `toH` (fast enough to trip the detector)
 * and then returns to rest slowly. The slow return matters: an instant snap
 * back to the start would itself be a high-speed wrist movement, and a test
 * that teleports the arm measures the teleport rather than the swing.
 *
 * `profile` picks the speed shape — 'accel' is what a real swing does
 * (fastest near contact); 'flat' is the degenerate constant-speed case.
 */
function swing(a, { id = 1, cx = 0.5, groundY = 0.9, bodyHeight = 0.5,
                    fromH = 0.45, toH = 1.25, frames = 6, t0 = 0,
                    profile = 'accel', recoverFrames = 26 }) {
  let t = t0;
  const place = (hFrac, k) => {
    const wy = groundY - bodyHeight * hFrac;
    const wx = cx + bodyHeight * (0.15 + 0.35 * k);
    return { x: wx, y: wy };
  };
  const feed = (w) => {
    a.update(makePerson(id, { cx, groundY, bodyHeight, wrist: w }),
             { wrist: w, head: w }, t, AR, DT);
    t += DT;
  };

  for (let i = 0; i <= frames; i++) {
    const lin = i / frames;
    // ease-in: little travel early, most of it near the end
    const k = profile === 'accel' ? lin * lin : lin;
    feed(place(fromH + (toH - fromH) * k, k));
  }
  // recover slowly back to the ready position, under the release threshold
  const end = place(toH, 1);
  const rest = place(fromH, 0);
  for (let i = 1; i <= recoverFrames; i++) {
    const k = i / recoverFrames;
    feed({ x: end.x + (rest.x - end.x) * k, y: end.y + (rest.y - end.y) * k });
  }
  return t;
}

test('counts one swing per wrist sweep', () => {
  const a = new MotionAnalyzer();
  let t = 0;
  for (let n = 0; n < 4; n++) t = swing(a, { t0: t });
  const s = a.summary()[0];
  assert.equal(s.swings, 4, `expected 4 swings, got ${s.swings}`);
});

test('a parked wrist produces no swings', () => {
  const a = new MotionAnalyzer();
  for (let i = 0; i < 90; i++) {
    const p = makePerson(1);
    a.update(p, { wrist: p.lms[LM.rightWrist], head: p.lms[LM.rightWrist] }, i * DT, AR, DT);
  }
  assert.equal(a.summary()[0].swings, 0);
});

test('classifies contact height into stroke types', () => {
  const overhead = new MotionAnalyzer();
  swing(overhead, { fromH: 0.5, toH: 1.3 });
  assert.equal(overhead.summary()[0].counts.overhead, 1,
    `overhead: ${JSON.stringify(overhead.summary()[0].counts)}`);

  const low = new MotionAnalyzer();
  swing(low, { fromH: 0.5, toH: 0.25 });
  assert.equal(low.summary()[0].counts.underarm, 1,
    `underarm: ${JSON.stringify(low.summary()[0].counts)}`);

  const drive = new MotionAnalyzer();
  swing(drive, { fromH: 0.45, toH: 0.85 });
  assert.equal(drive.summary()[0].counts.drive, 1,
    `drive: ${JSON.stringify(drive.summary()[0].counts)}`);
});

test('a flat speed profile reports contact near the end of the swing, not the wind-up', () => {
  const a = new MotionAnalyzer();
  swing(a, { fromH: 0.40, toH: 1.30, profile: 'flat' });
  const s = a.summary()[0];
  assert.equal(s.swings, 1);
  assert.ok(s.avgHeight > 1.0,
    `flat swing should not report its wind-up height (got ${s.avgHeight.toFixed(2)})`);
});

test('metrics are invariant to how large the player appears', () => {
  const run = (bodyHeight, groundY) => {
    const a = new MotionAnalyzer();
    let t = 0;
    for (let n = 0; n < 3; n++) t = swing(a, { bodyHeight, groundY, t0: t });
    return a.summary()[0];
  };
  const near = run(0.60, 0.95);   // close to the camera
  const far = run(0.20, 0.55);    // back of the court

  assert.equal(near.swings, far.swings, 'swing count must not depend on apparent size');
  assert.ok(Math.abs(near.avgHeight - far.avgHeight) < 0.02,
    `contact height: near ${near.avgHeight.toFixed(3)} vs far ${far.avgHeight.toFixed(3)}`);
  assert.deepEqual(near.counts, far.counts, 'stroke mix must match');
});

test('centre-of-mass travel is measured in body heights', () => {
  const a = new MotionAnalyzer();
  const bodyHeight = 0.4;
  // Walk sideways two body heights, in aspect-corrected units.
  const steps = 40;
  const totalX = (2 * bodyHeight) / AR;
  for (let i = 0; i <= steps; i++) {
    const cx = 0.2 + (totalX * i) / steps;
    a.update(makePerson(1, { cx, bodyHeight }), null, i * DT, AR, DT);
  }
  const s = a.summary()[0];
  assert.ok(Math.abs(s.comTravel - 2) < 0.1, `expected ~2 body heights, got ${s.comTravel.toFixed(2)}`);
  assert.ok(Math.abs(s.spreadX - 2) < 0.1, `lateral coverage ${s.spreadX.toFixed(2)}`);
});

test('footwork heatmap accumulates where the feet are', () => {
  const a = new MotionAnalyzer();
  for (let i = 0; i < 30; i++) a.update(makePerson(1, { cx: 0.25, groundY: 0.8 }), null, i * DT, AR, DT);
  const st = a.for(1);
  assert.ok(st.heatMax > 0, 'heat accumulated');
  const gx = Math.floor(0.25 * GRID_W), gy = Math.floor(0.8 * GRID_H);
  const hot = st.heat[gy * GRID_W + gx];
  const cold = st.heat[Math.floor(GRID_H * 0.2) * GRID_W + Math.floor(GRID_W * 0.75)];
  assert.ok(hot > 0, 'cell under the feet is hot');
  assert.equal(cold, 0, 'cell nowhere near the feet stays cold');
});

test('heat ramp is a single hue, monotonic in alpha, transparent at zero', () => {
  const steps = Array.from({ length: 11 }, (_, i) => heatColor(i / 10));
  assert.equal(steps[0].a, 0, 'zero magnitude is fully transparent');
  for (let i = 1; i < steps.length; i++) {
    assert.ok(steps[i].a >= steps[i - 1].a, `alpha must not decrease at step ${i}`);
  }
  // Every step stays on the blue side: blue channel dominates throughout.
  for (const s of steps.slice(1)) {
    assert.ok(s.b > s.r && s.b > s.g, `step ${JSON.stringify(s)} left the blue hue`);
  }
  assert.ok(steps.at(-1).a > 0.6, 'the hottest step is clearly visible');
});

test('players who never swing are pruned once they leave', () => {
  const a = new MotionAnalyzer();
  a.update(makePerson(7), null, 0, AR, DT);
  assert.equal(a.summary().length, 1);
  a.prune(new Set(), 10);
  assert.equal(a.summary().length, 0, 'stale player dropped');
});
