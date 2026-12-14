// A pack's models as one level of a streamed region (packLevel): their records, their static meshes placed, and texture
// keys that match across packs exactly when the image, its use, its colour space and its mipmapping match.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack, packLevel } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, tetra } from '../pack/fixtures.ts';
import { rgbaPng } from '../pack/png-encode.ts';

const pixels = (salt: number): Uint8Array => new Uint8Array(8 * 8 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 13 + salt * 71) & 255));
const BORDER = rgbaPng(8, 8, pixels(1)), OWN = [rgbaPng(8, 8, pixels(2)), rgbaPng(8, 8, pixels(3))];

/**
 * Tile `k`: a quad whose material samples the border image as base colour and as ORM (one image, two uses), and the
 * tile's own image as emissive; and a hut, a tetrahedron with a material of its own.
 */
function tile(k: number, sampler: 'mips' | 'nearest' = 'mips'): Uint8Array {
  const g = new GltfBuilder();
  const samplerIndex = sampler === 'nearest' ? (g.json.samplers = [{ magFilter: 9728, minFilter: 9728 }], 0) : undefined;
  const border = g.texture(g.image(BORDER, 'image/png', 'border'), samplerIndex), own = g.texture(g.image(OWN[k], 'image/png', `own${k}`), samplerIndex);
  const ground = g.material({ name: `ground${k}`, pbrMetallicRoughness: { baseColorTexture: { index: border }, metallicRoughnessTexture: { index: border } }, emissiveTexture: { index: own }, emissiveFactor: [1, 1, 1] });
  const hutMaterial = g.material({ name: `hut${k}`, pbrMetallicRoughness: { baseColorFactor: [0.6, 0.4, 0.2, 1] } });
  const quad = g.mesh({
    name: `ground${k}`,
    primitives: [{
      attributes: {
        POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 'VEC3'),
        TEXCOORD_0: g.accessor([0, 0, 1, 0, 1, 1, 0, 1], 'VEC2'),
      },
      indices: g.accessor([0, 2, 1, 0, 3, 2], 'SCALAR', { componentType: 5123 }), material: ground,
    }],
  });
  const t = tetra([0, 1, 2, 3]);
  const hut = g.mesh({ name: `hut${k}`, primitives: [{ attributes: { POSITION: g.accessor(t.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(t.normals, 'VEC3') }, indices: g.accessor(t.indices, 'SCALAR', { componentType: 5123 }), material: hutMaterial }] });
  g.json.asset.extras = { name: `tile${k}` };
  g.scene([g.node({ name: 'ground', mesh: quad }), g.node({ name: 'hut', mesh: hut, translation: [0.5, 0, 0.5] })]);
  return g.glb();
}

const packOf = async (...glbs: Uint8Array[]) => openPack(buildPack(glbs.map((bytes, k) => ({ file: `tile${k}.glb`, bytes })), { codecs: nodeCodecs }).bytes);

test('content says which pack texture each texture came from: one image can give one texture per use', async () => {
  const pack = await packOf(tile(0));
  const content = await pack.content();
  assert.equal(content.textureSources.length, content.textures.length);
  const by = content.textures.map((d, i) => [pack.toc.textures[content.textureSources[i]].name, d.usage, d.colorSpace]);
  assert.deepEqual(by.sort(), [['border', 'baseColor', 'srgb'], ['border', 'orm', 'linear'], ['own0', 'emissive', 'srgb']]);
});

test('a level holds the models placed, with indices into its own lists, and keys that match exactly where the textures do', async () => {
  // Tile 0 and tile 1 come from packs of their own; they share the border image.
  const [a, b] = await Promise.all([packOf(tile(0)), packOf(tile(1))]);
  const la = await packLevel(a, [{ model: 'tile0', position: [0, 0, 0] }, { model: 'tile0', position: [2, 0, 0], scale: 0.5 }]);
  const lb = await packLevel(b, [{ model: 'tile1', position: [10, 0, 0], rotation: [0, 1, 0, 0] }]);
  // The packer gives a model's static geometry as one mesh (a submesh per material): placed twice, and once.
  assert.deepEqual([la.meshes.length, la.meshes[0].submeshes.length, la.statics.length, lb.statics.length], [1, 2, 2, 1]);
  assert.deepEqual(la.statics.map((s) => [s.mesh, Array.from(s.position!), s.scale]), [[0, [0, 0, 0], 1], [0, [2, 0, 0], 0.5]]);
  assert.deepEqual(Array.from(lb.statics[0].rotation!), [0, 1, 0, 0]);
  for (const l of [la, lb]) {
    for (const m of l.meshes) for (const s of m.submeshes) assert.ok(s.material >= 0 && s.material < l.materials.length);
    assert.equal(l.textureKeys.length, l.textures.length);
  }
  const keyOf = (l: typeof la, usage: string, name: string): string => l.textureKeys[l.textures.findIndex((d) => d.usage === usage && d.name === name)];
  // The border as base colour is one key in both levels; as ORM another; each tile's own image a key of its own.
  assert.equal(keyOf(la, 'baseColor', 'border'), keyOf(lb, 'baseColor', 'border'));
  assert.equal(keyOf(la, 'orm', 'border'), keyOf(lb, 'orm', 'border'));
  assert.notEqual(keyOf(la, 'baseColor', 'border'), keyOf(la, 'orm', 'border'));
  assert.notEqual(keyOf(la, 'emissive', 'own0'), keyOf(lb, 'emissive', 'own1'));
  // The same image sampled without mips is a texture of its own.
  const nearest = await packLevel(await packOf(tile(1, 'nearest')), [{ model: 'tile1', position: [0, 0, 0] }]);
  assert.notEqual(keyOf(nearest, 'baseColor', 'border'), keyOf(lb, 'baseColor', 'border'));
  await assert.rejects(packLevel(a, [{ model: 'tile9', position: [0, 0, 0] }]), /no model 'tile9'/);
});
