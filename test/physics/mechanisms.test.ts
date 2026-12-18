// The support pass and the sleep rules change physics, not just numerics.
// These tests check them from the side they could be wrong on: lower bodies
// that must move, slow motion that must keep going, and spawned overlap.
import { test } from 'node:test';
import { createJoint } from '../../src/physics/joints.ts';
import assert from 'node:assert/strict';
import { World, H, S, obj, pos, DISC_R, DISC_H, DISC_MASS, slot } from './helpers.ts';
import { Convex } from '../../src/physics/convex.ts';
import { ManifoldBuilder, NP, NP_FACE_TOL, NP_ID_BASE, NP_SPEC } from '../../src/physics/manifold.ts';
import { collideConvexPair } from '../../src/physics/narrowphase.ts';

const ground = (w: World): number => w._createBody({ type: 'static', shape: S.boxShape(20, 1, 20), position: [0, -0.5, 0], friction: 0.5 });
const vy = (w: World, b: number): number => w.bodies.vel[6 * slot(w, b) + 1];
const speed = (w: World, b: number): number => Math.hypot(w.bodies.vel[6 * slot(w, b)], w.bodies.vel[6 * slot(w, b) + 1], w.bodies.vel[6 * slot(w, b) + 2]);
const step = (w: World, n: number, f?: (i: number) => void): void => { for (let i = 0; i < n; i++) { f?.(i); w.step(1 / 60); } };

function deepest(w: World): number {
  const K = w.contacts, A = new Convex(), B = new Convex(), mb = new ManifoldBuilder(), cache = new Float64Array(4);
  let d = 0;
  for (let k = 0; k < K.high; k++) {
    if (!K.live[k]) continue;
    w.setProxy(A, K.colliderA[k]); w.setProxy(B, K.colliderB[k]);
    NP[NP_SPEC] = 0.001; NP[NP_FACE_TOL] = w.config.faceTolerance; NP[NP_ID_BASE] = 0;
    cache.fill(0); mb.reset(); collideConvexPair(A, B, cache, 0, mb);
    for (let j = 0; j < mb.count; j++) if (-mb.sep[j] > d) d = -mb.sep[j];
  }
  return d;
}

// ---- support pass -------------------------------------------------------

test('heavy on light and light on heavy, mass ratios 1:10 and 1:100: no sinking, both sleep', () => {
  for (const ratio of [10, 100]) {
    for (const heavyOnTop of [true, false]) {
      const w = new World();
      ground(w);
      const low = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), mass: heavyOnTop ? 1 : ratio, position: [0, 0.2, 0] });
      const high = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), mass: heavyOnTop ? ratio : 1, position: [0, 0.6, 0] });
      step(w, 180);
      assert.ok(Math.abs(pos(w, low)[1] - 0.2) < 1e-4, `1:${ratio} ${heavyOnTop ? 'heavy on top' : 'light on top'}: lower at ${pos(w, low)[1]}`);
      assert.ok(Math.abs(pos(w, high)[1] - 0.6) < 2e-4, `1:${ratio}: upper at ${pos(w, high)[1]}`);
      assert.ok(!H(w).isAwake(low) && !H(w).isAwake(high), `1:${ratio}: asleep`);
    }
  }
});

test('a light body pushed sideways under a 10× heavier one carries it, slipping only as friction allows', () => {
  // Light block pushed by a kinematic wall while carrying a 10× heavier block: both must move together.
  const w = new World();
  ground(w);
  const light = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), mass: 1, position: [0, 0.2, 0], friction: 0.5 });
  const heavy = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), mass: 10, position: [0, 0.6, 0], friction: 0.5 });
  const pusher = w._createBody({ type: 'kinematic', shape: S.boxShape(0.1, 0.3, 0.6), position: [-0.26, 0.15, 0] });
  step(w, 30);
  H(w).setLinearVelocity(pusher, 0.5, 0, 0);
  step(w, 60);
  const dx = pos(w, light)[0] - pos(w, heavy)[0];
  // Friction (μ 0.5) brings the heavy block up to the light one's 0.5 m/s at
  // μg: it slips back at most v²/(2μg) ≈ 25 mm (less, as the light block
  // itself takes a moment to reach speed), and never forward.
  const bound = 0.25 / (2 * 0.5 * 9.81);
  assert.ok(pos(w, light)[0] > 0.4, `light block moved to ${pos(w, light)[0]}`);
  assert.ok(dx > 0.3 * bound && dx < 1.05 * bound, `heavy block slipped ${dx} (friction limit ${bound})`);
  assert.ok(Math.abs(w.bodies.vel[6 * slot(w, heavy)] - 0.5) < 0.01, `heavy block moves with the light one: ${w.bodies.vel[6 * slot(w, heavy)]}`);
  assert.ok(Math.abs(pos(w, heavy)[1] - 0.6) < 1e-3, `heavy block height ${pos(w, heavy)[1]}`);
});

test('a stack rides a kinematic platform that accelerates sideways and moves up and down', () => {
  for (const mode of ['side', 'updown'] as const) {
    const w = new World();
    const plat = w._createBody({ type: 'kinematic', shape: S.boxShape(2, 0.1, 2), position: [0, 0.05, 0], friction: 0.8 });
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push(w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), friction: 0.8, position: [0, 0.2 + i * 0.2, 0] }));
    step(w, 30);
    let worstSink = 0, worstDrift = 0;
    step(w, 240, i => {
      const t = i / 60;
      if (mode === 'side') H(w).setLinearVelocity(plat, Math.min(1, t * 0.5), 0, 0); // 0.5 m/s² then constant
      else H(w).setLinearVelocity(plat, 0, 0.3 * Math.cos(2 * t), 0);              // peak acceleration 0.6 m/s²
      const pp = pos(w, plat);
      for (let k = 0; k < 5; k++) {
        const p = pos(w, ids[k]);
        worstSink = Math.max(worstSink, Math.abs(p[1] - pp[1] - (0.15 + k * 0.2)));
        worstDrift = Math.max(worstDrift, Math.hypot(p[0] - pp[0], p[2] - pp[2]));
      }
    });
    assert.ok(worstSink < 1e-3, `${mode}: stack height off by ${worstSink}`);
    assert.ok(worstDrift < 5e-3, `${mode}: stack drifted ${worstDrift} on the platform`);
  }
});

test('when the bottom of a stack is removed, everything above falls at once, at g', () => {
  const w = new World();
  ground(w);
  const prop = w._createBody({ type: 'static', shape: S.boxShape(0.6, 1, 0.6), position: [0, 0.5, 0] });
  const ids: number[] = [];
  for (let i = 0; i < 6; i++) ids.push(w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0, 1.1 + i * 0.2, 0] }));
  step(w, 120);
  H(w).destroyBody(prop);
  step(w, 6);
  // After 0.1 s of free fall every block moves at about −g·t.
  for (const b of ids) assert.ok(Math.abs(vy(w, b) + 9.81 * 0.1) < 0.05, `block falls at ${vy(w, b)}`);
});

test('a see-saw with unequal loads tips the right way at the expected angular acceleration', () => {
  const w = new World({ enableSleep: false });
  const post = w.staticBody().id;
  const plank = w._createBody({ shape: S.boxShape(2, 0.04, 0.2), mass: 2, position: [0, 1, 0] });
  createJoint(w, { type: 'hinge', bodyA: obj(w, post), bodyB: obj(w, plank), anchor: [0, 1, 0], axis: [0, 0, 1] });
  const m1 = 3, m2 = 1, d1 = 0.8, d2 = 0.5;
  w._createBody({ shape: S.boxShape(0.1, 0.1, 0.1), mass: m1, position: [-d1, 1.07, 0], friction: 1 });
  w._createBody({ shape: S.boxShape(0.1, 0.1, 0.1), mass: m2, position: [d2, 1.07, 0], friction: 1 });
  step(w, 6);
  // Torque about the pivot over the total moment of inertia (loads as point masses at deck height).
  const I = 2 * (4 + 0.0016) / 12 + m1 * (d1 * d1 + 0.07 * 0.07) + m2 * (d2 * d2 + 0.07 * 0.07) + (0.05 * 0.05 * 2 / 3) * (m1 + m2) / 2;
  const alpha = 9.81 * (m1 * d1 - m2 * d2) / I;
  const wz = w.bodies.vel[6 * slot(w, plank) + 5];
  assert.ok(wz > 0, 'heavier side goes down (counter-clockwise about +z)');
  assert.ok(Math.abs(wz / 0.1 - alpha) / alpha < 0.05, `angular acceleration ${wz / 0.1} vs ${alpha}`);
});

test('two stacked free bodies in zero gravity pushed from below keep their momentum', () => {
  const w = new World({ gravity: [0, 0, 0], enableSleep: false });
  const a = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), mass: 2, position: [0, 0, 0], velocity: [0, 1, 0] });
  const b = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), mass: 1, position: [0, 0.2, 0] });
  step(w, 60);
  const p = 2 * vy(w, a) + 1 * vy(w, b);
  assert.ok(Math.abs(p - 2) < 1e-9, `momentum ${p}`);
});

test('a stack resting on a platform hanging from a rope stays on it and holds still', () => {
  const w = new World();
  const top = w.staticBody().id;
  const plat = w._createBody({ shape: S.boxShape(0.6, 0.06, 0.6), mass: 2, position: [0, 1, 0] });
  createJoint(w, { type: 'ball', bodyA: obj(w, top), bodyB: obj(w, plat), anchor: [0, 1.03, 0] });
  const ids: number[] = [];
  for (let i = 0; i < 3; i++) ids.push(w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), mass: 1, position: [0, 1.13 + i * 0.2, 0] }));
  step(w, 300);
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(pos(w, ids[i])[1] - pos(w, plat)[1] - (0.13 + i * 0.2)) < 1e-3, `block ${i} height on the platform`);
  assert.ok(Math.abs(pos(w, plat)[1] - 1) < 2e-3, `platform hangs at ${pos(w, plat)[1]}`);
});

// ---- sleep rules ----------------------------------------------------------

test('slow motion keeps going: a ball rolling at 3 cm/s, a slow slide, a carried body', () => {
  {
    const w = new World();
    ground(w);
    const ball = w._createBody({ shape: S.sphereShape(0.1), position: [0, 0.1, 0], velocity: [0.03, 0, 0], angularVelocity: [0, 0, -0.3] });
    step(w, 180);
    assert.ok(pos(w, ball)[0] > 0.085, `ball rolled ${pos(w, ball)[0]} m in 3 s at 3 cm/s`);
    assert.ok(H(w).isAwake(ball), 'a rolling ball does not fall asleep');
  }
  {
    // Slope just steeper than the friction angle: a = g(sin θ − μ cos θ) ≈ 0.08 m/s².
    const mu = 0.5, theta = Math.atan(mu) + 0.01;
    const w = new World();
    const q = [0, 0, Math.sin(theta / 2), Math.cos(theta / 2)];
    w._createBody({ type: 'static', shape: S.boxShape(6, 0.2, 2), quaternion: q, friction: mu });
    const nx = -Math.sin(theta), ny = Math.cos(theta);
    const box = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), quaternion: q, position: [nx * 0.2 + 1.5 * Math.cos(theta), ny * 0.2 + 1.5 * Math.sin(theta), 0], friction: mu });
    const p0 = pos(w, box);
    step(w, 120);
    const d = Math.hypot(pos(w, box)[0] - p0[0], pos(w, box)[1] - p0[1]);
    const a = 9.81 * (Math.sin(theta) - mu * Math.cos(theta));
    assert.ok(d > 0.8 * 0.5 * a * 4, `slid ${d} m in 2 s, expected about ${0.5 * a * 4}`);
  }
  {
    const w = new World();
    ground(w);
    const mover = w._createBody({ type: 'kinematic', shape: S.boxShape(1, 0.1, 1), position: [0, 0.05, 0], velocity: [0.02, 0, 0], friction: 1 });
    const rider = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0, 0.2, 0], friction: 1 });
    step(w, 240);
    assert.ok(Math.abs(pos(w, rider)[0] - pos(w, mover)[0]) < 2e-3, 'rider stays with the slow mover');
    assert.ok(pos(w, rider)[0] > 0.075, `rider carried ${pos(w, rider)[0]} m`);
  }
});

test('a slow pendulum (top speed under 5 cm/s) keeps its period and amplitude', () => {
  const w = new World();
  const top = w.staticBody().id;
  const L = 1, theta0 = 0.015; // top speed √(gL)·θ₀ ≈ 4.7 cm/s
  const bob = w._createBody({ shape: S.sphereShape(0.02), position: [Math.sin(theta0) * L, 2 - Math.cos(theta0) * L, 0] });
  createJoint(w, { type: 'ball', bodyA: obj(w, top), bodyB: obj(w, bob), anchor: [0, 2, 0] });
  const xs: number[] = [];
  step(w, 600, () => xs.push(pos(w, bob)[0]));
  const cross: number[] = [];
  for (let i = 1; i < xs.length; i++) if (xs[i - 1] > 0 && xs[i] <= 0) cross.push(i - xs[i] / (xs[i] - xs[i - 1]));
  assert.ok(cross.length >= 4, 'still swinging');
  const T = (cross[cross.length - 1] - cross[0]) / (cross.length - 1) / 60;
  const T0 = 2 * Math.PI * Math.sqrt((L * L + 0.4 * 0.02 * 0.02) / (9.81 * L));
  assert.ok(Math.abs(T - T0) / T0 < 0.01, `period ${T} vs ${T0}`);
  const late = Math.max(...xs.slice(-120).map(Math.abs));
  assert.ok(late > 0.97 * Math.sin(theta0) * L, `amplitude after 10 s ${late}`);
});

test('a sleeping stack woken by a touch does not drop into itself', () => {
  // The contact that wakes an island is found in the middle of a narrow-phase
  // pass; the island's own contacts must join that pass, or its bodies are
  // integrated for half a step with nothing under them (falling g·h/2 = 8 cm/s).
  const w = new World();
  ground(w);
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) ids.push(w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0, 0.1 + i * 0.2, 0] }));
  step(w, 120);
  assert.ok(ids.every(b => !H(w).isAwake(b)), 'the stack sleeps');
  const rest = ids.map(b => pos(w, b)[1]);
  w._createBody({ shape: S.sphereShape(0.02), mass: 0.01, position: [0, 1.03, 0], velocity: [0, -0.2, 0] });
  let woke = -1, fastest = 0, sink = 0;
  for (let s = 0; s < 30; s++) {
    w.step(1 / 60);
    if (woke < 0 && H(w).isAwake(ids[0])) woke = s;
    for (let k = 0; k < 5; k++) { fastest = Math.max(fastest, -vy(w, ids[k])); sink = Math.max(sink, rest[k] - pos(w, ids[k])[1]); }
  }
  assert.ok(woke >= 0, 'the touch woke the stack');
  assert.ok(fastest < 0.01, `a woken box moved down at ${fastest.toFixed(4)} m/s`);
  assert.ok(sink < 1e-4, `a woken box sank ${(sink * 1e3).toFixed(3)} mm`);
});

// ---- spawned overlap (criterion 5 in full) ---------------------------------

function spawnCase(name: string, build: (w: World) => number[], restMaxY: number): void {
  const w = new World();
  ground(w);
  const ids = build(w);
  let maxSpeed = 0, maxY = -Infinity;
  step(w, 300, () => { for (const b of ids) { maxSpeed = Math.max(maxSpeed, speed(w, b)); maxY = Math.max(maxY, pos(w, b)[1]); } });
  assert.ok(maxSpeed <= w.config.maxPushVelocity * 1.05, `${name}: fastest ${maxSpeed.toFixed(3)} m/s`);
  assert.ok(maxY <= restMaxY, `${name}: rose to ${maxY.toFixed(4)} (rest at most ${restMaxY})`);
  assert.ok(ids.every(b => !H(w).isAwake(b)), `${name}: asleep`);
  assert.ok(deepest(w) <= 1e-4, `${name}: overlap left ${(deepest(w) * 1e3).toFixed(3)} mm`);
}

test('bodies spawned at exactly the same place, half inside the floor, or ten at one point separate gently and sleep', () => {
  spawnCase('two coincident boxes', w => [w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0, 0.2, 0] }), w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0, 0.2, 0] })], 0.61);
  spawnCase('a 0.5 m box half inside the floor', w => [w._createBody({ shape: S.boxShape(0.5, 0.5, 0.5), position: [0, 0, 0] })], 0.26);
  spawnCase('ten discs at one point', w => Array.from({ length: 10 }, () => w._createBody({ shape: S.cylinderShape(DISC_R, 2 * DISC_H), mass: DISC_MASS, position: [0, DISC_H, 0] })), 10 * 2 * DISC_H + 0.002);
});
