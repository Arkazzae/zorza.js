// The glass text of the forward modules (shaders/forward.wgsl.ts loadGlassText) loads with the first scene that draws
// glass, not before. One test, in a process of its own: nothing here loads it by hand.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MaterialDesc } from '../../src/engine.ts';
import { forwardModuleWgsl, MODULE_GLASS } from '../../shaders/forward.wgsl.ts';
import { installFakeWebGpu } from './fakes.ts';

test('webgpu: the glass text loads with the first scene that draws glass', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
    const draw = async (material: MaterialDesc): Promise<void> => {
      const scene = await engine.createScene({ meshes: [panel], materials: [material], statics: [{ mesh: 0 }] });
      engine.frame(scene, engine.createCamera(), 0);
      assert.equal(engine.stats.lateCompiles, 0);
    };

    await draw({ name: 'plain' });
    assert.throws(() => forwardModuleWgsl(MODULE_GLASS), /the glass text is not loaded/);

    await draw({ name: 'pane', glass: { transmission: 1 } });
    assert.ok(forwardModuleWgsl(MODULE_GLASS).includes('fn refractedColor('));
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
