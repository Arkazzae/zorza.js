import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D, createGroupLayer, createLayerMask, filterGroup } from '../../src/2d/index.ts';
import { steps } from '../../src/2d/group-filters.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const matrix = [0,1,0,0,0, 0,0,1,0,0, 1,0,0,0,0, 0,0,0,1,0];

test('a failed WebGL displacement pass restores nearest sampling before the next draw', async () => {
  const fake = createFakeGl(), { gl } = fake;
  Object.assign(gl, { getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }) });
  const engine = await createEngine2D(new FakeCanvas(gl, 32, 32).canvas, { backend: 'webgl2', transparent: true });
  try {
    const nearest = fake.named('bindSampler').find(c => c[1] === 0)![2];
    const layer = createGroupLayer(engine, { width: 8, height: 8 });
    const map = engine.createTexture({ width: 8, height: 8, format: 'rg8' });
    await layer.ready;
    const effect = await filterGroup(engine, layer, [{ displacement: map, scale: [2, 1] }]);
    const draw = gl.drawArrays;
    fake.calls.length = 0;
    gl.drawArrays = () => { throw new Error('injected displacement failure'); };
    try { assert.throws(() => layer.update(), /injected displacement/); }
    finally { gl.drawArrays = draw; }
    assert.notEqual(fake.named('bindSampler')[0][2], nearest);
    assert.equal(fake.named('bindSampler').at(-1)![2], nearest);
    assert.equal(fake.named('activeTexture').at(-1)![1], gl.TEXTURE0);
    assert.equal(layer.update(), true);
    assert.equal(layer.update(), false);
    assert.equal(fake.named('bindFramebuffer').at(-1)![2], null);
    effect.remove();
    layer.remove();
    engine.destroyTexture(map);
  } finally { engine.destroy(); }
});

test('filter steps use the values they validated even with accessors', () => {
  const target = { width: 8, height: 8, users: 0 };
  const values = Array(20).fill(0);
  let blurReads = 0, coefficientReads = 0;
  Object.defineProperty(values, 4, { get() { return ++coefficientReads === 1 ? 0.5 : NaN; } });
  const filters = [{ get blur() { return ++blurReads === 1 ? 3 : 0; } }, { colorMatrix: values }];
  const [horizontal, vertical, matrix] = steps(filters, new Map(), target);
  assert.equal(blurReads, 1);
  assert.equal(coefficientReads, 1);
  assert.equal(horizontal.data[0], 3);
  assert.equal(vertical.data[1], 3);
  assert.equal(matrix.data[16], 0.5);
});

test('filter steps process every indexed entry even with a custom iterator', () => {
  const filters = [{ blur: 2 }];
  Object.defineProperty(filters, Symbol.iterator, { value() { throw new Error('unexpected iterator'); } });
  const target = { width: 8, height: 8, users: 0 };
  assert.equal(steps(filters, new Map(), target).length, 2);
});

test('displacement snapshots both scales and the fixed texel extent', () => {
  const target = { width: 73, height: 29, users: 0 };
  const map = { ...target, format: 'rg8' as const };
  let reads = 0;
  const filter = { displacement: map, get scale() { reads++; return [2.75, -1.5] as const; } };
  const [offset] = steps([filter], new Map([[map, map]]), target);
  assert.equal(reads, 1);
  assert.deepEqual([...offset.data.slice(0, 4)], [2.75, -1.5, 73, 29]);
});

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
  test(backend + ' filter getters cannot replace or free another preparation', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const { gl } = createFakeGl();
    Object.assign(gl, { getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }) });
    try {
      const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl, 32, 32).canvas, { backend, transparent: true });
      try {
        const layer = createGroupLayer(engine, { width: 8, height: 8 });
        await layer.ready;
        const before = engine.stats.targetBytes;
        const discarded = engine.createTexture({ width: 8, height: 8, format: 'rg8' });
        await assert.rejects(filterGroup(engine, layer, [
          { displacement: discarded, scale: [1, 1] },
          { get blur() { engine.destroyTexture(discarded); return 1; } },
        ]), /rg8/);
        assert.equal(engine.stats.targetBytes, before);
        let nested!: ReturnType<typeof filterGroup>;
        const owner = [{ blur: 1 }];
        await assert.rejects(filterGroup(engine, layer, [{
          get blur() {
            nested = filterGroup(engine, layer, owner);
            return 2;
          },
        }]), /free transparent layer/);
        const installed = await nested;
        await assert.rejects(filterGroup(engine, layer, owner), /free transparent layer/);
        installed.remove();
        assert.equal(engine.stats.targetBytes, before);
        layer.remove();
      } finally { engine.destroy(); }
    } finally { gpu?.restore(); }
  });

  for (const action of ['retry', 'destroy'] as const) test(backend + ' filter preparation supports ' + action, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const fake = createFakeGl(), { gl } = fake;
    Object.assign(gl, { getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }) });
    const canvas = gpu?.canvas ?? new FakeCanvas(gl, 64, 48).canvas;
    try {
      const engine = await createEngine2D(canvas, { backend, transparent: true });
      try {
        const layer = createGroupLayer(engine, { width: 8, height: 8 });
        await layer.ready;
        const before = engine.stats.targetBytes;
        const device = gpu?.device(), compile = device?.createRenderPipelineAsync;
        const status = gl.getProgramParameter;
        if (action === 'destroy') {
          const pending = filterGroup(engine, layer, [{ blur: 1 }]);
          engine.destroy();
          await assert.rejects(pending, /destroyed/);
          assert.deepEqual(gpu?.misuse ?? fake.misuse, []);
          assert.equal(gpu?.live.size ?? fake.live.size, 0);
          return;
        }
        if (device) device.createRenderPipelineAsync = async () => { throw new Error('injected filter error'); };
        else gl.getProgramParameter = () => false;
        try { await assert.rejects(filterGroup(engine, layer, [{ blur: 1 }])); }
        finally {
          if (device) device.createRenderPipelineAsync = compile!;
          else gl.getProgramParameter = status;
        }
        assert.equal(engine.stats.targetBytes, before);
        const retry = await filterGroup(engine, layer, [{ blur: 1 }]);
        assert.equal(layer.update(), true);
        retry.remove();
        assert.equal(engine.stats.targetBytes, before);
        layer.remove();
      } finally { engine.destroy(); }
    } finally { gpu?.restore(); }
  });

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
      assert.equal(engine.stats.targetBytes, before + (gpu ? 0 : 32 * 16 * 4));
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
      assert.equal(engine.stats.targetBytes, before + (gpu ? 0 : 32 * 16 * 4));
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
