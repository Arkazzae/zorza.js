// Exercise the shared visibility path through each backend's actual scene build.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const rock = buildMesh({ name: 'rock', positions: [-0.25, 0, 0, 0.25, 0, 0, 0, 0.25, 0], indices: [0, 1, 2] });
const pair = {
  ...buildMesh({ name: 'pair', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] }),
  submeshes: [{ firstIndex: 0, indexCount: 3, material: 0 }, { firstIndex: 3, indexCount: 3, material: 1 }],
};
const shift: HookDesc = {
  name: 'shift', maxDisplacement: 14, castShadows: true,
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position - vec3f(14.0, 0.0, 0.0), v.normal, v.tangent); }',
};
const content: SceneContent = {
  meshes: [rock, pair], materials: [{ name: 'base' }, { name: 'moving', hook: 'shift' }, { name: 'spray', alphaMode: 'blend', hook: 'shift' }],
  lights: [
    { kind: 'point', position: [0, 0, 2], intensity: 1, range: 5, castShadows: true },
    { kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true },
  ],
};

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': one mesh, two material assignments. Only the displaced instance reaches the camera and local light', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium' });
    try {
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const scene = await engine.createScene(content, { hooks: [shift], dynamicCapacity: 1 });
      const moving = scene.spawn(0, { materials: [1], position: [14, 0, 0] });
      const plain = scene.spawn(0, { position: [14, 0, 0] }); // grow after the first slot
      const { shadows } = scene.internal;
      let time = 0;
      function check(visible: number) {
        engine.frame(scene, camera, time += 16);
        assert.equal(engine.stats.dynamicVisible, visible, 'main view');
        let local = 0;
        for (let v = 0; v < shadows.viewCount; v++) {
          if (shadows.lightOf[v] === 0) local = Math.max(local, shadows.dynCount[v]);
        }
        assert.equal(local, visible, 'local shadow caster count');
      }
      check(1);
      scene.setMaterial(moving, 0);
      check(0);
      scene.setMaterial(plain, 1);
      check(1);
      scene.despawn(plain);
      check(0);
      scene.spawn(0, { position: [14, 0, 0] });
      check(0);
      const both = scene.spawn(1, { position: [14, 0, 0] });
      check(2);
      scene.setMaterial(both, 1, 0);
      scene.setMaterial(both, 0, 1);
      check(2); // the first submesh still needs the displacement
      scene.setMaterial(both, 0, 0);
      check(0);
      scene.setMaterial(both, 2, 1);
      engine.frame(scene, camera, time += 16);
      assert.equal(engine.stats.dynamicVisible, 2, 'the blended and opaque items share one conservative sphere');
      assert.ok(scene.internal.arena.cullRadius[0] < 1, 'source radius stays local to the rock');
    } finally { engine.destroy(); gpu?.restore(); }
  });

  test(backend + ': static shadow fit includes the last static and uses only its own override and scale', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium' });
    try {
      const scene = await engine.createScene({ ...content, statics: [
        { mesh: 0, position: [64, 0, 0] },
        { mesh: 0, position: [28, 0, 0], materials: [1], scale: 2 },
      ] }, { hooks: [shift], mergeStatics: false, editable: true });
      const bounds = scene.internal.shadows.bounds;
      assert.equal(bounds[0], -0.5, 'shifted left edge');
      assert.equal(bounds[3], 64.25, 'unaffected right edge');
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      engine.frame(scene, camera, 16);
      assert.equal(engine.stats.staticTriangles + engine.stats.dynamicTriangles, 1, 'the shifted object reaches the main view');
      // Edits can interleave GL's static slots with game spawns. Only statics fit the cascades.
      scene.spawn(0, { position: [999, 0, 0] });
      let time = 16;
      async function publish(stage: (edit: ReturnType<typeof scene.edit>) => void) {
        const edit = scene.edit();
        stage(edit);
        const done = edit.commit();
        for (let k = 0; k < 20 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
          await new Promise(resolve => setImmediate(resolve));
          engine.frame(scene, camera, time += 16);
        }
        await done;
      }
      await publish(e => e.addStatics([{ mesh: 0, position: [80, 0, 0], group: 7, materials: [1] }]));
      assert.equal(scene.internal.shadows.bounds[3], 94.25);
      await publish(e => e.removeStatics(7));
      assert.equal(scene.internal.shadows.bounds[3], 64.25);
    } finally { engine.destroy(); gpu?.restore(); }
  });
}
