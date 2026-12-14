import { test } from 'node:test';
import assert from 'node:assert/strict';
import { volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';

test('volume marches resolve depth texels in the same integer, top-down coordinate system', () => {
  const wgsl = volumeMarchWgsl(false), glsl = volumeMarchGlsl(false);
  assert.match(wgsl, /\(vec2i\(pixel\.xy \* 2\.0\) \* vec2i\(volume\.size\.xy\) - 1\) \/ vec2i\(volume\.size\.zw \* 2\.0\)/);
  assert.match(glsl, /vec2 marchPixel = vec2\(gl_FragCoord\.x, volume\.size\.w - gl_FragCoord\.y\);/);
  assert.match(glsl, /\(ivec2\(marchPixel \* 2\.0\) \* ivec2\(volume\.size\.xy\) - 1\) \/ ivec2\(volume\.size\.zw \* 2\.0\)/);
  assert.match(glsl, /fullPixel\.y = int\(volume\.size\.y\) - 1 - fullPixel\.y;/);
});

test('half and quarter volume marches use the nearest depth texel and resolve ties towards the top edge', () => {
  for (const height of [1, 2, 3, 5, 90, 91, 92, 181, 720, 804, 1080, 16383]) {
    for (const divisor of [2, 4]) {
      const rows = Math.ceil(height / divisor);
      for (let row = 0; row < rows; row++) {
        const depthRow = Math.trunc(((2 * row + 1) * height - 1) / (2 * rows));
        const position = (row + 0.5) * height / rows;
        assert.equal(depthRow, Math.ceil(position) - 1, `${height}/${divisor}, row ${row}`);
        assert.ok(depthRow >= 0 && depthRow < height);
        const positionFromGl = rows - (rows - row - 0.5);
        const depthRowGl = height - 1 - Math.trunc((positionFromGl * 2 * height - 1) / (2 * rows));
        assert.equal(depthRowGl, height - 1 - depthRow);
      }
    }
  }
});
