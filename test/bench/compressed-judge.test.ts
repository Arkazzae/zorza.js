// What examples/compressed-check judges our decoders and encoders with: the comparison in each format's unit
// (examples/compressed-check/judge.ts), and the vector and encoded files bench/gen/compressed-check.ts writes for it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeLevel, encodedCheckFiles, vectorCheckFile, type EncodedIndex } from '../../bench/gen/compressed-check.ts';
import { ASTC_LINEAR_MODES, astcLinearMisses, astcLinearSample, blockOutcome, judge, unitOf } from '../../examples/compressed-check/judge.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { astcFloat16 } from '../../src/pack/astc-decode.ts';
import { ASTC_VECTORS } from '../../test/pack/astc-vectors.ts';
import { ETC2_VECTORS } from '../../test/pack/etc2-vectors.ts';

/** RGBA float samples of `values` (in a unit's channels) as a device would give them through `sample`. */
function samples(values: ArrayLike<number>, channels: number, sample: (v: number, c: number) => number): Float32Array {
  const texels = values.length / channels, out = new Float32Array(texels * 4);
  for (let t = 0; t < texels; t++) for (let c = 0; c < 4; c++) out[t * 4 + c] = c < channels ? sample(values[t * channels + c], c) : c === 3 ? 1 : 0;
  return out;
}
const eotf = (b: number): number => (b / 255 <= 0.04045 ? b / 255 / 12.92 : ((b / 255 + 0.055) / 1.055) ** 2.4);

test('ASTC linear modes: decode_float16 is the decoder\'s own model, and the modes tell each other apart', () => {
  for (let c = 0; c < 65536; c++) assert.equal(astcLinearSample(c, 'float16'), astcFloat16(c), `C = ${c}`);
  assert.equal(astcLinearSample(0x8000, 'unorm12'), Math.fround(2048 / 4095));
  assert.equal(astcLinearSample(0x00ff, 'unorm12'), Math.fround(15 / 4095));
  assert.equal(astcLinearSample(0x12ff, 'unorm8'), Math.fround(0x12 / 255));
  assert.equal(astcLinearSample(65535, 'float16-nearest'), 1);
  // Values one mode gives are missed by every other.
  const some = Uint16Array.from({ length: 4096 }, (_, i) => i * 16 + (i % 16));
  for (const mode of ASTC_LINEAR_MODES) {
    const misses = astcLinearMisses(samples(some, 4, (v) => astcLinearSample(v, mode)), some, 1024);
    assert.equal(misses[ASTC_LINEAR_MODES.indexOf(mode)], 0, mode);
    assert.ok(misses.every((m, k) => ASTC_LINEAR_MODES[k] === mode || m > 0), `${mode}: ${misses.join(' ')}`);
  }
});

test('judge: equal in each unit, and one step off is a difference', () => {
  const bytes = Uint8Array.from({ length: 256 * 4 }, (_, i) => i >> 2);
  assert.equal(judge('srgb8', samples(bytes, 4, (v, c) => (c < 3 ? eotf(v) : v / 255)), bytes, 256).differing, 0);
  assert.equal(judge('rgba8', samples(bytes, 4, (v) => v / 255), bytes, 256).differing, 0);
  const off = judge('srgb8', samples(bytes, 4, (v, c) => (c === 0 && v === 200 ? eotf(201) : c < 3 ? eotf(v) : v / 255)), bytes, 256);
  assert.deepEqual([off.differing, off.first?.texel, off.first?.decoder], [1, 200, [200, 200, 200, 200]]);
  const rg11 = Uint16Array.from({ length: 2048 * 2 }, (_, i) => i >> 1);
  // A device may widen the 11 bits to 16 by bit replication: within 1 / 65535 of v / 2047, the same value.
  assert.equal(judge('rg11', samples(rg11, 2, (v) => ((v << 5) | (v >> 6)) / 65535), rg11, 2048).differing, 0);
  assert.equal(judge('rg11', samples(rg11, 2, (v) => (v === 1000 ? 1001 : v) / 2047), rg11, 2048).differing, 2);
  const linear = Uint16Array.from({ length: 4096 }, (_, i) => i * 16 + (i & 15));
  assert.equal(judge('unorm16', samples(linear, 4, (v) => astcLinearSample(v, 'unorm12')), linear, 1024, 'unorm12').differing, 0);
  assert.ok(judge('unorm16', samples(linear, 4, (v) => astcLinearSample(v, 'unorm12')), linear, 1024, 'float16').differing > 0);
  // A region: only the texels picked.
  assert.equal(judge('rg11', samples(rg11, 2, (v) => (v === 1000 ? 1001 : v) / 2047), rg11, 2048, 'float16', (t) => t !== 1000).differing, 0);
  const magenta = Float32Array.of(1, 0, 1, 1, 1, 0, 1, 1), nan = Float32Array.of(NaN, NaN, NaN, NaN);
  assert.deepEqual([blockOutcome(magenta, [0, 1], false), blockOutcome(nan, [0], false), blockOutcome(nan.fill(0.5), [0], true), blockOutcome(nan, [0], false)],
    ['magenta', 'nan', 'decoder', 'other']);
  assert.deepEqual(['eac-rg11unorm', 'etc2-rgb8unorm-srgb', 'astc-6x5-unorm', 'astc-6x5-unorm-srgb', 'etc2-rgba8unorm'].map(unitOf), ['rg11', 'srgb8', 'unorm16', 'srgb8', 'rgba8']);
});

/** The index and data of an expectations file. */
function parse<T>(file: Uint8Array): { index: T; data: Uint8Array } {
  const n = new DataView(file.buffer, file.byteOffset).getUint32(0, true);
  return { index: JSON.parse(new TextDecoder().decode(file.subarray(4, 4 + n))) as T, data: file.subarray(4 + n + ((4 - (n % 4)) % 4)) };
}

test('the vector files: every vector once per colour space, a block each, beside the decoder\'s texels', () => {
  // Each vector in both colour spaces, but EAC RG11's (linear only) once.
  const eac = ETC2_VECTORS.filter((v) => v.format === 'eac-rg11unorm').length;
  for (const [family, blocks] of [['etc2', 2 * ETC2_VECTORS.length - eac], ['astc', 2 * ASTC_VECTORS.length]] as const) {
    const { file, index, notes } = vectorCheckFile(family);
    assert.deepEqual(notes, []);
    const { data } = parse<unknown>(file);
    assert.equal(index.textures.reduce((n, t) => n + t.vectors.length, 0), blocks);
    for (const t of index.textures) {
      const bw = t.width / t.vectors.length, n = t.unit === 'rg11' ? 2 : 4, bytes = t.unit === 'rg11' || t.unit === 'unorm16' ? 2 : 1;
      assert.ok(Number.isInteger(bw) && t.blocks[1] === t.vectors.length * (t.format === 'etc2-rgb8unorm' || t.format === 'etc2-rgb8unorm-srgb' ? 8 : 16), t.name);
      assert.equal(t.decoded[1], t.width * t.height * n * bytes, t.name);
      assert.ok(t.blocks[0] % 4 === 0 && t.decoded[0] % 4 === 0 && t.decoded[0] + t.decoded[1] <= data.length, t.name);
      // The decoded data is what the decoder gives the blocks.
      const decoded = decodeLevel(t.format, data.subarray(t.blocks[0], t.blocks[0] + t.blocks[1]), t.width, t.height);
      assert.deepEqual(new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength), data.subarray(t.decoded[0], t.decoded[0] + t.decoded[1]), t.name);
    }
  }
});

test('the encoded files: our encoders\' variants of both textures, every level as our decoder reads it', async () => {
  for (const [family, block, formats] of [
    ['etc2', null, ['etc2-rgba8unorm-srgb', 'eac-rg11unorm']], ['astc', [8, 8], ['astc-8x8-unorm-srgb', 'astc-8x8-unorm']],
  ] as const) {
    const { pack, expected } = await encodedCheckFiles(family, block, 16);
    const { index, data } = parse<EncodedIndex>(expected);
    assert.deepEqual(index.textures.map((t) => [t.name, t.format, t.unit, t.levels.length]), [
      ['leaf_sheet', formats[0], 'srgb8', 5], ['bark_normal', formats[1], formats[1] === 'eac-rg11unorm' ? 'rg11' : 'unorm16', 5],
    ]);
    const content = await (await openPack(pack)).content(['foliage'], { compression: { [family]: true } });
    for (const t of index.textures) {
      const c = content.textures.find((x) => x.name === t.name)!.compressed!;
      t.levels.forEach((l, i) => {
        assert.deepEqual([l.width, l.height], [16 >> i, 16 >> i]);
        const decoded = decodeLevel(c.format, c.levels[i], l.width, l.height);
        assert.deepEqual(new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength), data.subarray(l.decoded[0], l.decoded[0] + l.decoded[1]));
        assert.equal(l.source[1], l.width * l.height * 4);
      });
    }
  }
});
