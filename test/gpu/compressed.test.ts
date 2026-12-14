// Block-compressed textures in the GPU layer (src/gpu/block-formats.ts, block-textures-webgpu.ts, block-textures-gl.ts):
// the checks made before anything is created, the chain cut to the tier's size, the upload on WebGPU and on WebGL 2
// (fakes that record every call), and the bytes the ledger counts. The blocks themselves are src/pack/bc.ts's
// (test/pack/bc.test.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EngineError } from '../../src/core/assert.ts';
import { createGl } from '../../src/gpu/gl.ts';
import { blockLevelBytes, checkCompressedLevels, fitCompressedLevels } from '../../src/gpu/block-formats.ts';
import { createGlCompressedTexture } from '../../src/gpu/block-textures-gl.ts';
import { createCompressedTexture } from '../../src/gpu/block-textures-webgpu.ts';
import { createMemory, mipCount, releaseTexture } from '../../src/gpu/resources.ts';
import type { BlockFormat, CompressedLevels } from '../../src/gpu/texture-levels.ts';
import { createFakeGl, FakeCanvas } from './fake-gl.ts';

const g = globalThis as Record<string, unknown>;
g.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

/** A full or `count`-level chain of a w × h texture, each level filled with its own index. */
function chain(format: BlockFormat, width: number, height: number, count = mipCount(width, height)): CompressedLevels {
  const levels: Uint8Array[] = [];
  for (let i = 0; i < count; i++) levels.push(new Uint8Array(blockLevelBytes(format, Math.max(1, width >> i), Math.max(1, height >> i))).fill(i));
  return { format, width, height, levels };
}

test('a level takes 16 bytes per 4 × 4 block, an edge block or a level smaller than a block counted whole', () => {
  assert.equal(blockLevelBytes('bc7-rgba-unorm', 256, 128), 64 * 32 * 16);
  assert.equal(blockLevelBytes('bc5-rg-unorm', 6, 5), 2 * 2 * 16);
  assert.equal(blockLevelBytes('bc7-rgba-unorm-srgb', 2, 1), 16);
  assert.equal(blockLevelBytes('bc7-rgba-unorm', 1, 1), 16);
});

test('a compressed texture is checked before anything is made: format, whole blocks, level count and each level\'s bytes', () => {
  checkCompressedLevels('ok', chain('bc7-rgba-unorm-srgb', 64, 16));
  checkCompressedLevels('two levels', chain('bc5-rg-unorm', 64, 16, 2));
  const bad = (src: CompressedLevels, message: RegExp): void => {
    assert.throws(() => checkCompressedLevels('floor', src), (e: unknown) => e instanceof EngineError && message.test(e.message));
  };
  bad({ ...chain('bc7-rgba-unorm', 8, 8), format: 'bc1-rgba-unorm' as BlockFormat }, /^floor: unknown block format bc1-rgba-unorm \(expected bc7-rgba-unorm, bc7-rgba-unorm-srgb, bc5-rg-unorm, etc2-rgb8unorm, .*12x12\)$/);
  bad({ ...chain('bc7-rgba-unorm', 8, 8), width: 6 }, /^floor: a bc7-rgba-unorm texture must be a whole number of 4 × 4 blocks, got 6 × 8$/);
  bad({ ...chain('bc7-rgba-unorm', 8, 8), height: 2 }, /got 8 × 2$/);
  bad({ ...chain('bc7-rgba-unorm', 8, 8), levels: [] }, /^floor: 0 mip levels; a 8 × 8 texture has 1 to 4$/);
  bad({ ...chain('bc7-rgba-unorm', 8, 8), levels: [...chain('bc7-rgba-unorm', 8, 8).levels, new Uint8Array(16)] }, /5 mip levels; a 8 × 8 texture has 1 to 4/);
  // A truncated level: the last block of level 1 cut off.
  const cut = chain('bc5-rg-unorm', 32, 32);
  bad({ ...cut, levels: cut.levels.map((l, i) => (i === 1 ? l.subarray(0, l.length - 16) : l)) }, /^floor: mip level 1 \(16 × 16\) holds 240 bytes; bc5-rg-unorm needs 256$/);
});

test('the chain is cut to the tier\'s texture size where its sides stay whole blocks', () => {
  const full = chain('bc7-rgba-unorm-srgb', 256, 64);
  assert.equal(fitCompressedLevels(full, 256), full);
  const fit = fitCompressedLevels(full, 100);
  assert.deepEqual([fit.width, fit.height, fit.levels.length, fit.levels[0][0]], [64, 16, mipCount(64, 16), 2]);
  assert.equal(fit.levels[0], full.levels[2]);
  // 12 × 12 would halve to 6 × 6, not whole blocks: it stays at 12 × 12 above the limit.
  const odd = chain('bc7-rgba-unorm', 12, 12);
  assert.equal(fitCompressedLevels(odd, 4), odd);
  // 40 × 8 halves to 20 × 4 and stops there (10 × 2 is not whole blocks).
  assert.deepEqual([fitCompressedLevels(chain('bc7-rgba-unorm', 40, 8), 8)].map((c) => [c.width, c.height, c.levels.length]), [[20, 4, mipCount(20, 4)]]);
  // A chain that stops early cannot be cut past its last level.
  const short = chain('bc5-rg-unorm', 64, 64, 2);
  assert.deepEqual([fitCompressedLevels(short, 8)].map((c) => [c.width, c.levels.length]), [[32, 1]]);
});

test('WebGPU: one texture of the block format, each level written whole blocks at a time, counted at its block bytes', () => {
  const created: GPUTextureDescriptor[] = [], writes: unknown[][] = [];
  let destroyed = 0;
  const device = {
    createTexture: (d: GPUTextureDescriptor) => { created.push(d); return { label: d.label, destroy: () => { destroyed++; } }; },
    queue: { writeTexture: (...args: unknown[]) => { writes.push(args); } },
  } as unknown as GPUDevice;
  const engine = createMemory(), mem = createMemory(engine);
  const src = chain('bc7-rgba-unorm-srgb', 16, 8);
  const texture = createCompressedTexture(device, mem, 'bark', src);
  assert.deepEqual(created, [{
    label: 'bark', size: [16, 8], format: 'bc7-rgba-unorm-srgb', mipLevelCount: 5,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  }]);
  // Levels 16 × 8, 8 × 4, 4 × 2, 2 × 1, 1 × 1: the last three are one block each, copied as 4 × 4.
  assert.deepEqual(writes.map(([dst, data, layout, size]) => [(dst as { mipLevel: number }).mipLevel, (data as Uint8Array)[0], layout, size]), [
    [0, 0, { bytesPerRow: 64, rowsPerImage: 2 }, [16, 8]],
    [1, 1, { bytesPerRow: 32, rowsPerImage: 1 }, [8, 4]],
    [2, 2, { bytesPerRow: 16, rowsPerImage: 1 }, [4, 4]],
    [3, 3, { bytesPerRow: 16, rowsPerImage: 1 }, [4, 4]],
    [4, 4, { bytesPerRow: 16, rowsPerImage: 1 }, [4, 4]],
  ]);
  const bytes = 128 + 32 + 16 * 3;
  assert.deepEqual([mem.textureBytes, engine.textureBytes], [bytes, bytes]);
  releaseTexture(mem, texture);
  assert.deepEqual([mem.textureBytes, engine.textureBytes, destroyed], [0, 0, 1]);
  // Nothing is created from a texture that fails its check.
  assert.throws(() => createCompressedTexture(device, mem, 'bad', { ...src, width: 18 }), /bad: a bc7-rgba-unorm-srgb texture must be a whole number/);
  assert.equal(created.length, 1);
});

test('WebGL 2: immutable storage in the extension\'s format, each level by compressedTexSubImage2D at its own size', () => {
  const fake = createFakeGl({ extensions: ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'] });
  const gl = fake.gl, owner = { gl, lost: false }, mem = createMemory();
  const colour = createGlCompressedTexture(owner, mem, 'bark', chain('bc7-rgba-unorm-srgb', 8, 4));
  const normal = createGlCompressedTexture(owner, mem, 'bark normal', chain('bc5-rg-unorm', 4, 4, 1));
  const bptc = gl.getExtension('EXT_texture_compression_bptc')!, rgtc = gl.getExtension('EXT_texture_compression_rgtc')!;
  assert.deepEqual(fake.named('texStorage2D'), [
    ['texStorage2D', gl.TEXTURE_2D, 4, bptc.COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT, 8, 4],
    ['texStorage2D', gl.TEXTURE_2D, 1, rgtc.COMPRESSED_RED_GREEN_RGTC2_EXT, 4, 4],
  ]);
  assert.deepEqual(fake.named('compressedTexSubImage2D').map((c) => [c[2], c[5], c[6], c[7], (c[8] as Uint8Array).length]), [
    [0, 8, 4, bptc.COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT, 32],
    [1, 4, 2, bptc.COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT, 16],
    [2, 2, 1, bptc.COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT, 16],
    [3, 1, 1, bptc.COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT, 16],
    [0, 4, 4, rgtc.COMPRESSED_RED_GREEN_RGTC2_EXT, 16],
  ]);
  assert.notEqual(bptc.COMPRESSED_RGBA_BPTC_UNORM_EXT, bptc.COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT);
  assert.deepEqual([colour.width, colour.height, mem.textureBytes], [8, 4, 32 + 16 * 3 + 16]);
  colour.destroy(); normal.destroy();
  assert.equal(fake.named('deleteTexture').length, 2);
  // Without the extension: an EngineError naming it, before any texture is made.
  const plain = createFakeGl({ extensions: ['EXT_texture_compression_bptc'] });
  assert.throws(
    () => createGlCompressedTexture({ gl: plain.gl, lost: false }, createMemory(), 'bark normal', chain('bc5-rg-unorm', 4, 4)),
    (e: unknown) => e instanceof EngineError && e.message === 'bark normal: this WebGL 2 context cannot sample bc5-rg-unorm textures (no EXT_texture_compression_rgtc)',
  );
  assert.equal(plain.named('createTexture').length, 0);
});

test('createGl reports BPTC and RGTC and enables them, so their formats are valid enums', () => {
  const both = createFakeGl({ extensions: ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'] });
  const record = createGl(new FakeCanvas(both.gl) as unknown as HTMLCanvasElement, both.gl);
  assert.deepEqual([record.caps.bptc, record.caps.rgtc], [true, true]);
  assert.deepEqual(both.named('getExtension').map((c) => c[1]).filter((n) => /compression/.test(n as string)), ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc']);
  const none = createFakeGl();
  const bare = createGl(new FakeCanvas(none.gl) as unknown as HTMLCanvasElement, none.gl);
  assert.deepEqual([bare.caps.bptc, bare.caps.rgtc], [false, false]);
  assert.deepEqual(none.named('getExtension').filter((c) => /compression/.test(c[1] as string)), []);
  // A disabled extension is reported absent and left off.
  const off = createFakeGl({ extensions: ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'] });
  const d = createGl(new FakeCanvas(off.gl) as unknown as HTMLCanvasElement, off.gl, { disableExtensions: ['EXT_texture_compression_rgtc'] });
  assert.deepEqual([d.caps.bptc, d.caps.rgtc], [true, false]);
  assert.deepEqual(off.named('getExtension').map((c) => c[1]).filter((n) => /compression/.test(n as string)), ['EXT_texture_compression_bptc']);
});
