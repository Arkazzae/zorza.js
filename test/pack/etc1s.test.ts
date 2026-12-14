// The BasisLZ/ETC1S decoder (src/pack/etc1s.ts) against the KTX 2.0 specification's BasisLZ appendices and a
// black-box tool. Its texels are checked against the ETC2 reference decoder (etc2-decode.ts) reading each block as the
// ETC1 block the Data Format Specification says it is, built here from the ETC1 bit layout. Textures are written here
// operation by operation (test/pack/etc1s-encode.ts) to reach what the tool's files do not: a selector run long enough
// for decode_vlc7, a texture without selector history, P-frames, and every malformed field a decoder must refuse.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { basisChannels, decodeBasisImage } from '../../src/pack/basis.ts';
import { readBasisKtx2 } from '../../src/pack/basis-ktx2.ts';
import { resolveCodecs } from '../../src/pack/codecs.ts';
import { decodeEtc1s, decodeEtc1sSlice, etc1sBlock, etc1sTexels, readEtc1sGlobal, type Etc1sGlobal } from '../../src/pack/etc1s.ts';
import { decodeEtc2Rgb } from '../../src/pack/etc2-decode.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { BASIS_VECTORS } from './basis-vectors.ts';
import { encodeTestBasisKtx2 } from './basis-encode.ts';
import { LsbWriter, SliceWriter, Table, encodeEtc1sGlobal, type TestEtc1sGlobal } from './etc1s-encode.ts';
import { mulberry32 } from './fixtures.ts';

const fail = (m: string): never => { throw new GlbError(m); };
const refuses = (f: () => unknown, message: RegExp, what: string): void => {
  assert.throws(f, (e: unknown) => e instanceof GlbError && message.test(e.message), what);
};

/**
 * The ETC1 block of an ETC1S endpoint and selector, from the ETC1 bit layout of the Data Format Specification:
 * differential mode with zero colour differences, both table codewords the endpoint's, flip 0, and the selector values
 * 0 to 3 as the pixel indices 11, 10, 00 and 01 (the BasisLZ appendix's mapping).
 */
function etc1Block(endpoint: number[], selector: number[]): Uint8Array {
  const [inten, r, g, b] = endpoint;
  const fields: [number, number][] = [[r, 5], [0, 3], [g, 5], [0, 3], [b, 5], [0, 3], [inten, 3], [inten, 3], [1, 1], [0, 1]];
  let hi = 0n;
  for (const [v, n] of fields) hi = (hi << BigInt(n)) | BigInt(v);
  let msb = 0, lsb = 0;
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const index = [3, 2, 0, 1][(selector[y] >> (x * 2)) & 3], pixel = x * 4 + y;
      msb |= (index >> 1) << pixel;
      lsb |= (index & 1) << pixel;
    }
  }
  const word = (hi << 32n) | BigInt(((msb << 16) | lsb) >>> 0);
  return Uint8Array.from({ length: 8 }, (_, i) => Number((word >> BigInt(56 - i * 8)) & 255n));
}

/** RGBA8 of a slice's blocks through the ETC2 reference decoder (alpha 255). */
function referenceTexels(g: Etc1sGlobal, indices: Uint32Array, blocksX: number, width: number, height: number): Uint8Array {
  const blocks = new Uint8Array(indices.length * 8);
  indices.forEach((v, i) => {
    const e = v >>> 16, s = v & 0xffff;
    const block = etc1Block([...g.endpoints.subarray(e * 4, e * 4 + 4)], [...g.selectors.subarray(s * 4, s * 4 + 4)]);
    assert.deepEqual(etc1sBlock(g, e, s), block, `etc1sBlock of endpoint ${e}, selector ${s}`);
    blocks.set(block, i * 8);
  });
  const whole = decodeEtc2Rgb(blocks, blocksX * 4, Math.ceil(height / 4) * 4);
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) out.set(whole.subarray(y * blocksX * 16, y * blocksX * 16 + width * 4), y * width * 4);
  return out;
}

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'));

// ---------------------------------------------------------------------------
// Hand-built textures

/** Scenario A (see the comments in the test): 5 × 4 blocks, every prediction, a repeated prediction symbol, history and a short run. */
const ENDPOINTS_A: [number, number, number, number][] = [[0, 3, 9, 30], [5, 20, 2, 11], [7, 31, 31, 0], [2, 12, 25, 6], [1, 0, 0, 0], [3, 17, 8, 22]];
const SELECTORS_A = [[0x1b, 0xe4, 0x00, 0xff], [0x55, 0xaa, 0x0f, 0xf0], [0x93, 0x39, 0xc6, 0x6c], [0x00, 0x00, 0x00, 0x00], [0xff, 0x00, 0xff, 0x00]];
/** The endpoint and selector each block of scenario A must decode to, in raster order. */
const EXPECTED_A = [
  [2, 3], [2, 1], [1, 3], [1, 3], [5, 4],
  [2, 1], [2, 3], [1, 3], [4, 3], [5, 3],
  [0, 2], [0, 4], [3, 4], [3, 0], [3, 4],
  [0, 4], [0, 4], [3, 4], [3, 4], [3, 4],
];

function sliceA(symbols?: TestEtc1sGlobal['symbols']): SliceWriter {
  const w = new SliceWriter(6, 5, 4, symbols);
  // Row 0. Groups: (0, 0) preds 3, 0 / 1, 2 = 147; (2, 0) 3, 0 / 1, 3 = 211; (4, 0) 3, - / 1, - = 147 (the missing
  // fifth column's bits 0 and 2, which a later row's repeat uses).
  w.pred(147).delta(2).selector(3);           // (0, 0): delta 2 → endpoint 2; selector 3, into the history
  w.selector(1);                              // (1, 0): left; selector 1
  w.pred(211).delta(5).history(2);            // (2, 0): 2 + 5 − 6 = 1; history[2] = 3
  w.history(1);                               // (3, 0): left; history[1] = 3
  w.pred(147).delta(4).selector(4);           // (4, 0): 1 + 4 = 5; selector 4
  // Row 1 takes the groups' upper bits.
  w.history(3);                               // (0, 1): above (2); history[3] = 1
  w.run(4);                                   // (1, 1) to (4, 1): history[0] = 3; upper left 2, above 1, delta, above 5
  w.delta(3);                                 //   (3, 1): 1 + 3 = 4
  // Row 2: the last symbol, 147, again for its three groups.
  w.predRepeat(3).delta(1).selector(2);       // (0, 2): 5 + 1 − 6 = 0; selector 2
  w.history(2);                               // (1, 2): left; history[2] = 4
  w.delta(3).history(1);                      // (2, 2): 0 + 3 = 3; history[1] = 4
  w.selector(0);                              // (3, 2): left; selector 0
  w.delta(0).history(0);                      // (4, 2): 3 + 0; history[0] = 4
  // Row 3: 147's upper bits: above, upper left.
  w.run(5);                                   // (0, 3) to (4, 3): history[0] = 4
  return w;
}

function globalA(slice: Uint8Array, t: Partial<TestEtc1sGlobal> = {}): Uint8Array {
  return encodeEtc1sGlobal({ endpoints: ENDPOINTS_A, selectors: SELECTORS_A, historySize: 4, images: [[0, slice.length, 0, 0]], ...t });
}

/**
 * Scenario B: 16 × 16 blocks of one endpoint. Selector 2 into the history, then its entry moved to the front, then a
 * 200-block run of the front entry (read with decode_vlc7), a new selector at block 202, and a 53-block run to the end.
 * The prediction symbols: group (0, y) is a delta or above, then left / above, left; every other group all left, its
 * symbol sent once per row of groups and repeated for the next six.
 */
function sliceB(): Uint8Array {
  const w = new SliceWriter(3, 3, 2);
  for (let y = 0, block = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++, block++) {
      if ((y & 1) === 0 && x === 0) w.pred(y === 0 ? 3 | (1 << 4) : 1 | (1 << 4));
      if ((y & 1) === 0 && x === 2) w.pred(0);
      if ((y & 1) === 0 && x === 4) w.predRepeat(6);
      if (block === 0) w.delta(1).selector(2);
      else if (block === 1) w.history(1);
      else if (block === 2) w.run(200);
      else if (block === 202) w.selector(1);
      else if (block === 203) w.run(53);
    }
  }
  return w.bytes();
}

test('hand-built slices reach every prediction, repeated predictions, history moves and runs', () => {
  // Scenario A with raw and with coded selectors, a colour codebook.
  for (const rawSelectors of [true, false]) {
    const slice = sliceA().bytes(), g = readEtc1sGlobal(globalA(slice, { rawSelectors }), 1, fail);
    assert.deepEqual([...g.endpoints], ENDPOINTS_A.flat());
    assert.deepEqual([...g.selectors], SELECTORS_A.flat());
    const indices = decodeEtc1sSlice(g, slice, 0, slice.length, 5, 4, fail);
    assert.deepEqual([...indices].map((v) => [v >>> 16, v & 0xffff]), EXPECTED_A, `raw selectors ${rawSelectors}`);
    // 18 × 13 texels: blocks cut at the right and the bottom.
    const out = new Uint8Array(18 * 13 * 4);
    etc1sTexels(g, indices, 5, 18, 13, out, false);
    for (let i = 3; i < out.length; i += 4) out[i] = 255;
    assert.deepEqual(out, referenceTexels(g, indices, 5, 18, 13));
  }
  // Scenario B: a long run through decode_vlc7.
  const slice = sliceB(), endpoints: [number, number, number, number][] = [[4, 1, 2, 3], [6, 30, 15, 0], [0, 7, 7, 7]];
  const g = readEtc1sGlobal(encodeEtc1sGlobal({ endpoints, selectors: [[1, 2, 3, 4], [0xff, 0, 0xff, 0], [0x1b, 0x1b, 0xe4, 0xe4]], historySize: 2, images: [[0, slice.length, 0, 0]] }), 1, fail);
  assert.deepEqual([...decodeEtc1sSlice(g, slice, 0, slice.length, 16, 16, fail)].map((v) => [v >>> 16, v & 0xffff]),
    Array.from({ length: 256 }, (_, i) => [1, i === 202 ? 1 : 2]));
  // No selector history, coded selectors and a grayscale codebook.
  const c = new SliceWriter(4, 3, 0);
  c.pred(3 | (3 << 2) | (1 << 4) | (2 << 6)).delta(3).selector(2).delta(2).selector(0).selector(1).selector(1);
  const cs = c.bytes(), grey: [number, number, number, number][] = [[0, 4, 4, 4], [1, 9, 9, 9], [2, 20, 20, 20], [7, 31, 31, 31]];
  const gc = readEtc1sGlobal(encodeEtc1sGlobal({ endpoints: grey, selectors: [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12]], grayscale: true, historySize: 0, images: [[0, cs.length, 0, 0]] }), 1, fail);
  assert.deepEqual([...gc.endpoints], grey.flat());
  assert.deepEqual([...decodeEtc1sSlice(gc, cs, 0, cs.length, 2, 2, fail)].map((v) => [v >>> 16, v & 0xffff]), [[3, 2], [1, 0], [3, 1], [3, 1]]);
});

test('a whole ETC1S texture: two slices, alpha from the second slice\'s green, every channel layout', () => {
  // 8 × 4 texels: RGB blocks use endpoints 0 and 1, alpha blocks endpoint 2, whose red (5 → 41) is not its green (25 → 206).
  const rgb = new SliceWriter(3, 2, 0).pred(3 | (3 << 2)).delta(0).selector(0).delta(1).selector(1).bytes();
  const alpha = new SliceWriter(3, 2, 0).pred(3 | (0 << 2)).delta(2).selector(1).selector(0).bytes();
  const level = Uint8Array.from([...rgb, ...alpha]);
  const endpoints: [number, number, number, number][] = [[1, 30, 2, 15], [4, 8, 16, 24], [0, 5, 25, 12]];
  const selectors = [[0x1b, 0x6c, 0xb1, 0xc6], [0xe4, 0x4e, 0x39, 0x93]];
  const sgd = encodeEtc1sGlobal({ endpoints, selectors, historySize: 0, images: [[0, rgb.length, rgb.length, alpha.length]] });
  const g = readEtc1sGlobal(sgd, 1, fail);
  const reference = (slice: Uint8Array): Uint8Array => referenceTexels(g, decodeEtc1sSlice(g, slice, 0, slice.length, 2, 1, fail), 2, 8, 4);
  const [refRgb, refAlpha] = [reference(rgb), reference(alpha)];
  const file = (channels: number[], transfer = 1): Uint8Array => encodeTestBasisKtx2({ model: 163, channels, width: 8, height: 4, levels: [level], globalData: sgd, transfer });
  const image = (channels: number[]): Uint8Array => decodeBasisImage(file(channels), 'x', resolveCodecs()).rgba;
  const each = (f: (i: number) => number[]): number[] => Array.from({ length: 32 }, (_, i) => f(i * 4)).flat();
  assert.deepEqual([...image([0, 15])], each((i) => [refRgb[i], refRgb[i + 1], refRgb[i + 2], refAlpha[i + 1]]), 'RGB + AAA: alpha is the green');
  assert.ok(each((i) => [refAlpha[i] - refAlpha[i + 1]]).some((d) => d !== 0), 'the alpha slice\'s red and green differ');
  assert.deepEqual([...image([3, 4])], each((i) => [refRgb[i], refAlpha[i + 1], 0, 255]), 'RRR + GGG');
  // One slice: the second is not read.
  const one = (channels: number[]): Uint8Array => decodeBasisImage(encodeTestBasisKtx2({
    model: 163, channels, width: 8, height: 4, levels: [rgb], globalData: encodeEtc1sGlobal({ endpoints, selectors, historySize: 0, images: [[0, rgb.length, 0, 0]] }),
  }), 'x', resolveCodecs()).rgba;
  assert.deepEqual([...one([0])], each((i) => [refRgb[i], refRgb[i + 1], refRgb[i + 2], 255]), 'RGB');
  assert.deepEqual([...one([3])], each((i) => [refRgb[i], 0, 0, 255]), 'RRR');
  assert.equal(decodeBasisImage(file([0, 15], 2), 'x', resolveCodecs()).srgb, true);
});

test('the tool\'s files decode to the tool\'s texels exactly, through the ETC1 blocks they are', () => {
  let files = 0, levels = 0;
  for (const v of BASIS_VECTORS.filter((x) => x.name.startsWith('etc1s'))) {
    const bytes = hex(v.ktx2), k = readBasisKtx2(bytes, v.name), g = readEtc1sGlobal(k.globalData, k.levels.length, fail);
    assert.equal(k.levels.length, v.levels.length, v.name);
    k.levels.forEach((l, i) => {
      const rgba = decodeEtc1s(g, l.bytes, i, l.width, l.height, k.channels.length, fail);
      assert.deepEqual(basisChannels(rgba.slice(), k), hex(v.levels[i]), `${v.name}, level ${i}`);
      // The first slice's texels are those of its ETC1 blocks.
      const bx = Math.ceil(l.width / 4), image = g.images[i];
      const ref = referenceTexels(g, decodeEtc1sSlice(g, l.bytes, image.rgbOffset, image.rgbOffset + image.rgbLength, bx, Math.ceil(l.height / 4), fail), bx, l.width, l.height);
      for (let t = 0; t < l.width * l.height * 4; t += 4) assert.deepEqual([...rgba.subarray(t, t + 3)], [...ref.subarray(t, t + 3)], `${v.name}, level ${i}, texel ${t / 4}`);
      levels++;
    });
    assert.deepEqual(decodeBasisImage(bytes, v.name, resolveCodecs()).rgba, hex(v.levels[0]), v.name);
    files++;
  }
  assert.ok(files >= 11 && levels >= 14, `${files} files, ${levels} levels`);
});

test('refuses malformed global data, naming what is wrong', () => {
  const slice = sliceA().bytes(), good = globalA(slice);
  readEtc1sGlobal(good, 1, fail);
  const patched = (at: number, value: number, bytes = 4, from = good): Uint8Array => {
    const b = from.slice(), dv = new DataView(b.buffer);
    if (bytes === 2) dv.setUint16(at, value, true); else dv.setUint32(at, value, true);
    return b;
  };
  refuses(() => readEtc1sGlobal(good.subarray(0, 12), 1, fail), /^its BasisLZ global data is 12 bytes, shorter than its header$/, 'short');
  refuses(() => readEtc1sGlobal(good, 2, fail), /^its BasisLZ global data is \d+ bytes; its header and 2 image descriptions say \d+$/, 'image count');
  refuses(() => readEtc1sGlobal(Uint8Array.from([...good, 0]), 1, fail), /^its BasisLZ global data is \d+ bytes; its header and 1 image descriptions say \d+$/, 'trailing byte');
  const extended = patched(16, 1);
  refuses(() => readEtc1sGlobal(Uint8Array.from([...extended, 0]), 1, fail), /^its BasisLZ global data has 1 bytes of extended data, which ETC1S does not use$/, 'extended');
  refuses(() => readEtc1sGlobal(patched(0, 0, 2), 1, fail), /^its BasisLZ codebooks hold 0 endpoints and 5 selectors; a slice needs at least one of each$/, 'no endpoints');
  refuses(() => readEtc1sGlobal(patched(0, 65535, 2), 1, fail), /^its endpoint codebook of \d+ bytes cannot hold 65535 endpoints$/, 'endpoint count');
  refuses(() => readEtc1sGlobal(patched(2, 60000, 2), 1, fail), /^its selector codebook of \d+ bytes cannot hold 60000 selectors$/, 'selector count');
  // A codebook that ends early: one endpoint more than it holds.
  refuses(() => readEtc1sGlobal(patched(0, 7, 2), 1, fail), /^its endpoint codebook ends early$/, 'endpoints past the section');
  const selectorsAt = 20 + 20 + new DataView(good.buffer).getUint32(4, true);
  const reserved = good.slice();
  reserved[selectorsAt] |= 1;
  refuses(() => readEtc1sGlobal(reserved, 1, fail), /^its selector codebook's first two bits, which must be zero, are not$/, 'reserved bits');
  // Huffman tables: an over-subscribed one, one without symbols, a bad code length count, a repeat with nothing before it.
  const withTables = (write: (w: LsbWriter) => void): Uint8Array => {
    const w = new LsbWriter();
    write(w);
    const tables = w.bytes(), b = new Uint8Array(20 + 20 + tables.length), dv = new DataView(b.buffer);
    dv.setUint16(0, 1, true); dv.setUint16(2, 1, true); dv.setUint32(4, tables.length, true);
    b.set(tables, 40);
    return b;
  };
  refuses(() => readEtc1sGlobal(withTables((w) => new Table([1, 1, 1]).describe(w)), 1, fail), /^the endpoint colour delta 0 Huffman table's code lengths over-subscribe the code \(not a prefix code\)$/, 'over-subscribed');
  refuses(() => readEtc1sGlobal(withTables((w) => w.put(0, 14).put(21, 5)), 1, fail), /^the endpoint colour delta 0 Huffman table has no symbols$/, 'no symbols');
  refuses(() => readEtc1sGlobal(withTables((w) => w.put(3, 14).put(0, 5)), 1, fail), /^the endpoint colour delta 0 Huffman table sends 0 code length codes, not 1 to 21$/, 'no code length codes');
  refuses(() => readEtc1sGlobal(withTables((w) => w.put(3, 14).put(22, 5)), 1, fail), /^the endpoint colour delta 0 Huffman table sends 22 code length codes, not 1 to 21$/, '22 code length codes');
  refuses(() => readEtc1sGlobal(withTables((w) => w.put(16000, 14).put(21, 5)), 1, fail), /^the endpoint colour delta 0 Huffman table has 16000 symbols, more than its \d+ bytes can describe$/, 'symbols');
  const lengthsWith = (codes: [number, number?][]): Uint8Array => withTables((w) => {
    w.put(8, 14).put(21, 5);
    for (let i = 0; i < 21; i++) w.put(5, 3);
    for (const [s, extra] of codes) { w.code(s, 5); if (s === 17) w.put(extra!, 3); if (s === 18 || s === 20) w.put(extra!, 7); if (s === 19) w.put(extra!, 2); }
  });
  refuses(() => readEtc1sGlobal(lengthsWith([[19, 0]]), 1, fail), /^the endpoint colour delta 0 Huffman table repeats a code length with no nonzero length before it$/, 'repeat first');
  refuses(() => readEtc1sGlobal(lengthsWith([[0], [20, 0]]), 1, fail), /^the endpoint colour delta 0 Huffman table repeats a code length with no nonzero length before it$/, 'repeat of zero');
  refuses(() => readEtc1sGlobal(lengthsWith([[2], [17, 6]]), 1, fail), /^the endpoint colour delta 0 Huffman table's code lengths run past its 8 symbols$/, 'run past');
});

test('refuses malformed slices, naming what is wrong', () => {
  const decode = (slice: Uint8Array, t: Partial<TestEtc1sGlobal> = {}, blocksX = 5, blocksY = 4): Uint32Array =>
    decodeEtc1sSlice(readEtc1sGlobal(globalA(slice, t), 1, fail), slice, 0, slice.length, blocksX, blocksY, fail);
  const w = (): SliceWriter => new SliceWriter(6, 5, 4);
  refuses(() => decode(w().pred(0).selector(0).bytes()), /^block \(0, 0\) of a slice takes its endpoints from the block to its left, which does not exist$/, 'left');
  refuses(() => decode(w().pred(1).selector(0).bytes()), /^block \(0, 0\) of a slice takes its endpoints from the block above, which does not exist$/, 'above');
  refuses(() => decode(w().pred(3 | (2 << 2)).delta(0).selector(0).selector(0).bytes()), /^block \(1, 0\) of a slice takes its endpoints from the block above to the left, which does not exist$/, 'upper left');
  refuses(() => decode(new SliceWriter(6, 5, 4, { delta: 64 }).pred(3).delta(20).bytes(), { symbols: { delta: 64 } }), /^a slice refers to endpoint 14 of 6$/, 'endpoint');
  refuses(() => decode(new SliceWriter(6, 5, 4, { pred: 300 }).pred(280).bytes(), { symbols: { pred: 300 } }), /^a slice holds endpoint prediction symbol 280, past the last \(256\)$/, 'prediction symbol');
  refuses(() => decode(new SliceWriter(6, 5, 4, { selector: 12 }).pred(3).delta(0).selector(11).bytes(), { symbols: { selector: 12 } }), /^a slice refers to entry 6 of a selector history of 4$/, 'history entry');
  refuses(() => decode(new SliceWriter(6, 5, 0).pred(3).delta(0).run(3).bytes(), { historySize: 0 }), /^a slice refers to entry 0 of a selector history of 0$/, 'run without history');
  // Every truncation of a good slice runs out of bits.
  const slice = sliceA().bytes();
  for (let n = 0; n < slice.length; n++) refuses(() => decodeEtc1sSlice(readEtc1sGlobal(globalA(slice), 1, fail), slice, 0, n, 5, 4, fail), /^a slice ends early$/, `${n} of ${slice.length} bytes`);
  // Through the texture: P-frames, slices outside the level, an empty slice.
  const level = (flags: number, images: [number, number, number, number][]) => readEtc1sGlobal(encodeEtc1sGlobal({ endpoints: ENDPOINTS_A, selectors: SELECTORS_A, historySize: 4, images: images.map(([a, b, c, d]) => [a, b, c, d, flags]) }), 1, fail);
  refuses(() => decodeEtc1s(level(2, [[0, slice.length, 0, 0]]), slice, 0, 20, 16, 1, fail), /^level 0 is a P-frame of a texture video; KHR_texture_basisu takes a single image$/, 'P-frame');
  refuses(() => decodeEtc1s(level(0, [[4, slice.length, 0, 0]]), slice, 0, 20, 16, 1, fail), /^level 0's first slice \(\d+ bytes at 4\) runs past the level's \d+ bytes$/, 'slice outside');
  refuses(() => decodeEtc1s(level(0, [[0, slice.length, 0, 0]]), slice, 0, 20, 16, 2, fail), /^level 0's second slice is empty$/, 'no second slice');
  refuses(() => decodeEtc1s(level(0, [[0, slice.length - 1, 0, 0]]), slice, 0, 20, 16, 1, fail), /^level 0's first slice: a slice ends early$/, 'through the level');
});

test('damaged tool files end in the packer\'s error or decode, never anything else', () => {
  const rand = mulberry32(53);
  const files = BASIS_VECTORS.filter((v) => v.name.startsWith('etc1s')).map((v) => hex(v.ktx2));
  let refused = 0;
  for (let trial = 0; trial < 3000; trial++) {
    const bytes = files[trial % files.length].slice(), k = readBasisKtx2(bytes, 'x');
    // Flip bits in the global data or the level, past the header.
    const start = k.globalData.byteOffset - bytes.byteOffset;
    for (let f = 1 + Math.floor(rand() * 3); f > 0; f--) {
      const bit = start * 8 + Math.floor(rand() * (bytes.length - start) * 8);
      bytes[bit >> 3] ^= 1 << (bit & 7);
    }
    try { decodeBasisImage(bytes, 'x', resolveCodecs()); } catch (e) { assert.ok(e instanceof GlbError, `trial ${trial}: ${String(e)}`); refused++; }
  }
  assert.ok(refused > 300, `${refused} refused`);
});
