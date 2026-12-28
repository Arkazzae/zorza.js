// Pre-encoded texture variants: KTX2 files read by src/pack/ktx2.ts, and the packer storing them in place of the
// variants it would make (PackInput.textureVariants). KTX2 files come from test/pack/ktx2-encode.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePackToc, type TextureBlockFormat } from '../../src/asset/pack-format.ts';
import { BLOCK_FORMAT_INFO } from '../../src/asset/texture-variant-formats.ts';
import { openPack, type TextureCompression } from '../../src/asset/pack-reader.ts';
import { blockLevelBytes } from '../../src/gpu/block-formats.ts';
import { encodeBc5, encodeBc7 } from '../../src/pack/bc.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import type { BuildOptions, PackInput, TextureVariantInput } from '../../src/pack/build.ts';
import { deflateSync, zstdCompressSync } from 'node:zlib';
import { inflate } from '../../src/pack/inflate.ts';
import { readKtx2 } from '../../src/pack/ktx2.ts';
import { mipChain } from '../../src/pack/mips.ts';
import { formatStats, inspectPack } from '../../src/pack/report.ts';
import { GltfBuilder } from './fixtures.ts';
import { encodeTestKtx2 } from './ktx2-encode.ts';
import { rgbaPng } from './png-encode.ts';

/** A w × h RGBA image: a ramp per channel, shifted by `salt`. */
function pixels(w: number, h: number, salt: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) out.set([(i * 7 + salt) & 255, (i * 3 + salt * 5) & 255, (salt * 11 + (i >> 2)) & 255, 255], i * 4);
  return out;
}

/** The block levels of a chain of `rgba`, `count` of them (all by default). */
function chain(rgba: Uint8Array, w: number, h: number, format: 'srgb' | 'unorm' | 'bc5', count?: number): Uint8Array[] {
  const levels = mipChain(rgba, w, h, format === 'srgb').map((l) => (format === 'bc5' ? encodeBc5 : encodeBc7)(l.rgba, l.width, l.height));
  return levels.slice(0, count ?? levels.length);
}

const VK = { bc5: 141, unorm: 145, srgb: 146 } as const;

test('a KTX2 file gives its format, size and levels, whole or decompressed, largest level first', () => {
  const levels = chain(pixels(16, 8, 1), 16, 8, 'srgb');
  for (const scheme of [0, 2, 3]) {
    const k = readKtx2(encodeTestKtx2({ vkFormat: VK.srgb, width: 16, height: 8, levels, scheme, orientation: 'rd' }), 'leaf.ktx2', nodeCodecs);
    assert.equal(k.format, 'bc7-rgba-unorm-srgb');
    assert.deepEqual([k.width, k.height], [16, 8]);
    assert.deepEqual(k.levels, levels, `scheme ${scheme}`);
  }
  assert.equal(readKtx2(encodeTestKtx2({ vkFormat: VK.unorm, width: 16, height: 8, levels }), 'orm.ktx2', nodeCodecs).format, 'bc7-rgba-unorm');
  const normal = chain(pixels(8, 8, 2), 8, 8, 'bc5', 2);
  const n = readKtx2(encodeTestKtx2({ vkFormat: VK.bc5, width: 8, height: 8, levels: normal, orientation: 'rd' }), 'n.ktx2', nodeCodecs);
  assert.deepEqual([n.format, n.levels.length], ['bc5-rg-unorm', 2]);
  // levelCount 0 ("make the rest at load") holds one level, which is what a pack then stores.
  assert.equal(readKtx2(encodeTestKtx2({ vkFormat: VK.srgb, width: 16, height: 8, levels: levels.slice(0, 1), levelCount: 0 }), 'one.ktx2', nodeCodecs).levels.length, 1);
});

test('a KTX2 file the packer cannot store is refused, and the message names the file and says why', () => {
  const levels = chain(pixels(16, 8, 1), 16, 8, 'srgb');
  const base = { vkFormat: VK.srgb, width: 16, height: 8, levels };
  const refused = (bytes: Uint8Array, message: RegExp): void => assert.throws(() => readKtx2(bytes, 'x.ktx2', nodeCodecs), (e: Error) => message.test(e.message), message.source);
  refused(new Uint8Array(100), /^x\.ktx2: not a KTX2 file \(bad identifier\)$/);
  refused(encodeTestKtx2({ ...base, vkFormat: 131 }), /^x\.ktx2: holds vkFormat 131 \(BC1 RGB\); a pack takes BC7 .* or BC5/);
  refused(encodeTestKtx2({ ...base, vkFormat: 0 }), /vkFormat 0 \(undefined \(Basis Universal\)\)/);
  refused(encodeTestKtx2({ ...base, scheme: 1 }), /is supercompressed with BasisLZ, which needs transcoding/);
  refused(encodeTestKtx2({ ...base, faces: 6 }), /holds a cube map; a pack takes one 2D texture$/);
  refused(encodeTestKtx2({ ...base, depth: 4 }), /holds a 3D texture/);
  refused(encodeTestKtx2({ ...base, layers: 2 }), /holds a texture array/);
  refused(encodeTestKtx2({ ...base, width: 18, levels: chain(pixels(18, 8, 1), 18, 8, 'srgb') }), /level 0 is 18 × 8, not a whole number of 4 × 4 blocks$/);
  refused(encodeTestKtx2({ ...base, levels: [...levels, levels[4]] }), /has 6 levels; a 16 × 8 texture has at most 5$/);
  refused(encodeTestKtx2({ ...base, levels: [levels[0], levels[0]] }), /level 1 holds 128 bytes; a 8 × 4 level of bc7-rgba-unorm-srgb takes 32$/);
  for (const orientation of ['ru', 'ld', 'lu', 'r', 'rdi', '']) {
    refused(encodeTestKtx2({ ...base, orientation }), new RegExp(`^x\\.ktx2: its KTXorientation is '${orientation}'; a pack takes 'rd', texels left to right and rows top to bottom, as glTF images run$`));
  }
  assert.equal(readKtx2(encodeTestKtx2({ ...base, orientation: 'rd' }), 'x.ktx2', nodeCodecs).levels.length, levels.length);
  const truncated = encodeTestKtx2(base);
  refused(truncated.subarray(0, truncated.length - 40), /level 0 runs past the end of the file$/);
  const corrupt = encodeTestKtx2({ ...base, scheme: 2 }), dv = new DataView(corrupt.buffer);
  corrupt.fill(0x55, dv.getUint32(80, true), dv.getUint32(80, true) + 8);
  refused(corrupt, /level 0 \(\d+ bytes of Zstandard data\) does not decompress to its 128 bytes \(/);
  const short = encodeTestKtx2({ ...base, scheme: 3 });
  new DataView(short.buffer).setUint32(80 + 16, 1000, true);
  refused(short, /level 0's index says 1000 bytes; a 16 × 8 level of bc7-rgba-unorm-srgb takes 128$/);
});

test('a side above the pack format\'s 65,536 texels is refused before any level size is worked out, naming the file', () => {
  const cases: [number, number, number][] = [[2 ** 31, 4, 16], [2 ** 32 - 4, 4, 16], [4, 2 ** 31, 16], [70_000, 4, 17_500 * 16], [65_540, 4, 16_385 * 16]];
  for (const [width, height, bytes] of cases) {
    const file = encodeTestKtx2({ vkFormat: VK.unorm, width, height, levels: [new Uint8Array(bytes)] });
    assert.throws(() => readKtx2(file, 'big.ktx2', nodeCodecs),
      new RegExp(`^GlbError: big\\.ktx2: level 0 is ${width} × ${height}; a pack takes textures of at most 65536 texels on a side$`), `${width} × ${height}`);
  }
  // The limit itself is a texture the reader takes.
  assert.equal(readKtx2(encodeTestKtx2({ vkFormat: VK.unorm, width: 65_536, height: 4, levels: [new Uint8Array(16_384 * 16)] }), 'wide.ktx2').width, 65_536);
  // Through buildPack the refusal names the input and the variant's file.
  const variant = encodeTestKtx2({ vkFormat: VK.srgb, width: 2 ** 31, height: 4, levels: [new Uint8Array(16)] });
  assert.throws(() => buildPack([{ file: 'x.glb', bytes: glb(), textureVariants: [{ image: 'leaf', file: 'big.ktx2', bytes: variant }] }]),
    /^GlbError: x\.glb: texture variant big\.ktx2: level 0 is 2147483648 × 4; a pack takes textures of at most 65536 texels on a side$/);
});

test('a short index, a partial row of blocks, a high offset and broken metadata all fail before reading a level', () => {
  const base = { vkFormat: VK.srgb, width: 8, height: 8, levels: [new Uint8Array(64)], orientation: 'rd' };
  const good = encodeTestKtx2(base), kv = new DataView(good.buffer).getUint32(56, true);
  const patched = (at: number, value: number): Uint8Array => {
    const bytes = good.slice();
    new DataView(bytes.buffer).setUint32(at, value, true);
    return bytes;
  };
  const refused = (bytes: Uint8Array, message: RegExp): void => { assert.throws(() => readKtx2(bytes, 'x.ktx2'), message); };
  refused(patched(40, 3).subarray(0, 132), /^GlbError: x\.ktx2: ends inside its level index$/);
  refused(encodeTestKtx2({ ...base, height: 6 }), /level 0 is 8 × 6, not a whole number of 4 × 4 blocks$/);
  refused(patched(84, 1), /an offset or length at byte 80 is past 4 GiB$/);
  refused(patched(60, good.length - kv + 1), /key\/value data runs past the end/);
  refused(patched(60, 2), /key\/value entry at byte \d+ has an incomplete length$/);
  refused(patched(kv, 30), /key\/value entry at byte \d+ of 30 bytes runs past the key\/value data$/);
  refused(patched(kv, 10), /has no terminated key$/);
  // A long embedded run of zeroes cannot turn into an unbounded regular expression search or error message.
  refused(encodeTestKtx2({ ...base, orientation: 'rd' + '\0'.repeat(16_384) + 'x' }), /KTXorientation value is too long \(16387 bytes\)$/);
});

test('levels that overlap each other or lie inside the header, index or descriptors are refused', () => {
  const levels = chain(pixels(8, 8, 3), 8, 8, 'unorm');
  const file = encodeTestKtx2({ vkFormat: VK.unorm, width: 8, height: 8, levels, orientation: 'rd' }), dv = new DataView(file.buffer);
  const at = (k: number): number => dv.getUint32(80 + k * 24, true);
  const moved = (k: number, offset: number): Uint8Array => { const f = file.slice(); new DataView(f.buffer).setUint32(80 + k * 24, offset, true); return f; };
  const refused = (bytes: Uint8Array, message: RegExp): void => { assert.throws(() => readKtx2(bytes, 'x.ktx2'), message, message.source); };
  // The key/value data (KTXorientation) ends where the levels may start.
  const end = dv.getUint32(56, true) + dv.getUint32(60, true);
  refused(moved(1, 0), new RegExp(`^GlbError: x\\.ktx2: level 1 starts at byte 0, inside the header, index and descriptors, which end at byte ${end}$`));
  refused(moved(0, 80), /level 0 starts at byte 80, inside the header/);
  refused(moved(2, end - 4), /level 2 starts at byte \d+, inside the header/);
  refused(moved(2, at(3)), new RegExp(`^GlbError: x\\.ktx2: levels 2 and 3 share bytes ${at(3)} to ${at(3) + 15}$`));
  refused(moved(0, at(1)), /^GlbError: x\.ktx2: levels 0 and 1 share bytes \d+ to \d+$/);
  assert.equal(readKtx2(file, 'x.ktx2').levels.length, 4);
});

/**
 * `file` with a data format descriptor of one basic block placed after its level index (KHR_DF 1.3 § 5): `transfer`
 * as its transfer function, and fields to break for a test.
 */
function withDescriptor(file: Uint8Array, transfer: number, change: { total?: number; vendorAndType?: number; blockSize?: number } = {}): Uint8Array {
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength), count = Math.max(1, dv.getUint32(40, true)), at = 80 + count * 24;
  const dfd = new Uint8Array(4 + 24 + 16), d = new DataView(dfd.buffer);
  d.setUint32(0, change.total ?? dfd.length, true);
  d.setUint32(4, change.vendorAndType ?? 0, true);
  d.setUint32(8, 2 | ((change.blockSize ?? 40) << 16), true); // version 2, block size
  dfd.set([128, 1, transfer, 0], 12); // colour model BC7, BT.709 primaries, the transfer function, no flags
  dfd.set([3, 3, 0, 0], 16); // 4 × 4 texel blocks
  dfd[20] = 16; // 16 bytes in plane 0
  const out = new Uint8Array(file.length + dfd.length), o = new DataView(out.buffer);
  out.set(file.subarray(0, at)); out.set(dfd, at); out.set(file.subarray(at), at + dfd.length);
  o.setUint32(48, at, true); o.setUint32(52, dfd.length, true);
  if (o.getUint32(56, true) !== 0) o.setUint32(56, o.getUint32(56, true) + dfd.length, true);
  for (let k = 0; k < count; k++) o.setUint32(80 + k * 24, o.getUint32(80 + k * 24, true) + dfd.length, true);
  return out;
}

test('a data format descriptor is checked: inside the file, a basic block first, and sRGB exactly when the format is', () => {
  const unorm = encodeTestKtx2({ vkFormat: VK.unorm, width: 8, height: 8, levels: chain(pixels(8, 8, 4), 8, 8, 'unorm') });
  const srgb = encodeTestKtx2({ vkFormat: VK.srgb, width: 8, height: 8, levels: chain(pixels(8, 8, 4), 8, 8, 'srgb') });
  const bc5 = encodeTestKtx2({ vkFormat: VK.bc5, width: 8, height: 8, levels: chain(pixels(8, 8, 4), 8, 8, 'bc5') });
  // Linear or unspecified on a linear format, sRGB on an sRGB one: read as the format says.
  for (const [file, transfer] of [[unorm, 1], [unorm, 0], [bc5, 1], [srgb, 2]] as const) assert.equal(readKtx2(withDescriptor(file, transfer), 'x.ktx2').levels.length, 4);
  const refused = (bytes: Uint8Array, message: RegExp): void => { assert.throws(() => readKtx2(bytes, 'x.ktx2'), message, message.source); };
  refused(withDescriptor(unorm, 2), /^GlbError: x\.ktx2: its data format descriptor gives the sRGB transfer function \(2\) for bc7-rgba-unorm, which is not an sRGB format$/);
  refused(withDescriptor(bc5, 2), /the sRGB transfer function \(2\) for bc5-rg-unorm, which is not an sRGB format$/);
  refused(withDescriptor(srgb, 1), /^GlbError: x\.ktx2: its data format descriptor gives transfer function 1 for bc7-rgba-unorm-srgb, an sRGB format, which takes sRGB \(2\)$/);
  refused(withDescriptor(srgb, 0), /gives transfer function 0 for bc7-rgba-unorm-srgb/);
  refused(withDescriptor(unorm, 1, { total: 40 }), /^GlbError: x\.ktx2: its data format descriptor says it holds 40 bytes; its index says 44$/);
  refused(withDescriptor(unorm, 1, { vendorAndType: 1 << 17 }), /starts with a block of vendor 0 and type 1, not a basic descriptor block$/);
  refused(withDescriptor(unorm, 1, { blockSize: 48 }), /its basic descriptor block says it holds 48 bytes, in a descriptor of 44$/);
  // Ranges past the end of the file.
  const outside = (offset: number, field: number, value: number): Uint8Array => {
    const f = unorm.slice(), dv = new DataView(f.buffer);
    dv.setUint32(offset, value, true); dv.setUint32(field, 1000, true);
    return f;
  };
  refused(outside(48, 52, 0xfffffff0), /^GlbError: x\.ktx2: its data format descriptor, 1000 bytes at byte 4294967280, runs past the end of the file$/);
  refused(outside(64, 72, unorm.length - 10), /^GlbError: x\.ktx2: its supercompression global data, 1000 bytes at byte \d+, runs past the end of the file$/);
  refused(outside(56, 60, unorm.length - 10), /its key\/value data runs past the end of the file$/);
});

test('a supercompressed level charges its format and footprint before any decoding', () => {
  for (const [vkFormat, width, length] of [[145, 8, 64], [147, 8, 32], [171, 8, 16]] as const) {
    const file = encodeTestKtx2({ vkFormat, width, height: 8, levels: [new Uint8Array(length)], scheme: 3 });
    let calls = 0;
    assert.throws(() => readKtx2(file, 'map.ktx2', { inflate: () => { calls++; return new Uint8Array(length); } }, (bytes) => {
      assert.equal(bytes, length);
      throw new Error('budget exhausted');
    }), /budget exhausted/);
    assert.equal(calls, 0);
  }
});

test('a supercompressed level whose index declares another length than its size is refused before it is decompressed', () => {
  const levels = chain(pixels(8, 8, 2), 8, 8, 'srgb');
  for (const [scheme, declared] of [[3, 1 << 30], [2, 1 << 30], [3, 63], [2, 65]] as const) {
    const file = encodeTestKtx2({ vkFormat: VK.srgb, width: 8, height: 8, levels: [levels[0]], scheme });
    new DataView(file.buffer).setUint32(80 + 16, declared, true);
    let calls = 0;
    const counted = (): Uint8Array => { calls++; return new Uint8Array(64); };
    assert.throws(() => readKtx2(file, 'x.ktx2', { inflate: counted, zstdDecompress: counted }),
      new RegExp(`^GlbError: x\\.ktx2: level 0's index says ${declared} bytes; a 8 × 8 level of bc7-rgba-unorm-srgb takes 64$`));
    assert.equal(calls, 0, `scheme ${scheme}: nothing decompressed`);
  }
});

test('a supercompressed level is decompressed into its size and no further, by either codec, or refused with both sizes', () => {
  // An 8 × 8 BC7 level takes 64 bytes; the stream holds 128 (or 1 MiB) of zeros, and the index says 64.
  const flooded = (scheme: 2 | 3, n: number): Uint8Array => {
    const file = encodeTestKtx2({ vkFormat: VK.srgb, width: 8, height: 8, levels: [new Uint8Array(64)], scheme }), dv = new DataView(file.buffer);
    const stored = new Uint8Array(scheme === 2 ? zstdCompressSync(new Uint8Array(n)) : deflateSync(new Uint8Array(n)));
    const out = new Uint8Array(dv.getUint32(80, true) + stored.length);
    out.set(file.subarray(0, dv.getUint32(80, true)));
    out.set(stored, dv.getUint32(80, true));
    new DataView(out.buffer).setUint32(88, stored.length, true);
    return out;
  };
  const codecs: [string, 2 | 3, Parameters<typeof readKtx2>[2]][] = [
    ['zlib, the packer\'s inflate', 3, { inflate }], ['zlib, Node\'s', 3, nodeCodecs], ['Zstandard, Node\'s', 2, nodeCodecs],
  ];
  for (const [name, scheme, given] of codecs) {
    const label = scheme === 2 ? 'Zstandard' : 'zlib';
    for (const n of [128, 1 << 20]) {
      assert.throws(() => readKtx2(flooded(scheme, n), 'x.ktx2', given),
        new RegExp(`^GlbError: x\\.ktx2: level 0 \\(\\d+ bytes of ${label} data\\) does not decompress to its 64 bytes \\(.+\\)$`), `${name}, ${n}`);
    }
    assert.equal(readKtx2(flooded(scheme, 64), 'x.ktx2', given).levels[0].length, 64, name);
  }
  // A codec that ignores the limit is still held to the level's length.
  const careless = (): Uint8Array => new Uint8Array(128);
  assert.throws(() => readKtx2(flooded(3, 128), 'x.ktx2', { inflate: careless }), /^GlbError: x\.ktx2: level 0 decompresses to 128 bytes; its index says 64$/);
});

/**
 * Quads sampling: 'leaf' as base colour (32 × 32 PNG), an unnamed normal map (16 × 16 PNG, glTF image 1), 'photo'
 * as emissive (a JPEG, which --compress cannot encode), two images both named 'twin' as occlusion, and 'unused',
 * which no material samples.
 */
function glb(): Uint8Array {
  const g = new GltfBuilder();
  const tex = (bytes: Uint8Array, mime: string, name?: string): { index: number } => ({ index: g.texture(g.image(bytes, mime, name)) });
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 8, 0, 8, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  const leaf = tex(rgbaPng(32, 32, pixels(32, 32, 3)), 'image/png', 'leaf');
  const normal = tex(rgbaPng(16, 16, pixels(16, 16, 4)), 'image/png');
  const photo = tex(jpeg, 'image/jpeg', 'photo');
  const twinA = tex(rgbaPng(4, 4, pixels(4, 4, 5)), 'image/png', 'twin');
  const twinB = tex(rgbaPng(4, 4, pixels(4, 4, 6)), 'image/png', 'twin');
  g.image(rgbaPng(4, 4, pixels(4, 4, 7)), 'image/png', 'unused');
  const materials = [
    g.material({ name: 'a', pbrMetallicRoughness: { baseColorTexture: leaf }, normalTexture: normal, emissiveTexture: photo, emissiveFactor: [1, 1, 1] }),
    g.material({ name: 'b', occlusionTexture: twinA }),
    g.material({ name: 'c', occlusionTexture: twinB }),
  ];
  const nodes = materials.map((material, i) => {
    const attributes = {
      POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
      TANGENT: g.accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
    };
    const mesh = g.mesh({ name: `tri${i}`, primitives: [{ attributes, material }] });
    return g.node({ name: `tri${i}`, mesh, translation: [i * 2, 0, 0] });
  });
  g.scene(nodes);
  return g.glb();
}

const GLB = glb();
// Given levels that --compress would not make: from other pixels than the image's, so the two are told apart.
const LEAF_LEVELS = chain(pixels(32, 32, 99), 32, 32, 'srgb');
const PHOTO_LEVELS = chain(pixels(8, 8, 98), 8, 8, 'srgb');
const NORMAL_LEVELS = chain(pixels(16, 16, 97), 16, 16, 'bc5', 3);
const GIVEN: TextureVariantInput[] = [
  { image: 'leaf', file: 'leaf.ktx2', bytes: encodeTestKtx2({ vkFormat: VK.srgb, width: 32, height: 32, levels: LEAF_LEVELS, scheme: 2 }) },
  { image: 'photo', file: 'photo.ktx2', bytes: encodeTestKtx2({ vkFormat: VK.srgb, width: 8, height: 8, levels: PHOTO_LEVELS }) },
  { image: 1, file: 'normal.ktx2', bytes: encodeTestKtx2({ vkFormat: VK.bc5, width: 16, height: 16, levels: NORMAL_LEVELS, scheme: 3 }) },
];
const build = (variants: TextureVariantInput[], options: BuildOptions = {}): ReturnType<typeof buildPack> =>
  buildPack([{ file: 'given.glb', bytes: GLB, textureVariants: variants } as PackInput], { ...options, codecs: nodeCodecs });

test('given variants are stored as their files hold them, without --compress, by image name or #index', async () => {
  const r = build(GIVEN);
  const byName = new Map(r.toc.textures.map((t) => [t.name, t]));
  assert.deepEqual(byName.get('leaf')!.variants!.map((v) => [v.format, v.width, v.height, v.levels.length]), [['bc7-rgba-unorm-srgb', 32, 32, 6]]);
  assert.deepEqual(byName.get('photo')!.variants!.map((v) => v.format), ['bc7-rgba-unorm-srgb']);
  // A chain that stops before 1 × 1 is stored as it stops.
  assert.deepEqual(byName.get('image1')!.variants!.map((v) => [v.format, v.levels.length]), [['bc5-rg-unorm', 3]]);
  for (const name of ['twin', 'leaf']) assert.ok(byName.get(name)!.section >= 0);
  assert.equal(byName.get('twin')!.variants, undefined);
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
  const pack = await openPack(r.bytes);
  assert.deepEqual(await pack.textureLevels(byName.get('leaf')!.variants![0]), LEAF_LEVELS);
  assert.deepEqual(await pack.textureLevels(byName.get('photo')!.variants![0]), PHOTO_LEVELS);
  assert.deepEqual(await pack.textureLevels(byName.get('image1')!.variants![0]), NORMAL_LEVELS);
  // Nothing was asked to be made, and every image is kept: nothing to warn about.
  assert.deepEqual(r.warnings.filter((w) => /variant/.test(w)), []);
  assert.match(formatStats(r.stats), /'given\/leaf'  bc7-rgba-unorm-srgb 1\.4 KiB \(given\)\n/);
  // The twins and the unused image take no variant: no stats line.
  assert.deepEqual(r.stats.textureVariants.map((t) => t.name), ['given/leaf', 'given/image1', 'given/photo']);
});

test('with --compress, a given variant takes the place of the one it would make; the rest are made', async () => {
  const r = build(GIVEN.slice(0, 1), { compress: ['bc'] });
  const byName = new Map(r.toc.textures.map((t) => [t.name, t]));
  const pack = await openPack(r.bytes);
  assert.deepEqual(await pack.textureLevels(byName.get('leaf')!.variants![0]), LEAF_LEVELS);
  // The normal map's is made from its pixels; the JPEG still has none.
  assert.deepEqual(await pack.textureLevels(byName.get('image1')!.variants![0]), chain(pixels(16, 16, 4), 16, 16, 'bc5'));
  assert.equal(byName.get('photo')!.variants, undefined);
  assert.deepEqual(r.stats.textureVariants.find((t) => t.name === 'given/leaf')!.variants, [{ format: 'bc7-rgba-unorm-srgb', bytes: 1392, given: true }]);
  assert.deepEqual(r.stats.textureVariants.find((t) => t.name === 'given/image1')!.variants, [{ format: 'bc5-rg-unorm', bytes: 368, given: false }]);
  assert.ok(r.warnings.some((w) => /^image 'photo': no bc7-rgba-unorm-srgb variant \(a JPEG image; variants are made from PNG images\)/.test(w)), r.warnings.join('\n'));
  // A given variant for a JPEG gives it one --compress cannot make.
  const withPhoto = build(GIVEN, { compress: ['bc'] });
  assert.ok(!withPhoto.warnings.some((w) => /^image 'photo'/.test(w)), withPhoto.warnings.join('\n'));
});

test('without the image fallback, an image whose every use has a given variant is left out; the others are kept and said', async () => {
  const r = build(GIVEN, { imageFallback: false });
  const byName = new Map(r.toc.textures.map((t) => [t.name, t]));
  for (const name of ['leaf', 'photo', 'image1']) assert.equal(byName.get(name)!.section, -1, name);
  assert.ok(byName.get('twin')!.section >= 0);
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
  // The leaf alone given, without --compress: the normal map and the JPEG keep their images, and the packer says why.
  const partial = build(GIVEN.slice(0, 1), { imageFallback: false });
  assert.ok(partial.warnings.includes("image 'image1': no bc5-rg-unorm variant (not given, and not asked to make (--compress bc)); its image is stored and loads in its place"), partial.warnings.join('\n'));
  assert.ok(partial.toc.textures.find((t) => t.name === 'image1')!.section >= 0);
});

test('a given variant is refused when it does not belong: the image, the format, a second one, or the file', () => {
  const ktx = (vkFormat: number, levels: Uint8Array[], w = 32, h = 32): Uint8Array => encodeTestKtx2({ vkFormat, width: w, height: h, levels });
  const refused = (variants: TextureVariantInput[], message: RegExp): void =>
    assert.throws(() => build(variants), (e: Error) => message.test(e.message), message.source);
  refused([{ image: 'leaf', file: 'n.ktx2', bytes: ktx(VK.bc5, chain(pixels(32, 32, 1), 32, 32, 'bc5')) }],
    /^given\.glb: texture variant n\.ktx2: a bc5-rg-unorm variant does not serve image 'leaf', used as baseColor \(it takes bc7-rgba-unorm-srgb\)$/);
  refused([{ image: 'leaf', file: 'u.ktx2', bytes: ktx(VK.unorm, LEAF_LEVELS) }], /a bc7-rgba-unorm variant does not serve image 'leaf'/);
  refused([GIVEN[0], { ...GIVEN[0], file: 'again.ktx2' }], /^given\.glb: texture variant again\.ktx2: image 'leaf' already has a bc7-rgba-unorm-srgb variant, from leaf\.ktx2$/);
  refused([{ ...GIVEN[0], image: 'bark' }], /^given\.glb: texture variant leaf\.ktx2: no image is named 'bark'$/);
  refused([{ ...GIVEN[0], image: 9 }], /no image #9 \(the file has 6\)$/);
  refused([{ ...GIVEN[0], image: 'twin' }], /images #3, #4 are all named 'twin'; give one by its #index$/);
  refused([{ ...GIVEN[0], image: 'unused' }], /image 'unused' is not sampled by any material packed from this file$/);
  refused([{ ...GIVEN[0], bytes: new Uint8Array(90) }], /^given\.glb: texture variant leaf\.ktx2: not a KTX2 file \(bad identifier\)$/);
  // A variant of another shape than its image is stored, and said to be stretched.
  const stretched = build([{ image: 'leaf', file: 'wide.ktx2', bytes: ktx(VK.srgb, chain(pixels(32, 16, 1), 32, 16, 'srgb'), 32, 16) }]);
  assert.ok(stretched.warnings.includes("given.glb: texture variant wide.ktx2: 32 × 16 is not the shape of image 'leaf' (32 × 32); devices that load it sample it stretched"), stretched.warnings.join('\n'));
});

// ---- ASTC and ETC2/EAC ----

/** Vulkan's numbers for the formats a pack takes besides BC (vk.xml). */
const VK_NEW: Record<string, number> = {
  'etc2-rgb8unorm': 147, 'etc2-rgb8unorm-srgb': 148, 'etc2-rgba8unorm': 151, 'etc2-rgba8unorm-srgb': 152, 'eac-rg11unorm': 155,
  ...Object.fromEntries(['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12']
    .flatMap((fp, i) => [[`astc-${fp}-unorm`, 157 + 2 * i], [`astc-${fp}-unorm-srgb`, 158 + 2 * i]])),
};

/** `count` levels of `format` at w × h (all by default), each byte its level's number plus `salt`. */
function levelsOf(format: TextureBlockFormat, w: number, h: number, salt = 0, count = 32 - Math.clz32(Math.max(w, h))): Uint8Array[] {
  return Array.from({ length: count }, (_, k) => {
    const bytes = new Uint8Array(blockLevelBytes(format, Math.max(1, w >> k), Math.max(1, h >> k))).fill(k + salt);
    // ASTC: valid LDR void extents of that value (a block of one repeated byte is an illegal encoding, which is refused).
    if (format.startsWith('astc-')) for (let o = 0; o < bytes.length; o += 16) bytes.set([0xfc, 0xfd, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], o);
    return bytes;
  });
}

test('a KTX2 file of ETC2, EAC RG11 or ASTC LDR gives its format and levels, whole blocks of its footprint', () => {
  assert.equal(Object.keys(VK_NEW).length, 5 + 28);
  for (const [format, vk] of Object.entries(VK_NEW) as [TextureBlockFormat, number][]) {
    const f = BLOCK_FORMAT_INFO[format], w = f.blockWidth * 3, h = f.blockHeight * 2, levels = levelsOf(format, w, h);
    const k = readKtx2(encodeTestKtx2({ vkFormat: vk, width: w, height: h, levels, scheme: 2 }), 'x.ktx2', nodeCodecs);
    assert.deepEqual([k.format, k.width, k.height, k.levels], [format, w, h, levels], format);
  }
  const refused = (bytes: Uint8Array, message: RegExp): void => assert.throws(() => readKtx2(bytes, 'x.ktx2', nodeCodecs), (e: Error) => message.test(e.message), message.source);
  // Whole blocks of the footprint, and level bytes of the format.
  refused(encodeTestKtx2({ vkFormat: VK_NEW['astc-6x6-unorm-srgb'], width: 16, height: 12, levels: levelsOf('astc-4x4-unorm-srgb', 16, 12) }),
    /^x\.ktx2: level 0 is 16 × 12, not a whole number of 6 × 6 blocks$/);
  refused(encodeTestKtx2({ vkFormat: VK_NEW['etc2-rgb8unorm'], width: 8, height: 8, levels: levelsOf('etc2-rgba8unorm', 8, 8) }),
    /^x\.ktx2: level 0 holds 64 bytes; a 8 × 8 level of etc2-rgb8unorm takes 32$/);
  // The formats a pack does not take are named.
  for (const [vk, name] of [[149, 'ETC2 RGB8 with punch-through alpha'], [153, 'EAC R11'], [156, 'EAC RG11 signed'], [1000066000, 'ASTC 4x4 HDR'], [1000066013, 'ASTC 12x12 HDR']] as const) {
    refused(encodeTestKtx2({ vkFormat: vk, width: 8, height: 8, levels: levelsOf('etc2-rgb8unorm', 8, 8) }),
      new RegExp(`^x\\.ktx2: holds vkFormat ${vk} \\(${name}\\); a pack takes BC7 .*, ETC2 RGB8 or RGBA8 .*, EAC RG11 \\(EAC_R11G11_UNORM_BLOCK 155\\) or ASTC LDR \\(ASTC_4x4_UNORM_BLOCK 157 to ASTC_12x12_SRGB_BLOCK 184\\)$`));
  }
});

const ktxOf = (format: TextureBlockFormat, w: number, h: number, salt = 0): Uint8Array =>
  encodeTestKtx2({ vkFormat: VK_NEW[format] ?? VK[({ 'bc7-rgba-unorm-srgb': 'srgb', 'bc7-rgba-unorm': 'unorm', 'bc5-rg-unorm': 'bc5' } as const)[format as 'bc5-rg-unorm']], width: w, height: h, levels: levelsOf(format, w, h, salt) });

test('given ASTC, ETC2 and EAC variants are stored as given, one per use in each family, and the reader picks the device\'s', async () => {
  const given: TextureVariantInput[] = [
    { image: 'leaf', file: 'leaf-astc.ktx2', bytes: ktxOf('astc-8x8-unorm-srgb', 32, 32, 1) },
    { image: 'leaf', file: 'leaf-etc.ktx2', bytes: ktxOf('etc2-rgba8unorm-srgb', 32, 32, 2) },
    { image: 1, file: 'normal-eac.ktx2', bytes: ktxOf('eac-rg11unorm', 16, 16, 3) },
    { image: 3, file: 'twin-astc.ktx2', bytes: ktxOf('astc-4x4-unorm', 4, 4, 4) },
  ];
  const r = build(given, { imageFallback: false });
  const byName = new Map(r.toc.textures.map((t) => [t.name, t]));
  assert.deepEqual(byName.get('leaf')!.variants!.map((v) => [v.format, v.width, v.levels.length]), [['astc-8x8-unorm-srgb', 32, 6], ['etc2-rgba8unorm-srgb', 32, 6]]);
  assert.deepEqual(byName.get('image1')!.variants!.map((v) => v.format), ['eac-rg11unorm']);
  // Every use of the leaf has a variant in both families of the pack: its image is left out. The normal map and the
  // twin have a variant in one of them: they keep their images, so a device of either family loads them.
  assert.equal(byName.get('leaf')!.section, -1);
  assert.ok(byName.get('image1')!.section >= 0 && r.toc.textures.filter((t) => t.name === 'twin').every((t) => t.section >= 0));
  assert.ok(r.warnings.includes("image 'image1': no astc-<W>x<H>-unorm variant (not given, and not asked to make (--compress astc)); its image is stored and loads in its place"), r.warnings.join('\n'));
  assert.ok(r.warnings.includes("image 'twin': no etc2-rgb8unorm or etc2-rgba8unorm variant (not given, and not asked to make (--compress etc2)); its image is stored and loads in its place"), r.warnings.join('\n'));
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
  const pack = await openPack(r.bytes);
  assert.deepEqual(await pack.textureLevels(byName.get('leaf')!.variants![1]), levelsOf('etc2-rgba8unorm-srgb', 32, 32, 2));
  const loaded = async (compression: TextureCompression): Promise<string[]> =>
    (await pack.content(['given'], { compression })).textures.map((t) => `${t.name}:${t.compressed?.format ?? t.mime}`);
  // (The twins are occlusion alone, which is bound as a map of its own.)
  assert.deepEqual(await loaded({ astc: true, etc2: true }), ['leaf:astc-8x8-unorm-srgb', 'image1:eac-rg11unorm', 'photo:image/jpeg', 'twin:astc-4x4-unorm', 'twin:image/png']);
  assert.deepEqual(await loaded({ etc2: true }), ['leaf:etc2-rgba8unorm-srgb', 'image1:eac-rg11unorm', 'photo:image/jpeg', 'twin:image/png', 'twin:image/png']);
  assert.deepEqual(r.toc.textures.filter((t) => t.name === 'twin').map((t) => t.variants?.map((v) => v.format)), [['astc-4x4-unorm'], undefined]);
  // The stats list them, and say what a pack of two families costs.
  const stats = formatStats(r.stats);
  assert.match(stats, /'given\/leaf'  astc-8x8-unorm-srgb 384 B \(given\), etc2-rgba8unorm-srgb 1\.4 KiB \(given\)  \(image left out\)\n/);
  assert.match(stats, /variants in 2 families \(astc 2, etc2 2\): every device downloads all of them; deliver one family per pack and choose its URL from engine\.caps/);
  assert.match(await inspectPack(r.bytes, 'given.bin'), /variant astc-8x8-unorm-srgb 32×32, 6 levels, 384 B \(section \d+\)\n  variant etc2-rgba8unorm-srgb 32×32/);
  // The photo (emissive) and the other twin have none in a family the pack holds: kept, and said.
  assert.ok(r.warnings.includes("image 'photo': no astc-<W>x<H>-unorm-srgb, etc2-rgb8unorm-srgb or etc2-rgba8unorm-srgb variant (not given, and not asked to make (--compress astc); not given, and not asked to make (--compress etc2)); its image is stored and loads in its place"), r.warnings.join('\n'));
});

test('a given ASTC, ETC2 or EAC variant is refused for a use it does not serve, a second one for a use, or an ASTC normal map', () => {
  const refused = (variants: TextureVariantInput[], message: RegExp): void =>
    assert.throws(() => build(variants), (e: Error) => message.test(e.message), message.source);
  refused([{ image: 'leaf', file: 'e.ktx2', bytes: ktxOf('etc2-rgb8unorm', 32, 32) }],
    /^given\.glb: texture variant e\.ktx2: an etc2-rgb8unorm variant does not serve image 'leaf', used as baseColor \(it takes etc2-rgb8unorm-srgb, etc2-rgba8unorm-srgb\)$/);
  refused([{ image: 'leaf', file: 'a.ktx2', bytes: ktxOf('astc-4x4-unorm', 32, 32) }], /an astc-4x4-unorm variant does not serve image 'leaf', used as baseColor \(it takes astc-<W>x<H>-unorm-srgb\)$/);
  refused([{ image: 'leaf', file: 'n.ktx2', bytes: ktxOf('eac-rg11unorm', 32, 32) }], /an eac-rg11unorm variant does not serve image 'leaf'/);
  refused([{ image: 1, file: 'n.ktx2', bytes: ktxOf('astc-4x4-unorm-srgb', 16, 16) }], /an astc-4x4-unorm-srgb variant does not serve image 'image1', used as normal \(it takes astc-<W>x<H>-unorm\)$/);
  // Two variants of one family for one use: two ASTC footprints, ETC2 with and without alpha.
  refused([{ image: 'leaf', file: 'a.ktx2', bytes: ktxOf('astc-4x4-unorm-srgb', 32, 32) }, { image: 'leaf', file: 'b.ktx2', bytes: ktxOf('astc-8x8-unorm-srgb', 32, 32) }],
    /^given\.glb: texture variant b\.ktx2: image 'leaf' already has an astc-4x4-unorm-srgb variant, from a\.ktx2, for the same use; a family has one variant per use$/);
  refused([{ image: 'leaf', file: 'a.ktx2', bytes: ktxOf('etc2-rgb8unorm-srgb', 32, 32) }, { image: 'leaf', file: 'b.ktx2', bytes: ktxOf('etc2-rgba8unorm-srgb', 32, 32) }],
    /image 'leaf' already has an etc2-rgb8unorm-srgb variant, from a\.ktx2, for the same use/);
  // An ASTC normal map whose level 0 is far from the image's R and G (test/pack/astc-normal.test.ts takes others).
  refused([{ image: 1, file: 'n.ktx2', bytes: ktxOf('astc-4x4-unorm', 16, 16) }],
    /^given\.glb: texture variant n\.ktx2: image 'image1' is a normal map, and its ASTC variant is taken only when it holds X in R and Y in G, where the shader reads them; its level 0 decodes [\d.]+ from the image's R and [\d.]+ from its G on average, .*: store X in R and Y in G, give a BC5 or EAC RG11 variant, or let the image load$/);
});
