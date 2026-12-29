// What a scene edit brings that createScene would have seen at load: a material an area light cannot shade, which the
// edit refuses as createScene does.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { areaLight } from '../../src/lights/index.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

beforeEach(holdEditTimer);

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});
const lamp = areaLight({ position: [0, 3, 0], direction: [0, -1, 0], width: 1, height: 1, intensity: 20, range: 12 });
const content = (lights: SceneContent['lights'] = []): SceneContent =>
  ({ meshes: [panel], textures: [], materials: [{ name: 'plain' }], statics: [{ mesh: 0 }], lights });
const LOBED: MaterialDesc[] = [
  { name: 'cloth', sheen: { color: [1, 0, 0], roughness: 0.4 } }, { name: 'brushed', anisotropy: { strength: 0.7 } },
  { name: 'film', iridescence: { strength: 1 } }, { name: 'chalk', diffuseRoughness: { roughness: 0.8 } },
];

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: an edit refuses beside an area light the materials createScene refuses`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake ? fake.canvas : new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    try {
      const engine = await createEngine(canvas, { backend, tier: 'high' });
      const scene = await engine.createScene(content([lamp]), { editable: true, keepMergedSources: true, maxLights: 8 });
      for (const material of LOBED) {
        await assert.rejects(engine.createScene({ ...content([lamp]), materials: [material] }), /which an area light does not shade/);
        const edit = scene.edit();
        assert.throws(() => edit.addMaterials([material]), new RegExp(`material '${material.name}' has sheen.*area light does not shade`));
        edit.abort();
      }
      // The other way round: no area light comes after the scene is built.
      assert.throws(() => scene.addLight(lamp), /unknown kind area/);
      scene.lights[0].remove();
      scene.edit().addMaterials([LOBED[0]]);
      engine.destroy();
    } finally {
      fake?.restore();
    }
  });
}
