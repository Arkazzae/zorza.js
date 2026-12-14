// The block-format table (src/gpu/block-formats.ts) against the WebGPU specification's "Packed formats" table, and the
// level arithmetic that follows from it for every format: the bytes of a level, padded to whole blocks; the rule that
// level 0 is whole blocks; the checks made before anything is created; and the chain cut to a tier's size, which stops
// where a level would no longer be whole blocks of the format.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EngineError } from '../../src/core/assert.ts';
import {
  ASTC_FOOTPRINTS, BLOCK_FAMILIES, BLOCK_FORMAT_INFO, BLOCK_FORMATS, blockFormatInfo, blockLevelBytes, checkCompressedLevels, compressedBytes,
  fitCompressedLevels, formatsServing, USE_SAMPLES_AS,
} from '../../src/gpu/block-formats.ts';
import type { BlockFormat, CompressedLevels } from '../../src/gpu/texture-levels.ts';

/** The specification's rows: format, block width × height, bytes per block, feature (family). */
const SPEC: readonly [string, number, number, number, string][] = [
  ['bc7-rgba-unorm', 4, 4, 16, 'bc'], ['bc7-rgba-unorm-srgb', 4, 4, 16, 'bc'], ['bc5-rg-unorm', 4, 4, 16, 'bc'],
  ['etc2-rgb8unorm', 4, 4, 8, 'etc2'], ['etc2-rgb8unorm-srgb', 4, 4, 8, 'etc2'], ['etc2-rgba8unorm', 4, 4, 16, 'etc2'],
  ['etc2-rgba8unorm-srgb', 4, 4, 16, 'etc2'], ['eac-rg11unorm', 4, 4, 16, 'etc2'],
  ...['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'].flatMap((fp) => {
    const [w, h] = fp.split('x').map(Number);
    return [[`astc-${fp}-unorm`, w, h, 16, 'astc'], [`astc-${fp}-unorm-srgb`, w, h, 16, 'astc']] as [string, number, number, number, string][];
  }),
];

/** A full or `count`-level chain of a w × h texture of `format`, each level filled with its own index. */
function chain(format: BlockFormat, width: number, height: number, count = 32 - Math.clz32(Math.max(width, height))): CompressedLevels {
  const levels: Uint8Array[] = [];
  for (let i = 0; i < count; i++) levels.push(new Uint8Array(blockLevelBytes(format, Math.max(1, width >> i), Math.max(1, height >> i))).fill(i));
  return { format, width, height, levels };
}

const throwsEngine = (f: () => void, message: RegExp): void => {
  assert.throws(f, (e: unknown) => e instanceof EngineError && message.test(e.message), message.source);
};

test('every format the specification lists for BC7, BC5, ETC2 RGB8 and RGBA8, EAC RG11 and the 14 ASTC footprints, and no other', () => {
  assert.deepEqual(BLOCK_FORMATS, SPEC.map((r) => r[0]));
  for (const [name, w, h, bytes, family] of SPEC) {
    const f = BLOCK_FORMAT_INFO[name as BlockFormat];
    assert.deepEqual([f.blockWidth, f.blockHeight, f.blockBytes, f.family], [w, h, bytes, family], name);
    assert.equal(f.srgb, name.endsWith('-srgb'), name);
  }
  assert.equal(ASTC_FOOTPRINTS.length, 14);
  assert.deepEqual(BLOCK_FAMILIES, ['bc', 'astc', 'etc2']);
  // Punch-through, R11 and signed formats serve no texture use here.
  for (const name of ['etc2-rgb8a1unorm', 'eac-r11unorm', 'eac-rg11snorm', 'bc5-rg-snorm', 'bc1-rgba-unorm', 'astc-4x4-unorm-hdr', 'constructor', 'toString']) {
    assert.equal(blockFormatInfo(name), undefined, name);
  }
});

test('the uses each format serves: sRGB colour, linear data, a normal map; one linear ASTC format serves data and normals', () => {
  const uses = (name: string): string => BLOCK_FORMAT_INFO[name as BlockFormat].uses.join('+');
  assert.deepEqual(['bc7-rgba-unorm-srgb', 'bc7-rgba-unorm', 'bc5-rg-unorm'].map(uses), ['srgb', 'linear', 'normal']);
  assert.deepEqual(['etc2-rgb8unorm-srgb', 'etc2-rgba8unorm-srgb', 'etc2-rgb8unorm', 'etc2-rgba8unorm', 'eac-rg11unorm'].map(uses), ['srgb', 'srgb', 'linear', 'linear', 'normal']);
  for (const [w, h] of ASTC_FOOTPRINTS) assert.deepEqual([uses(`astc-${w}x${h}-unorm-srgb`), uses(`astc-${w}x${h}-unorm`)], ['srgb', 'linear+normal']);
  assert.deepEqual(USE_SAMPLES_AS, { srgb: 'rgba8unorm-srgb', linear: 'rgba8unorm', normal: 'rg8unorm' });
  assert.deepEqual(formatsServing('bc', 'srgb'), ['bc7-rgba-unorm-srgb']);
  assert.deepEqual(formatsServing('etc2', 'srgb'), ['etc2-rgb8unorm-srgb', 'etc2-rgba8unorm-srgb']);
  assert.deepEqual(formatsServing('etc2', 'normal'), ['eac-rg11unorm']);
  assert.deepEqual(formatsServing('astc', 'normal'), ['astc-<W>x<H>-unorm']);
});

test('a level takes whole blocks of its format, an edge block or a level smaller than a block counted whole', () => {
  for (const [name, w, h, bytes] of SPEC) {
    const format = name as BlockFormat;
    assert.equal(blockLevelBytes(format, w * 8, h * 4), 32 * bytes, name);
    assert.equal(blockLevelBytes(format, w * 8 + 1, h * 4 - 1), 9 * 4 * bytes, name);
    assert.equal(blockLevelBytes(format, 1, 1), bytes, name);
  }
  assert.equal(blockLevelBytes('etc2-rgb8unorm', 256, 128), 64 * 32 * 8);
  assert.equal(blockLevelBytes('astc-12x10-unorm', 25, 21), 3 * 3 * 16);
  assert.equal(blockLevelBytes('astc-6x6-unorm-srgb', 512, 512), 86 * 86 * 16);
  assert.equal(compressedBytes(chain('astc-8x8-unorm', 32, 16)), 128 + 32 + 16 * 4);
});

test('level 0 must be whole blocks of the format, and every level exactly the bytes its padded size takes', () => {
  for (const [name, w, h] of SPEC) {
    const format = name as BlockFormat;
    checkCompressedLevels(name, chain(format, w * 4, h * 2));
    checkCompressedLevels(name, chain(format, w, h, 1));
    throwsEngine(() => checkCompressedLevels('t', { ...chain(format, w * 4, h * 2), width: w * 4 + 1 }),
      new RegExp(`^t: a ${name} texture must be a whole number of ${w} × ${h} blocks, got ${w * 4 + 1} × ${h * 2}$`));
    if (h > 1) throwsEngine(() => checkCompressedLevels('t', { ...chain(format, w, h, 1), height: h - 1 }), /must be a whole number of/);
  }
  // 12 × 12 is whole 6 × 6 and 4 × 4 blocks, not 5 × 5 ones; the smaller levels of a 6 × 6 chain are one padded block each.
  checkCompressedLevels('t', chain('astc-6x6-unorm', 12, 12));
  throwsEngine(() => checkCompressedLevels('t', { ...chain('astc-6x6-unorm', 12, 12), format: 'astc-5x5-unorm' }), /whole number of 5 × 5 blocks, got 12 × 12$/);
  const etc = chain('etc2-rgb8unorm', 16, 8);
  assert.deepEqual(etc.levels.map((l) => l.length), [64, 16, 8, 8, 8]);
  throwsEngine(() => checkCompressedLevels('t', { ...etc, format: 'etc2-rgba8unorm' }), /^t: mip level 0 \(16 × 8\) holds 64 bytes; etc2-rgba8unorm needs 128$/);
  throwsEngine(() => checkCompressedLevels('t', { ...etc, levels: [...etc.levels, new Uint8Array(8)] }), /^t: 6 mip levels; a 16 × 8 texture has 1 to 5$/);
  throwsEngine(() => checkCompressedLevels('t', { ...etc, format: 'etc2-rgb8a1unorm' as BlockFormat }),
    /^t: unknown block format etc2-rgb8a1unorm \(expected bc7-rgba-unorm, .*eac-rg11unorm, or astc-<W>x<H>-unorm and astc-<W>x<H>-unorm-srgb for the footprints 4x4, .*12x12\)$/);
});

test('the chain is cut to the tier\'s size where its sides stay whole blocks of the format', () => {
  // ASTC 12 × 12: 192 × 96 halves to 96 × 48 and 48 × 24 (whole blocks), then 24 × 12, which is still whole.
  const big = chain('astc-12x12-unorm-srgb', 192, 96);
  const at48 = fitCompressedLevels(big, 48);
  assert.deepEqual([at48.width, at48.height, at48.levels.length, at48.levels[0][0]], [48, 24, big.levels.length - 2, 2]);
  assert.equal(fitCompressedLevels(big, 24).width, 24);
  // 12 × 6 is not whole 12 × 12 blocks: the chain stays at 24 × 12 above the limit.
  assert.deepEqual([fitCompressedLevels(big, 8)].map((c) => [c.width, c.height]), [[24, 12]]);
  // ASTC 10 × 10: 160 × 80 → 80 × 40 → 40 × 20 → 20 × 10, then 10 × 5 is not whole blocks.
  assert.deepEqual([fitCompressedLevels(chain('astc-10x10-unorm', 160, 80), 4)].map((c) => [c.width, c.height]), [[20, 10]]);
  // ASTC 5 × 4 on 40 × 16: 20 × 8 is whole, 10 × 4 too, 5 × 2 is not.
  assert.deepEqual([fitCompressedLevels(chain('astc-5x4-unorm', 40, 16), 4)].map((c) => [c.width, c.height]), [[10, 4]]);
  // ETC2 and EAC follow the 4 × 4 rule, as BC does.
  const etc = chain('eac-rg11unorm', 40, 8);
  assert.deepEqual([fitCompressedLevels(etc, 8)].map((c) => [c.width, c.height, c.levels.length]), [[20, 4, etc.levels.length - 1]]);
  const full = chain('etc2-rgba8unorm-srgb', 64, 64);
  assert.equal(fitCompressedLevels(full, 64), full);
  // A chain that stops early cannot be cut past its last level.
  assert.deepEqual([fitCompressedLevels(chain('astc-4x4-unorm', 64, 64, 2), 8)].map((c) => [c.width, c.levels.length]), [[32, 1]]);
});

test('a scene edit counts the upload bytes of a compressed texture in whole blocks of its format, every level', async () => {
  const { uploadedTextureBytes } = await import('../../src/render/edit-apply.ts');
  assert.equal(uploadedTextureBytes('bc7-rgba-unorm-srgb', 16, 8, 5), 128 + 32 + 16 * 3);
  assert.equal(uploadedTextureBytes('etc2-rgb8unorm', 16, 8, 5), 64 + 16 + 8 * 3);
  assert.equal(uploadedTextureBytes('astc-8x8-unorm', 32, 16, 6), compressedBytes(chain('astc-8x8-unorm', 32, 16)));
  assert.equal(uploadedTextureBytes('astc-12x10-unorm-srgb', 24, 20, 1), 4 * 16);
  // Any other format: the base level's texels, whose mips the GPU generates.
  assert.equal(uploadedTextureBytes('rgba8unorm-srgb', 16, 8, 5), 16 * 8 * 4);
  assert.equal(uploadedTextureBytes('rg8unorm', 16, 8, 5), 16 * 8 * 2);
});
