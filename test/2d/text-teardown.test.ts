import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeRasterizer, textEngine } from './text-fixtures.ts';

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`2D ${backend} text ledger releases a failed upload, a live atlas and the placeholder`, async () => {
    const rig = await textEngine(backend);
    const { engine } = rig;
    try {
      const { textureBytes, bufferBytes } = engine.stats;
      const rasterizer = fakeRasterizer(), draw = rasterizer.draw;
      const font = engine.createFont({ family: 'sans-serif', rasterizer, pageSize: 64, maxPages: 1 });
      const scene = engine.createScene({ textCapacity: 1 });
      const camera = engine.createCamera();
      scene.addText({ font, text: 'A' });
      rasterizer.draw = () => new Uint8Array(0);
      assert.throws(() => engine.render(scene, camera), /fewer bytes/);
      assert.equal(engine.stats.textureBytes, textureBytes + 64 * 64 * 4);
      assert.throws(() => engine.destroyFont(font), /still used/);
      rasterizer.draw = draw;
      engine.render(scene, camera);
      assert.equal(engine.stats.textureBytes, textureBytes + 64 * 64 * 4, 'retry reuses the tracked page');
      scene.destroy();
      engine.destroyFont(font);
      assert.deepEqual([engine.stats.textureBytes, engine.stats.bufferBytes], [textureBytes, bufferBytes]);
      const live = engine.createFont({ family: 'monospace', rasterizer, pageSize: 64 });
      const other = engine.createScene({ textCapacity: 1 });
      other.addText({ font: live, text: 'AB' });
      engine.render(other, camera);
      engine.destroy();
      assert.deepEqual([engine.stats.textureBytes, engine.stats.bufferBytes, engine.stats.targetBytes], [0, 0, 0]);
    } finally { rig.destroy(); }
  });
}
