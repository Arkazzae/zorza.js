import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S, axisAngle, ground, run, pos, slot } from './helpers.ts';
import { stack, pyramid, chain, ragdoll } from '../../src/physics/builders.ts';
import { CharacterController } from '../../src/physics/character.ts';
import { debugDraw, DEBUG_AABBS, DEBUG_CONTACTS, DEBUG_JOINTS, DEBUG_SHAPES } from '../../src/physics/debug-draw.ts';
import { triangleMesh } from '../../src/physics/mesh-builder.ts';
import { heightfield } from '../../src/physics/heightfield.ts';

test('builders: stack, pyramid and chain', () => {
  const w = new World();
  ground(w);
  const s = stack(w, S.boxShape(0.4, 0.4, 0.4), 6, [3, 0, 0], 0.2);
  const p = pyramid(w, 10, 0.25, [0, 0, 0]);
  assert.equal(s.length, 6);
  assert.equal(p.length, 55);
  const c = chain(w, { start: [-3, 4, 0], direction: [0, -1, 0], links: 12, linkRadius: 0.02, linkHalfLength: 0.05 });
  assert.equal(c.bodies.length, 12);
  assert.equal(c.joints.length, 12);
  run(w, 300);
  assert.ok(Math.abs(pos(w, s[5])[1] - (0.2 + 5 * 0.4)) < 0.01, 'stack stands');
  assert.ok(Math.abs(pos(w, p[54])[1] - (0.25 + 9 * 0.5)) < 0.01, 'pyramid stands');
  const a = [0, 0, 0, 0, 0, 0];
  for (const j of c.joints) { w.getJointAnchors(j, a); assert.ok(Math.hypot(a[3] - a[0], a[4] - a[1], a[5] - a[2]) < 2e-3); }
});

test('ragdoll falls onto the ground and comes to rest in one piece', () => {
  const w = new World();
  ground(w);
  const rd = ragdoll(w, [0, 0.5, 0]);
  w.applyImpulse(rd.bodies.torso, 30, 0, 10);
  let maxSpeed = 0;
  run(w, 600, () => { for (const b of Object.values(rd.bodies)) maxSpeed = Math.max(maxSpeed, Math.hypot(w.bodies.vel[6 * slot(w, b)], w.bodies.vel[6 * slot(w, b) + 1], w.bodies.vel[6 * slot(w, b) + 2])); });
  assert.ok(maxSpeed < 12, `parts reached ${maxSpeed} m/s`);
  const a = [0, 0, 0, 0, 0, 0];
  for (const j of rd.joints) { w.getJointAnchors(j, a); assert.ok(Math.hypot(a[3] - a[0], a[4] - a[1], a[5] - a[2]) < 0.02, `joint gap ${Math.hypot(a[3] - a[0], a[4] - a[1], a[5] - a[2])}`); }
  for (const b of Object.values(rd.bodies)) assert.ok(pos(w, b)[1] > 0 && pos(w, b)[1] < 1, 'lying on the ground');
  assert.ok(Object.values(rd.bodies).every(b => !w.isAwake(b)), 'ragdoll fell asleep');
});

test('character controller walks, slides along walls, climbs steps and slopes', () => {
  const w = new World();
  ground(w);
  w.createBody({ type: 'static', shape: S.boxShape(0.2, 2, 6), position: [2, 1, 0] });                 // wall at x = 2
  w.createBody({ type: 'static', shape: S.boxShape(1, 0.2, 1), position: [-2, 0.1, 0] });           // 0.2 m step
  w.createBody({ type: 'static', shape: S.boxShape(1, 0.8, 1), position: [-2, 0.4, 3] });           // 0.8 m ledge
  const ch = new CharacterController(w, { radius: 0.3, halfHeight: 0.6, position: [0, 0.91, 0], stepHeight: 0.3 });
  const dt = 1 / 60;
  const walk = (vx: number, vz: number, steps: number): void => { for (let i = 0; i < steps; i++) { ch.move(vx * dt, -9.81 * dt * dt * 10, vz * dt, dt); w.step(dt); } };
  walk(0, 0, 10);
  assert.ok(ch.grounded, 'grounded on flat ground');
  assert.ok(Math.abs(ch.position[1] - 0.91) < 0.02, `height ${ch.position[1]}`);
  // Into the wall diagonally: blocked in x, keeps moving in z.
  walk(3, 1, 60);
  assert.ok(ch.position[0] < 2 - 0.1 - 0.3 + 0.02 && ch.position[0] > 1.5, `x ${ch.position[0]}`);
  assert.ok(ch.position[2] > 0.8, `slid along the wall to z ${ch.position[2]}`);
  // Back and onto the 0.2 m step.
  ch.setPosition(-0.5, 0.91, 0);
  walk(-2, 0, 40);
  assert.ok(ch.position[1] > 0.91 + 0.15, `climbed the step: y ${ch.position[1]}`);
  // A 0.8 m ledge is too high.
  ch.setPosition(-0.5, 0.91, 3);
  walk(-2, 0, 60);
  assert.ok(ch.position[0] > -1.5 + 0.3 - 0.05, `stopped at the ledge: x ${ch.position[0]}`);
  // Pushes a dynamic box.
  ch.setPosition(0, 0.91, -1.5);
  const box = w.createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0.8, 0.2, -1.5], density: 100 });
  walk(1.5, 0, 90);
  assert.ok(pos(w, box)[0] > 1.0, `box pushed to ${pos(w, box)[0]}`);
});

test('a falling character slides down an unwalkable slope instead of hovering', () => {
  const w = new World();
  ground(w);
  w.createBody({ type: 'static', shape: S.boxShape(8, 0.2, 4), position: [0, 2, 0], rotation: axisAngle(0, 0, 1, Math.PI / 3) });
  const ch = new CharacterController(w, { radius: 0.3, halfHeight: 0.6, position: [-0.8, 4.5, 0], maxSlope: 0.8 });
  const dt = 1 / 60;
  let vy = 0;
  run(w, 120, () => {
    vy = ch.grounded ? 0 : vy - 9.81 * dt;
    ch.move(0, vy * dt, 0, dt);
  });
  assert.ok(ch.position[0] < -1, `slid downhill to x=${ch.position[0]}`);
  assert.ok(ch.grounded && Math.abs(ch.position[1] - 0.91) < 0.02, `grounded at y=${ch.position[1]}`);
});

test('stepHeight bounds ledges independently of the capsule radius', () => {
  for (const [stepHeight, ledge, climbs] of [[0, 0.02, false], [0.1, 0.1, true], [0.1, 0.11, false],
    [0.3, 0.3, true], [0.3, 0.31, false]] as const) {
    const w = new World();
    ground(w);
    w.createBody({ type: 'static', shape: S.boxShape(4, ledge, 4), position: [3, ledge * 0.5, 0] });
    const ch = new CharacterController(w, { radius: 0.3, halfHeight: 0.6, position: [0, 0.91, 0], stepHeight });
    const dt = 1 / 60;
    let vy = 0;
    run(w, 60, () => {
      vy = ch.grounded ? 0 : vy - 9.81 * dt;
      ch.move(4 * dt, vy * dt, 0, dt);
    });
    assert.equal(ch.position[0] > 1.5, climbs, `stepHeight ${stepHeight}, ledge ${ledge}, x=${ch.position[0]}`);
  }
});

test('horizontal input with gravity walks up a gentle ramp and stops at a steep one', () => {
  for (const stepHeight of [0, 0.3]) for (const [angle, plane] of [[Math.PI / 9, false], [Math.PI / 9, true], [Math.PI / 3, false], [Math.PI / 3, true]] as const) {
    const w = new World();
    ground(w);
    if (plane) w.createBody({ type: 'static', shape: S.halfSpace(-Math.sin(angle), Math.cos(angle), 0, -3 * Math.sin(angle)) });
    else w.createBody({ type: 'static', shape: S.boxShape(8, 0.2, 4), position: [3, -0.2, 0], rotation: axisAngle(0, 0, 1, angle) });
    const ch = new CharacterController(w, { radius: 0.3, halfHeight: 0.6, position: [0, 0.91, 0], stepHeight });
    const dt = 1 / 60;
    run(w, 70, () => ch.move(4 * dt, -9.81 * dt * dt, 0, dt));
    if (angle < 0.8) assert.ok(ch.position[1] > 1.2, `walked up the ramp: y=${ch.position[1]}`);
    else assert.ok(ch.position[1] < 0.94 && ch.position[0] < 3.2, `blocked by steep ramp: ${ch.position}`);
  }
});

test('debug draw writes lines for every shape kind and respects the buffer', () => {
  const w = new World();
  ground(w);
  w.createBody({ type: 'static', shape: S.halfSpace(0, 1, 0, -1) });
  const shapes = [S.sphereShape(0.2), S.boxShape(0.4, 0.2, 0.6, 0.02), S.capsuleShape(0.1, 0.4), S.cylinderShape(0.2, 0.2), S.convexHull([0.2, 0, 0, -0.2, 0, 0, 0, 0.2, 0, 0, 0, 0.2, 0, 0, -0.2, 0.1, -0.2, 0.1])];
  const bodies = shapes.map((shape, i) => w.createBody({ shape, position: [i - 2, 0.5, 0] }));
  w.createJoint({ type: 'ball', bodyA: bodies[0], bodyB: bodies[1], anchor: [-1.5, 0.5, 0] });
  w.createBody({ type: 'static', shape: triangleMesh([0, 0, 0, 1, 0, 0, 0, 0, 1], [0, 2, 1]), position: [5, 0, 0] });
  w.createBody({ type: 'static', shape: heightfield(3, 3, [0, 0, 0, 0, 1, 0, 0, 0, 0], 1, 1), position: [7, 0, 0] });
  run(w, 30);
  const out = new Float32Array(6 * 5000), colors = new Uint32Array(5000);
  const n = debugDraw(w, out, colors, DEBUG_SHAPES | DEBUG_AABBS | DEBUG_CONTACTS | DEBUG_JOINTS);
  assert.ok(n > 300 && n < 5000, `${n} segments`);
  for (let i = 0; i < 6 * n; i++) assert.ok(Number.isFinite(out[i]));
  assert.ok(colors.subarray(0, n).some(c => c !== 0));
  // A small buffer is filled without overflow.
  const small = new Float32Array(6 * 10);
  assert.equal(debugDraw(w, small), 10);
});
