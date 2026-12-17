// KHR_texture_basisu end to end: a GLB whose textures are KTX2 files of BasisLZ/ETC1S or UASTC data packs, with the
// packer's own codecs or Node's; each texture is stored as a PNG of its decoded level 0, which reads back as the
// tool's own texels for both encodings; with `compress: ['bc']` the variants are
// made from those pixels; a texture with a PNG fallback packs from the PNG; and a KTX2 file the packer cannot take is
// refused, naming the file and the image. The KTX2 files are the black-box vectors of test/pack/basis-vectors.ts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import type { PackToc, TocTexture } from '../../src/asset/pack-format.ts';
import { decodeBc5, decodeBc7 } from '../../src/pack/bc-decode.ts';
import { basisChannels } from '../../src/pack/basis.ts';
import { readBasisKtx2, uastcBlocks } from '../../src/pack/basis-ktx2.ts';
import { buildPack, type BuildOptions, type PackResult } from '../../src/pack/build.ts';
import { resolveCodecs } from '../../src/pack/codecs.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { DECODED_IMAGE_BUDGET, ImageTable } from '../../src/pack/materials.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { decodeUastc } from '../../src/pack/uastc.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { BASIS_VECTORS } from './basis-vectors.ts';
import { encodeTestBasisKtx2 } from './basis-encode.ts';
import { SliceWriter, encodeEtc1sGlobal } from './etc1s-encode.ts';
import { GltfBuilder } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'));
const vector = (name: string): { ktx2: Uint8Array; texels: Uint8Array } => {
  const v = BASIS_VECTORS.find((x) => x.name === name);
  assert.ok(v, name);
  return { ktx2: hex(v.ktx2), texels: hex(v.levels[0]) };
};

type Slot = 'baseColor' | 'normal' | 'occlusion' | 'emissive';
interface TextureSpec {
  slot: Slot;
  name: string;
  ktx2?: Uint8Array;
  /** A PNG source beside the KTX2 one (the extension's fallback). */
  png?: Uint8Array;
}

/** A quad whose one material samples each texture in its slot; KHR_texture_basisu required unless a fallback is given. */
function glb(textures: TextureSpec[], required = true): Uint8Array {
  const g = new GltfBuilder();
  g.json.extensionsUsed = ['KHR_texture_basisu'];
  if (required) g.json.extensionsRequired = ['KHR_texture_basisu'];
  g.json.textures = [];
  const info = textures.map((t) => {
    const tex: Record<string, unknown> = {};
    if (t.png) tex.source = g.image(t.png, 'image/png', `${t.name}-png`);
    if (t.ktx2) tex.extensions = { KHR_texture_basisu: { source: g.image(t.ktx2, 'image/ktx2', t.name) } };
    return { index: g.json.textures.push(tex) - 1 };
  });
  const slot = (s: Slot): { index: number } | undefined => info[textures.findIndex((t) => t.slot === s)];
  const material = g.material({
    name: 'basis',
    pbrMetallicRoughness: { baseColorTexture: slot('baseColor') },
    normalTexture: slot('normal'), occlusionTexture: slot('occlusion'), emissiveTexture: slot('emissive'),
    emissiveFactor: [1, 1, 1],
  });
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TANGENT: g.accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2'),
  };
  const mesh = g.mesh({ name: 'quad', primitives: [{ attributes, indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }), material }] });
  g.scene([g.node({ name: 'quad', mesh })]);
  return g.glb();
}

const texture = (toc: PackToc, name: string): TocTexture => {
  const t = toc.textures.find((x) => x.name === name);
  assert.ok(t, name);
  return t;
};

/** The RGBA8 pixels of a packed image section. */
async function storedPixels(r: PackResult, name: string): Promise<{ width: number; height: number; rgba: Uint8Array }> {
  return decodePngPixels(await (await openPack(r.bytes)).section(texture(r.toc, name).section), nodeCodecs.inflate);
}

/** UASTC level 0 with the UASTC chapter's sRGB widening for an sRGB texture. */
function uastcPixels(ktx2: Uint8Array): Uint8Array {
  const k = readBasisKtx2(ktx2, 'x');
  return basisChannels(decodeUastc(uastcBlocks(k, 0, resolveCodecs(), 'x'), k.width, k.height, k.srgb), k);
}

function psnr(got: ArrayLike<number>, want: ArrayLike<number>, stride: number, first: number, count: number): number {
  let se = 0;
  for (let i = 0; i < count; i++) se += (got[i * stride + first] - want[i * stride + first]) ** 2;
  return se === 0 ? Infinity : 10 * Math.log10((255 * 255 * count) / se);
}

const SET: TextureSpec[] = [
  { slot: 'baseColor', name: 'albedo', ktx2: vector('uastc-rgba16-q2').ktx2 },
  { slot: 'normal', name: 'bumps', ktx2: vector('uastc-normal16').ktx2 },
  { slot: 'occlusion', name: 'ao', ktx2: vector('etc1s-gray8').ktx2 },
  { slot: 'emissive', name: 'glow', ktx2: vector('etc1s-alpha16').ktx2 },
];

test('a GLB of KTX2 textures packs, each stored as a PNG of its decoded pixels, with or without codecs', async () => {
  const own = buildPack([{ file: 'basis.glb', bytes: glb(SET) }]), node = buildPack([{ file: 'basis.glb', bytes: glb(SET) }], { codecs: nodeCodecs });
  assert.deepEqual(own.warnings, []);
  for (const r of [own, node]) {
    assert.deepEqual(r.toc.textures.map((t) => [t.name, t.mimeType, t.width, t.height, t.colorSpace, t.usages]), [
      ['albedo', 'image/png', 16, 16, 'srgb', ['baseColor']], ['bumps', 'image/png', 16, 16, 'linear', ['normal']],
      ['glow', 'image/png', 16, 16, 'srgb', ['emissive']], ['ao', 'image/png', 8, 8, 'linear', ['occlusion']],
    ]);
    // The tool's own texels, sRGB UASTC included (bit-replicated endpoints, UASTC_SRGB_WIDENING).
    assert.deepEqual((await storedPixels(r, 'glow')).rgba, vector('etc1s-alpha16').texels);
    assert.deepEqual((await storedPixels(r, 'ao')).rgba, vector('etc1s-gray8').texels);
    assert.deepEqual((await storedPixels(r, 'bumps')).rgba, vector('uastc-normal16').texels);
    assert.deepEqual((await storedPixels(r, 'albedo')).rgba, vector('uastc-rgba16-q2').texels);
    // The chapter's sRGB widening would move some of them by one step.
    const widened = uastcPixels(vector('uastc-rgba16-q2').ktx2), tool = vector('uastc-rgba16-q2').texels;
    assert.ok(widened.every((v, i) => Math.abs(v - tool[i]) <= 1) && widened.some((v, i) => v !== tool[i]));
  }
  // The same pixels; the PNG files differ where the deflate codecs do.
  assert.notDeepEqual(own.bytes, node.bytes);
  for (const name of ['albedo', 'bumps', 'ao', 'glow']) assert.deepEqual(await storedPixels(own, name), await storedPixels(node, name), name);
  // One KTX2 file used twice is stored once.
  const twice = buildPack([{ file: 'twice.glb', bytes: glb([SET[0], { ...SET[0], slot: 'emissive', name: 'albedo-again' }]) }]);
  assert.equal(twice.toc.textures.length, 1);
  assert.deepEqual(twice.toc.textures[0].usages, ['baseColor', 'emissive']);
});

test('with compress bc the variants are made from the decoded pixels, and a texture that is not whole blocks keeps its image', async () => {
  const r = buildPack([{ file: 'basis.glb', bytes: glb(SET) }], { compress: ['bc'] });
  const pack = await openPack(r.bytes);
  // The bounds sit a little under what BC7 and BC5 reach on these images (albedo is noisy: 31.0 dB in blue).
  const bounds: Record<string, [string, number]> = { albedo: ['bc7-rgba-unorm-srgb', 30], bumps: ['bc5-rg-unorm', 45], ao: ['bc7-rgba-unorm', 45], glow: ['bc7-rgba-unorm-srgb', 36] };
  for (const [name, [format, db]] of Object.entries(bounds)) {
    const t = texture(r.toc, name), v = t.variants?.find((x) => x.format === format);
    assert.ok(v, `${name}: ${format}`);
    const pixels = await storedPixels(r, name), level0 = (await pack.section(v.section)).subarray(v.levels[0].offset, v.levels[0].offset + v.levels[0].length);
    if (format === 'bc5-rg-unorm') {
      // BC5 decodes to values of 0 to 255 (not rounded): X and Y against red and green.
      const rg = decodeBc5(level0, t.width, t.height), n = t.width * t.height;
      for (const c of [0, 1]) {
        const quality = psnr(rg.filter((_, i) => i % 2 === c), Float64Array.from({ length: n }, (_, i) => pixels.rgba[i * 4 + c]), 1, 0, n);
        assert.ok(quality >= db, `${name} channel ${c}: ${quality.toFixed(1)} dB`);
      }
    } else {
      const texels = decodeBc7(level0, t.width, t.height);
      for (let c = 0; c < 4; c++) {
        const quality = psnr(texels, pixels.rgba, 4, c, t.width * t.height);
        assert.ok(quality >= db, `${name} channel ${c}: ${quality.toFixed(1)} dB`);
      }
    }
  }
  // 7 × 5 texels, from either encoding: its image alone, and why.
  for (const odd of ['uastc-rgba7x5', 'etc1s-rgba7x5']) {
    const small = buildPack([{ file: 'odd.glb', bytes: glb([{ slot: 'baseColor', name: 'odd', ktx2: vector(odd).ktx2 }]) }], { compress: ['bc'] });
    assert.equal(texture(small.toc, 'odd').variants, undefined, odd);
    assert.deepEqual(small.stats.textureVariants.map((s) => [s.missing, s.reason]), [[['bc7-rgba-unorm-srgb'], '7 × 5 is not a whole number of 4 × 4 blocks']], odd);
    assert.ok(small.warnings.includes("image 'odd': no bc7-rgba-unorm-srgb variant (7 × 5 is not a whole number of 4 × 4 blocks); its image is stored and loads in its place"), odd);
  }
});

test('a texture with a PNG fallback packs from the PNG, stored as it is, and its KTX2 file is not read', async () => {
  const png = rgbaPng(4, 4, new Uint8Array(64).map((_, i) => (i * 29) & 255));
  // A KTX2 file the packer would refuse: it is never decoded.
  const broken = vector('etc1s-leaf16').ktx2.slice(0, 100);
  const r = buildPack([{ file: 'fallback.glb', bytes: glb([{ slot: 'baseColor', name: 'leaf', ktx2: broken, png }], false) }]);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.toc.textures.map((t) => [t.name, t.mimeType]), [['leaf-png', 'image/png']]);
  assert.deepEqual(await (await openPack(r.bytes)).section(r.toc.textures[0].section), png);
});

test('a KTX2 file the packer cannot take is refused, naming the file and the image', () => {
  const refused = (ktx2: Uint8Array, message: RegExp, what: string, options: BuildOptions = {}): void => {
    assert.throws(() => buildPack([{ file: 'bad.glb', bytes: glb([{ slot: 'baseColor', name: 'albedo', ktx2 }]) }], options),
      (e: unknown) => e instanceof GlbError && message.test(e.message), what);
  };
  const etc1s = vector('etc1s-leaf16').ktx2;
  refused(etc1s.slice(0, etc1s.length - 10), /^bad\.glb: image 'albedo': level 0 \(\d+ bytes at \d+\) runs past the end of the file/, 'truncated');
  const cube = encodeTestBasisKtx2({ model: 166, channels: [3], width: 4, height: 4, levels: [new Uint8Array(16)], faces: 6 });
  refused(cube, /^bad\.glb: image 'albedo': is a cube map \(6 faces\); KHR_texture_basisu takes a 2D texture$/, 'cube map');
  const array = encodeTestBasisKtx2({ model: 166, channels: [3], width: 4, height: 4, levels: [new Uint8Array(16)], layers: 2 });
  refused(array, /^bad\.glb: image 'albedo': is a texture array \(2 layers\); KHR_texture_basisu takes a 2D texture$/, 'array');
  // A Zstandard level that is not a frame, through the packer's own decompressor and through Node's.
  const zstd = vector('uastc-normal16').ktx2.slice(), level = readBasisKtx2(zstd, 'x').levels[0].bytes;
  zstd[level.byteOffset - zstd.byteOffset] ^= 0x5a;
  refused(zstd, /^bad\.glb: image 'albedo': level 0 \(\d+ bytes\) does not decompress to the 256 bytes its index gives \(Zstandard: /, 'damaged Zstandard');
  refused(zstd, /^bad\.glb: image 'albedo': level 0 \(\d+ bytes\) does not decompress to the 256 bytes its index gives \(Zstandard: /, 'damaged Zstandard, Node', { codecs: nodeCodecs });
  // A texture with neither source.
  const g = glb([{ slot: 'baseColor', name: 'none' }]);
  assert.throws(() => buildPack([{ file: 'none.glb', bytes: g }]), (e: unknown) => e instanceof GlbError && /: texture 0 has no image source$/.test(e.message));
});

test('the decoded pixels of one GLB are charged to its budget before they are decoded', () => {
  assert.equal(DECODED_IMAGE_BUDGET, 1024 * 1024 * 1024, 'by default, four images of 8192 × 8192');
  const table = new ImageTable(resolveCodecs(), 2048), warn = (): void => {};
  // Two 16 × 16 images take the 2,048 bytes; the same file again is stored once and not charged again.
  table.add(vector('etc1s-rgb16-q128').ktx2, 'first', 'image/ktx2', 'a.glb', warn);
  table.add(vector('uastc-rgba16-q2').ktx2, 'second', 'image/ktx2', 'a.glb', warn);
  table.add(vector('etc1s-rgb16-q128').ktx2, 'again', 'image/ktx2', 'a.glb', warn);
  assert.throws(() => table.add(vector('etc1s-leaf16').ktx2, 'third', 'image/ktx2', 'a.glb', warn),
    (e: unknown) => e instanceof GlbError && e.message === "a.glb: image 'third': its 1024 bytes of decoded pixels take a.glb to 3072, more than the 2048 one file may decode");
  // Another GLB has a budget of its own.
  table.add(vector('etc1s-leaf16').ktx2, 'third', 'image/ktx2', 'b.glb', warn);
  assert.equal(table.images.length, 3);
  // A 6-kilobyte ETC1S file of 8192 × 8192 texels (one endpoint, one selector, runs) is refused before any of its
  // 256 MiB of pixels is decoded.
  const side = 8192, bx = side / 4, groups = bx / 2, w = new SliceWriter(1, 1, 1);
  w.pred(3 | (1 << 4)).delta(0).selector(0).run(bx * bx - 1);
  for (let gy = 0; gy < groups; gy++) {
    if (gy > 0) w.pred(1 | (1 << 4));
    w.pred(0).predRepeat(groups - 2);
  }
  const slice = w.bytes();
  const huge = encodeTestBasisKtx2({ model: 163, channels: [0], width: side, height: side, levels: [slice],
    globalData: encodeEtc1sGlobal({ endpoints: [[3, 10, 20, 30]], selectors: [[0x1b, 0x1b, 0x1b, 0x1b]], historySize: 1, images: [[0, slice.length, 0, 0]] }) });
  assert.ok(huge.length < 8192, `${huge.length} bytes`);
  const bytes = glb([{ name: 'huge', slot: 'baseColor', ktx2: huge }]);
  assert.throws(() => buildPack([{ bytes, file: 'tiny.glb' }]), /decoding Basis image 'huge'.*PackBuildOptions.budget.bytes/);
  assert.throws(() => buildPack([{ bytes, file: 'tiny.glb' }], { budget: { bytes: 2 ** 31 } }), /decoding Basis image 'huge'.*PackBuildOptions.budget.steps/);
  const t = performance.now();
  assert.throws(() => new ImageTable(resolveCodecs(), 64 << 20).add(huge, 'huge', 'image/ktx2', 'c.glb', warn),
    (e: unknown) => e instanceof GlbError && /^c\.glb: image 'huge': its 268435456 bytes of decoded pixels take c\.glb to 268435456, more than the 67108864 one file may decode$/.test(e.message));
  assert.ok(performance.now() - t < 200, `${(performance.now() - t).toFixed(0)} ms`);
});
