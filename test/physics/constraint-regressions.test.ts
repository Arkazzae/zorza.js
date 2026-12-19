import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_JOINT_BREAK } from '../../src/physics/events.ts';
import { createJoint } from '../../src/physics/joints.ts';
import { heightfield } from '../../src/physics/mesh-builder.ts';
import { World, H, S, obj, run, pos, slot } from './helpers.ts';

const free = { gravity: [0, 0, 0], enableSleep: false, substeps: 1, collisionSubsteps: 1 };

for (const type of ['hinge', 'slider'] as const) {
  for (const drive of ['motor', 'lower', 'upper'] as const) {
    test(type + ' releases the last ' + drive + ' impulse when disabled', () => {
      const w = new World(free);
      const b = w._createBody({ shape: S.sphereShape(0.5), density: 1 });
      const j = createJoint(w, { type, bodyA: w.staticBody(), bodyB: obj(w, b) });
      const offset = 6 * slot(w, b) + (type === 'hinge' ? 3 : 0);
      if (drive === 'motor') j.setMotor(10, 1);
      else {
        j.setLimits(0, 0);
        const speed = drive === 'lower' ? -1 : 1;
        if (type === 'hinge') H(w).setAngularVelocity(b, speed, 0, 0);
        else H(w).setLinearVelocity(b, speed, 0, 0);
      }
      w.fixedStep();
      const speed = w.bodies.vel[offset];
      if (drive === 'motor') {
        assert.ok(speed > 0);
        j.setMotor(10, 1, false);
      } else {
        assert.ok(Math.abs(speed) < 1e-8);
        j.setLimits(0, 0, false);
      }
      run(w, 6);
      assert.ok(Math.abs(w.bodies.vel[offset] - speed) < 1e-8);
    });
  }
}

test('disabling a stretched spring preserves its release speed', () => {
  const w = new World(free);
  const b = w._createBody({ shape: S.sphereShape(0.1), position: [2, 0, 0] });
  const j = createJoint(w, { type: 'spring', bodyA: w.staticBody(), bodyB: obj(w, b),
    anchorA: [0, 0, 0], anchorB: [2, 0, 0], length: 1 });
  w.fixedStep();
  const offset = 6 * slot(w, b), speed = w.bodies.vel[offset];
  assert.ok(speed < 0);
  j.setSpring(0, 0);
  run(w, 4);
  assert.ok(Math.abs(w.bodies.vel[offset] - speed) < 1e-8);
});

for (const mode of ['disabled', 'soft'] as const) {
  test('rigid distance releases its limit impulses when ' + mode, () => {
    const w = new World(free);
    const b = w.createBody({ shape: S.sphereShape(0.1), position: [2, 0, 0], velocity: [1, 0, 0] });
    const j = createJoint(w, { type: 'distance', bodyA: w.staticBody(), bodyB: b,
      anchorA: [0, 0, 0], anchorB: [2, 0, 0], length: 2 });
    w.fixedStep();
    assert.ok(Math.abs(w.bodies.vel[6 * slot(w, b)]) < 1e-8);
    if (mode === 'disabled') {
      j.setLimits(2, 2, false);
      H(w).setLinearVelocity(b.id, 1, 0, 0);
    } else j.setSpring(2, 0.3);
    run(w, 4);
    assert.ok(Math.abs(w.bodies.vel[6 * slot(w, b)] - (mode === 'disabled' ? 1 : 0)) < 1e-8);
  });
}

for (const type of ['static', 'kinematic'] as const) {
  for (const rule of ['mask', 'category', 'negative', 'positive', 'slider', 'connected'] as const) {
    test('CCD against a ' + type + ' wall respects ' + rule + ' filtering', () => {
      const w = new World(free);
      const group = rule === 'negative' ? -3 : rule === 'positive' ? 3 : 0;
      const wall = w.createBody({ type, shape: S.boxShape(0.01, 4, 4), group, category: 2, mask: rule === 'category' ? 2 : 1 });
      const ball = w.createBody({ shape: S.sphereShape(0.1), position: [-0.5, 0, 0], velocity: [90, 0, 0],
        ccd: true, group, mask: rule === 'mask' || rule === 'positive' ? 1 : 2 });
      if (rule === 'slider' || rule === 'connected') {
        createJoint(w, { type: 'slider', bodyA: wall, bodyB: ball, collideConnected: rule === 'connected' });
      }
      w.fixedStep();
      const x = pos(w, ball)[0];
      assert.ok(rule === 'positive' || rule === 'connected' ? x < 0 : x > 0.9, 'x = ' + x);
    });
  }
}

test('a recycled contact slot starts with no pending begin event or step impulse', () => {
  const contacts = new World().contacts;
  const k = contacts.alloc();
  contacts.stepImpulse[k] = 123;
  contacts.beginEvent[k] = 0;
  contacts.free(k);
  assert.equal(contacts.alloc(), k);
  assert.equal(contacts.beginEvent[k], -1);
  assert.equal(contacts.stepImpulse[k], 0);
});

for (const terrain of [false, true]) {
  test('sharp casts starting inside a ' + (terrain ? 'heightfield' : 'box') + ' use a fresh witness', () => {
    const w = new World();
    const shape = terrain ? heightfield(3, 3, new Float64Array(9), 2, 2) : S.boxShape(4, 1, 4);
    w.createBody({ type: 'static', shape, position: terrain ? [10, 0, 10] : [12, -0.5, 12] });
    for (const probe of [S.boxShape(0.6, 0.6, 0.6), S.cylinderShape(0.3, 0.6)]) {
      for (const x of [10.5, 13.5]) {
        w.shapeCast({ shape: probe, from: [x, 1, 12], to: [x, -1, 12] });
        const hit = w.shapeCast({ shape: probe, from: [11.4, 0.15, 11.7], to: [11.4, -1, 11.7] });
        assert.ok(hit && hit.distance === 0 && hit.startsOverlapping);
        assert.ok(Math.abs(hit.point[0] - 11.4) <= 0.301 && Math.abs(hit.point[2] - 11.7) <= 0.301, String(hit.point));
        if (terrain) assert.ok(Math.abs(hit.point[1]) < 1e-9);
      }
    }
  });
}

for (const planar of ['xy', 'xz', 'yz'] as const) {
  test('rolling resistance slows the available angular axis in ' + planar, () => {
    const up = planar === 'xz' ? 2 : 1, spin = planar === 'xy' ? 2 : planar === 'xz' ? 1 : 0;
    const axis = (i: number, x: number) => [i === 0 ? x : 0, i === 1 ? x : 0, i === 2 ? x : 0];
    const w = new World({ gravity: axis(up, -10), enableSleep: false });
    w.createBody({ type: 'static', shape: S.halfSpace(0, up === 1 ? 1 : 0, up === 2 ? 1 : 0, 0), friction: 0 });
    const b = w.createBody({ shape: S.sphereShape(0.5), position: axis(up, 0.5), angularVelocity: axis(spin, 5),
      planar, rollingResistance: 0.05, friction: 0 });
    run(w, 30);
    const v = [0, 0, 0];
    H(w).getAngularVelocity(b.id, v);
    assert.ok(v[spin] >= 0 && v[spin] < 4, String(v));
  });
}

for (const mode of ['transverse', 'motor', 'twist', 'swing'] as const) {
  test(mode + ' can break a joint and reports the peak of the entire step', () => {
    const w = new World({ gravity: [0, 0, 0] });
    const slider = mode === 'transverse' || mode === 'motor';
    const b = w.createBody({ shape: S.sphereShape(0.5), density: 1 });
    const j = createJoint(w, { bodyA: w.staticBody(), bodyB: b, type: slider ? 'slider' : 'cone',
      breakForce: slider ? 0.1 : Infinity, breakTorque: slider ? Infinity : 0.1, twistUpper: 0, coneAngle: 0.005 });
    if (mode === 'transverse') H(w).setLinearVelocity(b.id, 0, 1, 0);
    if (mode === 'motor') j.setMotor(10, 1);
    if (mode === 'twist') H(w).setAngularVelocity(b.id, 5, 0, 0);
    if (mode === 'swing') H(w).setAngularVelocity(b.id, 0, 5, 0);
    w.fixedStep();
    const peak = slider ? j.force : j.torque;
    assert.ok(j.broken && peak > 0.1);
    assert.equal(w.events.count, 1);
    assert.equal(w.events.type[0], EVENT_JOINT_BREAK);
    assert.equal(w.events.impulse[0], peak);
  });
}
