// KHR_materials_specular through the packer and the reader: the TOC keeps the extension as the file gives it, its
// textures with their samplers and transforms, only on materials that have it; the reader hands the renderer the
// factors, both textures from the sRGB texture of their image (one texture when one image holds both) and the
// placement both share; a file that requires the extension packs, and files without it pack as before.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import type { PackResult } from '../../src/pack/build.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';

const POSITIONS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const UV0 = [0, 1, 1, 1, 1, 0, 0, 0];
const INDICES = [0, 1, 2, 0, 2, 3];
const CLAMP = 33071;

/** One quad per material. Images: 0 the base colour, 1 the specular image (colour in RGB, weight in A), 2 another. */
function glb(materials: (images: number[], g: GltfBuilder) => Record<string, unknown>[], used = ['KHR_materials_specular'], required: string[] = []): Uint8Array {
  const g = new GltfBuilder();
  const images = [g.image(fakePng(32, 32, 1), 'image/png', 'base'), g.image(fakePng(16, 16, 2), 'image/png', 'spec'), g.image(fakePng(8, 8, 3), 'image/png', 'other')];
  const nodes: number[] = [];
  materials(images, g).forEach((m, i) => {
    const material = g.material({ name: `m${i}`, ...m });
    const attributes = { POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }), NORMAL: g.accessor(NORMALS, 'VEC3'), TEXCOORD_0: g.accessor(UV0, 'VEC2') };
    const mesh = g.mesh({ name: `quad${i}`, primitives: [{ attributes, indices: g.accessor(INDICES, 'SCALAR', { componentType: 5123 }), material }] });
    nodes.push(g.node({ name: `quad${i}`, mesh, translation: [i * 2, 0, 0] }));
  });
  g.json.extensionsUsed = used;
  if (required.length > 0) g.json.extensionsRequired = required;
  g.scene(nodes);
  return g.glb();
}

const pack = (bytes: Uint8Array): PackResult => buildPack([{ file: 'specular.glb', bytes }], { codecs: nodeCodecs });
const SCALE2 = { KHR_texture_transform: { scale: [2, 2] } };

test('the TOC keeps KHR_materials_specular as the file gives it, its textures with their samplers and transforms', () => {
  const r = pack(glb(([base, spec], g) => {
    const tBase = g.texture(base), tSpec = g.texture(spec, g.sampler({ wrapS: CLAMP, wrapT: CLAMP }));
    return [
      { pbrMetallicRoughness: { baseColorTexture: { index: tBase }, metallicFactor: 0 } },
      {
        pbrMetallicRoughness: { baseColorTexture: { index: tBase }, metallicFactor: 0 },
        extensions: {
          KHR_materials_specular: {
            specularFactor: 0.5, specularColorFactor: [10, 2, 0.5],
            specularTexture: { index: tSpec, extensions: SCALE2 }, specularColorTexture: { index: tSpec, extensions: SCALE2 },
          },
        },
      },
      { extensions: { KHR_materials_specular: {} } },
    ];
  }, ['KHR_materials_specular', 'KHR_texture_transform'], ['KHR_materials_specular']));
  const [plain, textured, factors] = r.toc.materials;
  assert.ok(!('specular' in plain), 'written only where the file has it');
  const s = textured.specular!;
  assert.equal(s.factor, 0.5);
  assert.deepEqual(s.colorFactor, [10, 2, 0.5]);
  for (const ref of [s.texture!, s.colorTexture!]) {
    assert.equal(ref.texture, 1);
    assert.equal(ref.texCoord, 0);
    assert.deepEqual(ref.transform, { offset: [0, 0], rotation: 0, scale: [2, 2] });
    assert.deepEqual(ref.sampler, { addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', mipmaps: true });
  }
  // The extension's defaults filled in.
  assert.deepEqual(factors.specular, { factor: 1, colorFactor: [1, 1, 1], texture: null, colorTexture: null });
  // The image holds the colour (sRGB) and the weight (A): one sRGB texture.
  assert.deepEqual(r.toc.textures[1].usages, ['specular', 'specularColor']);
  assert.equal(r.toc.textures[1].colorSpace, 'srgb');
  // Supported: neither the required extension nor its use is refused or ignored.
  assert.ok(!r.warnings.some((w) => /KHR_materials_specular/.test(w)), r.warnings.join('\n'));
  // The specular texture asks for its own sampler: sampled like the base colour, and said so, naming it.
  assert.ok(r.warnings.some((w) => /materials\[1\] \('m1'\): specularTexture asks for a sampler of its own \(clamp-to-edge/.test(w)), r.warnings.join('\n'));
  // The TOC validates, and a malformed specular entry does not.
  const toc = JSON.parse(JSON.stringify(r.toc));
  const tocEnd = r.toc.sections[0].offset;
  assert.doesNotThrow(() => validatePackToc(toc, tocEnd));
  toc.materials[1].specular.colorFactor = [1, 1];
  assert.throws(() => validatePackToc(toc, tocEnd), /materials\[1\]\.specular\.colorFactor/);
});

test('the reader gives the renderer the factors, one sRGB texture for an image that holds both, and their placement', async () => {
  const r = pack(glb(([base, spec, other], g) => {
    const tBase = g.texture(base), tSpec = g.texture(spec), tOther = g.texture(other);
    return [
      { pbrMetallicRoughness: { baseColorTexture: { index: tBase } } },
      {
        pbrMetallicRoughness: { baseColorTexture: { index: tBase } },
        extensions: { KHR_materials_specular: { specularFactor: 0.25, specularColorFactor: [10, 10, 10], specularTexture: { index: tSpec }, specularColorTexture: { index: tSpec } } },
      },
      // The colour texture is the base colour's image: the same sRGB texture serves both slots.
      { pbrMetallicRoughness: { baseColorTexture: { index: tBase } }, extensions: { KHR_materials_specular: { specularColorTexture: { index: tBase, extensions: SCALE2 } } } },
      // Two images, placed differently: one placement serves both, the colour texture's, and the reader says so.
      {
        pbrMetallicRoughness: { baseColorTexture: { index: tBase } },
        extensions: { KHR_materials_specular: { specularTexture: { index: tOther }, specularColorTexture: { index: tSpec, extensions: SCALE2 } } },
      },
      { extensions: { KHR_materials_specular: { specularFactor: 0 } } },
    ];
  }, ['KHR_materials_specular', 'KHR_texture_transform']));
  const content = await (await openPack(r.bytes)).content();
  const [plain, shared, onBase, apart, factors] = content.materials;
  assert.ok(!('specular' in plain));
  const tex = (i: number | undefined) => content.textures[i as number];
  assert.equal(shared.specular!.strength, 0.25);
  assert.deepEqual(shared.specular!.color, [10, 10, 10]);
  assert.equal(shared.specular!.strengthTexture, shared.specular!.colorTexture);
  assert.equal(tex(shared.specular!.strengthTexture).name, 'spec');
  assert.equal(tex(shared.specular!.strengthTexture).usage, 'specular');
  assert.equal(tex(shared.specular!.strengthTexture).colorSpace, 'srgb');
  assert.ok(!('uv' in shared.specular!));
  assert.equal(onBase.specular!.colorTexture, onBase.colorTexture);
  assert.deepEqual(onBase.specular!.uv, [2, 0, 0, 2, 0, 0]);
  assert.notEqual(apart.specular!.strengthTexture, apart.specular!.colorTexture);
  assert.equal(tex(apart.specular!.strengthTexture).name, 'other');
  assert.deepEqual(apart.specular!.uv, [2, 0, 0, 2, 0, 0]);
  assert.ok(content.warnings.some((w) => /material 'm3': specularTexture is placed differently from specularColorTexture/.test(w)), content.warnings.join('\n'));
  assert.deepEqual(factors.specular, { strength: 0, color: [1, 1, 1] });
  // Images: the base colour, the specular image and the other one, each once, all sRGB.
  assert.deepEqual(content.textures.map((t) => [t.name, t.colorSpace]), [['base', 'srgb'], ['spec', 'srgb'], ['other', 'srgb']]);
});

test('the extension is dropped on an unlit material, which it excludes; malformed factors fail, naming the material', async () => {
  const r = pack(glb(([base], g) => [
    { pbrMetallicRoughness: { baseColorTexture: { index: g.texture(base) } }, extensions: { KHR_materials_unlit: {}, KHR_materials_specular: { specularFactor: 0 } } },
  ], ['KHR_materials_specular', 'KHR_materials_unlit']));
  assert.ok(!('specular' in r.toc.materials[0]));
  assert.ok(r.warnings.some((w) => /materials\[0\] \('m0'\) has KHR_materials_specular and KHR_materials_unlit/.test(w)), r.warnings.join('\n'));
  const content = await (await openPack(r.bytes)).content();
  assert.equal(content.materials[0].unlit, true);
  assert.ok(!('specular' in content.materials[0]));
  assert.throws(() => pack(glb(() => [{ extensions: { KHR_materials_specular: { specularColorFactor: [1, 1] } } }])),
    /specular\.glb: materials\[0\] \('m0'\): KHR_materials_specular specularColorFactor is not 3 finite numbers/);
  assert.throws(() => pack(glb(() => [{ extensions: { KHR_materials_specular: { specularFactor: 'high' } } }])),
    /KHR_materials_specular specularFactor is not a finite number/);
});

test('a file without the extension packs to a TOC without it', () => {
  const r = pack(glb(([base], g) => [{ pbrMetallicRoughness: { baseColorTexture: { index: g.texture(base) } } }], []));
  assert.ok(!JSON.stringify([r.toc.materials, r.toc.textures]).includes('specular'));
  assert.deepEqual(r.toc.textures[0].usages, ['baseColor']);
});
