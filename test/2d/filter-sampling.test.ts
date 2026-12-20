import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D } from '../../src/2d/index.ts';
import { createGroupLayer } from '../../src/2d/group-layer.ts';
import { filterGroup } from '../../src/2d/group-filters.ts';
import { effectTargets } from '../../src/2d/group-layer-hook.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' presents a filtered layer directly only for an unmodified one-to-one canvas copy', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const { gl } = createFakeGl();
    Object.assign(gl, { getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }) });
    try {
      const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl, 64, 48).canvas, { backend, transparent: true });
      try {
        engine.resize(64, 48);
        const layer = createGroupLayer(engine, { width: 64, height: 48 });
        const scene = engine.createScene({ clearColor: [0, 0, 0, 0] });
        const sprite = scene.addSprite({ texture: layer.texture });
        const camera = engine.createCamera({ x: 32, y: 24 });
        const target = engine.createRenderTarget(64, 48);
        const other = engine.createScene({ clearColor: [0, 0, 0, .1] });
        other.addSprite({ texture: layer.texture });
        await Promise.all([scene.ready, layer.ready, other.ready]);
        const effect = await filterGroup(engine, layer, [{ blur: 1 }]);
        layer.update();
        const check = (passes: number, output?: typeof target) => {
          engine.render(scene, camera, output);
          assert.equal(engine.stats.passCount, passes);
          assert.equal(engine.stats.lateCompiles, 0);
        };
        const before = engine.stats.targetBytes;
        check(1);
        check(1);
        assert.equal(engine.stats.targetBytes, before);
        sprite.visible = false; check(2);
        sprite.visible = true; check(1);
        const cover = scene.addSprite({ texture: target });
        check(2);
        sprite.layer = 1; check(2);
        cover.visible = false; check(1);
        cover.visible = true; check(2);
        cover.remove(); check(1);
        check(2, target);
        check(1);
        sprite.x = 1; check(2);
        sprite.x = 0; check(1);
        sprite.alpha = .75; check(2);
        sprite.alpha = 1; check(1);
        sprite.tint = 0xabcdef; check(2);
        sprite.tint = 0xffffff; check(1);
        sprite.flipY = true; check(2);
        sprite.flipY = false; check(1);
        camera.setView(32, 24, 2); check(2);
        camera.setView(32, 24, 1); check(1);
        engine.render(other, camera);
        assert.equal(engine.stats.passCount, 2);
        effect.remove();
        check(2);
        layer.update();
        check(2);
        const chain = await filterGroup(engine, layer, [
          { blur: 1 }, { colorMatrix: [0,1,0,0,0, 0,0,1,0,0, 1,0,0,0,0, 0,0,0,1,0] },
        ]);
        layer.update();
        check(2);
        chain.remove();
      } finally { engine.destroy(); }
    } finally { gpu?.restore(); }
  });

  test(backend + ' static batches follow the resolved layer across filters and retries', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const { gl } = createFakeGl();
    Object.assign(gl, { getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }) });
    try {
      const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl, 64, 48).canvas, { backend, transparent: true });
      const layer = createGroupLayer(engine, { width: 16, height: 16 });
      const scene = engine.createScene({ spriteCapacity: 2, batchTextures: true });
      const camera = engine.createCamera({ x: 32, y: 24 });
      const pixels = engine.createTexture({ width: 1, height: 1 });
      scene.addSprite({ texture: layer.texture, x: 8, y: 8, width: 16, height: 16 });
      scene.addSprite({ texture: pixels, x: 24, y: 8, width: 16, height: 16 });
      await Promise.all([scene.ready, layer.ready]);
      const target = effectTargets.get(engine)!.textures.get(layer.texture)!;
      const features = (scene as DrawScene).features!;
      function check(premultiplied: boolean) {
        engine.render(scene, camera);
        assert.equal(target.layer!.source, premultiplied ? target.layer!.scratch : undefined);
        assert.equal(features.items[0] & 32, premultiplied ? 32 : 0);
        assert.equal(features.items[1] & 32, 0);
        assert.equal(features.slotTextures[0], premultiplied ? target.layer!.scratch : target);
      }

      check(false);
      assert.equal(layer.update(), true);
      check(true);
      for (const filter of [{ colorMatrix: [0,1,0,0,0, 0,0,1,0,0, 1,0,0,0,0, 0,0,0,1,0] }, { blur: 2 }]) {
        const effect = await filterGroup(engine, layer, [filter]);
        assert.equal(layer.update(), true);
        if (gpu) {
          const device = gpu.device()!;
          const create = device.createBindGroup.bind(device);
          let attempts = 0;
          device.createBindGroup = descriptor => {
            if (descriptor.label === '2d batch textures' && ++attempts === 1) throw new Error('injected bind error');
            return create(descriptor);
          };
          try {
            assert.throws(() => engine.render(scene, camera), /injected bind error/);
            check(false);
            assert.equal(attempts, 2);
          } finally {
            device.createBindGroup = create;
          }
        }
        check(false);
        effect.remove();
        check(false);
        assert.equal(layer.update(), true);
        check(true);
        assert.equal(layer.update(), false);
      }
      engine.destroy();
    } finally { gpu?.restore(); }
  });
}
