import { test } from 'node:test';
import { createJoint, type Joint } from '../../src/physics/joints.ts';
import assert from 'node:assert/strict';
import { World, H, S, obj, run, pos, axisAngle, slot } from './helpers.ts';
import { EVENT_JOINT_BREAK } from '../../src/physics/events.ts';

function anchorError(w: World, j: Joint): number {
  const a = [0, 0, 0, 0, 0, 0];
  j.anchors(a);
  return Math.hypot(a[3] - a[0], a[4] - a[1], a[5] - a[2]);
}

function energy(w: World, body: number): number {
  const b = slot(w, body);
  const B = w.bodies, v = B.vel, o = 6 * b;
  const m = B.mass[b];
  const I = B.inertia.subarray(6 * b, 6 * b + 6);
  // Rotational energy with the body-frame inertia: ω_body = Rᵀω.
  const q = B.rot.subarray(4 * b, 4 * b + 4);
  const [x, y, z, s] = q;
  const R = [1 - 2 * (y * y + z * z), 2 * (x * y - s * z), 2 * (x * z + s * y), 2 * (x * y + s * z), 1 - 2 * (x * x + z * z), 2 * (y * z - s * x), 2 * (x * z - s * y), 2 * (y * z + s * x), 1 - 2 * (x * x + y * y)];
  const wb = [0, 1, 2].map(r => R[r] * v[o + 3] + R[3 + r] * v[o + 4] + R[6 + r] * v[o + 5]);
  const Iw = [I[0] * wb[0] + I[3] * wb[1] + I[4] * wb[2], I[3] * wb[0] + I[1] * wb[1] + I[5] * wb[2], I[4] * wb[0] + I[5] * wb[1] + I[2] * wb[2]];
  return 0.5 * m * (v[o] ** 2 + v[o + 1] ** 2 + v[o + 2] ** 2) + 0.5 * (wb[0] * Iw[0] + wb[1] * Iw[1] + wb[2] * Iw[2]) + m * 9.81 * B.pos[3 * b + 1];
}

test('pendulum: period matches the physical pendulum and energy drift is small', () => {
  const w = new World({ enableSleep: false });
  const pivot = w.staticBody().id;
  const L = 1, r = 0.05, theta0 = 0.1;
  const bob = w._createBody({ shape: S.sphereShape(r), position: [L * Math.sin(theta0), 2 - L * Math.cos(theta0), 0] });
  const j = createJoint(w, { type: 'ball', bodyA: obj(w, pivot), bodyB: obj(w, bob), anchor: [0, 2, 0] });
  const e0 = energy(w, bob);
  const crossings: number[] = [];
  let prevX = pos(w, bob)[0];
  const dt = w.config.timestep;
  let maxErr = 0;
  run(w, 600, i => {
    const x = pos(w, bob)[0];
    if (prevX > 0 && x <= 0) crossings.push((i + prevX / (prevX - x)) * dt);
    prevX = x;
    maxErr = Math.max(maxErr, anchorError(w, j));
  });
  const periods = crossings.slice(1).map((t, k) => t - crossings[k]);
  const T = periods.reduce((a, b) => a + b, 0) / periods.length;
  // Physical pendulum (sphere about the pivot) with the finite-amplitude correction.
  const expected = 2 * Math.PI * Math.sqrt((L * L + 0.4 * r * r) / (9.81 * L)) * (1 + theta0 * theta0 / 16);
  assert.ok(periods.length >= 3);
  assert.ok(Math.abs(T - expected) / expected < 0.005, `period ${T} vs ${expected}`);
  const e1 = energy(w, bob);
  const swing = w.bodies.mass[slot(w, bob)] * 9.81 * L * (1 - Math.cos(theta0));
  assert.ok(Math.abs(e1 - e0) / swing < 0.05, `energy drift ${((e1 - e0) / swing * 100).toFixed(2)} % of the swing energy over ${periods.length} periods`);
  assert.ok(maxErr < 1e-3, `anchor error ${maxErr}`);
});

test('hinge and cone limits follow the integrated rotation within a fixed step', () => {
  // At 4 rad/s the first 50 ms turns the body by about 0.2 rad. A 0.3 rad
  // limit leaves only 0.1 rad for the next 50 ms. No projection can hide a stale angle.
  for (const contactMode of ['rigid', 'soft', 'ngs'] as const) {
    for (const kind of ['hinge', 'twist', 'swing'] as const) {
      const substeps = contactMode === 'ngs' ? 2 : 1;
      const w = new World({ gravity: [0, 0, 0], timestep: 0.05 * substeps, collisionSubsteps: 1,
        contactMode, substeps, iterations: 2, jointPasses: 0, jointSubstepProjection: 0, jointIterations: 0 });
      const spin = kind === 'swing' ? 'y' : 'x';
      const body = w.createBody({ shape: S.sphereShape(0.5), angularVelocity: spin === 'y' ? [0, 4, 0] : [4, 0, 0] });
      createJoint(w, { type: kind === 'hinge' ? 'hinge' : 'cone', bodyA: w.staticBody(), bodyB: body,
        axis: [1, 0, 0], lower: -0.3, upper: 0.3, coneAngle: 0.3, twistLower: -0.3, twistUpper: 0.3 });
      w.fixedStep();
      const q = body.quaternion, angle = 2 * Math.atan2(q[spin], q.w), speed = body.angularVelocity[spin];
      const label = `${contactMode} ${kind}: angle ${angle}, speed ${speed}`;
      // NGS integrates a second time. Rigid and soft relax velocity after the first integration.
      assert.ok(Math.abs(angle - (substeps === 2 ? 0.3 : 0.2)) < 0.001, label);
      assert.ok(Math.abs(speed - 2) < 0.02, label);
    }
  }
});

test('hinge: limits hold and the motor reaches its speed', () => {
  const w = new World({ enableSleep: false });
  const post = w.staticBody().id;
  const door = w._createBody({ shape: S.boxShape(0.8, 1.6, 0.04), position: [0.4, 1, 0], density: 600 });
  const j = createJoint(w, { type: 'hinge', bodyA: obj(w, post), bodyB: obj(w, door), anchor: [0, 1, 0], axis: [0, 1, 0], lower: -0.5, upper: 0.5, enableMotor: true, motorSpeed: 2, maxMotorForce: 500 });
  let maxAngle = -Infinity, minAngle = Infinity, maxErr = 0;
  run(w, 240, () => { const a = j.value; maxAngle = Math.max(maxAngle, a); minAngle = Math.min(minAngle, a); maxErr = Math.max(maxErr, anchorError(w, j)); });
  assert.ok(maxAngle < 0.5 + 0.02, `upper limit exceeded: ${maxAngle}`);
  assert.ok(maxAngle > 0.45, `motor did not drive to the limit: ${maxAngle}`);
  assert.ok(maxErr < 1e-3, `anchor error ${maxErr}`);
  // The door axis stays vertical.
  const q = w.bodies.rot.subarray(4 * slot(w, door), 4 * slot(w, door) + 4);
  assert.ok(Math.abs(q[0]) < 1e-3 && Math.abs(q[2]) < 1e-3, `door tilted ${Array.from(q)}`);
  // Reverse the motor: it reaches the lower limit; without limits it spins at the motor speed.
  j.setMotor(-2, 500);
  run(w, 240, () => { minAngle = Math.min(minAngle, j.value); });
  assert.ok(minAngle > -0.52 && minAngle < -0.45, `lower limit ${minAngle}`);
  j.setLimits(0, 0, false);
  j.setMotor(3, 500);
  run(w, 120);
  assert.ok(Math.abs(w.bodies.vel[6 * slot(w, door) + 4] - 3) < 0.01, `motor speed ${w.bodies.vel[6 * slot(w, door) + 4]}`);
});

test('slider: moves only along its axis, limits hold, motor drives', () => {
  const w = new World({ enableSleep: false });
  const rail = w.staticBody().id;
  const cart = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0, 1, 0] });
  const j = createJoint(w, { type: 'slider', bodyA: obj(w, rail), bodyB: obj(w, cart), anchor: [0, 1, 0], axis: [0, 1, 0], lower: -0.2, upper: 0.3 });
  run(w, 120);
  // Gravity pulls it to the lower limit.
  assert.ok(Math.abs(j.value + 0.2) < 2e-3, `rests at ${j.value}`);
  const p = pos(w, cart);
  assert.ok(Math.abs(p[0]) < 1e-6 && Math.abs(p[2]) < 1e-6);
  j.setMotor(0.5, 1000);
  const t0 = j.value;
  run(w, 30);
  const speed = (j.value - t0) / 0.5;
  assert.ok(Math.abs(speed - 0.5) < 0.05, `motor speed ${speed}`);
  run(w, 120);
  assert.ok(Math.abs(j.value - 0.3) < 2e-3, `upper limit ${j.value}`);
  const q = w.bodies.rot.subarray(4 * slot(w, cart), 4 * slot(w, cart) + 4);
  assert.ok(Math.abs(q[0]) + Math.abs(q[1]) + Math.abs(q[2]) < 1e-4, 'slider must not rotate');
});

test('fixed joint holds a cantilever under load', () => {
  const w = new World({ enableSleep: false });
  const wall = w.staticBody().id;
  const beam = w._createBody({ shape: S.boxShape(1, 0.1, 0.1), position: [0.5, 1, 0], density: 2000 });
  const weight = w._createBody({ shape: S.boxShape(0.1, 0.1, 0.1), position: [0.95, 1.1, 0], density: 8000 });
  const j = createJoint(w, { type: 'fixed', bodyA: obj(w, wall), bodyB: obj(w, beam), anchor: [0, 1, 0] });
  run(w, 300);
  assert.ok(anchorError(w, j) < 1e-3, `anchor error ${anchorError(w, j)}`);
  const q = w.bodies.rot.subarray(4 * slot(w, beam), 4 * slot(w, beam) + 4);
  const angle = 2 * Math.asin(Math.min(1, Math.hypot(q[0], q[1], q[2])));
  assert.ok(angle < 0.01, `beam rotated ${angle} rad`);
  void weight;
});

test('a fixed joint holds a thin rod lying along a diagonal, up to length over width 1e4', () => {
  // A rod's inverse inertia has eigenvalues near (1, e, e) with e = 2·(w/L)²:
  // positive definite, but from L/w 1200 (along (1, 1, 1)) the determinant test
  // of 38795c5f called its angular block singular, dropped a real direction and
  // the rod flew off (anchor gap 1e162 m). The solve before that commit holds it
  // at 1.4e-5 rad and 4.2e-6 m along (1, 1, 1), 1.0e-5 rad and 3.1e-6 m along (1, 2, 3).
  for (const dir of [[1, 1, 1], [1, 2, 3]]) {
    const l = Math.hypot(dir[0], dir[1], dir[2]), n = dir.map(v => v / l);
    // Shortest rotation from +z (the rod's length) to n.
    const q = [-n[1], n[0], 0, 1 + n[2]], ql = Math.hypot(...q);
    for (const aspect of [100, 1200, 1400, 3000, 1e4]) {
      const w = new World({ enableSleep: false });
      const post = w._createBody({ type: 'static', shape: S.sphereShape(0.05), position: [0, 3, 0] });
      const rod = w._createBody({ shape: S.boxShape(1 / aspect, 1 / aspect, 1), position: [n[0] / 2, 3 + n[1] / 2, n[2] / 2], quaternion: q.map(v => v / ql) });
      const j = createJoint(w, { type: 'fixed', bodyA: obj(w, post), bodyB: obj(w, rod), anchor: [0, 3, 0] });
      const q0 = [0, 0, 0, 1], qq = [0, 0, 0, 1];
      H(w).getRotation(rod, q0);
      let turn = 0, gap = 0;
      run(w, 240, () => {
        H(w).getRotation(rod, qq);
        turn = Math.max(turn, 2 * Math.acos(Math.min(1, Math.abs(q0[0] * qq[0] + q0[1] * qq[1] + q0[2] * qq[2] + q0[3] * qq[3]))));
        gap = Math.max(gap, anchorError(w, j));
      });
      assert.ok(turn < 1e-4, `along ${dir}, L/w ${aspect}: relative rotation ${turn} rad`);
      assert.ok(gap < 1e-4, `along ${dir}, L/w ${aspect}: anchor gap ${gap} m`);
    }
  }
});

test('distance joint keeps its length; spring oscillates at its frequency', () => {
  const w = new World({ enableSleep: false });
  const anchor = w.staticBody().id;
  const bob = w._createBody({ shape: S.sphereShape(0.05), position: [0.5, 1.5, 0] });
  const j = createJoint(w, { type: 'distance', bodyA: obj(w, anchor), bodyB: obj(w, bob), anchorA: [0, 2, 0], anchorB: [0.5, 1.5, 0] });
  const L = Math.hypot(0.5, 0.5);
  let maxErr = 0;
  run(w, 300, () => { maxErr = Math.max(maxErr, Math.abs(j.value - L)); });
  assert.ok(maxErr < 2e-3, `length error ${maxErr}`);

  // Spring in zero gravity: x(t) oscillates at ω = 2π·hertz (soft row relative to the body mass).
  const g = new World({ gravity: [0, 0, 0], enableSleep: false });
  const base = g.staticBody().id;
  const m = g._createBody({ shape: S.sphereShape(0.05), position: [0.6, 0, 0] });
  createJoint(g, { type: 'spring', bodyA: obj(g, base), bodyB: obj(g, m), anchorA: [0, 0, 0], anchorB: [0.6, 0, 0], length: 0.5, hertz: 2, dampingRatio: 0 });
  const xs: number[] = [];
  run(g, 240, () => xs.push(pos(g, m)[0] - 0.5));
  const cross: number[] = [];
  for (let i = 1; i < xs.length; i++) if (xs[i - 1] > 0 && xs[i] <= 0) cross.push(i);
  const T = (cross[cross.length - 1] - cross[0]) / (cross.length - 1) / 60;
  assert.ok(Math.abs(T - 0.5) / 0.5 < 0.05, `spring period ${T}`);
});

test('cone-twist: swing and twist stay within their limits', () => {
  const w = new World({ enableSleep: false });
  const top = w.staticBody().id;
  const arm = w._createBody({ shape: S.capsuleShape(0.05, 0.6), position: [0, 1.65, 0], angularVelocity: [4, 6, 3] });
  const j = createJoint(w, { type: 'cone', bodyA: obj(w, top), bodyB: obj(w, arm), anchor: [0, 2, 0], axis: [0, -1, 0], coneAngle: 0.4, twistLower: -0.3, twistUpper: 0.3 });
  let maxSwing = 0, maxTwist = 0, maxErr = 0;
  run(w, 300, () => {
    const q = w.bodies.rot.subarray(4 * slot(w, arm), 4 * slot(w, arm) + 4);
    // Arm axis (local y) against straight down.
    const y = 1 - 2 * (q[0] * q[0] + q[2] * q[2]);
    maxSwing = Math.max(maxSwing, Math.acos(Math.max(-1, Math.min(1, y))));
    maxTwist = Math.max(maxTwist, Math.abs(j.value));
    maxErr = Math.max(maxErr, anchorError(w, j));
  });
  assert.ok(maxSwing < 0.4 + 0.05, `swing ${maxSwing}`);
  assert.ok(maxTwist < 0.3 + 0.05, `twist ${maxTwist}`);
  assert.ok(maxErr < 2e-3, `anchor error ${maxErr}`);
});

test('a chain of 20 links stays together and settles', () => {
  const w = new World();
  const top = w.staticBody().id;
  const link = S.capsuleShape(0.015, 0.08);
  let prev = top;
  const joints: Joint[] = [], links: number[] = [];
  for (let i = 0; i < 20; i++) {
    // Links hang sideways at first, so the chain swings down.
    const b = w._createBody({ shape: link, position: [0.06 + i * 0.11, 3, 0], quaternion: axisAngle(0, 0, 1, Math.PI / 2), density: 7800, linearDamping: 0.3, angularDamping: 0.3 });
    joints.push(createJoint(w, { type: 'ball', bodyA: obj(w, prev), bodyB: obj(w, b), anchor: [i * 0.11, 3, 0] }));
    links.push(b);
    prev = b;
  }
  let maxErr = 0, maxSpeed = 0;
  run(w, 900, i => {
    if (i > 30) for (const j of joints) maxErr = Math.max(maxErr, anchorError(w, j));
    for (const b of links) maxSpeed = Math.max(maxSpeed, Math.hypot(w.bodies.vel[6 * slot(w, b)], w.bodies.vel[6 * slot(w, b) + 1], w.bodies.vel[6 * slot(w, b) + 2]));
  });
  assert.ok(maxErr < 5e-3, `largest joint gap ${maxErr}`);
  assert.ok(maxSpeed < 15, `chain exploded: ${maxSpeed} m/s`);
  // The chain never stretches beyond its length (20 × 0.11 m).
  const end = pos(w, links[19]);
  const reach = Math.hypot(end[0], end[1] - 3, end[2]);
  assert.ok(reach < 2.2 + 0.01, `chain end ${reach} m from the anchor`);
  assert.ok(end[1] < 3 - 1.5, 'the chain hangs below its anchor');
});

test('a joint breaks above its force threshold and reports it', () => {
  const w = new World({ enableSleep: false });
  const hook = w.staticBody().id;
  const light = w._createBody({ shape: S.boxShape(0.1, 0.1, 0.1), position: [0, 1, 0], density: 1000 });
  const heavy = w._createBody({ shape: S.boxShape(0.1, 0.1, 0.1), position: [1, 1, 0], density: 8000 });
  const weak = 20; // N
  const j1 = createJoint(w, { type: 'ball', bodyA: obj(w, hook), bodyB: obj(w, light), anchor: [0, 1.05, 0], breakForce: weak });
  const j2 = createJoint(w, { type: 'ball', bodyA: obj(w, hook), bodyB: obj(w, heavy), anchor: [1, 1.05, 0], breakForce: weak });
  let breaks = 0;
  for (let i = 0; i < 60; i++) { w.step(1 / 60); for (let e = 0; e < w.events.count; e++) if (w.events.type[e] === EVENT_JOINT_BREAK) { breaks++; assert.equal(w.events.colliderA[e], j2.id); } }
  assert.equal(breaks, 1);
  assert.ok(!j1.broken && j2.broken);
  assert.ok(pos(w, heavy)[1] < 0.9, 'the heavy box fell');
});

test('a cone joint corrects an existing swing or twist violation without motion', () => {
  // A contact can leave the orientation outside a limit with zero relative
  // velocity. The speculative velocity rows alone cannot undo that error.
  const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
  const a = w.staticBody().id, b = w._createBody({ shape: S.sphereShape(0.1) });
  const j = createJoint(w, { type: 'cone', bodyA: obj(w, a), bodyB: obj(w, b), anchor: [0, 0, 0], axis: [1, 0, 0],
    coneAngle: 0.4, twistLower: -0.2, twistUpper: 0.3 });
  const q = new Float64Array(4), v = new Float64Array(3);
  const violations = [
    axisAngle(0, 1, 0, 1.1), [0, 1, 0, 0], axisAngle(1, 0, 0, 1.2), axisAngle(1, 0, 0, -0.9),
  ];
  for (const rotation of violations) {
    H(w).setTransform(b, [0, 0, 0], rotation);
    run(w, 60);
    H(w).getRotation(b, q);
    const swing = Math.acos(Math.max(-1, 1 - 2 * (q[1] ** 2 + q[2] ** 2))), twist = j.value;
    assert.ok(swing <= 0.400001, `swing ${swing}`);
    assert.ok(twist >= -0.200001 && twist <= 0.300001, `twist ${twist}`);
    H(w).getAngularVelocity(b, v);
    assert.equal(Math.hypot(...v), 0);
  }
});

test('cone swing and twist return within limits without pulling a long arm off its pivot', () => {
  for (const swing of [true, false]) {
    const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
    const a = w.staticBody().id, b = w._createBody({ shape: S.boxShape(0.3, 0.2, 0.25), position: swing ? [1, 0, 0] : [0, 1, 0] });
    const j = createJoint(w, { type: 'cone', bodyA: obj(w, a), bodyB: obj(w, b), anchor: [0, 0, 0], axis: [1, 0, 0],
      coneAngle: 0.4, twistLower: -0.2, twistUpper: 0.3 });
    // Rotate around the pivot. Initially only the angular row is violated.
    const s = Math.sin(1.1), c = Math.cos(1.1);
    H(w).setTransform(b, swing ? [c, s, 0] : [0, c, s], swing ? axisAngle(0, 0, 1, 1.1) : axisAngle(1, 0, 0, 1.1));
    let peak = anchorError(w, j);
    assert.ok(peak < 1e-12);
    run(w, 300, () => { peak = Math.max(peak, anchorError(w, j)); });
    const q = new Float64Array(4);
    H(w).getRotation(b, q);
    const angle = swing ? Math.acos(1 - 2 * (q[1] ** 2 + q[2] ** 2)) : j.value;
    assert.ok(Math.abs(angle - (swing ? 0.4 : 0.3)) < 1e-6, `final angle ${angle} rad`);
    assert.ok(peak < 1e-5, `peak gap ${peak} m`);
  }
});
