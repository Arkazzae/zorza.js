// KHR_materials_sheen through the packer and the reader: the TOC keeps the factors and the two textures only for a
// colour that is not black, the colour image is sRGB and the roughness linear, one image serves both as one texture, and
// the reader hands the renderer MaterialDesc.sheen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

const png = (r: number, a: number): Uint8Array => rgbaPng(4, 4, Uint8Array.from({ length: 64 }, (_, i) => [r, 20, 30, a][i % 4]));

function glb(extensions: ((g: GltfBuilder, color: number, roughness: number) => Record<string, unknown>)[]): Uint8Array {
  const g = new GltfBuilder();
  const color = g.image(png(200, 128), 'image/png', 'sheen'), roughness = g.image(png(10, 64), 'image/png', 'sheenRoughness');
  const nodes = extensions.map((ext, i) => {
    const material = g.material({ name: `m${i}`, extensions: ext(g, color, roughness) });
    const attributes = {
      POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
      TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'), TEXCOORD_1: g.accessor([0, 0, 0.5, 0, 0.5, 0.5], 'VEC2'),
    };
    const mesh = g.mesh({ name: `t${i}`, primitives: [{ attributes, indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }), material }] });
    return g.node({ name: `t${i}`, mesh, translation: [i * 2, 0, 0] });
  });
  g.json.extensionsUsed = ['KHR_materials_sheen'];
  g.json.extensionsRequired = ['KHR_materials_sheen'];
  g.scene(nodes);
  return g.glb();
}

const sheen = (v: Record<string, unknown>): Record<string, unknown> => ({ KHR_materials_sheen: v });

test('sheen packs and reads back, and a black colour is no sheen', async () => {
  const r = buildPack([{ file: 'sheen.glb', bytes: glb([
    (g, c, rough) => sheen({ sheenColorFactor: [0.5, 0.25, 1], sheenRoughnessFactor: 0.75, sheenColorTexture: { index: g.texture(c) }, sheenRoughnessTexture: { index: g.texture(rough) } }),
    (g, c) => { const t = g.texture(c); return sheen({ sheenColorFactor: [1, 1, 1], sheenColorTexture: { index: t }, sheenRoughnessTexture: { index: t } }); },
    () => sheen({ sheenRoughnessFactor: 0.5 }),
  ]) }], { codecs: nodeCodecs });
  const [two, one, black] = r.toc.materials;
  assert.deepEqual([two.sheen!.colorFactor, two.sheen!.roughnessFactor], [[0.5, 0.25, 1], 0.75]);
  assert.equal(one.sheen!.roughnessFactor, 0);
  assert.ok(!('sheen' in black));
  assert.deepEqual(r.toc.textures.map(t => [t.name, t.usages, t.colorSpace]), [
    ['sheen', ['sheenColor', 'sheenRoughness'], 'both'], ['sheenRoughness', ['sheenRoughness'], 'linear'],
  ]);
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
  const bad = JSON.parse(JSON.stringify(r.toc));
  bad.materials[0].sheen.roughnessFactor = 2;
  assert.throws(() => validatePackToc(bad, r.toc.sections[0].offset), /materials\[0\]\.sheen\.roughnessFactor: expected \[0, 1\]/);

  const content = await (await openPack(r.bytes)).content();
  const [a, b, c] = content.materials.map(m => m.sheen);
  assert.deepEqual([a!.color, a!.roughness], [[0.5, 0.25, 1], 0.75]);
  assert.equal(content.textures[a!.colorTexture!].usage, 'color');
  assert.equal(content.textures[a!.roughnessTexture!].usage, 'orm');
  // One image named by both is one texture: the roughness is its alpha, which sRGB leaves linear.
  assert.equal(b!.colorTexture, b!.roughnessTexture);
  assert.equal(c, undefined);
});

test('sheen on an unlit material is dropped, and its bad factors fail by name', () => {
  const r = buildPack([{ file: 'sheen.glb', bytes: glb([() => ({ ...sheen({ sheenColorFactor: [1, 1, 1] }), KHR_materials_unlit: {} })]) }], { codecs: nodeCodecs });
  assert.ok(!('sheen' in r.toc.materials[0]));
  assert.ok(r.warnings.some(w => /KHR_materials_sheen with KHR_materials_unlit/.test(w)), r.warnings.join('\n'));
  assert.throws(() => buildPack([{ file: 'sheen.glb', bytes: glb([() => sheen({ sheenColorFactor: [2, 0, 0] })]) }], { codecs: nodeCodecs }),
    /KHR_materials_sheen sheenColorFactor is not three numbers in \[0, 1\]/);
});

test('a lobe texture on the second UV set: taken when it is the only texture, left out beside one on the first', async () => {
  const bytes = glb([
    (g, c) => sheen({ sheenColorFactor: [1, 1, 1], sheenColorTexture: { index: g.texture(c), texCoord: 1 } }),
    (g, c, rough) => ({ ...sheen({ sheenColorFactor: [1, 1, 1], sheenColorTexture: { index: g.texture(c) }, sheenRoughnessTexture: { index: g.texture(rough), texCoord: 1 } }) }),
  ]);
  const r = buildPack([{ file: 'sheen.glb', bytes }], { codecs: nodeCodecs });
  // The only texture chooses what uv0 holds, so its set is written into uv0.
  assert.equal(r.toc.materials[0].uvBake?.texCoord, 1);
  const warnings: string[] = [];
  const content = await (await openPack(r.bytes, { onWarning: (s: string) => warnings.push(s) } as never)).content();
  assert.ok(content.materials[0].sheen!.colorTexture !== undefined);
  assert.ok(content.materials[1].sheen!.colorTexture !== undefined);
  assert.equal(content.materials[1].sheen!.roughnessTexture, undefined);
});
