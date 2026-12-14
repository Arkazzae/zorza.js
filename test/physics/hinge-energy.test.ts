import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S } from './helpers.ts';
import { LOCK_TX, LOCK_TY, LOCK_RX, LOCK_RZ } from '../../src/physics/store.ts';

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
  const a = w.createBody({ shape: S.boxShape(0.2, 0.5, 0.44), mass: 18, angularVelocity: [1.9, 1.2, 1.8] });
  const b = w.createBody({ shape: S.boxShape(0.35, 0.36, 0.97), mass: 28, position: [0, -0.4, -1.4], angularVelocity: [1.7, 0, 0.5] });
  w.createJoint({ type: 'hinge', bodyA: a, bodyB: b, anchor: [0, 0.2, -0.3], axis });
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
  const a = w.createBody({ shape: S.boxShape(0.6, 0.3, 0.2), angularVelocity: [0.5, -0.3, 0.4] });
  const b = w.createBody({ shape: S.boxShape(0.5, 0.25, 0.4), position: [0.6, 0, 0], rotation: [0.6 * h, 0.8 * h, 0, c], locks: LOCK_RZ, angularVelocity: [0.2, 0.4, -0.3] });
  w.createJoint({ type: 'hinge', bodyA: a, bodyB: b, anchor: [0.3, 0, 0], axis: [0, 1, 0] });
  const slots = [w.slotOf(a), w.slotOf(b)];
  const e0 = kinetic(w, slots);
  let max = e0;
  for (let i = 0; i < 600; i++) { w.fixedStep(); max = Math.max(max, kinetic(w, slots)); }
  assert.ok(max < 1.01 * e0, `kinetic energy grew x${(max / e0).toFixed(2)}`);
});

test('a hinge between a body locked TX|RX|RZ and one locked TY|RX stays aligned', () => {
  // Both bodies lock world X. The hinge axis has a component along that axis.
  const axis = [-0.2446, 0.9695, 0.0185];
  const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
  const a = w.createBody({ shape: S.boxShape(0.64, 0.63, 0.47), mass: 2.674, locks: LOCK_TX | LOCK_RX | LOCK_RZ, linearVelocity: [0.87, -0.71, 0.41], angularVelocity: [1.71, -1.1, -0.26] });
  const b = w.createBody({ shape: S.boxShape(0.94, 0.63, 0.53), position: [0.4, -1.13, 0.09], mass: 786.6, locks: LOCK_TY | LOCK_RX, linearVelocity: [-0.22, 0.85, -0.07], angularVelocity: [-1.08, -0.97, -1.66] });
  w.createJoint({ type: 'hinge', bodyA: a, bodyB: b, anchor: [0.1, -0.22, -0.19], axis });
  const B = w.bodies, sa = w.slotOf(a), sb = w.slotOf(b);
  const rotate = (q: ArrayLike<number>, v: number[]): number[] => {
    const [x, y, z, s] = [q[0], q[1], q[2], q[3]];
    const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
    return [v[0] + s * tx + (y * tz - z * ty), v[1] + s * ty + (z * tx - x * tz), v[2] + s * tz + (x * ty - y * tx)];
  };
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
  let prev = w.createBody({ type: 'static', shape: S.sphereShape(0.05), position: [0, 4, 0] });
  const joints: number[] = [];
  for (let i = 0; i < 8; i++) {
    const b = w.createBody({ shape: S.boxShape(0.5, 0.4, 0.05), mass: i === 7 ? 10 : 2,
      position: [0.5 * i + 0.25, 4, 0], linearDamping: 0.5, angularDamping: 0.5 });
    joints.push(w.createJoint({ type: 'hinge', bodyA: prev, bodyB: b, anchor: [0.5 * i, 4, 0], axis: [0.3, -0.8, 0.52] }));
    prev = b;
  }
  for (let i = 0; i < 600; i++) w.fixedStep();
  const an = new Float64Array(6);
  for (const j of joints) {
    w.getJointAnchors(j, an);
    const gap = Math.hypot(an[3] - an[0], an[4] - an[1], an[5] - an[2]);
    // The old warm start held the worst gap at 0.4384 mm after ten seconds.
    assert.ok(gap <= 1.05 * 0.0004384, `joint ${j}: anchor gap ${gap} m`);
  }
});
