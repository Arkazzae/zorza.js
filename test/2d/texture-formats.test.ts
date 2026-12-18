import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createColorMap } from '../../src/2d/color-map-object.ts';
import type { ColorMapOptions2D, ColorMapRecord, ColorMapSource2D } from '../../src/2d/color-map.ts';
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
  const record = (options: ColorMapOptions2D, format: 'r8' | 'rg8' | 'r16uint' | 'r32float') =>
    (createColorMap(options) as ColorMapSource2D).record(format, textures);
  assert.deepEqual([...record({ mode: 'index', palette }, 'r16uint').words], [0, 0, 0, 0]);
  assert.deepEqual([...record({ mode: 'index', palette, emissionPalette: emit }, 'rg8').words], [1, 0, 0, 0]);
  const linear = record({ mode: 'range', palette, emissionPalette: emit, min: 2, max: 6, row: 1, filter: 'linear' }, 'r32float');
  assert.deepEqual([...linear.words], [3, 1, 2, 0.25]);
  assert.ok(linear.emission === emit);
  assert.throws(() => record({ mode: 'index', palette }, 'r32float'), /index mode/);
  assert.throws(() => record({ mode: 'index', palette, emissionPalette: palette }, 'r8'), /emission palette/);
  assert.throws(() => record({ mode: 'index', palette: target }, 'r8'), /RGBA8 palette/);
  // What the map knows alone fails at createColorMap, before any sprite takes it.
  assert.throws(() => createColorMap({ mode: 'range', palette, min: 0, max: 1, row: 2 }), /invalid row or filter/);
  assert.throws(() => createColorMap({ mode: 'range', palette, min: 0, max: 1, filter: 'cubic' as 'linear' }), /invalid row or filter/);
  assert.throws(() => createColorMap({ mode: 'range', palette, min: 1, max: 1 + Number.EPSILON }), /invalid range/);
  assert.throws(() => createColorMap({ mode: 'ramp', palette } as never), /unknown mode/);
});

test('setRange moves a map in every record it bound and in none it released', () => {
  const palette = { width: 4, height: 1, format: 'rgba8' as const };
  const textures = new Map([[palette, palette]]);
  const map = createColorMap({ mode: 'range', palette, min: 0, max: 1 }) as ColorMapSource2D;
  const written: ColorMapRecord<typeof palette>[] = [];
  const backend = { prepareColorMap() {}, writeColorMap: (r: ColorMapRecord<typeof palette>) => { written.push(r); }, releaseColorMap() {} };
  const a = map.record('r8', textures), b = map.record('r32float', textures);
  map.retain(a, backend);
  map.retain(b, undefined);
  map.setRange(2, 6);
  assert.deepEqual([...a.words], [2, 0, 2, 0.25]);
  assert.deepEqual([...b.words], [2, 0, 2, 0.25]);
  assert.ok(written.length === 1 && written[0] === a, 'each record is written through the backend that bound it');
  assert.throws(() => map.setRange(3, 3), /invalid range/);
  assert.deepEqual([...a.words], [2, 0, 2, 0.25], 'a failed call writes nothing');
  map.release(a);
  map.release(b);
  map.setRange(0, 1);
  assert.deepEqual([...a.words], [2, 0, 2, 0.25], 'a released record keeps its words');
  assert.equal(written.length, 1);
  const index = createColorMap({ mode: 'index', palette });
  assert.throws(() => index.setRange(0, 1), /bounds apply to range mode only/);
});
