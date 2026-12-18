import assert from 'node:assert/strict';
import { test } from 'node:test';
import { count, expected, half, height, motion, pixels, width } from '../../bench/render2d/pixi-blocks/fixture.ts';

test('10k blocks keep the same motion and direction counts after packing angles into float32', () => {
  assert.deepEqual([count, half, width, height], [10_000, 5000, 1000, 1000]);
  const repeat = motion('repeat');
  for (const mode of ['repeat', 'unique', 'mixed'] as const) {
    const frames = mode === 'repeat' ? repeat : motion(mode);
    assert.equal(frames.length, 32);
    for (const [t, pose] of frames.entries()) {
      const next = frames[(t + 1) % frames.length], angles = new Set<number>(), packed = new Set<number>();
      assert.equal(pose.length, count * 3);
      for (let i = 0; i < count; i++) {
        const j = 3 * i, x = pose[j], y = pose[j + 1], a = pose[j + 2];
        // The 6 by 4 sprite has radius sqrt(13) < 4. Every corner stays inside this cell.
        const dx = x - (10 * (i % 100) + 5), dy = y - (10 * Math.floor(i / 100) + 5);
        if (Math.abs(dx) !== 1 || Math.abs(dy) !== 1 || x !== repeat[t][j] || y !== repeat[t][j + 1] ||
          x === next[j] || y === next[j + 1]) assert.fail('Unexpected position at ' + [mode, t, i]);
        const rotates = mode !== 'mixed' || i % half < 256;
        const b = next[j + 2], heading = repeat[rotates ? t : 0][j + 2];
        if (!Number.isFinite(a) || Math.abs(a - heading) > 0.000101 ||
          (a !== b) !== rotates || (Math.fround(a) !== Math.fround(b)) !== rotates) {
          assert.fail('Unexpected rotation at ' + [mode, t, i]);
        }
        angles.add(a);
        packed.add(Math.fround(a));
      }
      const directions = mode === 'repeat' ? 32 : count;
      assert.equal(angles.size, directions);
      assert.equal(packed.size, directions);
    }
  }
});

test('the opaque CPU reference distinguishes the two textures but not tiny angle offsets', () => {
  const pose = motion('repeat')[0], image = expected(pose);
  assert.equal(image.length, width * height * 4);
  for (let i = 0; i < image.length; i += 4) if (image[i + 3] !== 255) assert.fail('Non-opaque pixel ' + i / 4);
  assert.deepEqual([...image.slice(0, 4)], [0, 0, 0, 255]);
  for (let i = 0; i < count; i++) {
    const centre = 4 * (pose[3 * i] + width * pose[3 * i + 1]);
    assert.equal(image[centre], pixels[i < half ? 0 : 1][0]);
  }
  assert.notEqual(pixels[0][0], pixels[1][0]);
  // All three patterns start with the same base headings. RGBA agreement alone cannot prove uniqueness.
  for (const mode of ['unique', 'mixed'] as const) {
    const rounded = motion(mode)[0].map(Math.fround);
    assert.ok(expected(rounded).every((value, i) => value === image[i]), mode);
  }
});
