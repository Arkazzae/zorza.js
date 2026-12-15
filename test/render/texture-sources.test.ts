// Texture sources (TextureDesc.image, src/render/texture-sources.ts and uploadTextures in texture-upload.ts): pixels in
// memory (ImageData, TexturePixels) are checked at load and written byte for byte, in the format the usage decides
// (sRGB for colour, linear for data, R and G for a normal map); a canvas goes through createImageBitmap with
// premultiplyAlpha and colorSpaceConversion 'none', as a caller converting it would; a bad description fails before
// anything is decoded or created, naming the texture. Block-compressed levels (TextureDesc.compressed) are written as
// they are, level by level, without mips generated, once their format fits the usage and the device offers it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EngineError } from '../../src/core/assert.ts';
import { blockLevelBytes } from '../../src/gpu/block-formats.ts';
import { createMemory, mipCount } from '../../src/gpu/resources.ts';
import type { BlockFormat, CompressedLevels } from '../../src/gpu/texture-levels.ts';
import type { MipGenerator } from '../../src/gpu/mipmaps.ts';
import type { MaterialDesc, MeshDesc, SceneContent, TextureDesc, TextureImage, TexturePixels, TextureUsage } from '../../src/scene-contract/content-types.ts';
import type { ResolvedTexture } from '../../src/render/content-defaults.ts';
import { uploadTextures } from '../../src/render/texture-upload.ts';
import { fitSize, texelBytes, textureSourceKind } from '../../src/render/texture-sources.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { installFakeWebGpu } from './fakes.ts';

const g = globalThis as Record<string, unknown>;

function rgba(width: number, height: number, seed = 1): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 37 + seed * 11) & 255;
  return data;
}

const COLOR_SPACE: Record<TextureUsage, 'srgb' | 'linear'> = { baseColor: 'srgb', emissive: 'srgb', specular: 'srgb', normal: 'linear', orm: 'linear', transmission: 'linear', thickness: 'linear' };
const FORMAT: Record<TextureUsage, string> = {
  baseColor: 'rgba8unorm-srgb', emissive: 'rgba8unorm-srgb', specular: 'rgba8unorm-srgb', normal: 'rg8unorm', orm: 'rgba8unorm', transmission: 'rgba8unorm', thickness: 'rgba8unorm',
};

function desc(usage: TextureUsage, image: unknown, extra: { mipmaps?: boolean } = {}): ResolvedTexture {
  return { name: `t.${usage}`, usage, colorSpace: COLOR_SPACE[usage], image: image as TextureImage, ...extra };
}

function throwsNaming(fn: () => unknown, name: string, pattern: RegExp): void {
  assert.throws(fn, (e: unknown) => e instanceof EngineError && e.message.includes(`texture ${name}`) && pattern.test(e.message));
}

test('source kinds: pixels in memory, ImageData, canvases, bitmaps and bytes', () => {
  assert.equal(textureSourceKind(desc('baseColor', { width: 2, height: 1, data: rgba(2, 1) })), 'pixels');
  assert.equal(textureSourceKind(desc('baseColor', { width: 2, height: 1, data: new Uint8ClampedArray(8) })), 'pixels');
  // ImageData's shape, with its colour space.
  assert.equal(textureSourceKind(desc('orm', { width: 1, height: 1, data: new Uint8ClampedArray(4), colorSpace: 'srgb' })), 'pixels');
  assert.equal(textureSourceKind(desc('baseColor', { width: 4, height: 4, getContext: () => null })), 'canvas');
  assert.equal(textureSourceKind(desc('baseColor', { width: 4, height: 4, close() {} })), 'bitmap');
  assert.equal(textureSourceKind({ name: 'png', usage: 'baseColor', colorSpace: 'srgb', bytes: new Uint8Array([1]), mime: 'image/png' }), 'bytes');
});

test('a compressed source without a list of levels is refused before a block upload', () => {
  const malformed = { format: 'bc7-rgba-unorm-srgb', width: 4, height: 4 } as CompressedLevels;
  throwsNaming(() => textureSourceKind(compressed('baseColor', malformed)), 'c.baseColor', /compressed must be/);
});

test('pixels are checked at load, and every failure names the texture', () => {
  const k = (image: unknown, usage: TextureUsage = 'baseColor') => () => textureSourceKind(desc(usage, image));
  throwsNaming(k({ width: 0, height: 1, data: new Uint8Array(0) }), 't.baseColor', /whole numbers of at least 1/);
  throwsNaming(k({ width: 1.5, height: 2, data: new Uint8Array(12) }), 't.baseColor', /whole numbers/);
  throwsNaming(k({ width: 2, height: 2, data: new Uint8Array(15) }), 't.baseColor', /holds 15 bytes; 2 × 2 RGBA needs 16/);
  throwsNaming(k({ width: 2, height: 2, data: new Uint8Array(8) }, 'normal'), 't.normal', /needs 16/);
  throwsNaming(k({ width: 1, height: 1, data: new Float32Array(4) }), 't.baseColor', /Uint8Array or Uint8ClampedArray/);
  throwsNaming(k({ width: 1, height: 1, data: [1, 2, 3, 4] }), 't.baseColor', /Uint8Array or Uint8ClampedArray/);
  throwsNaming(k({ width: 1, height: 1, data: new Uint8ClampedArray(4), colorSpace: 'display-p3' }), 't.baseColor', /display-p3 colour space/);
  throwsNaming(k({ width: 0, height: 0, getContext: () => null }), 't.baseColor', /canvas is 0 × 0/);
  throwsNaming(k({ width: 3, height: 3 }), 't.baseColor', /ImageBitmap, a canvas, ImageData/);
  throwsNaming(k('pixels'), 't.baseColor', /ImageBitmap, a canvas, ImageData/);
  throwsNaming(() => textureSourceKind({ ...desc('baseColor', { width: 1, height: 1, data: rgba(1, 1) }), bytes: new Uint8Array(1), mime: 'image/png' } as unknown as TextureDesc), 't.baseColor', /not both/);
  throwsNaming(() => textureSourceKind({ name: 'none', usage: 'baseColor', colorSpace: 'srgb' } as TextureDesc), 'none', /needs image, bytes \+ mime, or compressed/);
  throwsNaming(() => textureSourceKind({ name: 'b', usage: 'baseColor', colorSpace: 'srgb', bytes: new Uint8Array(4) } as TextureDesc), 'b', /mime type/);
});

test('texel bytes: RGBA as given, without a copy; a normal map keeps R and G', () => {
  const data = rgba(3, 2);
  const p: TexturePixels = { width: 3, height: 2, data };
  assert.equal(texelBytes(p, 'rgba8unorm-srgb'), data);
  assert.equal(texelBytes(p, 'rgba8unorm'), data);
  const clamped = new Uint8ClampedArray(data);
  const view = texelBytes({ width: 3, height: 2, data: clamped }, 'rgba8unorm');
  assert.equal(view.buffer, clamped.buffer);
  assert.deepEqual(Array.from(view), Array.from(data));
  const rg = texelBytes(p, 'rg8unorm');
  assert.equal(rg.length, 12);
  for (let i = 0; i < 6; i++) assert.deepEqual([rg[i * 2], rg[i * 2 + 1]], [data[i * 4], data[i * 4 + 1]]);
});

test('fitSize shrinks the longer side to the tier maximum, as bitmaps always were', () => {
  assert.equal(fitSize(1024, 1024, 1024), null);
  assert.deepEqual(fitSize(4096, 2048, 1024), [1024, 512]);
  assert.deepEqual(fitSize(3000, 7, 1024), [1024, 2]);
  assert.deepEqual(fitSize(5000, 1, 2048), [2048, 1]);
});

// ---- uploadTextures on a recording device ----

interface Rec {
  textures: { label: string; format: string; size: number[]; mipLevelCount: number }[];
  writes: { label: string; data: Uint8Array; bytesPerRow: number; size: number[] }[];
  copies: { label: string; source: unknown; premultipliedAlpha: boolean; size: number[] }[];
  passes: number;
  submits: number;
}

function recordingDevice(features: readonly string[] = [], maxTextureDimension2D = 8192): { device: GPUDevice; mips: MipGenerator; rec: Rec } {
  const rec: Rec = { textures: [], writes: [], copies: [], passes: 0, submits: 0 };
  const device = {
    features: new Set(features),
    limits: { maxTextureDimension2D },
    createTexture(d: { label: string; size: number[]; format: string; mipLevelCount?: number }) {
      rec.textures.push({ label: d.label, format: d.format, size: d.size, mipLevelCount: d.mipLevelCount ?? 1 });
      return { label: d.label, format: d.format, depthOrArrayLayers: 1, mipLevelCount: d.mipLevelCount ?? 1, createView: () => ({}), destroy() {} };
    },
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => { rec.passes++; return { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }; },
      finish: () => ({}),
    }),
    queue: {
      writeTexture(dst: { texture: { label: string } }, data: Uint8Array, layout: { bytesPerRow: number }, size: number[]) {
        rec.writes.push({ label: dst.texture.label, data, bytesPerRow: layout.bytesPerRow, size });
      },
      copyExternalImageToTexture(src: { source: unknown }, dst: { texture: { label: string }; premultipliedAlpha: boolean }, size: number[]) {
        rec.copies.push({ label: dst.texture.label, source: src.source, premultipliedAlpha: dst.premultipliedAlpha, size });
      },
      submit() { rec.submits++; },
    },
  } as unknown as GPUDevice;
  const pipelines = new Map(['rgba8unorm', 'rgba8unorm-srgb', 'rg8unorm'].map((f) => [f, {}])) as unknown as MipGenerator['pipelines'];
  const mips = { device, layout: {}, sampler: {}, pipelines } as unknown as MipGenerator;
  return { device, mips, rec };
}

/** Stubs of the browser's ImageData and createImageBitmap that record what they are given. */
function stubBitmaps(): { calls: { source: unknown; options: ImageBitmapOptions }[]; closed: unknown[]; restore(): void } {
  const saved = { ImageData: g.ImageData, createImageBitmap: g.createImageBitmap };
  const calls: { source: unknown; options: ImageBitmapOptions }[] = [];
  const closed: unknown[] = [];
  g.ImageData = class { data: Uint8ClampedArray; width: number; height: number; constructor(d: Uint8ClampedArray, w: number, h: number) { this.data = d; this.width = w; this.height = h; } };
  g.createImageBitmap = (source: { width: number; height: number }, options: ImageBitmapOptions) => {
    calls.push({ source, options });
    const bitmap = {
      width: options.resizeWidth ?? source.width, height: options.resizeHeight ?? source.height,
      close() { closed.push(bitmap); },
    };
    return Promise.resolve(bitmap);
  };
  return { calls, closed, restore() { g.ImageData = saved.ImageData; g.createImageBitmap = saved.createImageBitmap; } };
}

test('pixels upload byte for byte in the format of their usage, with the mip chain generated on the GPU', async () => {
  const { device, mips, rec } = recordingDevice();
  const usages: TextureUsage[] = ['baseColor', 'emissive', 'specular', 'normal', 'orm'];
  const data = usages.map((_, i) => rgba(8, 4, i + 1));
  const descs = usages.map((u, i) => desc(u, { width: 8, height: 4, data: data[i] }));
  const textures = await uploadTextures(device, createMemory(), mips, descs, 2048);
  assert.equal(textures.length, 5);
  assert.deepEqual(rec.textures.map((t) => t.format), usages.map((u) => FORMAT[u]));
  assert.deepEqual(rec.textures.map((t) => t.mipLevelCount), usages.map(() => mipCount(8, 4)));
  assert.equal(rec.copies.length, 0);
  assert.equal(rec.writes.length, 5);
  for (const [i, u] of usages.entries()) {
    const w = rec.writes[i];
    assert.deepEqual(w.size, [8, 4]);
    if (u === 'normal') {
      assert.equal(w.bytesPerRow, 16);
      assert.deepEqual(Array.from(w.data), Array.from(texelBytes({ width: 8, height: 4, data: data[i] }, 'rg8unorm')));
    } else {
      // Colour bytes stay sRGB-encoded (the texture's -srgb format decodes them when sampled); data bytes stay data.
      assert.equal(w.bytesPerRow, 32);
      assert.equal(w.data, data[i]);
    }
  }
  assert.equal(rec.passes, 5 * (mipCount(8, 4) - 1));
  assert.equal(rec.submits, 1);
  // mipmaps: false writes level 0 only.
  const one = recordingDevice();
  await uploadTextures(one.device, createMemory(), one.mips, [desc('orm', { width: 8, height: 8, data: rgba(8, 8) }, { mipmaps: false })], 2048);
  assert.equal(one.rec.textures[0].mipLevelCount, 1);
  assert.equal(one.rec.passes, 0);
});

/** Block-compressed levels of `format`, `width` × `height`, `count` levels, each byte its level's number. */
function blocks(format: BlockFormat, width: number, height: number, count = mipCount(width, height)): CompressedLevels {
  const levels = Array.from({ length: count }, (_, i) => new Uint8Array(blockLevelBytes(format, Math.max(1, width >> i), Math.max(1, height >> i))).fill(i + 1));
  return { format, width, height, levels };
}

function compressed(usage: TextureUsage, levels: CompressedLevels, extra: { mipmaps?: boolean } = {}): ResolvedTexture {
  return { name: `c.${usage}`, usage, colorSpace: COLOR_SPACE[usage], compressed: levels, ...extra } as ResolvedTexture;
}

test('block-compressed levels upload as given: their block format, one write per level, no mips generated', async () => {
  const { device, mips, rec } = recordingDevice(['texture-compression-bc']);
  const base = blocks('bc7-rgba-unorm-srgb', 16, 8), normal = blocks('bc5-rg-unorm', 8, 8, 2), orm = blocks('bc7-rgba-unorm', 8, 8);
  const textures = await uploadTextures(device, createMemory(), mips, [compressed('baseColor', base), compressed('normal', normal), compressed('orm', orm)], 2048);
  assert.equal(textures.length, 3);
  assert.deepEqual(rec.textures.map((t) => [t.format, t.size, t.mipLevelCount]), [
    ['bc7-rgba-unorm-srgb', [16, 8], mipCount(16, 8)], ['bc5-rg-unorm', [8, 8], 2], ['bc7-rgba-unorm', [8, 8], mipCount(8, 8)],
  ]);
  assert.equal(rec.writes.length, mipCount(16, 8) + 2 + mipCount(8, 8));
  assert.deepEqual(rec.writes.slice(0, mipCount(16, 8)).map((w) => [w.data, w.size]), base.levels.map((l, i) => [l, [Math.max(4, 16 >> i), Math.max(4, 8 >> i)]]));
  assert.equal(rec.passes, 0, 'no mip generation');
  assert.equal(rec.copies.length, 0);
  // The tier's size leaves out the levels above it; mipmaps: false keeps the first that fits.
  const small = recordingDevice(['texture-compression-bc']);
  await uploadTextures(small.device, createMemory(), small.mips, [compressed('baseColor', base), compressed('orm', orm, { mipmaps: false })], 8);
  assert.deepEqual(small.rec.textures.map((t) => [t.size, t.mipLevelCount]), [[[8, 4], mipCount(16, 8) - 1], [[8, 8], 1]]);
  assert.equal(small.rec.writes[0].data, base.levels[1]);
});

test('compressed textures fail at load, naming the texture: a format the usage cannot sample, a device without it, bad levels', async () => {
  const fails = async (features: string[], d: ResolvedTexture, pattern: RegExp, deviceMax?: number): Promise<void> => {
    const { device, mips, rec } = recordingDevice(features, deviceMax);
    await assert.rejects(uploadTextures(device, createMemory(), mips, [desc('orm', { width: 1, height: 1, data: rgba(1, 1) }), d], 2048),
      (e: unknown) => e instanceof EngineError && e.message.includes(`texture ${d.name}`) && pattern.test(e.message));
    assert.equal(rec.textures.length, 0, 'nothing created');
  };
  const bc = ['texture-compression-bc'];
  await fails(bc, compressed('normal', blocks('bc7-rgba-unorm', 8, 8)), /normal \(linear\) needs bc5-rg-unorm, astc-<W>x<H>-unorm or eac-rg11unorm blocks, got bc7-rgba-unorm$/);
  await fails(bc, compressed('baseColor', blocks('bc7-rgba-unorm', 8, 8)), /baseColor \(srgb\) needs bc7-rgba-unorm-srgb, astc-<W>x<H>-unorm-srgb, etc2-rgb8unorm-srgb or etc2-rgba8unorm-srgb blocks, got bc7-rgba-unorm$/);
  await fails([], compressed('baseColor', blocks('bc7-rgba-unorm-srgb', 8, 8)), /needs texture-compression-bc, which this device does not offer/);
  const short = blocks('bc7-rgba-unorm-srgb', 8, 8);
  await fails(bc, compressed('baseColor', { ...short, levels: [short.levels[0].subarray(1)] }), /level 0/);
  await fails(bc, compressed('baseColor', { ...short, width: 6 }), /multiple|block/);
  // Levels that cannot start within the device's limit (out of levels, or the next not whole blocks) fail before any
  // upload, where a decoded image would shrink; a start past the tier's size but within the device's uploads.
  await fails(bc, compressed('baseColor', blocks('bc7-rgba-unorm-srgb', 16, 8, 1)), /cannot start below 16 × 8.*at most 8 texels a side/, 8);
  await fails(bc, compressed('orm', blocks('bc7-rgba-unorm', 40, 8)), /cannot start below 20 × 4.*at most 16 texels a side/, 16);
  const roomy = recordingDevice(bc, 16);
  await uploadTextures(roomy.device, createMemory(), roomy.mips, [compressed('orm', blocks('bc7-rgba-unorm', 32, 8))], 8);
  assert.deepEqual(roomy.rec.textures.map((t) => t.size), [[16, 4]], '8 × 2 is not whole blocks; 16 × 4 is within the device');
  throwsNaming(() => textureSourceKind({ ...compressed('baseColor', short), image: { width: 1, height: 1, data: rgba(1, 1) } } as unknown as TextureDesc), 'c.baseColor', /one of image, bytes or compressed/);
  assert.equal(textureSourceKind(compressed('baseColor', short)), 'compressed');
});

test('a wrong colour space or a bad source fails before anything is decoded or created', async () => {
  const { device, mips, rec } = recordingDevice();
  const good = desc('baseColor', { width: 1, height: 1, data: rgba(1, 1) });
  const cases: [ResolvedTexture, RegExp][] = [
    [{ ...desc('normal', { width: 1, height: 1, data: rgba(1, 1) }), colorSpace: 'srgb' }, /normal must be linear/],
    [{ ...desc('orm', { width: 1, height: 1, data: rgba(1, 1) }), colorSpace: 'srgb' }, /orm must be linear/],
    [{ ...desc('baseColor', { width: 1, height: 1, data: rgba(1, 1) }), colorSpace: 'linear' }, /baseColor must be srgb/],
    [{ ...desc('emissive', { width: 1, height: 1, data: rgba(1, 1) }), colorSpace: 'linear' }, /emissive must be srgb/],
    [desc('baseColor', { width: 2, height: 2, data: rgba(1, 1) }), /needs 16/],
  ];
  const stub = stubBitmaps();
  try {
    for (const [bad, pattern] of cases) {
      await assert.rejects(uploadTextures(device, createMemory(), mips, [good, { ...bad, name: 'bad' }], 2048),
        (e: unknown) => e instanceof EngineError && e.message.includes('texture bad') && pattern.test(e.message));
    }
  } finally {
    stub.restore();
  }
  assert.equal(rec.textures.length, 0);
  assert.equal(stub.calls.length, 0);
});

test('pixels larger than the tier maximum become the bitmap a caller would make, shrunk as every bitmap is', async () => {
  const { device, mips, rec } = recordingDevice();
  const stub = stubBitmaps();
  try {
    const data = rgba(64, 16);
    await uploadTextures(device, createMemory(), mips, [desc('baseColor', { width: 64, height: 16, data })], 32);
    // createImageBitmap(new ImageData(bytes), decode options), then the shrink every bitmap gets.
    assert.equal(stub.calls.length, 2);
    const image = stub.calls[0].source as { data: Uint8ClampedArray; width: number; height: number };
    assert.equal(image.data.buffer, data.buffer, 'the ImageData views the caller\'s bytes');
    assert.deepEqual([image.width, image.height], [64, 16]);
    assert.deepEqual(stub.calls[0].options, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    assert.deepEqual(stub.calls[1].options, { premultiplyAlpha: 'none', colorSpaceConversion: 'none', resizeWidth: 32, resizeHeight: 8, resizeQuality: 'high' });
    assert.equal(rec.writes.length, 0);
    assert.deepEqual(rec.copies.map((c) => [c.premultipliedAlpha, c.size]), [[false, [32, 8]]]);
    assert.deepEqual(rec.textures[0].size, [32, 8]);
    assert.equal(stub.closed.length, 2, 'both bitmaps are the upload\'s own and are closed');
  } finally {
    stub.restore();
  }
});

test('a canvas is read as createImageBitmap with premultiplyAlpha and colorSpaceConversion none reads it', async () => {
  const { device, mips, rec } = recordingDevice();
  const stub = stubBitmaps();
  try {
    const canvas = { width: 16, height: 8, getContext: () => null };
    const offscreen = { width: 64, height: 64, getContext: () => null, convertToBlob() {} };
    const bitmap = { width: 4, height: 4, close() { throw new Error('the caller\'s bitmap must not be closed'); } };
    await uploadTextures(device, createMemory(), mips, [desc('baseColor', canvas), desc('orm', offscreen), desc('normal', bitmap)], 32);
    // The canvas: one read; the larger one: a read, then the shrink every bitmap gets; the caller's bitmap: none.
    assert.equal(stub.calls.length, 3);
    assert.equal(stub.calls[0].source, canvas);
    assert.deepEqual(stub.calls[0].options, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    assert.equal(stub.calls[1].source, offscreen);
    assert.deepEqual(stub.calls[1].options, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    assert.deepEqual(stub.calls[2].options, { premultiplyAlpha: 'none', colorSpaceConversion: 'none', resizeWidth: 32, resizeHeight: 32, resizeQuality: 'high' });
    assert.deepEqual(rec.copies.map((c) => [c.label, c.premultipliedAlpha, c.size]), [
      ['t.baseColor', false, [16, 8]], ['t.orm', false, [32, 32]], ['t.normal', false, [4, 4]],
    ]);
    assert.equal(rec.copies[2].source, bitmap);
    assert.deepEqual(rec.textures.map((t) => t.format), ['rgba8unorm-srgb', 'rgba8unorm', 'rg8unorm']);
    // Every bitmap made here is closed once uploaded: the canvas's, and the large canvas's read and its shrink.
    assert.equal(stub.closed.length, 3);
  } finally {
    stub.restore();
  }
});

test('a scene with pixel textures builds and draws on the fake WebGPU, with no browser image API', async () => {
  const fake = installFakeWebGpu();
  try {
    assert.equal(g.createImageBitmap, undefined);
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    const quad: MeshDesc = {
      name: 'quad', layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
      indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
      aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
    };
    const glass: MaterialDesc = {
      glass: { transmissionFactor: 0.9, thicknessFactor: 0.5, transmissionTexture: 4, thicknessTexture: 5 },
    };
    const material: MaterialDesc = {
      name: 'm', emissiveFactor: [1, 1, 1],
      baseColorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 3,
    };
    const content: SceneContent = {
      meshes: [quad],
      textures: [
        desc('baseColor', { width: 4, height: 4, data: rgba(4, 4), colorSpace: 'srgb' }),
        desc('normal', { width: 4, height: 4, data: rgba(4, 4, 2) }),
        desc('orm', { width: 2, height: 2, data: new Uint8ClampedArray(16) }),
        desc('emissive', { width: 1, height: 1, data: new Uint8Array([255, 128, 0, 255]) }),
        { usage: 'transmission', image: { width: 1, height: 1, data: rgba(1, 1, 4) } },
        { usage: 'thickness', image: { width: 1, height: 1, data: rgba(1, 1, 5) } },
      ],
      materials: [material, glass],
      statics: [{ mesh: 0 }, { mesh: 0, position: [1, 0, 0], materials: [1] }],
      lights: [],
    };
    const scene = await engine.createScene(content);
    assert.deepEqual(scene.internal.textures.map((t) => t.format), ['rgba8unorm-srgb', 'rg8unorm', 'rgba8unorm', 'rgba8unorm-srgb', 'rgba8unorm', 'rgba8unorm']);
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 3, 0, 0, 0);
    engine.frame(scene, camera, 16.7);
    assert.equal(engine.stats.opaqueColor, 1);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a scene with block-compressed textures builds and draws; a slot takes the block format that samples as its own', async () => {
  const fake = installFakeWebGpu({ features: ['texture-compression-bc'] });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    assert.equal(engine.caps.bc, true);
    const quad: MeshDesc = {
      name: 'quad', layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
      indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
      aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
    };
    const textures: TextureDesc[] = [
      { name: 'base', usage: 'baseColor', compressed: blocks('bc7-rgba-unorm-srgb', 8, 8) },
      { name: 'normal', usage: 'normal', compressed: blocks('bc5-rg-unorm', 8, 8) },
      { name: 'orm', usage: 'orm', compressed: blocks('bc7-rgba-unorm', 8, 8) },
    ];
    const content: SceneContent = {
      meshes: [quad], textures, materials: [{ name: 'm', baseColorTexture: 0, normalTexture: 1, ormTexture: 2 }], statics: [{ mesh: 0 }], lights: [],
    };
    const scene = await engine.createScene(content);
    assert.deepEqual(scene.internal.textures.map((t) => t.format), ['bc7-rgba-unorm-srgb', 'bc5-rg-unorm', 'bc7-rgba-unorm']);
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 3, 0, 0, 0);
    engine.frame(scene, camera, 16.7);
    assert.deepEqual(fake.misuse, []);
    // A BC5 normal map in the base colour slot: the slot samples rgba8unorm-srgb.
    await assert.rejects(engine.createScene({ ...content, materials: [{ name: 'm', baseColorTexture: 1 }] }),
      (e: unknown) => e instanceof EngineError && /texture normal \(normal, bc5-rg-unorm\) cannot be used as baseColor/.test(e.message));
    engine.destroy();
  } finally {
    fake.restore();
  }
});
