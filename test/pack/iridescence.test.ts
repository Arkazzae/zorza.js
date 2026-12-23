// KHR_materials_iridescence through the packer and the reader: the extension's defaults are filled in, a factor of 0
// is no film, both textures are linear, one image serves both, and lobes of one material share one placement.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

const png = (r: number): Uint8Array => rgbaPng(4, 4, Uint8Array.from({ length: 64 }, (_, i) => [r, 120, 30, 255][i % 4]));

function glb(extensions: ((film: () => number, thickness: () => number) => Record<string, unknown>)[]): Uint8Array {
  const g = new GltfBuilder();
  const film = g.image(png(90), 'image/png', 'film'), thickness = g.image(png(10), 'image/png', 'thickness');
  const nodes = extensions.map((ext, i) => {
    const material = g.material({ name: `m${i}`, extensions: ext(() => g.texture(film), () => g.texture(thickness)) });
    const attributes = {
      POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
      TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
    };
    const mesh = g.mesh({ name: `t${i}`, primitives: [{ attributes, indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }), material }] });
    return g.node({ name: `t${i}`, mesh, translation: [i * 2, 0, 0] });
  });
  g.json.extensionsUsed = ['KHR_materials_iridescence'];
  g.json.extensionsRequired = ['KHR_materials_iridescence'];
  g.scene(nodes);
  return g.glb();
}

const film = (v: Record<string, unknown>): Record<string, unknown> => ({ KHR_materials_iridescence: v });
const build = (ext: Parameters<typeof glb>[0]) => buildPack([{ file: 'film.glb', bytes: glb(ext) }], { codecs: nodeCodecs });

test('iridescence packs and reads back with its defaults, and a factor of 0 is none', async () => {
  const r = build([
    (f, t) => film({ iridescenceFactor: 0.5, iridescenceIor: 1.8, iridescenceThicknessMinimum: 500, iridescenceThicknessMaximum: 200, iridescenceTexture: { index: f() }, iridescenceThicknessTexture: { index: t() } }),
    (f) => { const t = f(); return film({ iridescenceFactor: 1, iridescenceTexture: { index: t }, iridescenceThicknessTexture: { index: t } }); },
    () => film({ iridescenceIor: 2 }),
  ]);
  const [a, b, c] = r.toc.materials;
  assert.deepEqual([a.iridescence!.factor, a.iridescence!.ior, a.iridescence!.thicknessMinimum, a.iridescence!.thicknessMaximum], [0.5, 1.8, 500, 200]);
  assert.deepEqual([b.iridescence!.ior, b.iridescence!.thicknessMinimum, b.iridescence!.thicknessMaximum], [1.3, 100, 400]);
  assert.ok(!('iridescence' in c));
  // The first image is also the second material's thickness, so it carries both usages; both are linear.
  assert.deepEqual(r.toc.textures.map(t => [t.name, t.usages, t.colorSpace]), [
    ['film', ['iridescence', 'iridescenceThickness'], 'linear'], ['thickness', ['iridescenceThickness'], 'linear'],
  ]);
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
  const bad = JSON.parse(JSON.stringify(r.toc));
  bad.materials[0].iridescence.ior = 0.5;
  assert.throws(() => validatePackToc(bad, r.toc.sections[0].offset), /materials\[0\]\.iridescence\.ior: expected at least 1/);

  const content = await (await openPack(r.bytes)).content();
  const [x, y, z] = content.materials.map(m => m.iridescence);
  assert.deepEqual([x!.strength, x!.ior, x!.thicknessMinimum, x!.thicknessMaximum], [0.5, 1.8, 500, 200]);
  assert.equal(content.textures[x!.strengthTexture!].usage, 'orm');
  assert.notEqual(x!.strengthTexture, x!.thicknessTexture);
  assert.equal(y!.strengthTexture, y!.thicknessTexture);
  assert.equal(z, undefined);
});

test('iridescence on an unlit material is dropped, and bad numbers fail by name', () => {
  const r = build([() => ({ ...film({ iridescenceFactor: 1 }), KHR_materials_unlit: {} })]);
  assert.ok(!('iridescence' in r.toc.materials[0]));
  assert.ok(r.warnings.some(w => /KHR_materials_iridescence with KHR_materials_unlit/.test(w)), r.warnings.join('\n'));
  assert.throws(() => build([() => film({ iridescenceFactor: 2 })]), /KHR_materials_iridescence iridescenceFactor is not a number in \[0, 1\]/);
  assert.throws(() => build([() => film({ iridescenceFactor: 1, iridescenceIor: 0.9 })]), /iridescenceIor is not a number of at least 1/);
});
