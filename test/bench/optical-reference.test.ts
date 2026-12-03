import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyReferenceOptics, referenceBloomWeights, referenceCoC } from '../../bench/shared/optical-reference.ts';
import { POST_BLOOM_SCENE_WEIGHT } from '../../bench/shared/post-scene.ts';

test('the common HDR bloom preserves impulse energy and reaches the outer rings', () => {
  const width = 192, height = 540, x = 96, y = 270, i = (y * width + x) * 3;
  const impulse = new Float32Array(width * height * 3);
  impulse[i] = 16;
  const out = applyReferenceOptics(impulse, new Float32Array(width * height), width, height, { bloom: true, dof: false });
  assert.ok(Math.abs(out.reduce((total, sample) => total + sample, 0) - 16) < 1e-4);
  assert.ok(out[i + 22 * 3] > 0);
  assert.ok(out[i + 8 * 3] > out[i + 22 * 3]);
  const weights = referenceBloomWeights(height);
  assert.deepEqual(weights, [...weights].reverse());
});

test('the common CoC keeps focus sharp and scales blur by reciprocal eye depth', () => {
  assert.equal(referenceCoC(12, 1080), 0);
  assert.ok(referenceCoC(6, 1080) < 0);
  assert.equal(referenceCoC(24, 1080), -referenceCoC(6, 1080) / 2);
});

test('the combined reference retains bloom on the original color and defocus on the mixed scene', () => {
  const width = 128, height = 216, center = width / 2;
  const rgb = new Float32Array(width * height * 3);
  const depth = new Float32Array(width * height).fill(6);
  for (let y = 0; y < height; y++) for (let x = center; x < width; x++) {
    rgb.fill(0.5, (y * width + x) * 3, (y * width + x + 1) * 3);
  }
  const bloom = applyReferenceOptics(rgb, depth, width, height, { bloom: true, dof: false });
  const dof = applyReferenceOptics(rgb, depth, width, height, { bloom: false, dof: true });
  const both = applyReferenceOptics(rgb, depth, width, height, { bloom: true, dof: true });
  const edge = (Math.floor(height / 2) * width + center - 1) * 3;
  assert.notEqual(both[edge], bloom[edge]);
  assert.notEqual(both[edge], dof[edge]);
  assert.ok(Math.abs((both[edge] - bloom[edge]) - (dof[edge] - rgb[edge]) * POST_BLOOM_SCENE_WEIGHT) < 1e-6);
});
