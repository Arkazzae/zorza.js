// The packer's ASTC and ETC2/EAC variants (BuildOptions.compress 'astc' and 'etc2'): which format each image gets for
// its uses (ETC2 RGB8 or RGBA8 by the image's alpha, EAC RG11 for a normal map, ASTC in the footprint asked for and
// X and Y alone for a normal map), that their levels are the encoders' blocks of the engine's mip chain, the footprint's
// fall back to 4 × 4 and the images that keep their image, said in warnings, and several families in one pack.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePackToc, type TocTexture } from '../../src/asset/pack-format.ts';
import { chooseTextureVariant, openPack } from '../../src/asset/pack-reader.ts';
import { encodeAstc } from '../../src/pack/astc.ts';
import { buildPack, type BuildOptions } from '../../src/pack/build.ts';
import { encodeEacRg11, encodeEtc2Rgb, encodeEtc2Rgba } from '../../src/pack/etc2.ts';
import { mipChain } from '../../src/pack/mips.ts';
import { formatStats } from '../../src/pack/report.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

/** A w × h RGBA image: a ramp per channel from `salt`, opaque unless `alpha` varies it. */
function pixels(w: number, h: number, salt: number, alpha = false): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) out.set([(i * 7 + salt) & 255, (i * 3 + salt * 5) & 255, (salt * 11 + (i >> 2)) & 255, alpha ? (i * 13) & 255 : 255], i * 4);
  return out;
}

const IMAGES = {
  leaf: pixels(16, 16, 1), cutout: pixels(16, 16, 2, true), orm: pixels(16, 16, 3), normal: pixels(16, 16, 4),
  odd: pixels(12, 12, 5), six: pixels(6, 6, 6), ten: pixels(10, 10, 7),
};
const SIZE: Record<keyof typeof IMAGES, number> = { leaf: 16, cutout: 16, orm: 16, normal: 16, odd: 12, six: 6, ten: 10 };

/** Quads sampling: leaf (colour), cutout (colour with alpha), orm (data), normal (normal map), odd, six and ten (colour). */
function glb(): Uint8Array {
  const g = new GltfBuilder();
  const tex = (name: keyof typeof IMAGES) => ({ index: g.texture(g.image(rgbaPng(SIZE[name], SIZE[name], IMAGES[name]), 'image/png', name)) });
  const materials = [
    g.material({ name: 'a', pbrMetallicRoughness: { baseColorTexture: tex('leaf'), metallicRoughnessTexture: tex('orm') }, normalTexture: tex('normal') }),
    g.material({ name: 'b', alphaMode: 'MASK', pbrMetallicRoughness: { baseColorTexture: tex('cutout') } }),
    g.material({ name: 'c', pbrMetallicRoughness: { baseColorTexture: tex('odd') } }),
    g.material({ name: 'd', pbrMetallicRoughness: { baseColorTexture: tex('six') } }),
    g.material({ name: 'e', pbrMetallicRoughness: { baseColorTexture: tex('ten') } }),
  ];
  const nodes = materials.map((material, i) => {
    const attributes = {
      POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
      TANGENT: g.accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
    };
    return g.node({ name: `tri${i}`, mesh: g.mesh({ name: `tri${i}`, primitives: [{ attributes, material }] }), translation: [i * 2, 0, 0] });
  });
  g.scene(nodes);
  return g.glb();
}

const GLB = glb();
const build = (options: BuildOptions) => buildPack([{ file: 'f.glb', bytes: GLB }], { codecs: nodeCodecs, ...options });
const byName = (toc: { textures: TocTexture[] }, name: string): TocTexture => toc.textures.find((t) => t.name === name)!;
const formats = (toc: { textures: TocTexture[] }, name: string): string[] => (byName(toc, name).variants ?? []).map((v) => v.format);

/** A variant's levels as the pack holds them. */
async function levels(pack: Uint8Array, name: string, k = 0): Promise<Uint8Array[]> {
  const p = await openPack(pack);
  return p.textureLevels(byName(p.toc, name).variants![k]);
}

/** The encoder's blocks of every level of the engine's mip chain of `rgba`. */
function chainOf(rgba: Uint8Array, size: number, srgb: boolean, encode: (l: Uint8Array, w: number, h: number) => Uint8Array): Uint8Array[] {
  return mipChain(rgba, size, size, srgb).map((l) => encode(l.rgba, l.width, l.height));
}

test('etc2: RGB8 for an opaque image, RGBA8 for one with alpha, EAC RG11 for a normal map; the encoders\' blocks of the mip chain', async () => {
  const r = build({ compress: ['etc2'] });
  assert.deepEqual(['leaf', 'cutout', 'orm', 'normal', 'odd'].map((n) => formats(r.toc, n)), [
    ['etc2-rgb8unorm-srgb'], ['etc2-rgba8unorm-srgb'], ['etc2-rgb8unorm'], ['eac-rg11unorm'], ['etc2-rgb8unorm-srgb'],
  ]);
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
  assert.deepEqual(await levels(r.bytes, 'leaf'), chainOf(IMAGES.leaf, 16, true, encodeEtc2Rgb));
  assert.deepEqual(await levels(r.bytes, 'cutout'), chainOf(IMAGES.cutout, 16, true, encodeEtc2Rgba));
  assert.deepEqual(await levels(r.bytes, 'orm'), chainOf(IMAGES.orm, 16, false, encodeEtc2Rgb));
  assert.deepEqual(await levels(r.bytes, 'normal'), chainOf(IMAGES.normal, 16, false, encodeEacRg11));
  // Sides that are not multiples of 4 keep their image, said once each.
  assert.ok(r.warnings.includes("image 'six': no etc2-rgb8unorm-srgb or etc2-rgba8unorm-srgb variant (6 × 6 is not a whole number of 4 × 4 blocks); its image is stored and loads in its place"), r.warnings.join('\n'));
  // A device that samples ETC2 alone loads them.
  const p = await openPack(r.bytes);
  assert.deepEqual((await p.content(undefined, { compression: { etc2: true } })).textures.map((t) => `${t.name}:${t.compressed?.format ?? t.mime}`).sort(), [
    'cutout:etc2-rgba8unorm-srgb', 'leaf:etc2-rgb8unorm-srgb', 'normal:eac-rg11unorm', 'odd:etc2-rgb8unorm-srgb', 'orm:etc2-rgb8unorm', 'six:image/png', 'ten:image/png',
  ]);
});

test('astc: 4 × 4 by default, X and Y alone for a normal map; the encoder\'s blocks of the mip chain', async () => {
  const r = build({ compress: ['astc'] });
  assert.deepEqual(['leaf', 'cutout', 'orm', 'normal', 'odd'].map((n) => formats(r.toc, n)), [
    ['astc-4x4-unorm-srgb'], ['astc-4x4-unorm-srgb'], ['astc-4x4-unorm'], ['astc-4x4-unorm'], ['astc-4x4-unorm-srgb'],
  ]);
  assert.deepEqual(await levels(r.bytes, 'leaf'), chainOf(IMAGES.leaf, 16, true, (l, w, h) => encodeAstc(l, w, h, { srgb: true })));
  assert.deepEqual(await levels(r.bytes, 'orm'), chainOf(IMAGES.orm, 16, false, (l, w, h) => encodeAstc(l, w, h)));
  assert.deepEqual(await levels(r.bytes, 'normal'), chainOf(IMAGES.normal, 16, false, (l, w, h) => encodeAstc(l, w, h, { channels: 'rg' })));
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
});

test('astc: the footprint asked for, 4 × 4 for an image that is not whole blocks of it, and the image alone for one that is neither', async () => {
  const eight = build({ compress: ['astc'], astcBlock: [8, 8] });
  assert.deepEqual(['leaf', 'normal', 'odd'].map((n) => formats(eight.toc, n)), [['astc-8x8-unorm-srgb'], ['astc-8x8-unorm'], ['astc-4x4-unorm-srgb']]);
  assert.deepEqual(await levels(eight.bytes, 'leaf'), chainOf(IMAGES.leaf, 16, true, (l, w, h) => encodeAstc(l, w, h, { block: [8, 8], srgb: true })));
  assert.ok(eight.warnings.includes("image 'odd': 12 × 12 is not a whole number of 8 × 8 blocks; its ASTC variants use 4 × 4 blocks"), eight.warnings.join('\n'));
  // 6 × 6: whole 6 × 6 blocks, not 4 × 4 ones: ASTC 6 × 6, and no BC; 10 × 10 is neither.
  const six = build({ compress: ['bc', 'astc'], astcBlock: [6, 6] });
  assert.deepEqual(['six', 'leaf', 'ten'].map((n) => formats(six.toc, n)), [['astc-6x6-unorm-srgb'], ['bc7-rgba-unorm-srgb', 'astc-4x4-unorm-srgb'], []]);
  assert.ok(six.warnings.includes("image 'six': no bc7-rgba-unorm-srgb variant (6 × 6 is not a whole number of 4 × 4 blocks); its image is stored and loads in its place"), six.warnings.join('\n'));
  assert.ok(six.warnings.includes("image 'ten': no bc7-rgba-unorm-srgb, astc-6x6-unorm-srgb variant (10 × 10 is not a whole number of 4 × 4 blocks; 10 × 10 is not a whole number of 6 × 6 blocks, nor of 4 × 4); its image is stored and loads in its place"), six.warnings.join('\n'));
  assert.throws(() => build({ compress: ['astc'], astcBlock: [7, 7] as unknown as [number, number] }), /^GlbError: PackBuildOptions\.astcBlock \[7,7\] is not an ASTC footprint: 4x4, 5x4, .* or 12x12$/);
  assert.throws(() => build({ compress: ['pvrtc'] as never }), /^GlbError: PackBuildOptions\.compress has "pvrtc"; it takes bc, astc and etc2$/);
});

test('several families in one pack: each image gets each family\'s variant, the reader picks the device\'s, the packer says what it costs', async () => {
  const r = build({ compress: ['bc', 'astc', 'etc2'], imageFallback: false });
  assert.deepEqual(formats(r.toc, 'leaf'), ['bc7-rgba-unorm-srgb', 'astc-4x4-unorm-srgb', 'etc2-rgb8unorm-srgb']);
  assert.deepEqual(formats(r.toc, 'normal'), ['bc5-rg-unorm', 'astc-4x4-unorm', 'eac-rg11unorm']);
  // Every use covered in every family: the image left out; 6 × 6 (no BC, no ETC2) keeps its image.
  assert.equal(byName(r.toc, 'leaf').section, -1);
  assert.ok(byName(r.toc, 'six').section >= 0);
  const leaf = byName(r.toc, 'leaf');
  assert.deepEqual([{ bc: true, astc: true, etc2: true }, { astc: true, etc2: true }, { etc2: true }].map((c) => chooseTextureVariant(leaf, 'srgb', c)?.format),
    ['bc7-rgba-unorm-srgb', 'astc-4x4-unorm-srgb', 'etc2-rgb8unorm-srgb']);
  assert.match(formatStats(r.stats), /variants in 3 families \(bc \d+, astc \d+, etc2 \d+\): every device downloads all of them/);
});

test('etc2: an image whose alpha a material draws gets RGBA8 unless every texel is opaque, where RGB8 loses nothing', () => {
  const g = new GltfBuilder();
  const tex = (name: string, rgba: Uint8Array) => ({ index: g.texture(g.image(rgbaPng(16, 16, rgba), 'image/png', name)) });
  // A single transparent texel at the far end of the image still needs an alpha channel.
  const last = pixels(16, 16, 12);
  last[last.length - 1] = 0;
  const materials = [
    g.material({ name: 'last', alphaMode: 'MASK', pbrMetallicRoughness: { baseColorTexture: tex('last', last) } }),
    g.material({ name: 'mask', alphaMode: 'MASK', pbrMetallicRoughness: { baseColorTexture: tex('mask', pixels(16, 16, 8, true)) } }),
    g.material({ name: 'blend', alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorTexture: tex('blend', pixels(16, 16, 9, true)) } }),
    g.material({ name: 'solid', alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorTexture: tex('solid', pixels(16, 16, 10)) } }),
    // A specular texture's weight is in its alpha.
    g.material({ name: 'spec', extensions: { KHR_materials_specular: { specularTexture: tex('spec', pixels(16, 16, 11, true)) } } }),
  ];
  const nodes = materials.map((material, i) => {
    const attributes = {
      POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
      TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
    };
    return g.node({ name: `q${i}`, mesh: g.mesh({ name: `q${i}`, primitives: [{ attributes, material }] }), translation: [i * 2, 0, 0] });
  });
  g.scene(nodes);
  const r = buildPack([{ file: 'a.glb', bytes: g.glb() }], { compress: ['etc2'], codecs: nodeCodecs });
  assert.deepEqual(['last', 'mask', 'blend', 'solid', 'spec'].map((n) => formats(r.toc, n)), [
    ['etc2-rgba8unorm-srgb'],
    ['etc2-rgba8unorm-srgb'], ['etc2-rgba8unorm-srgb'], ['etc2-rgb8unorm-srgb'], ['etc2-rgba8unorm-srgb'],
  ]);
});
