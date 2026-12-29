// A set keys its materials while only the material states' family is loaded, and an edit that makes the texture groups
// again keys them once the lobes' family has joined: the keys must not differ, or the set refuses such edits for good.
// The families load once for the life of a process, so this file holds that one order only, WebGPU's keys being checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { optional } from '../../src/render/materials.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, material = 0) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], uvs: [0, 1, 1, 1, 1, 0], indices: [0, 1, 2], material });
const image = (usage: 'color' | 'orm', value = 128) => ({ name: usage, usage, image: { width: 4, height: 4, data: new Uint8Array(64).fill(value) } });

test('a scene built with a state material takes edits that make its texture groups again', async () => {
  const fake = installFakeWebGpu();
  try {
    assert.equal(optional.m, undefined, 'a family is loaded already: this order needs a process of its own');
    const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high' });
    const scene = await engine.createScene({
      meshes: [quad('built')], textures: [image('color'), image('orm')], materials: [{ name: 'bias', depthBias: 4, colorTexture: 0 }], statics: [{ mesh: 0 }],
    }, { editable: true });
    const camera = engine.createCamera();
    let now = 0;
    const commit = async (edit: ReturnType<typeof scene.edit>): Promise<void> => {
      let done = false, error: unknown;
      edit.commit().then(() => { done = true; }, (e: unknown) => { done = true; error = e; });
      // A time, not a number of frames: a loaded machine draws many before the family's module is read.
      const until = performance.now() + 60_000;
      while (!done && performance.now() < until) { await new Promise((r) => setTimeout(r, 1)); engine.frame(scene, camera, now += 16); }
      assert.equal(error, undefined);
      assert.ok(done);
    };
    // The first occlusion map of the set: its layout changes, and every group is made again.
    const first = scene.edit(), material = first.addMaterials([{ name: 'ao', occlusion: { texture: 1 } }]);
    first.addStatics([{ mesh: first.addMeshes([quad('added', material)]), position: [3, 0, 0] }]);
    await commit(first);
    const second = scene.edit();
    second.replaceTexture(0, image('color', 60));
    await commit(second);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
