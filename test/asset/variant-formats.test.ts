// ASTC and ETC2/EAC texture variants in the pack format (TocTexture.variants): the TOC validator's rule for each
// family and use (a variant serves at least one use of its texture; within a family one variant per use, one linear
// ASTC variant serving data and a normal map), whole blocks of each format's footprint and its level bytes, and the
// reader's choice per device: families in the order bc, astc, etc2.
import * as variantFormats from '../../src/asset/texture-variant-formats.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PackError, validatePackToc, type PackToc, type TextureBlockFormat, type TocTexture, type TocTextureVariant } from '../../src/asset/pack-format.ts';
import { chooseTextureVariant, type TextureCompression } from '../../src/asset/pack-reader.ts';
import { blockLevelBytes } from '../../src/gpu/block-formats.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { rgbaPng } from '../pack/png-encode.ts';

/** A variant of `format` at w × h with `count` levels (all by default), laid end to end in section `section`. */
function variant(format: TextureBlockFormat, w: number, h: number, section = 0, count = 32 - Math.clz32(Math.max(w, h))): TocTextureVariant {
  const levels: { offset: number; length: number }[] = [];
  let offset = 0;
  for (let k = 0; k < count; k++) {
    const length = blockLevelBytes(format, Math.max(1, w >> k), Math.max(1, h >> k));
    levels.push({ offset, length });
    offset += length;
  }
  return { format, section, width: w, height: h, levels };
}

/** A TOC texture used as `usages`, with `formats` as variants (levels only: the chooser reads no section). */
function tocTexture(usages: TocTexture['usages'], colorSpace: TocTexture['colorSpace'], formats: TextureBlockFormat[]): TocTexture {
  return {
    name: 't', mimeType: 'image/png', section: 0, width: 48, height: 48, colorSpace, usages, hash: '0',
    variants: formats.map((f) => variant(f, 48, 48)),
  };
}

const ALL: TextureCompression = { bc: true, astc: true, etc2: true };
const chosen = (t: TocTexture, use: 'srgb' | 'linear' | 'normal', c: TextureCompression): string | null => chooseTextureVariant(t, use, c, variantFormats)?.format ?? null;

test('the reader takes BC, then ASTC, then ETC2: the first family the device samples that has a variant for the use', () => {
  const colour = tocTexture(['baseColor'], 'srgb', ['etc2-rgba8unorm-srgb', 'astc-6x6-unorm-srgb', 'bc7-rgba-unorm-srgb']);
  assert.equal(chosen(colour, 'srgb', ALL), 'bc7-rgba-unorm-srgb');
  assert.equal(chosen(colour, 'srgb', { astc: true, etc2: true }), 'astc-6x6-unorm-srgb');
  assert.equal(chosen(colour, 'srgb', { etc2: true }), 'etc2-rgba8unorm-srgb');
  assert.equal(chosen(colour, 'srgb', { bc: false, astc: false }), null);
  // A family the texture lacks is passed over for the next one the device samples.
  const phone = tocTexture(['baseColor'], 'srgb', ['etc2-rgb8unorm-srgb']);
  assert.equal(chosen(phone, 'srgb', ALL), 'etc2-rgb8unorm-srgb');
  assert.equal(chosen(phone, 'srgb', { bc: true, astc: true }), null);

  const normal = tocTexture(['normal'], 'linear', ['bc5-rg-unorm', 'astc-4x4-unorm', 'eac-rg11unorm']);
  assert.equal(chosen(normal, 'normal', ALL), 'bc5-rg-unorm');
  assert.equal(chosen(normal, 'normal', { astc: true, etc2: true }), 'astc-4x4-unorm');
  assert.equal(chosen(normal, 'normal', { etc2: true }), 'eac-rg11unorm');

  // One linear ASTC variant serves both the data and the normal use; ETC2 has one format for each.
  const both = tocTexture(['normal', 'occlusion'], 'linear', ['astc-8x8-unorm', 'etc2-rgba8unorm', 'eac-rg11unorm']);
  assert.equal(chooseTextureVariant(both, 'linear', { astc: true }, variantFormats), chooseTextureVariant(both, 'normal', { astc: true }, variantFormats));
  assert.equal(chosen(both, 'linear', { astc: true }), 'astc-8x8-unorm');
  assert.equal(chosen(both, 'linear', { etc2: true }), 'etc2-rgba8unorm');
  assert.equal(chosen(both, 'normal', { etc2: true }), 'eac-rg11unorm');
  // A use no variant serves loads the image.
  assert.equal(chosen(both, 'srgb', ALL), null);
});

/** One quad sampling 'leaf' as base colour, 'normal' as its normal map and 'orm' as occlusion: 48 × 48 PNGs. */
function glb(): Uint8Array {
  const g = new GltfBuilder();
  const png = (salt: number): Uint8Array => rgbaPng(48, 48, new Uint8Array(48 * 48 * 4).map((_, i) => (i * 7 + salt) & 255));
  const tex = (salt: number, name: string): { index: number } => ({ index: g.texture(g.image(png(salt), 'image/png', name)) });
  const material = g.material({ name: 'm', pbrMetallicRoughness: { baseColorTexture: tex(1, 'leaf') }, normalTexture: tex(2, 'normal'), occlusionTexture: tex(3, 'orm') });
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TANGENT: g.accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
  };
  g.scene([g.node({ name: 'quad', mesh: g.mesh({ name: 'quad', primitives: [{ attributes, material }] }) })]);
  return g.glb();
}

// Packed with BC variants, whose image sections (a full BC7 or BC5 chain of 48 × 48, 3,120 bytes) the variants below
// point into: no other format's chain of the same size is longer.
const PACK = buildPack([{ file: 'q.glb', bytes: glb() }], { compress: ['bc'], codecs: nodeCodecs });
const TOC_END = PACK.toc.sections[0].offset;

/** Validates the TOC with texture `name`'s variants replaced by `make(section)` of its BC variant's section. */
function withVariants(name: string, make: (section: number) => TocTextureVariant[]): () => void {
  const toc = JSON.parse(JSON.stringify(PACK.toc)) as PackToc;
  const t = toc.textures.find((x) => x.name === name)!;
  t.variants = make(t.variants![0].section);
  return () => validatePackToc(toc, TOC_END, variantFormats);
}

const refused = (f: () => void, message: RegExp): void => assert.throws(f, (e: unknown) => e instanceof PackError && message.test(e.message), message.source);

test('the TOC takes ASTC and ETC2 variants that serve a use of their texture, in whole blocks of their footprint', () => {
  assert.equal(PACK.toc.textures.find((t) => t.name === 'leaf')!.variants![0].levels.reduce((n, l) => n + l.length, 0), 3120);
  withVariants('leaf', (s) => [variant('bc7-rgba-unorm-srgb', 48, 48, s), variant('astc-6x6-unorm-srgb', 48, 48, s), variant('etc2-rgb8unorm-srgb', 48, 48, s)])();
  withVariants('leaf', (s) => [variant('astc-12x12-unorm-srgb', 48, 48, s), variant('etc2-rgba8unorm-srgb', 48, 48, s, 3)])();
  withVariants('normal', (s) => [variant('bc5-rg-unorm', 48, 48, s), variant('astc-8x8-unorm', 48, 48, s), variant('eac-rg11unorm', 48, 48, s)])();
  withVariants('orm', (s) => [variant('astc-4x4-unorm', 48, 48, s), variant('etc2-rgb8unorm', 48, 48, s)])();
  // ASTC 10 × 6 on 40 × 24 (whole blocks), levels padded: 20 × 12, 10 × 6, 5 × 3 and smaller take one block each.
  const v = variant('astc-10x6-unorm-srgb', 40, 24);
  assert.deepEqual(v.levels.map((l) => l.length), [16 * 16, 4 * 16, 16, 16, 16, 16]);
  withVariants('leaf', (s) => [{ ...v, section: s }])();
});

test('the TOC refuses a variant that serves no use, a second variant for a use in one family, or blocks that do not add up', () => {
  const p = (name: string): string => `pack: TOC textures\\[${PACK.toc.textures.findIndex((t) => t.name === name)}\\]\\.variants`;
  refused(withVariants('leaf', (s) => [variant('astc-4x4-unorm', 48, 48, s)]), new RegExp(`^${p('leaf')}\\[0\\]\\.format: astc-4x4-unorm does not serve a texture used as baseColor$`));
  refused(withVariants('leaf', (s) => [variant('eac-rg11unorm', 48, 48, s)]), /eac-rg11unorm does not serve a texture used as baseColor$/);
  refused(withVariants('normal', (s) => [variant('astc-4x4-unorm-srgb', 48, 48, s)]), /astc-4x4-unorm-srgb does not serve a texture used as normal$/);
  refused(withVariants('orm', (s) => [variant('eac-rg11unorm', 48, 48, s)]), /eac-rg11unorm does not serve a texture used as occlusion$/);
  // Two variants for one use of one family: two ASTC footprints, ETC2 with and without alpha, two linear ASTC
  // variants of a normal map (each serves both its uses).
  refused(withVariants('leaf', (s) => [variant('astc-4x4-unorm-srgb', 48, 48, s), variant('astc-6x6-unorm-srgb', 48, 48, s)]),
    new RegExp(`^${p('leaf')}\\[1\\]\\.format: astc-6x6-unorm-srgb and astc-4x4-unorm-srgb both serve its srgb use; a family has one variant per use$`));
  refused(withVariants('leaf', (s) => [variant('etc2-rgb8unorm-srgb', 48, 48, s), variant('etc2-rgba8unorm-srgb', 48, 48, s)]), /etc2-rgba8unorm-srgb and etc2-rgb8unorm-srgb both serve its srgb use/);
  refused(withVariants('normal', (s) => [variant('astc-4x4-unorm', 48, 48, s), variant('astc-8x8-unorm', 48, 48, s)]), /astc-8x8-unorm and astc-4x4-unorm both serve its/);
  refused(withVariants('leaf', (s) => [variant('etc2-rgb8unorm-srgb', 48, 48, s), variant('etc2-rgb8unorm-srgb', 48, 48, s)]), /etc2-rgb8unorm-srgb is given twice$/);
  // Whole blocks of the footprint, and a level 0 at least one block.
  refused(withVariants('leaf', (s) => [{ ...variant('astc-6x5-unorm-srgb', 48, 50, s), height: 48 }]), new RegExp(`^${p('leaf')}\\[0\\]: level 0 is 48 × 48, not a whole number of 6 × 5 blocks$`));
  refused(withVariants('leaf', (s) => [{ ...variant('astc-12x12-unorm-srgb', 12, 12, s), width: 8 }]), /variants\[0\]\.width: expected an integer in \[12, 65536\], got 8$/);
  // Level bytes of the format: an ETC2 RGB8 level holds 8 bytes a block, an ASTC one 16 a block of its footprint.
  refused(withVariants('orm', (s) => [{ ...variant('etc2-rgb8unorm', 48, 48, s), format: 'etc2-rgba8unorm' }]), /levels\[0\]: holds 1152 bytes; a 48 × 48 level of etc2-rgba8unorm takes 2304$/);
  refused(withVariants('orm', (s) => [{ ...variant('astc-8x8-unorm', 48, 48, s), format: 'astc-6x6-unorm' }]), /levels\[0\]: holds 576 bytes; a 48 × 48 level of astc-6x6-unorm takes 1024$/);
  refused(withVariants('leaf', (s) => [{ ...variant('bc7-rgba-unorm-srgb', 48, 48, s), format: 'etc2-rgb8a1unorm-srgb' as TextureBlockFormat }]), /variants\[0\]\.format: expected one of bc7-rgba-unorm, .*, got "etc2-rgb8a1unorm-srgb"$/);
});
