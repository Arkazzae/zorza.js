import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeRenderFrame } from '../../bench/quality/look-parity.ts';
import type { Picture } from '../../bench/quality/metrics.ts';

const picture = (value: number): Picture => ({ width: 96, height: 96, rgb: new Uint8Array(96 * 96 * 3).fill(value) });

test('look parity assesses Zorza only when both references agree', () => {
  const reference = picture(128);
  assert.equal(judgeRenderFrame(picture(132), reference, picture(129)).verdict, 'agrees');
  assert.equal(judgeRenderFrame(picture(150), reference, picture(129)).verdict, 'differs');
  assert.equal(judgeRenderFrame(picture(128), reference, picture(0)).verdict, 'no picture');
  assert.equal(judgeRenderFrame(null, reference, picture(129)).verdict, 'no picture');
});

test('a disputed reference tile cannot qualify the render parity gate', () => {
  const three = picture(128), babylon = picture(128);
  for (let y = 0; y < 32; y++) babylon.rgb.fill(154, y * 96 * 3, (y * 96 + 32) * 3);
  const result = judgeRenderFrame(three, three, babylon);
  assert.equal(result.verdict, 'reference disagreement');
  assert.ok(result.distances.references!.mean < 6.17);
  assert.ok(result.distances.references!.local > 18.46);
});
