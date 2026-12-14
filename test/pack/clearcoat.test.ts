// KHR_materials_clearcoat through the packer and the reader: the TOC keeps the coat as the file gives it (factors, its
// three linear textures with their samplers, UV sets and transforms, the coat normal's scale), only on materials with a
// coat; a coat normal map gives its parts tangents split at mirrored seams like the base normal map does; the coat's
// textures get the block formats their uses need; its slots come after every other, so a material places its other
// textures as before; and the reader, whose renderer draws no coat yet, says so, loads none of its textures and hands
// the renderer the material it would without the coat.
import * as variantFormats from '../../src/asset/texture-variant-formats.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import type { BuildOptions, PackResult } from '../../src/pack/build.ts';
import { neededFormats } from '../../src/pack/texture-variants.ts';
import { parseTexturePointer } from '../../src/pack/pointer.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

const POSITIONS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const UV0 = [0, 1, 1, 1, 1, 0, 0, 0];
/** The second triangle (0, 2, 3) mirrored in UV against the first (0, 1, 2): vertices 0 and 2 sit on a mirrored seam. */
const UV_MIRRORED = [0, 0, 1, 0, 1, 1, 2, 1];
const INDICES = [0, 1, 2, 0, 2, 3];
const CLAMP = 33071;

/** A 16 × 16 RGBA image filled by `texel`, which a PNG the block encoders can read stores. */
const png = (texel: (x: number, y: number) => number[]): Uint8Array => {
  const rgba = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) rgba.set(texel(x, y), (y * 16 + x) * 4);
  return rgbaPng(16, 16, rgba);
};

interface Quad {
  material: Record<string, unknown>;
  uv0?: number[];
  uv1?: boolean;
}

/** One quad per entry. Images: 0 base colour, 1 coat strength (R), 2 coat roughness (G), 3 coat normal, 4 base normal. */
function glb(quads: (images: number[], g: GltfBuilder) => Quad[], used = ['KHR_materials_clearcoat'], required: string[] = [], extra?: (g: GltfBuilder) => void): Uint8Array {
  const g = new GltfBuilder();
  const images = [
    g.image(png((x, y) => [200, 120 + x, 40 + y, 255]), 'image/png', 'base'),
    g.image(png((x) => [x * 16, 0, 0, 255]), 'image/png', 'coat'),
    g.image(png((_, y) => [0, y * 16, 0, 255]), 'image/png', 'coatRoughness'),
    g.image(png((x, y) => [128 + x, 128 - y, 250, 255]), 'image/png', 'coatNormal'),
    g.image(fakePng(8, 8, 5), 'image/png', 'baseNormal'),
  ];
  const nodes: number[] = [];
  quads(images, g).forEach((q, i) => {
    const material = g.material({ name: `m${i}`, ...q.material });
    const attributes: Record<string, number> = {
      POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }), NORMAL: g.accessor(NORMALS, 'VEC3'), TEXCOORD_0: g.accessor(q.uv0 ?? UV0, 'VEC2'),
    };
    if (q.uv1) attributes.TEXCOORD_1 = g.accessor([0, 0, 0.5, 0, 0.5, 0.5, 0, 0.5], 'VEC2');
    const mesh = g.mesh({ name: `quad${i}`, primitives: [{ attributes, indices: g.accessor(INDICES, 'SCALAR', { componentType: 5123 }), material }] });
    nodes.push(g.node({ name: `quad${i}`, mesh, translation: [i * 2, 0, 0] }));
  });
  extra?.(g);
  g.json.extensionsUsed = used;
  if (required.length > 0) g.json.extensionsRequired = required;
  g.scene(nodes);
  return g.glb();
}

const pack = (bytes: Uint8Array, options: BuildOptions = {}): PackResult => buildPack([{ file: 'coat.glb', bytes }], { ...options, codecs: nodeCodecs });
const SCALE2 = { KHR_texture_transform: { scale: [2, 2] } };
const BASE = (base: number, g: GltfBuilder): Record<string, unknown> => ({ baseColorTexture: { index: g.texture(base) }, metallicFactor: 0 });

test('the TOC keeps KHR_materials_clearcoat as the file gives it, its textures with their samplers and transforms, only on a coat', () => {
  const r = pack(glb(([base, coat, rough, normal], g) => {
    const tCoat = g.texture(coat, g.sampler({ wrapS: CLAMP, wrapT: CLAMP })), tRough = g.texture(rough), tNormal = g.texture(normal);
    return [
      { material: { pbrMetallicRoughness: BASE(base, g) } },
      {
        material: {
          pbrMetallicRoughness: BASE(base, g),
          extensions: {
            KHR_materials_clearcoat: {
              clearcoatFactor: 0.75, clearcoatRoughnessFactor: 0.25,
              clearcoatTexture: { index: tCoat }, clearcoatRoughnessTexture: { index: tRough, extensions: SCALE2 },
              clearcoatNormalTexture: { index: tNormal, scale: 0.5 },
            },
          },
        },
      },
      { material: { extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1 } } } },
      // A factor of zero turns the layer off: no coat, and its texture is not stored for it.
      { material: { extensions: { KHR_materials_clearcoat: { clearcoatFactor: 0, clearcoatNormalTexture: { index: g.texture(4) } } } } },
    ];
  }, ['KHR_materials_clearcoat', 'KHR_texture_transform'], ['KHR_materials_clearcoat']));
  const [plain, coated, factors, off] = r.toc.materials;
  assert.ok(!('clearcoat' in plain), 'written only where the file has a coat');
  assert.ok(!('clearcoat' in off), 'a factor of zero is no coat');
  const c = coated.clearcoat!;
  assert.equal(c.factor, 0.75);
  assert.equal(c.roughnessFactor, 0.25);
  assert.equal(c.normalScale, 0.5);
  assert.deepEqual([c.texture!.texture, c.roughnessTexture!.texture, c.normalTexture!.texture], [1, 2, 3]);
  assert.deepEqual(c.texture!.sampler, { addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', mipmaps: true });
  assert.equal(c.texture!.transform, null);
  assert.deepEqual(c.roughnessTexture!.transform, { offset: [0, 0], rotation: 0, scale: [2, 2] });
  // The extension's defaults filled in.
  assert.deepEqual(factors.clearcoat, { factor: 1, roughnessFactor: 0, texture: null, roughnessTexture: null, normalTexture: null, normalScale: 1 });
  // Each coat image is tagged with its use and is linear; the switched-off coat's image is not stored.
  assert.deepEqual(r.toc.textures.map((t) => [t.name, t.usages, t.colorSpace]), [
    ['base', ['baseColor'], 'srgb'], ['coat', ['clearcoat'], 'linear'], ['coatRoughness', ['clearcoatRoughness'], 'linear'],
    ['coatNormal', ['clearcoatNormal'], 'linear'],
  ]);
  // Supported: neither the required extension nor its use is refused or ignored.
  assert.ok(!r.warnings.some((w) => /KHR_materials_clearcoat/.test(w)), r.warnings.join('\n'));
  // The coat texture asks for a sampler of its own: sampled like the base colour, and said so, naming it.
  assert.ok(r.warnings.some((w) => /materials\[1\] \('m1'\): clearcoatTexture asks for a sampler of its own \(clamp-to-edge/.test(w)), r.warnings.join('\n'));
  // The coat comes after every other slot: the base colour still chooses what uv0 holds.
  assert.equal(coated.uvBake, undefined);

  const toc = JSON.parse(JSON.stringify(r.toc));
  const tocEnd = r.toc.sections[0].offset;
  assert.doesNotThrow(() => validatePackToc(toc, tocEnd, variantFormats));
  for (const [key, value, message] of [
    ['factor', 0, /materials\[1\]\.clearcoat\.factor: expected \(0, 1\]/], ['roughnessFactor', 1.5, /materials\[1\]\.clearcoat\.roughnessFactor: expected \[0, 1\]/],
    ['normalScale', 'x', /materials\[1\]\.clearcoat\.normalScale/], ['texture', { texture: 9 }, /materials\[1\]\.clearcoat\.texture/],
  ] as const) {
    const bad = JSON.parse(JSON.stringify(r.toc));
    bad.materials[1].clearcoat[key] = value;
    assert.throws(() => validatePackToc(bad, tocEnd, variantFormats), message);
  }
  const unknown = JSON.parse(JSON.stringify(r.toc));
  unknown.textures[1].usages = ['clearcoatTint'];
  assert.throws(() => validatePackToc(unknown, tocEnd, variantFormats), /textures\[1\]\.usages\[0\]/);
});

test('the coat is dropped on an unlit material, which it excludes; factors outside [0, 1] fail, naming the material', () => {
  const r = pack(glb(([base], g) => [
    { material: { pbrMetallicRoughness: BASE(base, g), extensions: { KHR_materials_unlit: {}, KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatTexture: { index: g.texture(1) } } } } },
  ], ['KHR_materials_clearcoat', 'KHR_materials_unlit']));
  assert.ok(!('clearcoat' in r.toc.materials[0]));
  assert.deepEqual(r.toc.textures.map((t) => t.name), ['base'], 'the dropped coat stores no texture');
  assert.ok(r.warnings.some((w) => /materials\[0\] \('m0'\) has KHR_materials_clearcoat and KHR_materials_unlit/.test(w)), r.warnings.join('\n'));
  const fails = (ext: unknown, message: RegExp): void => {
    assert.throws(() => pack(glb(() => [{ material: { extensions: { KHR_materials_clearcoat: ext } } }])), message);
  };
  fails({ clearcoatFactor: 1.5 }, /coat\.glb: materials\[0\] \('m0'\): KHR_materials_clearcoat clearcoatFactor is 1\.5, not in \[0, 1\]/);
  fails({ clearcoatFactor: 1, clearcoatRoughnessFactor: -0.1 }, /KHR_materials_clearcoat clearcoatRoughnessFactor is -0\.1, not in \[0, 1\]/);
  fails({ clearcoatFactor: 'shiny' }, /KHR_materials_clearcoat clearcoatFactor is not a finite number/);
  fails({ clearcoatFactor: 1, clearcoatNormalTexture: { index: 0, scale: 'deep' } }, /KHR_materials_clearcoat clearcoatNormalTexture\.scale is not a finite number/);
  fails([1], /KHR_materials_clearcoat is not an object/);
});

test('a coat normal map gives its parts tangents split at mirrored seams, and a mirroring transform is baked, as the base normal map does', () => {
  // One pack each: a model's static parts are merged into one mesh, whose tangent counts are the parts' together.
  const split = (material: (normal: number, g: GltfBuilder) => Record<string, unknown>): number => {
    const r = pack(glb(([base, , , normal], g) => [{ material: { pbrMetallicRoughness: BASE(base, g), ...material(normal, g) }, uv0: UV_MIRRORED }]));
    return r.stats.assets[0].meshes[0].tangents.split;
  };
  const plain = split(() => ({}));
  const based = split((normal, g) => ({ normalTexture: { index: g.texture(normal) } }));
  const coated = split((normal, g) => ({ extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatNormalTexture: { index: g.texture(normal) } } } }));
  assert.ok(based > 0, 'the base normal map splits the seam');
  assert.deepEqual([plain, coated], [0, based]);

  // The base colour mirrors in u: folded as a negative scale without a normal map, baked into uv0 with either one.
  const mirrored = pack(glb(([base, , , normal], g) => {
    const mirror = { index: g.texture(base), extensions: { KHR_texture_transform: { scale: [-1, 1] } } };
    return [
      { material: { pbrMetallicRoughness: { baseColorTexture: mirror } } },
      { material: { pbrMetallicRoughness: { baseColorTexture: mirror }, normalTexture: { index: g.texture(normal) } } },
      { material: { pbrMetallicRoughness: { baseColorTexture: mirror }, extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatNormalTexture: { index: g.texture(normal) } } } } },
    ];
  }, ['KHR_materials_clearcoat', 'KHR_texture_transform']));
  assert.deepEqual(mirrored.toc.materials.map((m) => m.uvBake?.matrix ?? null), [null, [-1, 0, 0, 1], [-1, 0, 0, 1]]);
});

test('a coat texture on TEXCOORD_1 keeps the second UV set; the reader gives the renderer none for a coat it does not draw', async () => {
  const r = pack(glb(([base, coat], g) => [
    { material: { pbrMetallicRoughness: BASE(base, g), extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatTexture: { index: g.texture(coat), texCoord: 1 } } } }, uv1: true },
  ]));
  assert.equal(r.toc.materials[0].secondaryUv, true);
  assert.equal(r.toc.materials[0].clearcoat!.texture!.texCoord, 1);
  assert.ok(r.toc.meshes[0].secondaryUv !== undefined, 'the mesh stores the second set');
  const content = await (await openPack(r.bytes)).content();
  assert.ok(!('secondaryUv' in content.materials[0]));
});

test('the reader gives the coat its factors and textures, linear data and a normal map, and says what one placement cannot follow', async () => {
  const coated = (images: number[], g: GltfBuilder): Quad[] => {
    const [base, coat, rough, normal] = images;
    const spec = { index: g.texture(base), extensions: SCALE2 };
    return [{
      material: {
        pbrMetallicRoughness: BASE(base, g), normalTexture: { index: g.texture(4) },
        extensions: {
          KHR_materials_specular: { specularTexture: spec, specularColorTexture: spec },
          KHR_materials_clearcoat: {
            clearcoatFactor: 1, clearcoatTexture: { index: g.texture(coat) }, clearcoatRoughnessTexture: { index: g.texture(rough) },
            clearcoatNormalTexture: { index: g.texture(normal), extensions: { KHR_texture_transform: { rotation: 0.5 } } },
          },
        },
      },
    }];
  };
  const r = pack(glb(coated, ['KHR_materials_clearcoat', 'KHR_materials_specular', 'KHR_texture_transform']));
  const plain = pack(glb((images, g) => coated(images, g).map((q) => {
    const { KHR_materials_clearcoat: _, ...extensions } = q.material.extensions as Record<string, unknown>;
    return { ...q, material: { ...q.material, extensions } };
  }), ['KHR_materials_specular', 'KHR_texture_transform']));
  const content = await (await openPack(r.bytes)).content();
  const without = await (await openPack(plain.bytes)).content();
  // Everything but the coat is the material without it.
  const { clearcoat, ...rest } = content.materials[0];
  assert.deepEqual(rest, without.materials[0]);
  const named = (name: string, usage: string): number => content.textures.findIndex((t) => t.name === name && t.usage === usage);
  assert.deepEqual(clearcoat, {
    factor: 1, roughnessFactor: 0, texture: named('coat', 'orm'), roughnessTexture: named('coatRoughness', 'orm'),
    normalTexture: named('coatNormal', 'normal'), normalScale: 1,
  });
  assert.ok([named('coat', 'orm'), named('coatRoughness', 'orm'), named('coatNormal', 'normal')].every((i) => i >= 0), content.textures.map((t) => `${t.name}:${t.usage}`).join());
  // The normal map's rotation is a placement of its own, and it turns the frame: one placement serves the three textures.
  assert.ok(content.warnings.some((w) => /clearcoatNormalTexture is placed differently from the coat's other textures/.test(w)), content.warnings.join('\n'));
  assert.ok(content.warnings.some((w) => /clearcoatNormalTexture is placed with a rotation or mirror/.test(w)), content.warnings.join('\n'));
  assert.ok(!without.warnings.some((w) => /coat/.test(w)));
});

test('a material textured only by its coat places uv0 by the coat, so the mesh and the material agree when the coat is drawn', async () => {
  const r = pack(glb(([, coat], g) => [
    { material: { extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatTexture: { index: g.texture(coat), extensions: { KHR_texture_transform: { scale: [3, 2], offset: [0.5, 0] } } } } } } },
  ], ['KHR_materials_clearcoat', 'KHR_texture_transform']));
  const content = await (await openPack(r.bytes)).content();
  assert.deepEqual(content.materials[0].uvScaleOffset, [3, 2, 0.5, 0], 'the coat is the first textured slot: its scale and offset are folded');
  // The coat samples the folded uv0 as it is: no placement of its own.
  assert.deepEqual(content.materials[0].clearcoat, { factor: 1, roughnessFactor: 0, texture: 0 });
  assert.deepEqual(content.textures.map((t) => t.usage), ['orm']);
  // A rotation is baked into uv0, as for any first textured slot.
  const rotated = pack(glb(([, coat], g) => [
    { material: { extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatTexture: { index: g.texture(coat), extensions: { KHR_texture_transform: { rotation: 0.5 } } } } } } },
  ], ['KHR_materials_clearcoat', 'KHR_texture_transform']));
  assert.equal(rotated.toc.materials[0].uvBake?.texCoord, 0);
});

test('coat textures get the block formats their uses need: BC7 for strength and roughness, BC5 for the coat normal', () => {
  assert.deepEqual(neededFormats(['clearcoat'], ['bc']), ['bc7-rgba-unorm']);
  assert.deepEqual(neededFormats(['clearcoatRoughness', 'occlusion'], ['bc']), ['bc7-rgba-unorm']);
  assert.deepEqual(neededFormats(['clearcoatNormal'], ['bc']), ['bc5-rg-unorm']);
  assert.deepEqual(neededFormats(['baseColor', 'clearcoat', 'clearcoatNormal'], ['bc']), ['bc7-rgba-unorm-srgb', 'bc7-rgba-unorm', 'bc5-rg-unorm']);
  const r = pack(glb(([base, coat, rough, normal], g) => [{
    material: {
      pbrMetallicRoughness: BASE(base, g),
      extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatTexture: { index: g.texture(coat) }, clearcoatRoughnessTexture: { index: g.texture(rough) }, clearcoatNormalTexture: { index: g.texture(normal) } } },
    },
  }]), { compress: ['bc'] });
  assert.deepEqual(r.toc.textures.map((t) => [t.name, t.variants?.map((v) => v.format)]), [
    ['base', ['bc7-rgba-unorm-srgb']], ['coat', ['bc7-rgba-unorm']], ['coatRoughness', ['bc7-rgba-unorm']], ['coatNormal', ['bc5-rg-unorm']],
  ]);
  const toc = JSON.parse(JSON.stringify(r.toc));
  assert.doesNotThrow(() => validatePackToc(toc, r.toc.sections[0].offset, variantFormats));
  // BC5 serves a normal map only: the coat strength image cannot carry it.
  toc.textures[1].variants[0].format = 'bc5-rg-unorm';
  assert.throws(() => validatePackToc(toc, r.toc.sections[0].offset, variantFormats), /textures\[1\]\.variants\[0\]\.format: bc5-rg-unorm does not serve a texture used as clearcoat/);
});

test('a clip moving a coat texture transform is left out, named, until the renderer has a coat to place', () => {
  assert.equal(parseTexturePointer('/materials/0/extensions/KHR_materials_clearcoat/clearcoatTexture/extensions/KHR_texture_transform/offset'), null);
  const r = pack(glb(([base, coat], g) => [
    { material: { pbrMetallicRoughness: BASE(base, g), extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatTexture: { index: g.texture(coat), extensions: SCALE2 } } } } },
  ], ['KHR_materials_clearcoat', 'KHR_texture_transform', 'KHR_animation_pointer'], [], (g) => {
    const input = g.accessor([0, 1], 'SCALAR', { minMax: true }), output = g.accessor([0, 0, 0.5, 0], 'VEC2');
    g.animation({
      name: 'slide',
      samplers: [{ input, output }],
      channels: [{ sampler: 0, target: { path: 'pointer', extensions: { KHR_animation_pointer: { pointer: '/materials/0/extensions/KHR_materials_clearcoat/clearcoatTexture/extensions/KHR_texture_transform/offset' } } } }],
    });
  }));
  assert.ok(r.warnings.some((w) => /animates \/materials\/0\/extensions\/KHR_materials_clearcoat\/clearcoatTexture\/extensions\/KHR_texture_transform\/offset, which the pack does not animate/.test(w)), r.warnings.join('\n'));
  assert.ok(!r.toc.clips.some((c) => c.targets !== undefined));
  assert.deepEqual(r.toc.materials[0].clearcoat!.texture!.transform, { offset: [0, 0], rotation: 0, scale: [2, 2] });
});

test('a file without the extension packs to a TOC without it', () => {
  const r = pack(glb(([base], g) => [{ material: { pbrMetallicRoughness: BASE(base, g) } }], []));
  assert.ok(!JSON.stringify([r.toc.materials, r.toc.textures]).includes('clearcoat'));
});
