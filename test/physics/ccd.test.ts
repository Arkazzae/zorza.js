import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S, run, pos, axisAngle } from './helpers.ts';
import { triangleMesh } from '../../src/physics/mesh-builder.ts';

for (const ground of ['box', 'half-space'] as const) {
  test(`a CCD sphere slides while touching a static ${ground}`, () => {
    const w = new World();
    if (ground === 'box') {
      w.createBody({ type: 'static', shape: S.boxShape(40, 1, 40), position: [0, -0.5, 0], friction: 0 });
    } else {
      w.createBody({ type: 'static', shape: S.halfSpace(0, 1, 0, 0), friction: 0 });
    }
    const ball = w.createBody({ shape: S.sphereShape(0.1), position: [0, 0.1, 0], linearVelocity: [8, 0, 0], friction: 0, ccd: true });
    run(w, 60);
    const [x, y] = pos(w, ball);
    assert.ok(x > 7.9, `travelled ${x} m`);
    assert.ok(Math.abs(y - 0.1) < 0.01, `sphere centre at y=${y}`);
  });
}

test('a CCD crate follows a rising kinematic platform', () => {
  const w = new World();
  const platform = w.createBody({ type: 'kinematic', shape: S.boxShape(4, 0.2, 4), position: [0, -0.1, 0], linearVelocity: [0, 1, 0] });
  const crate = w.createBody({ shape: S.boxShape(0.5, 0.5, 0.5), position: [0, 0.25, 0], ccd: true });
  run(w, 60);
  const gap = pos(w, crate)[1] - 0.25 - (pos(w, platform)[1] + 0.1);
  assert.ok(Math.abs(gap) < 0.01, `crate bottom has gap ${gap} m to the platform top`);
});

test('a CCD sphere starting near or touching a thin wall cannot shoot through it', () => {
  for (const gap of [0, 0.0001]) {
    const w = new World({ gravity: [0, 0, 0] });
    w.createBody({ type: 'static', shape: S.boxShape(0.001, 4, 4), position: [0.0005, 0, 0] });
    const ball = w.createBody({ shape: S.sphereShape(0.1), position: [-0.1 - gap, 0, 0], linearVelocity: [1000, 0, 0], ccd: true });
    run(w, 8, () => { assert.ok(pos(w, ball)[0] < -0.099, 'sphere crossed the front face'); });
  }
});

test('a CCD plank starting inside the sweep margin cannot spin through a thin wall', () => {
  const w = new World({ gravity: [0, 0, 0] });
  w.createBody({ type: 'static', shape: S.boxShape(0.001, 4, 4), position: [0.0005, 0, 0] });
  const angle = 2.6255;
  const x = -0.3 * Math.abs(Math.cos(angle)) - 0.005 * Math.abs(Math.sin(angle)) - 0.0001;
  const plank = w.createBody({
    shape: S.boxShape(0.6, 0.01, 0.1), position: [x, 0, 0], rotation: axisAngle(0, 0, 1, angle),
    linearVelocity: [900, 0, 0], angularVelocity: [0, 0, -315], ccd: true,
  });
  run(w, 8, () => { assert.ok(pos(w, plank)[0] < 0, 'plank crossed the wall'); });
});

test('a CCD sphere sliding on a mesh still stops at a wall in the same mesh', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const vertices = [-2, 0, -2, -2, 0, 2, 0, 0, -2, 0, 0, 2, 0, 2, -2, 0, 2, 2];
  const indices = [0, 1, 2, 2, 1, 3, 2, 3, 4, 4, 3, 5];
  w.createBody({ type: 'static', shape: triangleMesh(vertices, indices), friction: 0 });
  const ball = w.createBody({ shape: S.sphereShape(0.1), position: [-0.8, 0.1, 0], linearVelocity: [20, 0, 0], friction: 0, ccd: true });
  run(w, 8, () => { assert.ok(pos(w, ball)[0] < -0.099, 'sphere crossed the wall'); });
  assert.ok(pos(w, ball)[0] > -0.11, 'sphere did not reach the wall');
});
