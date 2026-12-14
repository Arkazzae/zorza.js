// The KTX2 container of Basis Universal textures (src/pack/basis-ktx2.ts): what it reads from a file's header, level
// index, data format descriptor and key/value data, how it gives UASTC levels through the codecs, and what it refuses,
// each refusal a GlbError naming the image, before anything is decompressed or allocated.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveCodecs } from '../../src/pack/codecs.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { MAX_BASIS_TEXELS, readBasisKtx2, uastcBlocks } from '../../src/pack/basis-ktx2.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { encodeTestBasisKtx2, type TestBasisKtx2 } from './basis-encode.ts';

const W = 'a.glb: image \'albedo\'';
const blocks = (w: number, h: number, fill = 0): Uint8Array => new Uint8Array(Math.ceil(w / 4) * Math.ceil(h / 4) * 16).fill(fill);
const uastc = (t: Partial<TestBasisKtx2> = {}): TestBasisKtx2 => ({ model: 166, channels: [3], width: 8, height: 8, levels: [blocks(8, 8, 7)], ...t });
const refuses = (bytes: Uint8Array, message: RegExp, what: string): void => {
  assert.throws(() => readBasisKtx2(bytes, W), (e: unknown) => e instanceof GlbError && e.message.startsWith(`${W}: `) && message.test(e.message.slice(W.length + 2)), what);
};

test('unknown binary metadata is skipped and invalid swizzles have bounded diagnostics', () => {
  const metadata = new Uint8Array(4096);
  metadata[4095] = 100;
  const file = encodeTestBasisKtx2(uastc({ kvd: [['applicationData', metadata], ['KTXorientation', 'lu']] }));
  assert.equal(readBasisKtx2(file, W).orientation, 'lu');
  refuses(encodeTestBasisKtx2(uastc({ kvd: [['KTXswizzle', metadata]] })), /KTXswizzle value is too long \(4096 bytes\)/, 'swizzle');
});

test('reads what the descriptor and the key/value data say', () => {
  const k = readBasisKtx2(encodeTestBasisKtx2(uastc({
    width: 20, height: 12, transfer: 2, primaries: 1, flags: 1, levels: [blocks(20, 12), blocks(10, 6), blocks(5, 3), blocks(2, 1), blocks(1, 1)],
    kvd: [['KTXorientation', 'ru'], ['KTXswizzle', 'rg01'], ['KTXwriter', 'a test']],
  })), W);
  assert.equal(k.encoding, 'uastc');
  assert.deepEqual([k.width, k.height, k.scheme, k.srgb, k.primaries, k.premultiplied, k.channels, k.orientation, k.swizzle], [20, 12, 0, true, 1, true, [3], 'ru', 'rg01']);
  assert.deepEqual(k.levels.map((l) => [l.width, l.height, l.bytes.length]), [[20, 12, 240], [10, 6, 96], [5, 3, 32], [2, 1, 16], [1, 1, 16]]);
  const e = readBasisKtx2(encodeTestBasisKtx2({ model: 163, channels: [0, 15], width: 8, height: 4, levels: [new Uint8Array(9)], globalData: new Uint8Array(40) }), W);
  assert.deepEqual([e.encoding, e.scheme, e.srgb, e.channels, e.orientation, e.swizzle, e.globalData.length], ['etc1s', 1, false, [0, 15], 'rd', 'rgba', 40]);
  // Every channel combination each encoding takes.
  for (const c of [0, 3, 4, 5, 6]) assert.deepEqual(readBasisKtx2(encodeTestBasisKtx2(uastc({ channels: [c] })), W).channels, [c]);
  for (const c of [[0], [0, 15], [3], [3, 4]]) {
    assert.deepEqual(readBasisKtx2(encodeTestBasisKtx2({ model: 163, channels: c, width: 4, height: 4, levels: [new Uint8Array(4)], globalData: new Uint8Array(8) }), W).channels, c);
  }
  // A level count of 0 (make the mips at load) is one level.
  assert.equal(readBasisKtx2(encodeTestBasisKtx2(uastc({ levelCount: 0 })), W).levels.length, 1);
});

test('gives UASTC levels whole or decompressed through the codecs, their sizes checked first', () => {
  const level = blocks(13, 9).map((_, i) => (i * 37) & 255);
  for (const scheme of [0, 2, 3]) {
    const k = readBasisKtx2(encodeTestBasisKtx2(uastc({ width: 13, height: 9, levels: [level], scheme })), W);
    assert.deepEqual(uastcBlocks(k, 0, resolveCodecs(), W), level, `scheme ${scheme}, own codecs`);
    assert.deepEqual(uastcBlocks(k, 0, resolveCodecs(nodeCodecs), W), level, `scheme ${scheme}, Node's codecs`);
  }
  const refused = (t: TestBasisKtx2, message: RegExp, what: string, codecs = resolveCodecs()): void => {
    const k = readBasisKtx2(encodeTestBasisKtx2(t), W);
    assert.throws(() => uastcBlocks(k, 0, codecs, W), (e: unknown) => e instanceof GlbError && message.test(e.message.slice(W.length + 2)), what);
  };
  refused(uastc({ levels: [blocks(8, 4)] }), /^level 0 holds 32 bytes; 8 × 8 UASTC texels take 64$/, 'short level');
  refused(uastc({ levels: [blocks(8, 4)], scheme: 2 }), /^level 0's uncompressed length is 32; 8 × 8 UASTC texels take 64$/, 'index length');
  // The index says 64, the stream holds 32: the codec's output is checked too.
  const lying = encodeTestBasisKtx2(uastc({ levels: [blocks(8, 4)], scheme: 3 }));
  new DataView(lying.buffer).setUint32(80 + 16, 64, true);
  assert.throws(() => uastcBlocks(readBasisKtx2(lying, W), 0, resolveCodecs(), W), /level 0 decompresses to 32 bytes; 8 × 8 UASTC texels take 64$/);
  const broken = encodeTestBasisKtx2(uastc({ scheme: 2 }));
  broken[broken.length - 20] ^= 0xff;
  assert.throws(() => uastcBlocks(readBasisKtx2(broken, W), 0, resolveCodecs(), W),
    (e: unknown) => e instanceof GlbError && /^a\.glb: image 'albedo': level 0 \(\d+ bytes\) does not decompress to the 64 bytes its index gives \(Zstandard: zstd: /.test(e.message));
});

test('refuses what KHR_texture_basisu does not take, naming the image', () => {
  refuses(new Uint8Array(40), /^not a KTX2 file \(only 40 bytes\)$/, 'short');
  refuses(new Uint8Array(100), /^not a KTX2 file \(bad identifier\)$/, 'identifier');
  refuses(encodeTestBasisKtx2(uastc({ vkFormat: 146 })), /^holds vkFormat 146, not a Basis Universal texture/, 'vkFormat');
  refuses(encodeTestBasisKtx2(uastc({ depth: 4 })), /^is a 3D texture \(depth 4\); KHR_texture_basisu takes a 2D texture$/, '3D');
  refuses(encodeTestBasisKtx2(uastc({ faces: 6 })), /^is a cube map \(6 faces\); KHR_texture_basisu takes a 2D texture$/, 'cube');
  refuses(encodeTestBasisKtx2(uastc({ layers: 1 })), /^is a texture array \(1 layers\); KHR_texture_basisu takes a 2D texture$/, 'array');
  refuses(encodeTestBasisKtx2(uastc({ kvd: [['KTXanimData', new Uint8Array(12)]] })), /^is an animation \(KTXanimData\); KHR_texture_basisu takes one image$/, 'animation');
  refuses(encodeTestBasisKtx2(uastc({ width: 0 })), /^has size 0 × 8$/, 'empty');
  refuses(encodeTestBasisKtx2(uastc({ width: 16384, height: 8192 })), new RegExp(`^is 16384 × 8192, more than the packer decodes \\(sides up to 16384, ${MAX_BASIS_TEXELS} texels\\)$`), 'too many texels');
  refuses(encodeTestBasisKtx2(uastc({ width: 32768, height: 4 })), /^is 32768 × 4, more than the packer decodes/, 'too wide');
  refuses(encodeTestBasisKtx2(uastc({ levelCount: 5 })), /^has 5 levels; a 8 × 8 texture has at most 4$/, 'levels');
  refuses(encodeTestBasisKtx2(uastc({ scheme: 4 })), /^is supercompressed with scheme 4, which the KTX 2.0 specification does not define$/, 'scheme');
  refuses(encodeTestBasisKtx2(uastc({ model: 1 })), /^has colour model 1, not UASTC \(166\) or ETC1S \(163\)$/, 'model');
  refuses(encodeTestBasisKtx2(uastc({ channels: [1] })), /^a UASTC texture with channel ids 1; it takes one of/, 'UASTC channel');
  refuses(encodeTestBasisKtx2(uastc({ channels: [3, 3] })), /^a UASTC texture with channel ids 3, 3;/, 'two UASTC samples');
  refuses(encodeTestBasisKtx2(uastc({ scheme: 1, globalData: new Uint8Array(8) })), /^a UASTC texture supercompressed with BasisLZ, which only ETC1S data uses$/, 'UASTC BasisLZ');
  refuses(encodeTestBasisKtx2(uastc({ globalData: new Uint8Array(8) })), /^a UASTC texture with supercompression global data$/, 'UASTC global data');
  const etc1s = (t: Partial<TestBasisKtx2>): Uint8Array => encodeTestBasisKtx2({ model: 163, channels: [0], width: 4, height: 4, levels: [new Uint8Array(4)], globalData: new Uint8Array(8), ...t });
  refuses(etc1s({ channels: [15] }), /^an ETC1S texture with channel ids 15; it takes RGB \(0\), RGB and AAA \(0, 15\), RRR \(3\), or RRR and GGG \(3, 4\)$/, 'ETC1S channels');
  refuses(etc1s({ channels: [0, 4] }), /^an ETC1S texture with channel ids 0, 4;/, 'ETC1S pair');
  refuses(etc1s({ scheme: 2 }), /^an ETC1S texture supercompressed with Zstandard; ETC1S data takes BasisLZ$/, 'ETC1S scheme');
  refuses(etc1s({ globalData: new Uint8Array(0) }), /^an ETC1S texture without BasisLZ global data$/, 'ETC1S without global data');
  refuses(encodeTestBasisKtx2(uastc({ kvd: [['KTXorientation', 'rdi']] })), /^its KTXorientation 'rdi' is not a 2D orientation \(\[rl\]\[du\]\)$/, 'orientation');
  refuses(encodeTestBasisKtx2(uastc({ kvd: [['KTXswizzle', 'rgbx']] })), /^its KTXswizzle 'rgbx' is not four of r, g, b, a, 0 and 1$/, 'swizzle');
});

test('refuses offsets and lengths outside the file, and descriptors that do not add up', () => {
  const good = encodeTestBasisKtx2(uastc({ levels: [blocks(8, 8), blocks(4, 4)], kvd: [['KTXwriter', 'x']], scheme: 2 }));
  const patched = (at: number, value: number, hi = 0): Uint8Array => {
    const b = good.slice(), dv = new DataView(b.buffer);
    dv.setUint32(at, value, true);
    if (hi) dv.setUint32(at + 4, hi, true);
    return b;
  };
  refuses(good.subarray(0, 80 + 24), /^its level index \(48 bytes at 80\) runs past the end of the file \(104 bytes\)$/, 'level index');
  refuses(patched(80, good.length - 2), /^level 0 \(\d+ bytes at \d+\) runs past the end of the file/, 'level offset');
  refuses(patched(80 + 8, good.length), /^level 0 \(\d+ bytes at \d+\) runs past the end of the file/, 'level length');
  refuses(patched(80 + 24, 0, 1), /^level 1's offset is past 4 GiB$/, '64-bit offset');
  refuses(patched(48, good.length), /^its data format descriptor \(\d+ bytes at \d+\) runs past the end of the file/, 'DFD offset');
  refuses(patched(52, 20), /^its data format descriptor is 20 bytes, too short for a descriptor block and a sample$/, 'DFD length');
  refuses(patched(52, 48), /^its data format descriptor says it takes 44 bytes, its index says 48$/, 'DFD total');
  const dfd = new DataView(good.buffer).getUint32(48, true);
  refuses(patched(dfd + 4, 1), /^its data format descriptor does not start with a Khronos basic descriptor block$/, 'vendor');
  refuses(patched(dfd + 8, 2 | (64 << 16)), /^its descriptor block size 64 does not fit its descriptor of 44 bytes$/, 'block size');
  refuses(patched(dfd + 8, 2 | (30 << 16)), /^its descriptor block size 30 does not fit/, 'block size not 24 + 16n');
  refuses(patched(60, 4096), /^its key\/value data \(4096 bytes at \d+\) runs past the end of the file/, 'KVD length');
  const kvd = new DataView(good.buffer).getUint32(56, true);
  refuses(patched(kvd, 200), /^a key\/value entry at byte \d+ of 200 bytes runs past the key\/value data$/, 'KVD entry');
  refuses(patched(kvd, 0), /^a key\/value entry at byte \d+ of 0 bytes runs past the key\/value data$/, 'empty KVD entry');
  refuses(patched(64, good.length - 8).map((v, i, b) => (i === 72 ? 16 : b[i])), /^its supercompression global data \(16 bytes at \d+\) runs past the end of the file/, 'SGD');
  refuses(patched(72, 0, 1), /^its supercompression global data is past 4 GiB$/, 'SGD length');
  // Every truncation is refused or still reads (the levels are checked when they are decoded).
  for (let n = 0; n < good.length; n++) {
    try { readBasisKtx2(good.subarray(0, n), W); } catch (e) { assert.ok(e instanceof GlbError, `${n} bytes: ${String(e)}`); }
  }
});
