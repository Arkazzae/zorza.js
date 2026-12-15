// A 0 -> 1 -> 0 swap reuses an arena slot. No publication frame may lose the non-merged terrain.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { buildMesh, createEngine, createSceneStreamTarget, createWorldStreamer, lookAt, updateCamera,
  type StreamLevelContent } from '../../src/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { holdEditTimer } from '../support/edit-timer.ts';

const pool = buildMesh({ name: 'pool', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
const tile = buildMesh({ name: 'bank', positions: [-2, 0, 0, 2, 0, 0, 2, 1, 0, -2, 1, 0], indices: [0, 1, 2, 0, 2, 3] });

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ' terrain: reusing a streamed mesh slot preserves every visible triangle', async (t) => {
    // Each swap publishes at a frame the loop draws, which then counts the triangles.
    holdEditTimer(t);
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium' });
    try {
      const scene = await engine.createScene({
        meshes: [pool], statics: [{ mesh: 0 }], materials: [{ name: 'pool', alphaMode: 'blend' }],
      }, { editable: true, mergeStatics: false });
      const target = createSceneStreamTarget(scene);
      let wanted = 0, frame = 0;
      const errors: unknown[] = [];
      const streamer = createWorldStreamer<StreamLevelContent>({
        regions: [{ name: 'ridge', min: [-2, -1, -1], max: [2, 1, 1], levels: 2 }],
        target, policy: () => wanted,
        source: {
          load: async (_, level) => ({
            meshes: [tile], statics: [{ mesh: 0 }], textures: [], materials: [{ name: 'stone' + level }],
          }),
          uploadBytes: c => target.uploadBytes(c),
        },
        onError: (_, __, error) => errors.push(error),
      });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      updateCamera(camera, 64, 48);
      for (const level of [0, 1, 0, 1]) {
        wanted = level;
        const previous = streamer.drawn(0);
        for (let i = 0; i < 30 && streamer.drawn(0) !== level; i++) {
          streamer.update(camera, 48, 1 / 60);
          engine.frame(scene, camera, ++frame * 16);
          if (previous !== -1) assert.equal(engine.stats.triangles, 3, 'missing terrain during swap to level ' + level);
          await setImmediate();
          assert.deepEqual(errors, []);
        }
        assert.equal(streamer.drawn(0), level);
        assert.equal(engine.stats.triangles, 3);
      }
      streamer.destroy();
    } finally { engine.destroy(); gpu?.restore(); }
  });
}
