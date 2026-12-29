// A mesh's stretch twins are made at createScene only: an edit refuses a mesh that asks for them when it is staged,
// rather than take one whose instances could not be scaled per axis.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, stretch?: boolean) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2], stretch });

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: an edit refuses a mesh that would need stretch twins when it is staged`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    try {
      const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'medium' });
      const meshes = [quad('plain'), quad('built', true)];
      const scene = await engine.createScene({ meshes, materials: [{ name: 'm' }], statics: [{ mesh: 0 }] }, { editable: true, maxInstances: 8 });
      const edit = scene.edit();
      assert.throws(() => edit.addMeshes([quad('added', true)]), /mesh 2 \('added'\) has stretch: true, which an edit does not add yet/);
      assert.throws(() => edit.replaceMesh(0, quad('plain', true)), /replaceMesh: mesh 0 \('plain'\) has stretch: true/);
      // The refusals leave the edit as it was: the same mesh without the flag takes the index.
      assert.equal(edit.addMeshes([quad('added')]), 2);
      engine.destroy();
    } finally {
      fake?.restore();
    }
  });
}
