import { test } from 'node:test';
import { createJoint, type Joint } from '../../src/physics/joints.ts';
import assert from 'node:assert/strict';
import { World, S, obj, rng } from './helpers.ts';
import { LOCK_TX, LOCK_TY, LOCK_TZ, LOCK_RX, LOCK_RY, LOCK_RZ } from '../../src/physics/store.ts';

/** Kinetic energy of the bodies (slots): ½·m·v² + ½·ωᵀ·I·ω with ω taken into the body frame. */
function kinetic(w: World, slots: number[]): number {
  const B = w.bodies;
  let e = 0;
  for (const s of slots) {
    const v = B.vel, o = 6 * s, q = B.rot.subarray(4 * s, 4 * s + 4), I = B.inertia.subarray(6 * s, 6 * s + 6);
    const [x, y, z, c] = [-q[0], -q[1], -q[2], q[3]], u = [v[o + 3], v[o + 4], v[o + 5]];
    const tx = 2 * (y * u[2] - z * u[1]), ty = 2 * (z * u[0] - x * u[2]), tz = 2 * (x * u[1] - y * u[0]);
    const l = [u[0] + c * tx + (y * tz - z * ty), u[1] + c * ty + (z * tx - x * tz), u[2] + c * tz + (x * ty - y * tx)];
    e += 0.5 * B.mass[s] * (v[o] ** 2 + v[o + 1] ** 2 + v[o + 2] ** 2);
    e += 0.5 * (l[0] * (I[0] * l[0] + I[3] * l[1] + I[4] * l[2]) + l[1] * (I[3] * l[0] + I[1] * l[1] + I[5] * l[2]) + l[2] * (I[4] * l[0] + I[5] * l[1] + I[2] * l[2]));
  }
  return e;
}

function worstGain(axis: number[]): number {
  const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
  const a = w._createBody({ shape: S.boxShape(0.2, 0.5, 0.44), mass: 18, angularVelocity: [1.9, 1.2, 1.8] });
  const b = w._createBody({ shape: S.boxShape(0.35, 0.36, 0.97), mass: 28, position: [0, -0.4, -1.4], angularVelocity: [1.7, 0, 0.5] });
  createJoint(w, { type: 'hinge', bodyA: obj(w, a), bodyB: obj(w, b), anchor: [0, 0.2, -0.3], axis });
  const slots = [w.slotOf(a), w.slotOf(b)];
  const e0 = kinetic(w, slots);
  let max = e0;
  for (let i = 0; i < 600; i++) { w.fixedStep(); max = Math.max(max, kinetic(w, slots)); }
  return max / e0;
}

test('two free boxes joined by a hinge do not gain kinetic energy', () => {
  // No gravity, no contacts, no motor: nothing may add energy. Gains x11895 in 10 s.
  for (const axis of [[1, 0, 0], [0, 0, 1], [1, 1, 1], [0.2, -0.5, 0.3], [0.91, 0.07, -0.11]]) {
    const gain = worstGain(axis);
    assert.ok(gain <= 1.001, `axis ${axis}: kinetic energy grew x${gain.toFixed(2)}`);
  }
});

test('a hinge to a box locked about z does not gain kinetic energy', () => {
  // The locked partner rotates about two axes.
  const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
  const h = Math.sin(0.25), c = Math.cos(0.25);
  const a = w._createBody({ shape: S.boxShape(0.6, 0.3, 0.2), angularVelocity: [0.5, -0.3, 0.4] });
  const b = w._createBody({ shape: S.boxShape(0.5, 0.25, 0.4), position: [0.6, 0, 0], quaternion: [0.6 * h, 0.8 * h, 0, c], locks: LOCK_RZ, angularVelocity: [0.2, 0.4, -0.3] });
  createJoint(w, { type: 'hinge', bodyA: obj(w, a), bodyB: obj(w, b), anchor: [0.3, 0, 0], axis: [0, 1, 0] });
  const slots = [w.slotOf(a), w.slotOf(b)];
  const e0 = kinetic(w, slots);
  let max = e0;
  for (let i = 0; i < 600; i++) { w.fixedStep(); max = Math.max(max, kinetic(w, slots)); }
  assert.ok(max < 1.01 * e0, `kinetic energy grew x${(max / e0).toFixed(2)}`);
});

function rotate(q: ArrayLike<number>, v: number[]): number[] {
  const [x, y, z, s] = [q[0], q[1], q[2], q[3]];
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + s * tx + (y * tz - z * ty), v[1] + s * ty + (z * tx - x * tz), v[2] + s * tz + (x * ty - y * tx)];
}

test('a hinge between a body locked TX|RX|RZ and one locked TY|RX stays aligned', () => {
  // Both bodies lock world X. The hinge axis has a component along that axis.
  const axis = [-0.2446, 0.9695, 0.0185];
  const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
  const a = w._createBody({ shape: S.boxShape(0.64, 0.63, 0.47), mass: 2.674, locks: LOCK_TX | LOCK_RX | LOCK_RZ, velocity: [0.87, -0.71, 0.41], angularVelocity: [1.71, -1.1, -0.26] });
  const b = w._createBody({ shape: S.boxShape(0.94, 0.63, 0.53), position: [0.4, -1.13, 0.09], mass: 786.6, locks: LOCK_TY | LOCK_RX, velocity: [-0.22, 0.85, -0.07], angularVelocity: [-1.08, -0.97, -1.66] });
  createJoint(w, { type: 'hinge', bodyA: obj(w, a), bodyB: obj(w, b), anchor: [0.1, -0.22, -0.19], axis });
  const B = w.bodies, sa = w.slotOf(a), sb = w.slotOf(b);
  let tilt = 0;
  for (let i = 0; i < 600; i++) {
    w.fixedStep();
    // Both start unrotated, so each body's copy of the axis is its rotation applied to `axis`.
    const xa = rotate(B.rot.subarray(4 * sa, 4 * sa + 4), axis), xb = rotate(B.rot.subarray(4 * sb, 4 * sb + 4), axis);
    tilt = Math.max(tilt, Math.acos(Math.min(1, Math.abs(xa[0] * xb[0] + xa[1] * xb[1] + xa[2] * xb[2]) / (Math.hypot(...xa) * Math.hypot(...xb)))));
  }
  // Projecting an unconstrained world-space correction through the two free
  // axes alone lets these hinge axes drift apart by more than 0.9 radians.
  assert.ok(tilt < 1e-2, `hinge axes ${tilt} rad apart`);
});

test('a loaded chain retains the corrective part of the warm start', () => {
  const w = new World({ enableSleep: false });
  let prev = w._createBody({ type: 'static', shape: S.sphereShape(0.05), position: [0, 4, 0] });
  const joints: Joint[] = [];
  for (let i = 0; i < 8; i++) {
    const b = w._createBody({ shape: S.boxShape(0.5, 0.4, 0.05), mass: i === 7 ? 10 : 2,
      position: [0.5 * i + 0.25, 4, 0], linearDamping: 0.5, angularDamping: 0.5 });
    joints.push(createJoint(w, { type: 'hinge', bodyA: obj(w, prev), bodyB: obj(w, b), anchor: [0.5 * i, 4, 0], axis: [0.3, -0.8, 0.52] }));
    prev = b;
  }
  for (let i = 0; i < 600; i++) w.fixedStep();
  const an = new Float64Array(6);
  for (const j of joints) {
    j.anchors(an);
    const gap = Math.hypot(an[3] - an[0], an[4] - an[1], an[5] - an[2]);
    // The old warm start held the worst gap at 0.4384 mm after ten seconds.
    assert.ok(gap <= 1.05 * 0.0004384, `joint ${j}: anchor gap ${gap} m`);
  }
});

function localAxis(q: number[], axis: number[]): number[] {
  return rotate([-q[0], -q[1], -q[2], q[3]], axis);
}

// Draw offsets in the seed-7 sweep of 2,100 joints. The generator samples
// all seven kinds in turn, including a second anchor for distance joints.
function seed7Hinge(offset: number, massFactor = 1) {
  const r = rng(7);
  for (let i = 0; i < offset; i++) r();
  const vec = (scale: number) => [0, 1, 2].map(() => (r() - 0.5) * 2 * scale);
  const unit = (n: number) => {
    const v = Array.from({ length: n }, () => r() - 0.5), length = Math.hypot(...v);
    return v.map(x => x / length);
  };
  const mask = () => r() < 0.2 ? 0 : Math.floor(r() * 64);
  const size = () => 0.1 + 0.9 * r();
  const box = () => S.boxShape(size(), size(), size());
  const position = vec(1.5);
  assert.ok(r() < 0.7, 'both bodies must be dynamic');
  const locksA = mask(), locksB = mask(), massA = 10 ** (-3 + 9 * r()), massB = 10 ** (-3 + 9 * r());
  const shapeA = box(), shapeB = box(), qa = unit(4), qb = unit(4);
  const anchor = position.map(x => x / 2 + (r() - 0.5));
  vec(0.3); // second anchor
  const axis = unit(3);
  const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
  const a = w._createBody({ shape: shapeA, quaternion: qa, mass: massA * massFactor, locks: locksA, velocity: vec(1), angularVelocity: vec(2) });
  const b = w._createBody({ shape: shapeB, quaternion: qb, mass: massB, locks: locksB, position, velocity: vec(1), angularVelocity: vec(2) });
  const joint = createJoint(w, { type: 'hinge', bodyA: obj(w, a), bodyB: obj(w, b), anchor, axis });
  return { w, a: w.slotOf(a), b: w.slotOf(b), joint, xa: localAxis(qa, axis), xb: localAxis(qb, axis) };
}

// Each reached infinite kinetic energy in 600 steps on the reviewed solver.
// Check the peak energy and final alignment separately: #450 has transient drift.
for (const [id, offset] of [[72, 3207], [310, 13830], [450, 20079], [1500, 66882]]) {
  test(`seed-7 hinge #${id} conserves the energy bound and converges`, () => {
    const { w, a, b, joint, xa, xb } = seed7Hinge(offset);
    const slots = [a, b], e0 = kinetic(w, slots), anchors = new Float64Array(6);
    let peak = e0;
    for (let i = 0; i < 600; i++) {
      w.fixedStep();
      peak = Math.max(peak, kinetic(w, slots));
    }
    assert.ok(peak <= 1.001 * e0, `energy ×${peak / e0}`);
    joint.anchors(anchors);
    const gap = Math.hypot(anchors[3] - anchors[0], anchors[4] - anchors[1], anchors[5] - anchors[2]);
    const q = w.bodies.rot, u = rotate(q.subarray(4 * a, 4 * a + 4), xa), v = rotate(q.subarray(4 * b, 4 * b + 4), xb);
    const error = Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]);
    assert.ok(gap < 1e-4 && error < 1e-4, `gap ${gap} m, axis difference ${error}`);
  });
}

// A 400-tonne body turns about Z. The 2.75 g partner can turn but cannot
// translate. Their anchor block has full rank despite the mass disparity.
// The lighter and heavier controls straddle the old relative rank cutoff.
for (const factor of [0.1, 1, 10]) {
  test(`seed-7 hinge #2004 keeps the anchor and energy bounded at mass factor ${factor}`, () => {
    const { w, a, b, joint, xa, xb } = seed7Hinge(89361, factor);
    checkLockedHinge(w, a, b, joint, xa, xb);
  });
}

// The two largest final regressions in the seed-1 sweep of 1,500 hinge
// pairs (box masses 1..1,000 kg, zero gravity, sleep off). Keep the exact
// initial conditions so this test runs independently of the generator.
test('locked hinge #1397 keeps its axis and anchor together without adding energy', () => {
  const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
  const qa = [-0.6708026207377876, -0.500839295125186, -0.2620809623171209, 0.4801014618398434];
  const qb = [0.23997316922062586, 0.6683214186432418, 0.5935958655460262, -0.3786862921252333];
  const axis = [-0.8609798347920326, -0.38797116713733376, -0.32892567177339577];
  const a = w._createBody({
    shape: S.boxShape(0.4186141466023401, 0.7480789449298755, 0.29780729038175197), mass: 365.60442108752306,
    locks: LOCK_TX | LOCK_TY | LOCK_RZ, quaternion: qa,
    velocity: [-0.19416070822626352, -0.9260109504684806, 0.8955918741412461],
    angularVelocity: [0.4309063469991088, 0.3989581698551774, -1.6929146274924278],
  });
  const b = w._createBody({
    shape: S.boxShape(0.39140699873678386, 0.6489281015936286, 0.9096388934878632), mass: 5.375555134268259,
    locks: LOCK_TX | LOCK_TY | LOCK_TZ | LOCK_RX, quaternion: qb, position: [1.2058435482904315, -0.129377034958452, 0.5036112028174102],
    velocity: [-0.21201810846105218, 0.7500736289657652, 0.4482700559310615],
    angularVelocity: [1.974655327387154, -1.7305270787328482, -0.2551724864169955],
  });
  const joint = createJoint(w, { type: 'hinge', bodyA: obj(w, a), bodyB: obj(w, b), axis,
    anchor: [0.42005345365032554, 0.30097631900571287, -0.18742494215257466] });
  checkLockedHinge(w, w.slotOf(a), w.slotOf(b), joint, localAxis(qa, axis), localAxis(qb, axis));
});

test('locked hinge #392 keeps its axis and anchor together without adding energy', () => {
  const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
  const qa = [-0.3653156860626479, 0.5281115176308864, -0.4727572187161182, 0.6034428611011812];
  const qb = [0.19727140327314724, 0.36633030089998, -0.7154171516422535, 0.5613059800405287];
  const axis = [0.25201037923547326, -0.9673651649758607, -0.02637055837138847];
  const a = w._createBody({
    shape: S.boxShape(0.9895941048394888, 0.17363285725004973, 0.5986780179198832), mass: 8.334394797230974,
    locks: LOCK_TX | LOCK_TZ | LOCK_RZ, quaternion: qa,
    velocity: [0.5035521849058568, 0.9716648627072573, -0.9110652538947761],
    angularVelocity: [0.5683913640677929, -1.2265929887071252, -0.3273363960906863],
  });
  const b = w._createBody({
    shape: S.boxShape(0.503551887255162, 0.4606343121733517, 0.2001744434470311), mass: 8.135461461388504,
    locks: LOCK_TZ | LOCK_RY, quaternion: qb, position: [-0.08471268159337342, -0.34271701122634113, -1.323981394059956],
    velocity: [0.5322131216526031, -0.10981100937351584, 0.6786640188656747],
    angularVelocity: [-0.32034006621688604, -1.2744308793917298, -0.4514431096613407],
  });
  const joint = createJoint(w, { type: 'hinge', bodyA: obj(w, a), bodyB: obj(w, b), axis,
    anchor: [-0.06055709102656692, -0.46307221485767514, -0.422596026211977] });
  checkLockedHinge(w, w.slotOf(a), w.slotOf(b), joint, localAxis(qa, axis), localAxis(qb, axis));
});

function checkLockedHinge(w: World, a: number, b: number, joint: Joint, xa: number[], xb: number[]): void {
  const anchors = new Float64Array(6), q = w.bodies.rot;
  const slots = [a, b], e0 = kinetic(w, slots);
  let peakGap = 0, peakTilt = 0, peakEnergy = e0;
  for (let i = 0; i < 600; i++) {
    w.fixedStep();
    joint.anchors(anchors);
    peakGap = Math.max(peakGap, Math.hypot(anchors[3] - anchors[0], anchors[4] - anchors[1], anchors[5] - anchors[2]));
    const u = rotate(q.subarray(4 * a, 4 * a + 4), xa), v = rotate(q.subarray(4 * b, 4 * b + 4), xb);
    const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    peakTilt = Math.max(peakTilt, Math.acos(Math.min(1, dot / (Math.hypot(...u) * Math.hypot(...v)))));
    peakEnergy = Math.max(peakEnergy, kinetic(w, slots));
  }
  const result = `gap ${peakGap} m, tilt ${peakTilt} rad, energy ×${peakEnergy / e0}`;
  assert.ok(peakGap < 0.001 && peakTilt < 0.001 && peakEnergy <= 1.001 * e0, result);
}
