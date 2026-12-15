// The pack format's rule for a variant's format (textureVariantFormat), which the reader and the TOC validator use in
// place of the table of block formats, held to that table (src/gpu/block-formats.ts BLOCK_FORMAT_INFO): every format
// in the table gives the same family, uses, colour space and block, and no other string is a format. A format added to
// the table and not to the rule fails here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { textureLevelBytes, textureVariantFormat } from '../../src/asset/pack-format.ts';
import { BLOCK_FORMAT_INFO, BLOCK_FORMATS, blockLevelBytes } from '../../src/gpu/block-formats.ts';

test('the rule gives every format of the table its family, uses, colour space, block and bytes', () => {
  assert.equal(BLOCK_FORMATS.length, 36);
  for (const format of BLOCK_FORMATS) {
    const f = BLOCK_FORMAT_INFO[format];
    assert.deepEqual(textureVariantFormat(format), {
      family: f.family, uses: f.uses, srgb: f.srgb, blockWidth: f.blockWidth, blockHeight: f.blockHeight, blockBytes: f.blockBytes,
    }, format);
    for (const [w, h] of [[1, 1], [37, 21], [512, 256]]) assert.equal(textureLevelBytes(format, w, h), blockLevelBytes(format, w, h), `${format} ${w} × ${h}`);
  }
});

test('the rule takes no other string: near misses, case, spaces, other formats, other values', () => {
  const others: unknown[] = [
    'astc-7x7-unorm', 'astc-3x3-unorm', 'astc-6x4-unorm', 'astc-4x5-unorm', 'astc-12x11-unorm', 'astc-10x12-unorm', 'astc-04x4-unorm',
    'astc-4x4', 'astc-4x4-srgb', 'astc-4x4-unorm-hdr', 'astc-4x4-unorm-srgb-', 'astc-4x4-sfloat', 'astc-4x4x4-unorm',
    'etc2-rgb8a1unorm', 'etc2-rgb8a1unorm-srgb', 'etc2-rgb8unorm-srgb-srgb', 'etc2-rgbaunorm', 'etc2-rgba8snorm',
    'eac-r11unorm', 'eac-r11snorm', 'eac-rg11snorm', 'eac-rg11unorm-srgb',
    'bc5-rg-unorm-srgb', 'bc5-rg-snorm', 'bc7-rgba-snorm', 'bc1-rgba-unorm', 'bc6h-rgb-ufloat', 'bc4-r-unorm', 'bc7',
    'bc7-rgba-unorm ', ' bc7-rgba-unorm', 'bc7-rgba-unorm\n', 'BC7-RGBA-UNORM', 'Astc-4x4-unorm', 'ETC2-RGB8UNORM',
    'rgba8unorm', 'rgba8unorm-srgb', 'rg8unorm', '', 'constructor', '__proto__', 'toString',
    undefined, null, 7, {}, ['bc7-rgba-unorm'],
  ];
  for (const name of others) assert.equal(textureVariantFormat(name), null, JSON.stringify(name));
});
