import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferUploadBytes, textureLogicalBytes, textureUploadBytes } from '../../bench/harness/census.ts';

test('census estimates texture samples, volume mips and fixed array layers', () => {
  const rgba = { width: 8, height: 8, depthOrArrayLayers: 4, format: 'rgba8unorm', mipLevelCount: 3, sampleCount: 1 } as const;
  assert.equal(textureLogicalBytes({ ...rgba, dimension: '3d' }), (8 * 8 * 4 + 4 * 4 * 2 + 2 * 2) * 4);
  assert.equal(textureLogicalBytes({ ...rgba, dimension: '2d' }), (8 * 8 + 4 * 4 + 2 * 2) * 4 * 4);
  assert.equal(textureLogicalBytes({ ...rgba, dimension: '2d', depthOrArrayLayers: 1, mipLevelCount: 1, sampleCount: 4 }), 1024);
});

test('census rounds compressed dimensions in blocks', () => {
  const desc = { width: 7, height: 5, depthOrArrayLayers: 1, dimension: '2d', mipLevelCount: 3, sampleCount: 1 } as const;
  assert.equal(textureLogicalBytes({ ...desc, format: 'bc1-rgba-unorm' }), 4 * 8 + 8 + 8);
  assert.equal(textureLogicalBytes({ ...desc, format: 'bc6h-rgb-ufloat' }), 4 * 16 + 16 + 16);
  assert.equal(textureLogicalBytes({ ...desc, format: 'etc2-rgba8unorm' }), 4 * 16 + 16 + 16);
  assert.equal(textureLogicalBytes({ ...desc, format: 'astc-5x4-unorm' }), 4 * 16 + 16 + 16);
});

test('census uses the WebGPU source units and counts only the consumed texture byte span', () => {
  const data = new Float32Array(16);
  assert.equal(bufferUploadBytes(data, 2, 4), 16);
  assert.equal(bufferUploadBytes(new DataView(data.buffer), 2, 4), 4);
  assert.equal(bufferUploadBytes(data.buffer, 4), 60);
  assert.equal(textureUploadBytes('bc1-rgba-unorm', { width: 8, height: 8, depthOrArrayLayers: 2 }, { bytesPerRow: 32, rowsPerImage: 4 }), 128 + 32 + 16);
  assert.equal(textureUploadBytes('rgba8unorm', { width: 0 }, {}), 0);
});
