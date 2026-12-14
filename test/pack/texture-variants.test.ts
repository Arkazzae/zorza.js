// Block-compressed texture variants through the packer and the reader (BuildOptions.compress, TocTexture.variants):
// which formats each image gets for the ways its materials sample it, that its levels decode to the mip chain the
// engine would make from its pixels, a pack without the images they replace, the reader's choice of variant for a
// device, the images that keep only their image and say why, and a TOC whose variants do not add up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PackError, validatePackToc } from '../../src/asset/pack-format.ts';
import type { PackToc, TocTexture } from '../../src/asset/pack-format.ts';
import { chooseTextureVariant, openPack, packLevel } from '../../src/asset/pack-reader.ts';
import { checkCompressedLevels } from '../../src/gpu/block-formats.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import type { BuildOptions, PackInput, PackResult } from '../../src/pack/build.ts';
import { mipChain } from '../../src/pack/mips.ts';
import { formatStats, inspectPack } from '../../src/pack/report.ts';
import { neededFormats } from '../../src/pack/texture-variants.ts';
import { encodeBc5, encodeBc7 } from '../../src/pack/bc.ts';
import { decodeBc5, decodeBc7 } from '../../src/pack/bc-decode.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';
import { encodeTestPng, rgbaPng } from './png-encode.ts';

/** A masked leaf sheet: a colour ramp inside an ellipse, alpha 0 outside it. */
const LEAF = (() => {
  const out = new Uint8Array(32 * 32 * 4);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const inside = ((x - 15.5) / 14) ** 2 + ((y - 15.5) / 9) ** 2 <= 1;
      out.set([40 + x * 5, 120 + y * 3, 30 + ((x * y) & 31), inside ? 255 : 0], (y * 32 + x) * 4);
    }
  }
  return out;
})();

/** A normal map from a field of bumps, as RGBA with B the Z the shader would rebuild. */
const NORMAL = (() => {
  const h = (x: number, y: number): number => 3 * Math.sin((2 * Math.PI * x) / 32) * Math.cos((2 * Math.PI * y) / 16);
  const out = new Uint8Array(32 * 32 * 4);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const dx = (h(x + 1, y) - h(x - 1, y)) / 2, dy = (h(x, y + 1) - h(x, y - 1)) / 2, len = Math.hypot(dx, dy, 1);
      out.set([-dx / len, -dy / len, 1 / len].map((c) => Math.round((c * 0.5 + 0.5) * 255)).concat(255), (y * 32 + x) * 4);
    }
  }
  return out;
})();

/** Occlusion, roughness and metalness in R, G and B of a 16 × 8 image, which an RGB PNG stores. */
const ORM = (() => {
  const out = new Uint8Array(16 * 8 * 4);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 16; x++) out.set([255 - x * 8, 60 + y * 20, x > 8 ? 255 : 0, 255], (y * 16 + x) * 4);
  return out;
})();

/** The start of a baseline JPEG: what the packer reads of one (its size), never decoded. */
function fakeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
}

const POSITIONS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const UV0 = [0, 1, 1, 1, 1, 0, 0, 0];
const TANGENTS = [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1];

/**
 * Two quads. 'foliage' samples the leaf as base colour, the normal map, and one ORM image as occlusion and
 * metallic-roughness. 'decal' samples a 6 × 6 PNG as base colour, a JPEG as emissive, and a PNG it cannot read as
 * its normal map.
 */
function glb(salt = 0): Uint8Array {
  const g = new GltfBuilder();
  const tex = (bytes: Uint8Array, mime: string, name: string): { index: number } => ({ index: g.texture(g.image(bytes, mime, name)) });
  const leaf = tex(rgbaPng(32, 32, salt === 0 ? LEAF : LEAF.map((v, i) => (i % 4 === 0 ? v ^ salt : v))), 'image/png', 'leaf');
  const normal = tex(encodeTestPng({ width: 32, height: 32, type: 2, depth: 8, pixel: (x, y) => [...NORMAL.subarray((y * 32 + x) * 4, (y * 32 + x) * 4 + 3)] }), 'image/png', 'normal');
  const orm = tex(encodeTestPng({ width: 16, height: 8, type: 2, depth: 8, interlace: true, pixel: (x, y) => [...ORM.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 3)] }), 'image/png', 'orm');
  const odd = tex(rgbaPng(6, 6, new Uint8Array(6 * 6 * 4).fill(200)), 'image/png', 'odd');
  const photo = tex(fakeJpeg(8, 8), 'image/jpeg', 'photo');
  const broken = tex(fakePng(8, 8, 7), 'image/png', 'broken');
  const materials = [
    g.material({
      name: 'foliage', alphaMode: 'MASK',
      pbrMetallicRoughness: { baseColorTexture: leaf, metallicRoughnessTexture: orm }, normalTexture: normal, occlusionTexture: orm,
    }),
    g.material({ name: 'decal', pbrMetallicRoughness: { baseColorTexture: odd }, emissiveTexture: photo, emissiveFactor: [1, 1, 1], normalTexture: broken }),
  ];
  const nodes = materials.map((material, i) => {
    const attributes = {
      POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }), NORMAL: g.accessor(NORMALS, 'VEC3'),
      TANGENT: g.accessor(TANGENTS, 'VEC4'), TEXCOORD_0: g.accessor(UV0, 'VEC2'),
    };
    const mesh = g.mesh({ name: `quad${i}`, primitives: [{ attributes, indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }), material }] });
    return g.node({ name: `quad${i}`, mesh, translation: [i * 2, 0, 0] });
  });
  g.scene(nodes);
  return g.glb();
}

const INPUTS: PackInput[] = [{ file: 'variants.glb', bytes: glb() }];
const build = (options: BuildOptions = {}): PackResult => buildPack(INPUTS, { ...options, codecs: nodeCodecs });
const WITH = build({ compress: ['bc'] });
const WITHOUT_IMAGES = build({ compress: ['bc'], imageFallback: false });

const texture = (toc: PackToc, name: string): TocTexture => {
  const t = toc.textures.find((x) => x.name === name);
  assert.ok(t, `texture '${name}'`);
  return t;
};

/** PSNR in dB of `got` against `want`, over every `stride`-th value from `first`. */
function psnr(got: ArrayLike<number>, want: ArrayLike<number>, stride: number, first: number, count: number): number {
  let se = 0;
  for (let i = 0; i < count; i++) se += (got[i * stride + first] - want[i * stride + first]) ** 2;
  return se === 0 ? Infinity : 10 * Math.log10((255 * 255 * count) / se);
}

test('each image gets the formats its uses need: BC7 sRGB for colour, BC7 for data, BC5 for a normal map', () => {
  assert.deepEqual(neededFormats(['baseColor'], ['bc']), ['bc7-rgba-unorm-srgb']);
  assert.deepEqual(neededFormats(['occlusion', 'metallicRoughness'], ['bc']), ['bc7-rgba-unorm']);
  assert.deepEqual(neededFormats(['normal'], ['bc']), ['bc5-rg-unorm']);
  // One image sampled both as colour and as data gets both; asked for no family, nothing.
  assert.deepEqual(neededFormats(['emissive', 'thickness', 'normal'], ['bc']), ['bc7-rgba-unorm-srgb', 'bc7-rgba-unorm', 'bc5-rg-unorm']);
  assert.deepEqual(neededFormats(['baseColor', 'normal'], []), []);

  const sizes = (name: string): unknown => texture(WITH.toc, name).variants?.map((v) => [v.format, v.width, v.height, v.levels.map((l) => l.length)]);
  // Every level down to 1 × 1, each a whole number of 16-byte blocks; the 16 × 8 image has 5 levels.
  assert.deepEqual(sizes('leaf'), [['bc7-rgba-unorm-srgb', 32, 32, [1024, 256, 64, 16, 16, 16]]]);
  assert.deepEqual(sizes('normal'), [['bc5-rg-unorm', 32, 32, [1024, 256, 64, 16, 16, 16]]]);
  assert.deepEqual(sizes('orm'), [['bc7-rgba-unorm', 16, 8, [128, 32, 16, 16, 16]]]);
  for (const name of ['odd', 'broken', 'photo']) assert.equal(texture(WITH.toc, name).variants, undefined, name);
  // Each variant is a section of its own, named for the image and the format, and every image is still stored.
  const names = WITH.stats.sections.map((s) => s.name);
  for (const s of ['image/variants/leaf/bc7-rgba-unorm-srgb', 'image/variants/normal/bc5-rg-unorm', 'image/variants/orm/bc7-rgba-unorm', 'image/variants/leaf']) {
    assert.ok(names.includes(s), `${s} in ${names.join(', ')}`);
  }
  for (const t of WITH.toc.textures) assert.ok(t.section >= 0, t.name);
  // The encoders are deterministic: the same input packs to the same bytes.
  assert.equal(Buffer.compare(Buffer.from(build({ compress: ['bc'] }).bytes), Buffer.from(WITH.bytes)), 0);
});

test('the levels the reader returns are the image\'s mip chain, colour filtered in linear light, encoded as its format', async () => {
  const pack = await openPack(WITH.bytes);
  const levelsOf = async (name: string): Promise<Uint8Array[]> => pack.textureLevels(texture(pack.toc, name).variants![0]);
  // Byte for byte what the encoders make of the chain the engine would filter from the pixels the PNG holds.
  const expect = (source: Uint8Array, w: number, h: number, srgb: boolean, encode: typeof encodeBc7): Uint8Array[] =>
    mipChain(source, w, h, srgb).map((l) => encode(l.rgba, l.width, l.height));
  const leaf = await levelsOf('leaf'), normal = await levelsOf('normal'), orm = await levelsOf('orm');
  assert.deepEqual(leaf, expect(LEAF, 32, 32, true, encodeBc7));
  assert.deepEqual(normal, expect(NORMAL, 32, 32, false, encodeBc5));
  assert.deepEqual(orm, expect(ORM, 16, 8, false, encodeBc7));
  // The sRGB colour is filtered in linear light: its chain is not the linear one.
  assert.notDeepEqual(leaf.slice(1), expect(LEAF, 32, 32, false, encodeBc7).slice(1));

  // Decoded: the normal map's X and Y at every level, and the leaf's mask exactly where a block holds one alpha. The
  // bumps span up to 116 of 255 inside one block of level 1, where BC5's eight values stand 17 apart (about 35 dB);
  // X read as Y, or a level read for another, scores 12 to 15 dB.
  mipChain(NORMAL, 32, 32, false).forEach(({ width, height, rgba }, k) => {
    const rg = decodeBc5(normal[k], width, height), n = width * height;
    for (const c of [0, 1]) {
      const db = psnr(rg.filter((_, i) => i % 2 === c), Float64Array.from({ length: n }, (_, i) => rgba[i * 4 + c]), 1, 0, n);
      assert.ok(db >= 30, `normal level ${k} channel ${c}: ${db.toFixed(1)} dB`);
    }
  });
  const texels = decodeBc7(leaf[0], 32, 32);
  for (let by = 0; by < 8; by++) {
    for (let bx = 0; bx < 8; bx++) {
      const at = (i: number): number => ((by * 4 + (i >> 2)) * 32 + bx * 4 + (i & 3)) * 4 + 3;
      const alphas = new Set(Array.from({ length: 16 }, (_, i) => LEAF[at(i)]));
      if (alphas.size === 1) for (let i = 0; i < 16; i++) assert.equal(texels[at(i)], LEAF[at(i)], `block ${bx}, ${by}`);
    }
  }
});

test('without the image fallback a texture with every variant it needs keeps none, and the reader says why it cannot load it', async () => {
  const r = WITHOUT_IMAGES;
  for (const name of ['leaf', 'normal', 'orm']) assert.equal(texture(r.toc, name).section, -1, name);
  for (const name of ['odd', 'photo', 'broken']) assert.ok(texture(r.toc, name).section >= 0, name);
  const names = r.stats.sections.map((s) => s.name);
  assert.ok(!names.includes('image/variants/leaf') && names.includes('image/variants/leaf/bc7-rgba-unorm-srgb'), names.join(', '));
  assert.ok(r.bytes.length < WITH.bytes.length);
  assert.deepEqual(r.stats.textureVariants.map((t) => [t.name, t.image]), [
    ['variants/leaf', false], ['variants/normal', false], ['variants/orm', false],
    ['variants/odd', true], ['variants/broken', true], ['variants/photo', true],
  ]);

  const pack = await openPack(r.bytes);
  const leaf = texture(pack.toc, 'leaf');
  assert.deepEqual((await pack.textureLevels(leaf.variants![0])).map((l) => l.length), [1024, 256, 64, 16, 16, 16]);
  // On a device that samples BC the content loads from the variants; on one that does not, it cannot.
  const content = await pack.content(undefined, { compression: { bc: true } });
  assert.deepEqual(content.textures.map((d) => [d.name, d.compressed?.format ?? d.mime]), [
    ['leaf', 'bc7-rgba-unorm-srgb'], ['normal', 'bc5-rg-unorm'], ['orm', 'bc7-rgba-unorm'], ['odd', 'image/png'], ['broken', 'image/png'], ['photo', 'image/jpeg'],
  ]);
  const message = /^pack: texture 'leaf' was packed without its image, only as bc7-rgba-unorm-srgb, which a device samples with texture compression 'bc'; this one does not \(load it where engine\.caps offers it, or repack it without --no-image-fallback\)$/;
  for (const compression of [undefined, {}, { bc: false, astc: true, etc2: true }]) {
    await assert.rejects(pack.content(undefined, compression && { compression }), (e: Error) => e instanceof PackError && message.test(e.message), JSON.stringify(compression));
  }

  const report = await inspectPack(r.bytes, 'variants.bin');
  assert.match(report, /texture \d+ 'leaf': image\/png 32×32, srgb, used as baseColor, no image\n  variant bc7-rgba-unorm-srgb 32×32, 6 levels, 1\.4 KiB \(section \d+\)/);
  assert.match(report, /variant bc7-rgba-unorm 16×8, 5 levels, 208 B/);
  assert.match(report, /renderer content: 1 meshes, 2 materials, 6 textures, 4 triangles \(as a device with block compression loads it: 3 textures from their variants\)\n/);
  assert.match(await inspectPack(WITH.bytes, 'variants.bin'), /renderer content: 1 meshes, 2 materials, 6 textures, 4 triangles\n/);
  assert.match(formatStats(r.stats), /texture variants \(block-compressed, with their mip levels\):\n  'variants\/leaf'  bc7-rgba-unorm-srgb 1\.4 KiB  \(image left out\)\n/);
});

test('content loads the variant a device samples for each texture, its levels as packed, and the image elsewhere', async () => {
  const pack = await openPack(WITH.bytes);
  const plain = await pack.content();
  assert.ok(plain.textures.every((d) => d.compressed === undefined && d.bytes !== undefined && d.bytes.length > 0));
  const content = await pack.content(undefined, { compression: { bc: true } });
  // The same textures in the same places, with the same usage, colour space and mipmapping; only the source differs.
  assert.deepEqual(content.textures.map(({ name, usage, colorSpace, mipmaps }) => ({ name, usage, colorSpace, mipmaps })),
    plain.textures.map(({ name, usage, colorSpace, mipmaps }) => ({ name, usage, colorSpace, mipmaps })));
  assert.deepEqual(content.materials, plain.materials);
  for (const d of content.textures) {
    const variants = texture(pack.toc, d.name!).variants;
    if (variants === undefined) { assert.equal(d.compressed, undefined, d.name); continue; }
    const v = chooseTextureVariant(texture(pack.toc, d.name!), d.usage === 'normal' ? 'normal' : d.colorSpace!, { bc: true })!;
    assert.deepEqual(d.compressed, { format: v.format, width: v.width, height: v.height, levels: await pack.textureLevels(v) }, d.name);
    // What the engine requires of compressed levels.
    assert.doesNotThrow(() => checkCompressedLevels(d.name!, d.compressed!));
  }
  // The ORM image loads as linear BC7 for its one slot.
  assert.deepEqual(content.textures.filter((d) => d.name === 'orm').map((d) => [d.usage, d.colorSpace, d.compressed?.format]), [['orm', 'linear', 'bc7-rgba-unorm']]);
});

test('a streamed level loads variants as content does, and keys a variant apart from the image it was made from', async () => {
  const pack = await openPack(WITH.bytes);
  const placements = [{ model: 'variants', position: [0, 0, 0] }];
  const plain = await packLevel(pack, placements), compressed = await packLevel(pack, placements, { compression: { bc: true } });
  const leaf = (l: typeof plain): number => l.textures.findIndex((d) => d.name === 'leaf');
  assert.equal(compressed.textures[leaf(compressed)].compressed?.format, 'bc7-rgba-unorm-srgb');
  assert.notEqual(compressed.textureKeys[leaf(compressed)], plain.textureKeys[leaf(plain)]);
  // Marked editable, the leaf loads its image again: the same texture as without compression, the same key.
  const editable = await packLevel(pack, placements, { compression: { bc: true }, editable: ['leaf'] });
  assert.equal(editable.textureKeys[leaf(editable)], plain.textureKeys[leaf(plain)]);
});

test('streamed variants key each format separately and account only for the levels the sampler uploads', async () => {
  const pack = await openPack(build({ compress: ['bc', 'astc'] }).bytes);
  const placements = [{ model: 'variants', position: [0, 0, 0] }];
  const full = await packLevel(pack, placements, { compression: { bc: true } });
  const i = full.textures.findIndex((t) => t.name === 'leaf');
  assert.equal(full.textureBytes[i], 1392);
  for (const m of pack.toc.materials) if (m.baseColorTexture) m.baseColorTexture.sampler.mipmaps = false;
  const bc = await packLevel(pack, placements, { compression: { bc: true } });
  const astc = await packLevel(pack, placements, { compression: { astc: true } });
  assert.equal(bc.textureBytes[i], 1024);
  assert.notEqual(bc.textureKeys[i], astc.textureKeys[i]);
  assert.match(bc.textureKeys[i], /\/base\/bc7-rgba-unorm-srgb$/);
  assert.match(astc.textureKeys[i], /\/base\/astc-4x4-unorm-srgb$/);
});

test('a texture marked editable loads its image whatever the device samples; one that cannot is refused at load', async () => {
  const pack = await openPack(WITH.bytes);
  const plainLeaf = (await pack.content()).textures.find((d) => d.name === 'leaf')!;
  for (const editable of [['leaf'], [pack.toc.textures.findIndex((t) => t.name === 'leaf')]]) {
    const content = await pack.content(undefined, { compression: { bc: true }, editable });
    const leaf = content.textures.find((d) => d.name === 'leaf')!;
    // As without compression: the image's bytes, mipmapped as its material asks, so the engine makes the chain.
    assert.deepEqual(leaf, plainLeaf);
    // The others still load their variants.
    assert.equal(content.textures.find((d) => d.name === 'normal')!.compressed?.format, 'bc5-rg-unorm');
  }
  const refused = async (p: Awaited<ReturnType<typeof openPack>>, editable: (string | number)[], message: RegExp): Promise<void> =>
    assert.rejects(p.content(undefined, { compression: { bc: true }, editable }), (e: Error) => e instanceof PackError && message.test(e.message), message.source);
  await refused(pack, ['bark'], /^pack: no texture 'bark' to load editable \(have leaf, normal, orm, odd, broken, photo\)$/);
  await refused(pack, [6], /^pack: no texture #6 to load editable \(the pack has 6\)$/);
  await refused(pack, ['normal'], /^pack: texture 'normal' is marked editable but is used only as a normal map$/);
  await refused(await openPack(WITHOUT_IMAGES.bytes), ['leaf'],
    /^pack: texture 'leaf' is marked editable but was packed without its image \(only as bc7-rgba-unorm-srgb\); repack it without --no-image-fallback$/);
  // Two models whose images share a name: the name is refused, an index is taken.
  const twins = buildPack([{ file: 'a.glb', bytes: INPUTS[0].bytes }, { file: 'b.glb', bytes: glb(1) }], { codecs: nodeCodecs });
  const twinPack = await openPack(twins.bytes);
  const leaves = twinPack.toc.textures.flatMap((t, i) => (t.name === 'leaf' ? [i] : []));
  assert.equal(leaves.length, 2);
  await refused(twinPack, ['leaf'], new RegExp(`^pack: texture name 'leaf' is shared by textures ${leaves[0]} and ${leaves[1]}; mark one editable by its index$`));
  assert.ok((await twinPack.content(undefined, { editable: [leaves[1]] })).textures.some((d) => d.name === 'leaf'));
});

test('an image the packer cannot make a variant of keeps its image, and the packer says which and why', () => {
  const imageWarnings = WITH.warnings.filter((w) => w.startsWith("image '"));
  // In the order the materials first use the images: decal's normal map before its emissive.
  assert.deepEqual(imageWarnings, [
    "image 'odd': no bc7-rgba-unorm-srgb variant (6 × 6 is not a whole number of 4 × 4 blocks); its image is stored and loads in its place",
    "image 'broken': no bc5-rg-unorm variant (png: the file ends before its IEND chunk); its image is stored and loads in its place",
    "image 'photo': no bc7-rgba-unorm-srgb variant (a JPEG image; variants are made from PNG images); its image is stored and loads in its place",
  ]);
  const stats = Object.fromEntries(WITH.stats.textureVariants.map((t) => [t.name, t]));
  assert.deepEqual(stats['variants/odd'], { name: 'variants/odd', variants: [], missing: ['bc7-rgba-unorm-srgb'], reason: '6 × 6 is not a whole number of 4 × 4 blocks', image: true });
  assert.deepEqual(stats['variants/leaf'].missing, []);
  assert.match(formatStats(WITH.stats), /'variants\/photo'  no bc7-rgba-unorm-srgb: a JPEG image; variants are made from PNG images\n/);
});

test('a pack without compression is packed as before: no variants, the same bytes whatever the image fallback says', () => {
  const plain = build();
  for (const options of [{ compress: [] }, { imageFallback: false }, { compress: [], imageFallback: false }] as BuildOptions[]) {
    assert.equal(Buffer.compare(Buffer.from(build(options).bytes), Buffer.from(plain.bytes)), 0, JSON.stringify(options));
  }
  for (const t of plain.toc.textures) assert.ok(!('variants' in t), t.name);
  assert.deepEqual(plain.stats.textureVariants, []);
  assert.ok(!plain.warnings.some((w) => w.startsWith("image '")), plain.warnings.join('\n'));
});

test('the reader picks the variant a device samples for each use, and the image when there is none', () => {
  const leaf = texture(WITH.toc, 'leaf'), normal = texture(WITH.toc, 'normal'), orm = texture(WITH.toc, 'orm'), odd = texture(WITH.toc, 'odd');
  assert.equal(chooseTextureVariant(leaf, 'srgb', { bc: true })?.format, 'bc7-rgba-unorm-srgb');
  assert.equal(chooseTextureVariant(normal, 'normal', { bc: true })?.format, 'bc5-rg-unorm');
  assert.equal(chooseTextureVariant(orm, 'linear', { bc: true, astc: true })?.format, 'bc7-rgba-unorm');
  // A use the texture has no variant for, a device without BC, a family left out, a texture without variants.
  assert.equal(chooseTextureVariant(leaf, 'linear', { bc: true }), null);
  assert.equal(chooseTextureVariant(leaf, 'srgb', { bc: false, astc: true, etc2: true }), null);
  assert.equal(chooseTextureVariant(leaf, 'srgb', {}), null);
  assert.equal(chooseTextureVariant(odd, 'srgb', { bc: true }), null);
});

test('the TOC is refused when a variant does not add up: its levels, its size, its format or its section', () => {
  const tocEnd = WITH.toc.sections[0].offset;
  const leafIndex = WITH.toc.textures.findIndex((t) => t.name === 'leaf');
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(WITH.toc)), tocEnd));
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(WITHOUT_IMAGES.toc)), WITHOUT_IMAGES.toc.sections[0].offset));
  const refused = (change: (t: any, toc: any) => void, message: RegExp): void => {
    const toc = JSON.parse(JSON.stringify(WITH.toc));
    change(toc.textures[leafIndex], toc);
    assert.throws(() => validatePackToc(toc, tocEnd), (e: Error) => e instanceof PackError && message.test(e.message), message.source);
  };
  const p = `pack: TOC textures\\[${leafIndex}\\]`;
  refused((t) => (t.variants[0].levels = []), /has 0 levels; a 32 × 32 texture has 1 to 6$/);
  refused((t) => (t.variants[0].levels = [{ offset: 0, length: 1040 }]), /holds 1040 bytes; a 32 × 32 level of bc7-rgba-unorm-srgb takes 1024$/);
  refused((t) => (t.variants[0].levels[0].length = '1024'), /levels\[0\]\.length: expected an integer/);
  refused((t) => (t.variants[0].levels[1].offset = 0), /levels\[1\]\.offset: expected an integer/);
  refused((t) => (t.variants[0].levels[1].length -= 16), new RegExp(`${p}\\.variants\\[0\\]\\.levels\\[1\\]: holds 240 bytes; a 16 × 16 level of bc7-rgba-unorm-srgb takes 256$`));
  refused((t, toc) => (t.variants[0].levels[5].offset = toc.sections[t.variants[0].section].rawLength - 8), /levels\[5\]: runs to byte 1400 of a section of 1392$/);
  refused((t) => (t.variants[0].levels[2].offset = 0), new RegExp(`${p}\\.variants\\[0\\]\\.levels\\[2\\]\\.offset`));
  refused((t) => t.variants[0].levels.push({ offset: 1392, length: 16 }), /variants\[0\]\.levels: has 7 levels; a 32 × 32 texture has 1 to 6$/);
  refused((t) => (t.variants[0].width = 30), /variants\[0\]: level 0 is 30 × 32, not a whole number of 4 × 4 blocks$/);
  refused((t) => (t.variants[0].height = 2), /variants\[0\]\.height/);
  refused((t) => (t.variants[0].format = 'bc7-rgba-unorm'), /variants\[0\]\.format: bc7-rgba-unorm does not serve a texture used as baseColor$/);
  refused((t) => (t.variants[0].format = 'bc5-rg-unorm'), /variants\[0\]\.format: bc5-rg-unorm does not serve a texture used as baseColor$/);
  refused((t) => (t.variants[0].format = 'astc-4x4-unorm'), /variants\[0\]\.format/);
  refused((t) => t.variants.push({ ...t.variants[0] }), /variants\[1\]\.format: bc7-rgba-unorm-srgb is given twice$/);
  refused((t, toc) => (t.variants[0].section = toc.meshes[0].vertices), /variants\[0\]\.section: section \d+ is 'vertices', expected 'image'$/);
  refused((t) => { t.section = -1; delete t.variants; }, new RegExp(`${p}\\.section: is −1 \\(no image\\) but the texture has no variants$`));
  // A clear coat can use its own normal map even when the base has none.
  const coat = structuredClone(WITH.toc);
  texture(coat, 'normal').usages = ['clearcoatNormal'];
  assert.doesNotThrow(() => validatePackToc(coat, tocEnd));
  // A chain that stops before 1 × 1 is allowed, and so is a texture without variants.
  for (const change of [(t: any) => t.variants[0].levels.splice(2), (t: any) => delete t.variants]) {
    const toc = JSON.parse(JSON.stringify(WITH.toc));
    change(toc.textures[leafIndex]);
    assert.doesNotThrow(() => validatePackToc(toc, tocEnd));
  }
});
