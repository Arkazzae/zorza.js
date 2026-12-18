import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addTiledSprite, createEngine2D, tiledSpriteHook } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' tiled sprite wraps before packing and releases its only slot and texture', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    try {
      const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl().gl, 64, 48).canvas;
      const engine = await createEngine2D(canvas, { backend, spriteHooks: [tiledSpriteHook] });
      try {
        const texture = engine.createTexture({ width: 32, height: 32, filter: 'nearest' });
        const scene = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
        const region = { x: 7, y: 9, width: 5, height: 3 };
        const options = { texture, region, width: 64, height: 48, offsetX: -1, offsetY: 4 };
        assert.throws(() => addTiledSprite(scene, { ...options, region: { ...region, x: 28 } }), /region/);
        for (const width of [0, -1, 1.5, 65537, Infinity]) {
          assert.throws(() => addTiledSprite(scene, { ...options, width }), /dimensions/);
        }
        assert.throws(() => addTiledSprite(scene, { ...options, offsetY: 0.5 }), /offsets/);
        const sky = addTiledSprite(scene, options);
        await scene.ready;
        assert.deepEqual(sky.sprite.params.rect, [7, 9, 5, 3]);
        assert.deepEqual(sky.sprite.params.panel, [64, 48, 4, 1]);
        sky.setOffset(Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER);
        assert.throws(() => sky.setOffset(2 ** 53, 0), /offsets/);
        assert.deepEqual(sky.sprite.params.panel, [64, 48, 1, 2]);
        assert.throws(() => engine.destroyTexture(texture), /referenced/);
        sky.remove();
        const next = addTiledSprite(scene, { texture, width: 1, height: 1 });
        sky.remove();
        assert.throws(() => sky.setOffset(1, 2), /removed/);
        assert.deepEqual(next.sprite.params.panel, [1, 1, 0, 0]);
        next.sprite.remove();
        engine.destroyTexture(texture);
      } finally { engine.destroy(); }
    } finally { gpu?.restore(); }
  });
}
