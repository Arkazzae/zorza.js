// The hand-built ASTC, ETC2 and EAC blocks of the GPU check (bench/gen/handmade-blocks.ts) read back by the rules of
// the Khronos Data Format Specification: the ASTC void-extent header and its UNORM16 colour, the ETC2 mode selection
// and the planar decode of every texel, the EAC alpha and R11 decode with modifier table 13. And the hand-built packs
// and expectations the page reads (bench/gen/compressed-check.ts): every level's blocks differ from the level above.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HANDMADE, handmadeCheckFiles, type CheckIndex } from '../../bench/gen/compressed-check.ts';
import { astcVoidExtent, eacFlat, etc2Planar, etc2PlanarColour, flatTexture, ktx2File, r11Value } from '../../bench/gen/handmade-blocks.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { readKtx2 } from '../../src/pack/ktx2.ts';

/** Bits [from, from + count) of a little-endian block. */
function bitsLE(block: Uint8Array, from: number, count: number): number {
  let v = 0;
  for (let i = 0; i < count; i++) v |= ((block[(from + i) >> 3] >> ((from + i) & 7)) & 1) << i;
  return v >>> 0;
}

/** Bits top..top − count + 1 of the big-endian 64-bit word of an ETC2/EAC block, as an integer. */
function bitsBE(block: Uint8Array, top: number, count: number): number {
  let v = 0;
  for (let i = 0; i < count; i++) {
    const bit = top - i, byte = 7 - (bit >> 3);
    v = (v << 1) | ((block[byte] >> (bit & 7)) & 1);
  }
  return v;
}

/** The ETC2 mode of a block (KDFS "Format RGB ETC2", the mode selection). */
function etc2Mode(block: Uint8Array): 'individual' | 'differential' | 'T' | 'H' | 'planar' {
  if (bitsBE(block, 33, 1) === 0) return 'individual';
  const signed3 = (v: number): number => (v & 4 ? v - 8 : v);
  const inRange = (base: number, delta: number): boolean => base + signed3(delta) >= 0 && base + signed3(delta) <= 31;
  if (!inRange(bitsBE(block, 63, 5), bitsBE(block, 58, 3))) return 'T';
  if (!inRange(bitsBE(block, 55, 5), bitsBE(block, 50, 3))) return 'H';
  if (!inRange(bitsBE(block, 47, 5), bitsBE(block, 42, 3))) return 'planar';
  return 'differential';
}

/** The 16 texels (x, y order: x across) of a planar block, by the KDFS formula. */
function etc2PlanarTexels(block: Uint8Array): number[][] {
  const r = bitsBE(block, 62, 6), g = (bitsBE(block, 56, 1) << 6) | bitsBE(block, 54, 6);
  const b = (bitsBE(block, 48, 1) << 5) | (bitsBE(block, 44, 2) << 3) | bitsBE(block, 41, 3);
  const rh = (bitsBE(block, 38, 5) << 1) | bitsBE(block, 32, 1), gh = bitsBE(block, 31, 7), bh = bitsBE(block, 24, 6);
  const rv = bitsBE(block, 18, 6), gv = bitsBE(block, 12, 7), bv = bitsBE(block, 5, 6);
  const six = (v: number): number => (v << 2) | (v >> 4), seven = (v: number): number => (v << 1) | (v >> 6);
  const [R, G, B, RH, GH, BH, RV, GV, BV] = [six(r), seven(g), six(b), six(rh), seven(gh), six(bh), six(rv), seven(gv), six(bv)];
  const clamp = (v: number): number => Math.min(255, Math.max(0, v));
  const out: number[][] = [];
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      out.push([
        clamp((x * (RH - R) + y * (RV - R) + 4 * R + 2) >> 2), clamp((x * (GH - G) + y * (GV - G) + 4 * G + 2) >> 2),
        clamp((x * (BH - B) + y * (BV - B) + 4 * B + 2) >> 2),
      ]);
    }
  }
  return out;
}

const EAC_TABLES = [
  [-3, -6, -9, -15, 2, 5, 8, 14], [-3, -7, -10, -13, 2, 6, 9, 12], [-2, -5, -8, -13, 1, 4, 7, 12], [-2, -4, -6, -13, 1, 3, 5, 12],
  [-3, -6, -8, -12, 2, 5, 7, 11], [-3, -7, -9, -11, 2, 6, 8, 10], [-4, -7, -8, -11, 3, 6, 7, 10], [-3, -5, -8, -11, 2, 4, 7, 10],
  [-2, -6, -8, -10, 1, 5, 7, 9], [-2, -5, -8, -10, 1, 4, 7, 9], [-2, -4, -8, -10, 1, 3, 7, 9], [-2, -5, -7, -10, 1, 4, 6, 9],
  [-3, -4, -7, -10, 2, 3, 6, 9], [-1, -2, -3, -10, 0, 1, 2, 9], [-4, -6, -8, -9, 3, 5, 7, 8], [-3, -5, -7, -9, 2, 4, 6, 8],
];

/** The 16 values of an EAC block, pixel a (bits 47–45) first: 8-bit alpha, or the 11-bit R11 value. */
function eacValues(block: Uint8Array, r11: boolean): number[] {
  const base = bitsBE(block, 63, 8), multiplier = bitsBE(block, 55, 4), table = EAC_TABLES[bitsBE(block, 51, 4)];
  return Array.from({ length: 16 }, (_, p) => {
    const modifier = table[bitsBE(block, 47 - 3 * p, 3)];
    if (!r11) return Math.min(255, Math.max(0, base + modifier * multiplier));
    return Math.min(2047, Math.max(0, base * 8 + 4 + modifier * (multiplier === 0 ? 1 : multiplier * 8)));
  });
}

test('an ASTC void-extent block: the header the specification gives, the extent ignored, each component v · 257', () => {
  for (const [r, g, b, a] of [[0, 0, 0, 0], [255, 255, 255, 255], [12, 200, 77, 130], [1, 254, 128, 3]]) {
    const block = astcVoidExtent(r, g, b, a);
    assert.equal(bitsLE(block, 0, 9), 0x1fc);
    assert.equal(bitsLE(block, 9, 1), 0, 'LDR');
    assert.equal(bitsLE(block, 10, 2), 3, 'reserved bits');
    for (let bit = 12; bit < 64; bit += 13) assert.equal(bitsLE(block, bit, Math.min(13, 64 - bit)), 2 ** Math.min(13, 64 - bit) - 1, 'extent all ones');
    const c = [0, 1, 2, 3].map((i) => bitsLE(block, 64 + 16 * i, 16));
    assert.deepEqual(c.map((v) => v >> 8), [r, g, b, a], 'decode_unorm8: the top 8 bits');
    assert.deepEqual(c.map((v) => Math.round((v / 65536) * 255)), [r, g, b, a], 'decode_float16, read back to 8 bits');
  }
});

test('an ETC2 planar block of equal base colours selects planar mode and decodes every texel to its colour', () => {
  let blocks = 0;
  for (let r = 0; r < 64; r++) {
    for (let g = 0; g < 128; g++) {
      for (let b = 0; b < 64; b++) {
        const block = etc2Planar(r, g, b);
        if (etc2Mode(block) !== 'planar') assert.fail(`(${r}, ${g}, ${b}) reads as ${etc2Mode(block)} mode`);
        const want = etc2PlanarColour(r, g, b);
        for (const texel of etc2PlanarTexels(block)) if (texel.some((v, i) => v !== want[i])) assert.fail(`(${r}, ${g}, ${b}) decodes to ${texel}, not ${want}`);
        blocks++;
      }
    }
  }
  assert.equal(blocks, 64 * 128 * 64);
});

test('an EAC block of one base: every pixel at modifier 0, as alpha the base, as R11 8 · base + 4', () => {
  for (let base = 0; base < 256; base++) {
    const block = eacFlat(base);
    assert.deepEqual(eacValues(block, false), new Array(16).fill(base));
    assert.deepEqual(eacValues(block, true), new Array(16).fill(base * 8 + 4));
    assert.equal(r11Value(base), Math.round(((base * 8 + 4) / 2047) * 255));
  }
});

test('the hand-built packs: given as KTX2, each texture loads its family\'s variant; every level differs from the one above', async () => {
  const ktx = readKtx2(ktx2File('astc-12x10-unorm-srgb', 48, 40, flatTexture('astc-12x10-unorm-srgb', 48, 40, () => ({ r: 1, g: 2, b: 3, a: 4 })).levels), 'x.ktx2');
  assert.deepEqual([ktx.format, ktx.width, ktx.height, ktx.levels.length], ['astc-12x10-unorm-srgb', 48, 40, 6]);
  for (const family of ['astc', 'etc2'] as const) {
    const { pack, expected } = handmadeCheckFiles(family);
    const content = await (await openPack(pack)).content(undefined, { compression: { [family]: true } });
    assert.deepEqual(content.textures.map((t) => t.compressed?.format).sort(), HANDMADE[family].map((t) => t.format).sort());
    const n = new DataView(expected.buffer, expected.byteOffset).getUint32(0, true);
    const index = JSON.parse(new TextDecoder().decode(expected.subarray(4, 4 + n))) as CheckIndex;
    const data = expected.subarray(4 + n + ((4 - (n % 4)) % 4));
    for (const t of index.textures) {
      const spec = HANDMADE[family].find((h) => h.name === t.name)!, channels = spec.slot === 'normalTexture' ? 2 : 4;
      assert.equal(t.levels.length, 32 - Math.clz32(Math.max(spec.width, spec.height)), t.name);
      for (let i = 1; i < t.levels.length; i++) {
        const above = data.subarray(t.levels[i - 1].decoded[0], t.levels[i - 1].decoded[0] + channels), here = data.subarray(t.levels[i].decoded[0], t.levels[i].decoded[0] + channels);
        assert.notDeepEqual(Array.from(here), Array.from(above), `${t.name} level ${i}: its first block's colour is level ${i - 1}'s`);
        assert.equal(t.levels[i].decoded[1], t.levels[i].width * t.levels[i].height * channels);
      }
    }
  }
});
