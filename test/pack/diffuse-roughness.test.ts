// KHR_materials_diffuse_roughness (a Khronos draft) through the packer and the reader: the TOC keeps the factor and its
// texture only for a factor above 0, the texture is linear, and the reader hands the renderer
// MaterialDesc.diffuseRoughness.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

const png = rgbaPng(4, 4, Uint8Array.from({ length: 64 }, (_, i) => [90, 20, 30, 255][i % 4]));

function glb(extensions: ((texture: () => number) => Record<string, unknown>)[]): Uint8Array {
  const g = new GltfBuilder();
  const image = g.image(png, 'image/png', 'rough');
  const nodes = extensions.map((ext, i) => {
    const material = g.material({ name: `m${i}`, extensions: ext(() => g.texture(image)) });
    const attributes = {
      POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
      TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
    };
    const mesh = g.mesh({ name: `t${i}`, primitives: [{ attributes, indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }), material }] });
    return g.node({ name: `t${i}`, mesh, translation: [i * 2, 0, 0] });
  });
  g.json.extensionsUsed = ['KHR_materials_diffuse_roughness'];
  g.json.extensionsRequired = ['KHR_materials_diffuse_roughness'];
  g.scene(nodes);
  return g.glb();
}

const rough = (v: Record<string, unknown>): Record<string, unknown> => ({ KHR_materials_diffuse_roughness: v });
const build = (ext: Parameters<typeof glb>[0]) => buildPack([{ file: 'rough.glb', bytes: glb(ext) }], { codecs: nodeCodecs });

test('diffuse roughness packs and reads back, and a factor of 0 is none', async () => {
  const r = build([
    t => rough({ diffuseRoughnessFactor: 0.75, diffuseRoughnessTexture: { index: t() } }),
    t => rough({ diffuseRoughnessTexture: { index: t() } }),
  ]);
  const [a, b] = r.toc.materials;
  assert.equal(a.diffuseRoughness!.factor, 0.75);
  // The factor's default is 0, so the texture alone multiplies to nothing.
  assert.ok(!('diffuseRoughness' in b));
  assert.deepEqual(r.toc.textures.map(t => [t.usages, t.colorSpace]), [[['diffuseRoughness'], 'linear']]);
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
  const bad = JSON.parse(JSON.stringify(r.toc));
  bad.materials[0].diffuseRoughness.factor = 2;
  assert.throws(() => validatePackToc(bad, r.toc.sections[0].offset), /materials\[0\]\.diffuseRoughness\.factor: expected \(0, 1\]/);

  const content = await (await openPack(r.bytes)).content();
  const read = content.materials[0].diffuseRoughness!;
  assert.equal(read.roughness, 0.75);
  assert.equal(content.textures[read.texture!].usage, 'orm');
  assert.equal(content.materials[1].diffuseRoughness, undefined);
});

test('diffuse roughness on an unlit material is dropped, and a bad factor fails by name', () => {
  const r = build([() => ({ ...rough({ diffuseRoughnessFactor: 1 }), KHR_materials_unlit: {} })]);
  assert.ok(!('diffuseRoughness' in r.toc.materials[0]));
  assert.ok(r.warnings.some(w => /KHR_materials_diffuse_roughness with KHR_materials_unlit/.test(w)), r.warnings.join('\n'));
  assert.throws(() => build([() => rough({ diffuseRoughnessFactor: 1.5 })]), /KHR_materials_diffuse_roughness diffuseRoughnessFactor is not a number in \[0, 1\]/);
});
