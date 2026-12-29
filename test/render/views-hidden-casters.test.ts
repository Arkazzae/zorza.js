// An instance that a camera view's mask leaves out keeps its shadow, and a pick finds it only through a mask that
// admits its bits: what a game that hides what stands behind its walls relies on (docs/guides/performance.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createMeshHit } from '../../src/scene/instance-transform.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, pick: boolean) => ({
  ...buildMesh({ name, positions: [-1, 0, -1, -1, 0, 1, 1, 0, 1, 1, 0, -1], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 0, 1, 1, 1, 1, 0] }),
  pick,
});
const content = (): SceneContent => ({
  meshes: [quad('floor', false), quad('crate', true)],
  materials: [{ name: 'm' }],
  statics: [{ mesh: 0, scale: 6 }],
  lights: [{ kind: 'directional', direction: [-0.3, -1, -0.4], intensity: 2, castShadows: true }],
});

async function webgpu(): Promise<{ engine: Engine; restore: () => void }> {
  const fake = installFakeWebGpu();
  return { engine: await createEngine(fake.canvas, { tier: 'high' }), restore: () => fake.restore() };
}

async function webgl2(): Promise<{ engine: Engine; restore: () => void }> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  return { engine: await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', onError: () => {} }), restore: () => {} };
}

for (const [backend, start] of [['webgpu', webgpu], ['webgl2', webgl2]] as const) {
  test(`${backend}: an instance a view's mask leaves out is not drawn by it, casts its shadow and answers a pick that asks`, async () => {
    const { engine, restore } = await start();
    try {
      const scene = await engine.createScene(content());
      const camera = engine.createCamera();
      lookAt(camera, 0, 6, 8, 0, 0, 0);
      const views = await engine.prepareViews(scene, [{ camera, mask: 1 }]);
      let now = 0;
      // Two frames after a change: the second shows what a settled scene draws.
      const counts = (): { seen: number; shadow: number } => {
        engine.frameViews(scene, views, now += 16);
        const shadow = engine.stats.shadowDraws;
        engine.frameViews(scene, views, now += 16);
        return { seen: engine.stats.dynamicTriangles, shadow };
      };
      const empty = counts();
      const crate = scene.add('crate', { position: [0, 1, 0] });
      const shown = counts();
      assert.equal(shown.seen - empty.seen, 2, 'the camera draws its two triangles');
      crate.visibility = 2;
      const hidden = counts();
      assert.equal(hidden.seen, empty.seen, 'the camera leaves it out');
      // A shadow view is redrawn when a caster changes: hide it from the camera first, then move it.
      crate.position.set(0.5, 1, 0);
      const moved = counts();
      assert.ok(moved.shadow > 0, `its shadow is redrawn as it moves (${moved.shadow} draws)`);
      crate.castShadows = false;
      crate.position.set(0, 1, 0);
      counts();
      crate.position.set(0.5, 1, 0);
      assert.ok(counts().shadow < moved.shadow, 'the draws counted above were the hidden crate\'s');
      const hit = createMeshHit(), down = Float32Array.of(0.5, 5, 0, 0, -1, 0);
      assert.equal(scene.pick(down, hit, 1), false, 'a pick through the camera\'s mask does not see it');
      assert.equal(scene.pick(down, hit, 2), true);
      assert.equal(scene.pick(down, hit), true, 'a pick without a mask sees every instance');
      engine.destroy();
    } finally {
      restore();
    }
  });
}
