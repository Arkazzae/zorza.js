import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addTiledSprite, createEngine2D, tiledSpriteHook } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

test('tiled offsets skip equivalent WebGPU uploads but retry a failed write', async () => {
  const gpu = installFakeWebGpu({ timestamps: false });
  try {
    const engine = await createEngine2D(gpu.canvas, { backend: 'webgpu', spriteHooks: [tiledSpriteHook] });
    try {
      const texture = engine.createTexture({ width: 7, height: 5 });
      const scene = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
      const sky = addTiledSprite(scene, { texture, width: 32, height: 16, offsetX: -7, offsetY: -10 });
      await scene.ready;
      const queue = gpu.device()!.queue, write = queue.writeBuffer.bind(queue);
      let writes = 0;
      queue.writeBuffer = (buffer, offset, data) => {
        writes++;
        if (writes === 1) throw new Error('injected hook write failure');
        write(buffer, offset, data);
      };
      sky.setOffset(0, 0);
      sky.setOffset(-14, 5);
      assert.equal(writes, 0);
      assert.deepEqual(sky.sprite.params.panel, [32, 16, 0, 0]);
      assert.throws(() => sky.setOffset(1, -2), /hook write failure/);
      sky.setOffset(8, 3);
      sky.setOffset(-6, -7);
      assert.equal(writes, 2);
      assert.deepEqual(sky.sprite.params.panel, [32, 16, 1, 3]);
      sky.remove();
      assert.throws(() => sky.setOffset(1, 3), /removed/);
    } finally { engine.destroy(); }
  } finally { gpu.restore(); }
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' hit masks follow repeated atlas texels, scrolling, scale and flips', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    try {
      const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl().gl, 64, 48).canvas;
      const engine = await createEngine2D(canvas, { backend, spriteHooks: [tiledSpriteHook] });
      try {
        const scene = engine.createScene({ spriteCapacity: 1, lineCapacity: 0, picking: true });
        const texture = engine.createTexture({ width: 5, height: 4 });
        const sky = addTiledSprite(scene, { texture, region: { x: 1, y: 1, width: 3, height: 2 },
          x: 2, y: 3, scale: 2, width: 7, height: 4 });
        await scene.ready;
        const mask = new Uint8Array(5 * 4 * 4);
        mask[4 * (1 * 5 + 2) + 3] = 255;
        scene.setHitMask(texture, mask);
        const hits = [null] as (typeof sky.sprite | null)[];
        function check(x: number, y: number, hit: boolean) {
          const px = 2 + 2 * x, py = 3 + 2 * y;
          assert.ok(scene.pick(px, py) === (hit ? sky.sprite : null), 'point ' + x + ',' + y);
          assert.equal(scene.pickAll(px, py, hits), Number(hit));
        }
        check(1.5, 0.5, true);
        check(4.5, 2.5, true);
        check(2.5, 0.5, false);
        sky.setOffset(-1, 1);
        check(1.5, 0.5, false);
        check(2.5, 1.5, true);
        check(5.5, 3.5, true);
        sky.sprite.flipX = sky.sprite.flipY = true;
        check(1.5, 0.5, true);
        check(4, 2, true);
        check(1.5, 1.5, false);
        check(5.5, 3.5, false);
        sky.remove();
        const plain = scene.addSprite({ texture, width: 5, height: 4 });
        assert.ok(scene.pick(2.5, 1.5) === plain);
        assert.equal(scene.pick(1.5, 1.5), null);
      } finally { engine.destroy(); }
    } finally { gpu?.restore(); }
  });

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
