import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D } from '../../src/2d/index.ts';
import { createGroupLayer } from '../../src/2d/group-layer.ts';
import { createLayerMask } from '../../src/2d/layer-mask.ts';
import { filterGroup, steps } from '../../src/2d/group-filters.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const matrix = [0,1,0,0,0, 0,0,1,0,0, 1,0,0,0,0, 0,0,0,1,0];

test('filter steps snapshot row-major coefficients and run in order', () => {
  const values = Array.from({ length: 20 }, (_, i) => i);
  const target = { width: 8, height: 8, users: 0 };
  const chain = steps([{ blur: 2 }, { colorMatrix: values }], new Map(), target);
  values.fill(0);
  assert.deepEqual(chain.map(s => s.kind), ['blur', 'blur', 'matrix']);
  assert.deepEqual(chain.map(s => [...s.data.slice(0, 2)]), [[2,0],[0,2],[0,5]]);
  assert.deepEqual([...chain[2].data.slice(16)], [4,9,14,19]);
  for (const blur of [0, NaN, 0.1, 65]) assert.throws(() => steps([{ blur }], new Map(), target), /spacing/);
  assert.throws(() => steps([{ colorMatrix: [1] }], new Map(), target), /rows/);
  assert.throws(() => steps([{ colorMatrix: Array(20).fill(Infinity) }], new Map(), target), /finite/);
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' filters retain displacement and release intermediates', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const { gl } = createFakeGl();
    Object.assign(gl, { getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }) });
    const canvas = gpu?.canvas ?? new FakeCanvas(gl, 64, 48).canvas;
    try {
      const engine = await createEngine2D(canvas, { backend, transparent: true });
      const scene = engine.createScene({ spriteCapacity: 1 });
      const layer = createGroupLayer(engine, { width: 32, height: 16 });
      await Promise.all([scene.ready, layer.ready]);
      const map = engine.createTexture({ width: 32, height: 16, format: 'rg8' });
      const pixels = new Uint8Array(32 * 16 * 2);
      await assert.rejects(filterGroup(engine, layer, [{ displacement: layer.texture, scale: [1,1] }]), /rg8/);
      const other = engine.createRenderTarget(32, 16);
      await assert.rejects(filterGroup(engine, layer, [{ displacement: other, scale: [1,1] }]), /rg8/);
      engine.destroyTexture(other);
      const before = engine.stats.targetBytes;
      const single = await filterGroup(engine, layer, [{ colorMatrix: matrix }]);
      assert.equal(engine.stats.targetBytes, before);
      assert.throws(() => engine.resizeRenderTarget(layer.texture, 4, 4), /filters/);
      await assert.rejects(filterGroup(engine, layer, [{ blur: 1 }]), /free transparent/);
      single.remove();
      const effect = await filterGroup(engine, layer, [{ blur: 1 }, { colorMatrix: matrix }, { displacement: map, scale: [4, -4] }]);
      assert.equal(effect.passes, 4);
      assert.equal(engine.stats.targetBytes, before + 32 * 16 * 4);
      assert.throws(() => engine.destroyTexture(map), /referenced/);
      assert.throws(() => engine.resizeRenderTarget(layer.texture, 4, 4), /filters/);
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      engine.writeTexture(map, pixels.fill(255));
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      engine.writeTextureRegion(map, { x: 2, y: 1, width: 1, height: 1 }, Uint8Array.of(0, 0));
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      if (backend === 'webgl2') {
        const mask = await createLayerMask(engine, layer.texture, { mask: 'ellipse', x: 16, y: 8, width: 18, height: 8 });
        mask.update();
        assert.throws(() => layer.remove(), /referenced/);
        mask.remove();
      }
      effect.remove();
      effect.remove();
      assert.equal(engine.stats.targetBytes, before);
      assert.equal(layer.update(), true);
      engine.writeTexture(map, pixels);
      assert.equal(layer.update(), false);
      const second = engine.createTexture({ width: 32, height: 16, format: 'rg8' });
      const again = await filterGroup(engine, layer, [second, map, second].map(displacement =>
        ({ displacement, scale: [1, 1] as const })));
      effect.remove();
      assert.equal(layer.update(), true);
      for (const input of [map, second]) {
        engine.writeTexture(input, pixels);
        assert.equal(layer.update(), true);
        assert.equal(layer.update(), false);
      }
      again.remove();
      engine.destroyTexture(second);
      engine.destroyTexture(map);
      layer.remove();
      engine.destroy();
    } finally { gpu?.restore(); }
  });
}
