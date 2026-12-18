// createScene with loaded models, on the fake WebGPU device: the models' meshes are in the scene under their prefixed
// names, a static of a model is drawn, the scene's own content keeps its indices, and content without meshes builds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '../../src/engine.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import type { LoadedModel } from '../../src/asset/loaded-model.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, tetra } from '../pack/fixtures.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

function glb(name: string): Uint8Array {
  const g = new GltfBuilder();
  const mat = g.material({ name: 'skin', pbrMetallicRoughness: { baseColorFactor: [0.6, 0.4, 0.2, 1] } });
  const t = tetra([0, 1, 2, 3]);
  const mesh = g.mesh({ name: 'hut', primitives: [{ attributes: { POSITION: g.accessor(t.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(t.normals, 'VEC3') }, indices: g.accessor(t.indices, 'SCALAR', { componentType: 5123 }), material: mat }] });
  g.json.asset.extras = { name };
  g.scene([g.node({ name: 'hut', mesh })]);
  return g.glb();
}

test('a scene with loaded models builds, names their meshes by key, and places statics of a model', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  try {
    const pack = await openPack(buildPack([{ file: 'house.glb', bytes: glb('house') }], { codecs: nodeCodecs }).bytes);
    const house: LoadedModel = { name: 'house', pack, warnings: [], events: [] };
    const scene = await engine.createScene({ models: { house, shed: house }, statics: [{ model: 'house', position: [1, 0, 0] }, { model: 'shed' }] });
    const names = scene.internal.arena.names;
    assert.ok(names.has('house/house'));
    const hut = scene.add('shed', { position: [1, 0, 0] });
    assert.equal(hut.position.x, 1);
    assert.deepEqual(hut.clips, []);
    assert.throws(() => hut.material, /house/);
    assert.equal(hut.remove(), true);
    assert.throws(() => hut.clips, /removed/);
    assert.equal(scene.internal.materials.names.filter((n: string) => n === 'house/skin').length, 1, 'one material for two keys');
    scene.destroy();
    const bare = await engine.createScene({ lights: [] });
    assert.equal(bare.internal.arena.names.size, 0);
    bare.destroy();
    await assert.rejects(engine.createScene({ models: { house }, statics: [{ model: 'barn' }] }), /names model 'barn'; the models are 'house'/);
  } finally {
    engine.destroy();
    fake.restore();
  }
});
