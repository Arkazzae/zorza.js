// The refusal of a scale per axis on a mesh that a scene edit added names the mesh and what works, on both backends.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string) => buildMesh({ name, positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
const content: SceneContent = { meshes: [quad('first')], materials: [{ name: 'plain' }], statics: [{ mesh: 0 }] };

async function check(engine: Engine): Promise<void> {
  const scene = await engine.createScene(content, { editable: true });
  const camera = engine.createCamera();
  const edit = scene.edit();
  edit.addMeshes([quad('later')]);
  let done = false;
  const committed = edit.commit().then(() => { done = true; });
  for (let k = 0; k < 100 && !done; k++) {
    await new Promise((r) => setTimeout(r, 1));
    engine.frame(scene, camera, 16 * k);
  }
  await committed;
  assert.throws(() => scene.add('later', { scale: [1, 2, 1] }), /on an instance of mesh \d+ \(later\): unequal or negative components do not fit a mesh an edit added; give one scale, or put the mesh with stretch: true in the scene content from the start/);
  const h = scene.add('later');
  assert.throws(() => h.scale.set(1, 2, 1), /\(later\): unequal or negative components do not fit a mesh an edit added; give one scale, or put the mesh with stretch: true in the scene content from the start/);
  engine.destroy();
}

test('webgpu: a scale per axis on a mesh an edit added is refused with the mesh\'s name', async () => {
  const fake = installFakeWebGpu();
  try {
    await check(await createEngine(fake.canvas, {}));
  } finally {
    fake.restore();
  }
});

test('webgl2: a scale per axis on a mesh an edit added is refused with the mesh\'s name', async () => {
  const fake = createFakeGl();
  await check(await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2' }));
});
