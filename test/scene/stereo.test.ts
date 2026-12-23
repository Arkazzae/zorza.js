import assert from 'node:assert/strict';
import test from 'node:test';

import { createCamera, lookAt, updateCamera, updateCameraSize, type Camera } from '../../src/scene-contract/camera.ts';
import { createStereoCamera } from '../../src/scene/stereo.ts';

/** The reverse-Z, infinite-far projection of an asymmetric frustum with these edges at the near plane. */
function frustum(left: number, right: number, bottom: number, top: number, near: number): number[] {
  return [
    2 * near / (right - left), 0, 0, 0,
    0, 2 * near / (top - bottom), 0, 0,
    (right + left) / (right - left), (top + bottom) / (top - bottom), 0, -1,
    0, 0, near, 0,
  ];
}

/** The x of a world point in normalized device coordinates. */
function ndcX(c: Camera, x: number, y: number, z: number): number {
  const m = c.viewProj;
  return (m[0] * x + m[4] * y + m[8] * z + m[12]) / (m[3] * x + m[7] * y + m[11] * z + m[15]);
}

const close = (a: ArrayLike<number>, b: ArrayLike<number>, what: string): void => {
  for (let i = 0; i < b.length; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-5, `${what}[${i}]: ${a[i]} != ${b[i]}`);
};

const E = 0.2, C = 4, FOV = Math.PI / 3, NEAR = 0.1, ASPECT = 1.5;

function pair(convergence: number) {
  const camera = createCamera({ fovY: FOV, near: NEAR });
  lookAt(camera, 0, 0, 0, 0, 0, -1);
  const stereo = createStereoCamera({ eyeDistance: E, convergence });
  stereo.update(camera, ASPECT);
  updateCameraSize(stereo.left, 300, 200);
  updateCameraSize(stereo.right, 300, 200);
  return { camera, stereo };
}

test('each eye has the off-axis frustum whose window at the convergence distance is the middle camera\'s', () => {
  const { camera, stereo } = pair(C);
  const top = NEAR * Math.tan(FOV / 2), half = top * ASPECT, shift = (E / 2) * NEAR / C;
  // The left eye stands to the left, so its window at the near plane lies to the right of its axis.
  close(stereo.left.proj, frustum(-half + shift, half + shift, -top, top, NEAR), 'left');
  close(stereo.right.proj, frustum(-half - shift, half - shift, -top, top, NEAR), 'right');
  close(stereo.left.position, [-E / 2, 0, 0], 'left position');
  close(stereo.right.position, [E / 2, 0, 0], 'right position');
  close(stereo.right.target, [E / 2, 0, -1], 'right target');
  assert.equal(stereo.left.shadowCamera, camera);
  assert.equal(stereo.right.shadowCamera, camera);
});

test('disparity is zero at the convergence distance and follows e(1/z - 1/C) elsewhere', () => {
  const { stereo } = pair(C);
  const f = 1 / Math.tan(FOV / 2);
  for (const z of [1, C, 20]) {
    const got = ndcX(stereo.left, 0.3, 0.2, -z) - ndcX(stereo.right, 0.3, 0.2, -z);
    // Normalized device x spans 2 over the width, which is ASPECT heights.
    assert.ok(Math.abs(got - (f / ASPECT) * E * (1 / z - 1 / C)) < 1e-5, `z ${z}: ${got}`);
  }
});

test('parallel eyes have the middle camera\'s projection, and given matrices replace both', () => {
  const { camera, stereo } = pair(Infinity);
  updateCameraSize(camera, 300, 200);
  close(stereo.left.proj, camera.proj, 'parallel');
  const left = new Float32Array(frustum(-1, 0.5, -1, 1, NEAR)), right = new Float32Array(frustum(-0.5, 1, -1, 1, NEAR));
  stereo.setProjections([left, right]);
  updateCameraSize(stereo.left, 300, 200);
  updateCameraSize(stereo.right, 300, 200);
  close(stereo.left.proj, left, 'given left');
  close(stereo.right.proj, right, 'given right');
  stereo.setProjections(null);
  updateCamera(stereo.left, ASPECT);
  close(stereo.left.proj, camera.proj, 'derived again');
});

test('the views halve the canvas and name two targets', () => {
  const stereo = createStereoCamera();
  const [a, b] = stereo.sideBySide(301, 100, true);
  assert.deepEqual([a.rect, b.rect], [{ x: 0, y: 0, width: 150, height: 100 }, { x: 150, y: 0, width: 151, height: 100 }]);
  assert.equal(a.camera, stereo.left);
  assert.equal(b.temporalScale, 1);
  assert.deepEqual(stereo.intoTargets(0, 1).map((v) => v.destination), [0, 1]);
});

test('a bad distance, camera or matrix is refused by name', () => {
  assert.throws(() => createStereoCamera({ eyeDistance: -1 }), /eyeDistance/);
  assert.throws(() => createStereoCamera({ convergence: 0 }), /convergence/);
  const stereo = createStereoCamera();
  assert.throws(() => stereo.setProjections([new Float32Array(9), new Float32Array(16)]), /4 × 4/);
  const flat = createCamera({ projection: 'orthographic' });
  assert.throws(() => stereo.update(flat, 1), /perspective/);
  const up = createCamera();
  lookAt(up, 0, 0, 0, 0, 1, 0);
  assert.throws(() => stereo.update(up, 1), /up vector/);
});
