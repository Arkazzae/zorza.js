import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createColorMapRecord } from '../../src/2d/color-map.ts';
import { checkTexturePixelLayout, checkTexturePixels, textureFormatInfo, textureFormats2D } from '../../src/2d/texture-formats.ts';

test('2D textures check the format-specific source array, exact byte size and element alignment', () => {
  for (const [format, bytes, full, padded] of [
    ['rgba8', 4, new Uint8ClampedArray(16), new Uint8Array(28)],
    ['r8', 1, new Uint8Array(4), new Uint8Array(16)],
    ['rg8', 2, new Uint8Array(8), new Uint8Array(20)],
    ['r16uint', 2, new Uint16Array(4), new Uint16Array(10)],
    ['r32float', 4, new Float32Array(4), new Float32Array(7)],
  ] as const) {
    assert.equal(textureFormats2D[format], true);
    assert.equal(textureFormatInfo(format).bytesPerTexel, bytes);
    checkTexturePixels(full, 2, 2, format);
    checkTexturePixelLayout(padded, 2, 2, format, 2 * bytes + 4, 4);
    assert.throws(() => checkTexturePixels(full, 3, 2, format), /packed pixels/);
    assert.throws(() => checkTexturePixelLayout(padded, 2, 2, format, 2 * bytes + 4, padded.byteLength), /layout/);
  }
  assert.throws(() => checkTexturePixels(new Uint8Array(4), 2, 1, 'r16uint'), /packed pixels/);
  assert.throws(() => checkTexturePixels(new Uint16Array(2), 1, 1, 'r32float'), /packed pixels/);
  assert.throws(() => checkTexturePixelLayout(new Uint16Array(8), 2, 2, 'r16uint', 5, 2), /element alignment/);
  assert.throws(() => checkTexturePixelLayout(new Float32Array(8), 2, 2, 'r32float', 16, 2), /element alignment/);
});

test('colour-map validation covers normalized and integer lookups, typed palette ownership and range parameters', () => {
  const palette = { width: 4, height: 2, format: 'rgba8' as const };
  const emit = { width: 4, height: 2, format: 'r8' as const };
  const target = { width: 4, height: 2, renderTarget: true };
  type TestTexture = typeof palette | typeof emit | typeof target;
  const textures = new Map<TestTexture, TestTexture>([[palette, palette], [emit, emit], [target, target]]);
  assert.deepEqual([...createColorMapRecord({ mode: 'index', palette }, 'r16uint', textures).words], [0, 0, 0, 0]);
  assert.deepEqual([...createColorMapRecord({ mode: 'index', palette, emissionPalette: emit }, 'rg8', textures).words], [1, 0, 0, 0]);
  const linear = createColorMapRecord({ mode: 'range', palette, emissionPalette: emit, min: 2, max: 6, row: 1, filter: 'linear' }, 'r32float', textures);
  assert.deepEqual([...linear.words], [3, 1, 2, 0.25]);
  assert.equal(linear.emission, emit);
  assert.throws(() => createColorMapRecord({ mode: 'index', palette }, 'r32float', textures), /index mode/);
  assert.throws(() => createColorMapRecord({ mode: 'index', palette, emissionPalette: palette }, 'r8', textures), /emission palette/);
  assert.throws(() => createColorMapRecord({ mode: 'index', palette: target }, 'r8', textures), /RGBA8 palette/);
  assert.throws(() => createColorMapRecord({ mode: 'range', palette, min: 0, max: 1, row: 2 }, 'r32float', textures), /invalid row or filter/);
  assert.throws(() => createColorMapRecord({ mode: 'range', palette, min: 1, max: 1 + Number.EPSILON }, 'r32float', textures), /invalid range/);
});
