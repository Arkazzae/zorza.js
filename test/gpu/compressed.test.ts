// Block-compressed textures in the GPU layer (src/gpu/block-formats.ts, block-textures-webgpu.ts, block-textures-gl.ts):
// the checks made before anything is created, the chain cut to the tier's size, the upload on WebGPU and on WebGL 2
// (fakes that record every call), and the bytes the ledger counts. The blocks themselves are src/pack/bc.ts's
// (test/pack/bc.test.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EngineError } from '../../src/core/assert.ts';
import { createGl } from '../../src/gpu/gl.ts';
import { BLOCK_FORMAT_INFO, BLOCK_FORMATS, blockLevelBytes, checkCompressedLevels, fitCompressedLevels } from '../../src/gpu/block-formats.ts';
import { createGlCompressedTexture, glBlockFormat, glBlockSupport } from '../../src/gpu/block-textures-gl.ts';
import { createCompressedTexture, gpuBlockSupport } from '../../src/gpu/block-textures-webgpu.ts';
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
  bad({ ...chain('bc7-rgba-unorm', 4, 4, 1), width: 0 }, /got 0 × 4$/);
  bad({ ...chain('bc7-rgba-unorm', 4, 4, 1), levels: [new Uint8Array(32)] }, /holds 32 bytes; bc7-rgba-unorm needs 16$/);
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
  // The fake's extension objects answer only the names their extensions define, so a misspelt one is no enum.
  const named = createFakeGl({ extensions: EXTENSION.etc2 }).gl.getExtension('WEBGL_compressed_texture_etc') as unknown as Record<string, number | undefined>;
  assert.equal(typeof named.COMPRESSED_RG11_EAC, 'number');
  assert.equal(named.COMPRESSED_RG_11_EAC, undefined);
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

// ---- ASTC and ETC2/EAC ----

/** The WebGL 2 internal format names, as WEBGL_compressed_texture_astc and _etc define them (the extension XML). */
function glEnumName(format: BlockFormat): string {
  const etc: Record<string, string> = {
    'etc2-rgb8unorm': 'COMPRESSED_RGB8_ETC2', 'etc2-rgb8unorm-srgb': 'COMPRESSED_SRGB8_ETC2', 'etc2-rgba8unorm': 'COMPRESSED_RGBA8_ETC2_EAC',
    'etc2-rgba8unorm-srgb': 'COMPRESSED_SRGB8_ALPHA8_ETC2_EAC', 'eac-rg11unorm': 'COMPRESSED_RG11_EAC',
    'bc7-rgba-unorm': 'COMPRESSED_RGBA_BPTC_UNORM_EXT', 'bc7-rgba-unorm-srgb': 'COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT', 'bc5-rg-unorm': 'COMPRESSED_RED_GREEN_RGTC2_EXT',
  };
  const astc = /^astc-(\d+)x(\d+)-unorm(-srgb)?$/.exec(format);
  return astc === null ? etc[format] : `COMPRESSED_${astc[3] ? 'SRGB8_ALPHA8' : 'RGBA'}_ASTC_${astc[1]}x${astc[2]}_KHR`;
}
const EXTENSION = { bc: ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'], astc: ['WEBGL_compressed_texture_astc'], etc2: ['WEBGL_compressed_texture_etc'] };

function recordingDevice(features: string[]): { device: GPUDevice; created: GPUTextureDescriptor[]; writes: unknown[][] } {
  const created: GPUTextureDescriptor[] = [], writes: unknown[][] = [];
  const device = {
    features: new Set(features),
    createTexture: (d: GPUTextureDescriptor) => { created.push(d); return { label: d.label, format: d.format, destroy() {} }; },
    queue: { writeTexture: (...args: unknown[]) => { writes.push(args); } },
  } as unknown as GPUDevice;
  return { device, created, writes };
}

test('WebGPU: ASTC and ETC2 levels are written in whole blocks of their footprint and counted at their block bytes', () => {
  const { device, created, writes } = recordingDevice([]);
  const mem = createMemory();
  // ASTC 8 × 8 on 24 × 16 (3 × 2 blocks): 12 × 8 is 2 × 1 blocks copied as 16 × 8, the rest one block copied as 8 × 8.
  const astc = chain('astc-8x8-unorm-srgb', 24, 16);
  createCompressedTexture(device, mem, 'astc', astc, 'rgba8unorm-srgb');
  assert.deepEqual(writes.map(([, data, layout, size]) => [(data as Uint8Array).length, layout, size]), [
    [96, { bytesPerRow: 48, rowsPerImage: 2 }, [24, 16]],
    [32, { bytesPerRow: 32, rowsPerImage: 1 }, [16, 8]],
    [16, { bytesPerRow: 16, rowsPerImage: 1 }, [8, 8]],
    [16, { bytesPerRow: 16, rowsPerImage: 1 }, [8, 8]],
    [16, { bytesPerRow: 16, rowsPerImage: 1 }, [8, 8]],
  ]);
  assert.equal(mem.textureBytes, 96 + 32 + 16 * 3);
  // The number of blocks across is based on the width of a block, independently of its height.
  writes.length = 0;
  createCompressedTexture(device, createMemory(), 'wide', chain('astc-8x5-unorm', 24, 10, 1), 'rgba8unorm');
  assert.deepEqual(writes.map(([, , layout, size]) => [layout, size]), [[{ bytesPerRow: 48, rowsPerImage: 2 }, [24, 10]]]);
  // ETC2 RGB8 is 8 bytes a 4 × 4 block: rows of 4 blocks on 16 × 8 take 32 bytes.
  writes.length = 0;
  createCompressedTexture(device, mem, 'etc', chain('etc2-rgb8unorm', 16, 8), 'rgba8unorm');
  assert.deepEqual(writes.map(([, , layout, size]) => [layout, size]), [
    [{ bytesPerRow: 32, rowsPerImage: 2 }, [16, 8]], [{ bytesPerRow: 16, rowsPerImage: 1 }, [8, 4]],
    [{ bytesPerRow: 8, rowsPerImage: 1 }, [4, 4]], [{ bytesPerRow: 8, rowsPerImage: 1 }, [4, 4]], [{ bytesPerRow: 8, rowsPerImage: 1 }, [4, 4]],
  ]);
  assert.equal(mem.textureBytes, 176 + 64 + 16 + 8 * 3);
  // Every format: created in its own format, 2 × 3 blocks with its full chain, counted at the sum of its levels.
  for (const format of BLOCK_FORMATS) {
    const f = BLOCK_FORMAT_INFO[format], src = chain(format, f.blockWidth * 2, f.blockHeight * 3), scope = createMemory();
    const texture = createCompressedTexture(device, scope, format, src, 'rgba8unorm');
    assert.equal(created.at(-1)!.format, format);
    assert.equal(scope.textureBytes, src.levels.reduce((n, l) => n + l.length, 0), format);
    assert.equal(texture.sampledAs, 'rgba8unorm');
  }
});

test('WebGPU: a block format needs its family\'s feature', () => {
  const support = gpuBlockSupport(recordingDevice(['texture-compression-astc', 'texture-compression-etc2']).device);
  assert.deepEqual(['bc7-rgba-unorm', 'astc-12x12-unorm-srgb', 'eac-rg11unorm', 'etc2-rgb8unorm'].map((f) => support(f as BlockFormat)),
    ['texture-compression-bc', null, null, null]);
  assert.deepEqual(['bc5-rg-unorm', 'astc-4x4-unorm'].map((f) => gpuBlockSupport(recordingDevice(['texture-compression-bc']).device)(f as BlockFormat)),
    [null, 'texture-compression-astc']);
});

test('WebGL 2: ASTC and ETC2/EAC internal formats come from their extension objects, which a texture of them enables', () => {
  const fake = createFakeGl({ extensions: [...EXTENSION.astc, ...EXTENSION.etc2] });
  const gl = fake.gl, owner = { gl, lost: false }, mem = createMemory();
  const record = createGl(new FakeCanvas(gl) as unknown as HTMLCanvasElement, gl);
  // Reported, not enabled at the start: the first texture of each family enables its extension.
  assert.deepEqual([record.caps.astc, record.caps.etc2], [true, true]);
  assert.deepEqual(fake.named('getExtension').filter((c) => /^WEBGL_compressed/.test(c[1] as string)), []);
  const astcTexture = createGlCompressedTexture(owner, mem, 'leaf', chain('astc-6x6-unorm-srgb', 12, 12), 'rgba8unorm-srgb');
  const normal = createGlCompressedTexture(owner, mem, 'bark normal', chain('eac-rg11unorm', 8, 4), 'rg8unorm');
  createGlCompressedTexture(owner, mem, 'moss', chain('etc2-rgb8unorm-srgb', 4, 4, 1));
  assert.deepEqual(fake.named('getExtension').map((c) => c[1]).filter((n) => /^WEBGL_compressed/.test(n as string)),
    ['WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_etc']);
  const astc = gl.getExtension('WEBGL_compressed_texture_astc') as unknown as Record<string, number>;
  const etc = gl.getExtension('WEBGL_compressed_texture_etc') as unknown as Record<string, number>;
  assert.deepEqual(fake.named('texStorage2D'), [
    ['texStorage2D', gl.TEXTURE_2D, 4, astc.COMPRESSED_SRGB8_ALPHA8_ASTC_6x6_KHR, 12, 12],
    ['texStorage2D', gl.TEXTURE_2D, 4, etc.COMPRESSED_RG11_EAC, 8, 4],
    ['texStorage2D', gl.TEXTURE_2D, 1, etc.COMPRESSED_SRGB8_ETC2, 4, 4],
  ]);
  // Each level at its own size, its bytes whole blocks: 12 × 12 is 2 × 2 blocks of 6 × 6, then one block a level.
  assert.deepEqual(fake.named('compressedTexSubImage2D').map((c) => [c[2], c[5], c[6], (c[8] as Uint8Array).length]), [
    [0, 12, 12, 64], [1, 6, 6, 16], [2, 3, 3, 16], [3, 1, 1, 16],
    [0, 8, 4, 32], [1, 4, 2, 16], [2, 2, 1, 16], [3, 1, 1, 16],
    [0, 4, 4, 8],
  ]);
  assert.equal(mem.textureBytes, 112 + 80 + 8);
  assert.deepEqual([astcTexture.sampledAs, normal.sampledAs], ['rgba8unorm-srgb', 'rg8unorm']);
  // Every format reads its enum by the extension's name for it.
  for (const format of BLOCK_FORMATS) {
    const all = createFakeGl({ extensions: [...EXTENSION.bc, ...EXTENSION.astc, ...EXTENSION.etc2] });
    const f = BLOCK_FORMAT_INFO[format];
    createGlCompressedTexture({ gl: all.gl, lost: false }, createMemory(), format, chain(format, f.blockWidth, f.blockHeight, 1));
    const ext = all.gl.getExtension(EXTENSION[f.family][format === 'bc5-rg-unorm' ? 1 : 0]) as unknown as Record<string, number>;
    assert.equal(all.named('texStorage2D')[0][3], ext[glEnumName(format)], format);
  }
  // The fake's extension objects answer only the names their extensions define, so a misspelt one is no enum.
  const named = createFakeGl({ extensions: EXTENSION.etc2 }).gl.getExtension('WEBGL_compressed_texture_etc') as unknown as Record<string, number | undefined>;
  assert.equal(typeof named.COMPRESSED_RG11_EAC, 'number');
  assert.equal(named.COMPRESSED_RG_11_EAC, undefined);
  // Without the extension: an EngineError naming it, before any texture is made.
  const bare = createFakeGl({ extensions: EXTENSION.bc });
  assert.throws(() => createGlCompressedTexture({ gl: bare.gl, lost: false }, createMemory(), 'leaf', chain('astc-4x4-unorm', 4, 4)),
    (e: unknown) => e instanceof EngineError && e.message === 'leaf: this WebGL 2 context cannot sample astc-4x4-unorm textures (no WEBGL_compressed_texture_astc)');
  assert.equal(bare.named('createTexture').length, 0);
});

test('WebGL 2: a block format needs its family\'s extension, as the context reports it', () => {
  // Some devices expose an extension object but lack the enum for the requested family.
  const partial = { getExtension: () => ({}) } as unknown as WebGL2RenderingContext;
  assert.equal(glBlockFormat(partial, 'astc-8x5-unorm'), null);
  const caps = (extensions: string[]) => createGl(new FakeCanvas(createFakeGl({ extensions }).gl) as unknown as HTMLCanvasElement, createFakeGl({ extensions }).gl).caps;
  const formats: BlockFormat[] = ['bc7-rgba-unorm-srgb', 'bc5-rg-unorm', 'astc-10x8-unorm', 'etc2-rgba8unorm', 'eac-rg11unorm'];
  assert.deepEqual(formats.map(glBlockSupport(caps([...EXTENSION.astc, ...EXTENSION.etc2]))),
    ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc', null, null, null]);
  assert.deepEqual(formats.map(glBlockSupport(caps(EXTENSION.bc))),
    [null, null, 'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_etc']);
});
