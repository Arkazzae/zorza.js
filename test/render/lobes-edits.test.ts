// The KHR lobes and scene edits: a scene built with a lobe takes another lobe material; one built without refuses its
// first by name, as its parameter array has no lobe regions.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

beforeEach(holdEditTimer);

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});
const content = (materials: MaterialDesc[]): SceneContent => ({ meshes: [panel], materials, statics: [{ mesh: 0 }] });
const cloth: MaterialDesc = { name: 'cloth', sheen: { color: [1, 1, 1], roughness: 0.5 } };

async function check(engine: Awaited<ReturnType<typeof createEngine>>): Promise<void> {
  const camera = engine.createCamera();
  let time = 0;
  const add = async (scene: Scene, material: MaterialDesc): Promise<Promise<unknown>> => {
    const edit = scene.edit();
    edit.addMaterials([material]);
    const done = edit.commit();
    done.catch(() => {});
    for (let k = 0; k < 40 && edit.state !== 'ready'; k++) await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, time += 16);
    return done;
  };
  const plain = await engine.createScene(content([{ name: 'plain' }]), { editable: true });
  await assert.rejects(async () => { await (await add(plain, cloth)); }, /material 1 \(cloth\) needs parameter regions.*add it at createScene/);
  assert.equal(plain.internal.materials.names.filter((n) => n === 'cloth').length, 0);
  const lobed = await engine.createScene(content([cloth]), { editable: true });
  await (await add(lobed, { ...cloth, name: 'velvet' }));
  assert.ok(lobed.internal.materials.names.includes('velvet'));
}

test('webgpu: the first lobe by an edit is refused by name; a scene with one takes another', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    await check(engine);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgl2: the first lobe by an edit is refused by name; a scene with one takes another', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2' });
  await check(engine);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
