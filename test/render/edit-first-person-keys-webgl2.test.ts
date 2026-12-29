// An edit that brings a material the first-person layer draws with, in a scene whose own material is of the states family
// (alphaHash): the edit's lobe map (bump) loads the second family, after which the set must key its materials as before.
// Families load once for the life of a process, so each backend has a file of its own.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { optional } from '../../src/render/materials.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, material = 0) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], uvs: [0, 1, 1, 1, 1, 0], indices: [0, 1, 2], material });
const image = (usage: 'color' | 'orm', value = 128) => ({ name: usage, usage, image: { width: 4, height: 4, data: new Uint8Array(64).fill(value) } });

test('webgl2: an edit brings a material the first-person layer draws with', async () => {
  assert.equal(optional.m, undefined, 'a family is loaded already: this order needs a process of its own');
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', onError: () => {} });
  const scene = await engine.createScene({
    meshes: [quad('built')], textures: [image('color'), image('orm')],
    materials: [{ name: 'cut', alphaMode: 'mask', alphaHash: true, colorTexture: 0 }], statics: [{ mesh: 0 }],
  }, { editable: true });
  await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  let now = 0;
  const frame = (): void => { engine.frame(scene, camera, now += 16); };
  const commit = async (edit: ReturnType<typeof scene.edit>): Promise<void> => {
    let done = false, error: unknown;
    edit.commit().then(() => { done = true; }, (e: unknown) => { done = true; error = e; });
    for (let k = 0; k < 300 && !done; k++) { await new Promise((r) => setTimeout(r, 1)); frame(); }
    assert.equal(error, undefined);
    assert.ok(done);
  };
  frame();
  const first = scene.edit(), red = first.addMaterials([{ name: 'red', alphaMode: 'mask', colorTexture: 0, bump: { texture: 1, factor: 0.01 } }]);
  first.addMeshes([quad('gun', red)]);
  await commit(first);
  scene.add('gun', { visibility: 2, position: [0, 0, 3] });
  frame();
  // A replaced texture has every texture group made again, under the key the set holds for it.
  const second = scene.edit();
  second.replaceTexture(0, image('color', 60));
  await commit(second);
  assert.equal(engine.stats.lateCompiles, 0);
  engine.destroy();
});
