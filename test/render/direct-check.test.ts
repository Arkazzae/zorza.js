import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCamera, updateCameraSize } from '../../src/scene-contract/camera.ts';
import { aimCamera, W, H } from '../../examples/direct-check/scene.ts';
import { compare, edgeMask } from '../../examples/direct-check/comparison.ts';

test('direct output distinguishes low-contrast box creases from the neighbouring face interiors', () => {
  const camera = createCamera();
  aimCamera(camera);
  updateCameraSize(camera, W, H);
  // A uniform readback has no contrast edges, so only geometric intersections should be marked.
  const hdr = new Uint8ClampedArray(W * H * 4).fill(160);
  const mask = edgeMask(hdr, camera);
  const pixel = (x: number, y: number): number => W * y + x;
  const lampCrease = pixel(162, 83);
  const redCrease = pixel(129, 115);
  const lampFace = pixel(162, 84);
  assert.equal(mask[lampCrease], 1, 'default and ACES discrepancy at the front/top lamp crease');
  assert.equal(mask[redCrease], 1, 'AgX discrepancy at the top/right red box crease');
  assert.equal(mask[lampFace], 0, 'next scan line lies wholly on the front face');
  assert.equal(mask[pixel(168, 90)], 0, 'the middle of the lamp is tested as an interior');
  assert.equal(mask[pixel(128, 115)], 0, 'a neighboring pixel outside the sloped crease stays an interior');

  const direct = hdr.slice();
  direct[lampCrease * 4] += 2;
  direct[redCrease * 4] += 2;
  assert.equal(compare(direct, hdr, mask).interior, 0);
  assert.equal(compare(direct, hdr, mask).edgePx, 2);
  direct[lampFace * 4] += 2;
  assert.equal(compare(direct, hdr, mask).interior, 1, 'a two-step error on the adjacent face still fails');
});
