// KHR_materials_anisotropy through the packer and the reader: the defaults are filled in, a strength of 0 is none, the
// texture is linear, and a mesh whose UVs mirror across a seam gets its tangents split as a normal-mapped one does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

const png = rgbaPng(4, 4, Uint8Array.from({ length: 64 }, (_, i) => [255, 128, 200, 255][i % 4]));

/** Two quads side by side that share an edge, the right one's U running back: a mirrored seam at x = 1. */
function glb(extensions: (texture: () => number) => Record<string, unknown>): Uint8Array {
  const g = new GltfBuilder();
  const image = g.image(png, 'image/png', 'brush');
  const material = g.material({ name: 'm', extensions: extensions(() => g.texture(image)) });
  const positions = [0, 0, 0, 1, 0, 0, 2, 0, 0, 0, 1, 0, 1, 1, 0, 2, 1, 0];
  const attributes = {
    POSITION: g.accessor(positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(Array.from({ length: 6 }, () => [0, 0, 1]).flat(), 'VEC3'),
    TEXCOORD_0: g.accessor([0, 1, 1, 1, 0, 1, 0, 0, 1, 0, 0, 0], 'VEC2'),
  };
  const indices = g.accessor([0, 1, 4, 0, 4, 3, 1, 2, 5, 1, 5, 4], 'SCALAR', { componentType: 5123 });
  const node = g.node({ name: 't', mesh: g.mesh({ name: 't', primitives: [{ attributes, indices, material }] }) });
  g.json.extensionsUsed = ['KHR_materials_anisotropy'];
  g.scene([node]);
  return g.glb();
}

const aniso = (v: Record<string, unknown>): Record<string, unknown> => ({ KHR_materials_anisotropy: v });
const build = (ext: Parameters<typeof glb>[0]) => buildPack([{ file: 'brush.glb', bytes: glb(ext) }], { codecs: nodeCodecs });

test('anisotropy packs and reads back with its defaults, and splits the tangents at a mirrored seam', async () => {
  const r = build(t => aniso({ anisotropyStrength: 0.75, anisotropyRotation: 1.25, anisotropyTexture: { index: t() } }));
  const m = r.toc.materials[0];
  assert.deepEqual([m.anisotropy!.strength, m.anisotropy!.rotation], [0.75, 1.25]);
  assert.deepEqual(r.toc.textures.map(t => [t.usages, t.colorSpace]), [[['anisotropy'], 'linear']]);
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
  const bad = JSON.parse(JSON.stringify(r.toc));
  bad.materials[0].anisotropy.strength = 0;
  assert.throws(() => validatePackToc(bad, r.toc.sections[0].offset), /materials\[0\]\.anisotropy\.strength: expected \(0, 1\]/);

  const content = await (await openPack(r.bytes)).content();
  const read = content.materials[0].anisotropy!;
  assert.deepEqual([read.strength, read.rotation], [0.75, 1.25]);
  assert.equal(content.textures[read.texture!].usage, 'orm');

  const none = build(() => aniso({ anisotropyRotation: 1 }));
  assert.ok(!('anisotropy' in none.toc.materials[0]));
  // The six input vertices; the two on the seam are doubled only where the material reads the tangent frame.
  assert.equal(none.toc.meshes[0].vertexCount, 6);
  assert.equal(r.toc.meshes[0].vertexCount, 8);
});

test('anisotropy on an unlit material is dropped, and bad numbers fail by name', () => {
  const r = build(() => ({ ...aniso({ anisotropyStrength: 1 }), KHR_materials_unlit: {} }));
  assert.ok(!('anisotropy' in r.toc.materials[0]));
  assert.ok(r.warnings.some(w => /KHR_materials_anisotropy with KHR_materials_unlit/.test(w)), r.warnings.join('\n'));
  assert.throws(() => build(() => aniso({ anisotropyStrength: 2 })), /KHR_materials_anisotropy anisotropyStrength is not a number in \[0, 1\]/);
});
