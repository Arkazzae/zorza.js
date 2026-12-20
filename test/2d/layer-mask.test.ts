import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D } from '../../src/2d/index.ts';
import { createLayerMask } from '../../src/2d/layer-mask.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

function open() {
  const { gl } = createFakeGl();
  Object.assign(gl, { getContextAttributes: () => ({ alpha: true, premultipliedAlpha: true }) });
  return createEngine2D(new FakeCanvas(gl).canvas, { backend: 'webgl2', transparent: true });
}

const pose = { x: 4, y: 3, width: 8, height: 6 };

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' mask reuses only a completed pass with matching pose and texture revisions', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const fake = createFakeGl(), { gl } = fake;
    Object.assign(gl, { getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }) });
    try {
      const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl).canvas, { backend, transparent: true });
      try {
        const device = gpu?.device(), pixel = Uint8Array.of(0, 0, 255, 255);
        const source = engine.createTexture({ width: 8, height: 8 });
        const alpha = engine.createTexture({ width: 1, height: 1 });
        let draws = 0, interrupt = false;
        const count = () => {
          if (interrupt) throw new Error('injected mask failure');
          draws++;
        };
        if (device) {
          const compile = device.createRenderPipelineAsync.bind(device);
          device.createRenderPipelineAsync = async d => Object.assign(await compile(d), { getBindGroupLayout: () => ({}) });
          const submit = device.queue.submit.bind(device.queue);
          device.queue.submit = commands => { count(); submit(commands); };
        } else gl.drawArrays = count;
        const beforeMask = engine.stats.targetBytes;
        const mask = await createLayerMask(engine, source, { ...pose, mask: alpha });
        const refresh = () => {
          const before = draws;
          mask.update();
          assert.equal(draws, before + 1);
          mask.update();
          assert.equal(draws, before + 1, 'unchanged mask needs no pass');
        };
        refresh();
        mask.x += 1;
        refresh();
        mask.rotation = .3;
        refresh();
        mask.inverse = true;
        refresh();
        for (const texture of [source, alpha, mask.texture]) {
          engine.writeTextureRegion(texture, { x: 0, y: 0, width: 1, height: 1 }, pixel);
          refresh();
        }
        interrupt = true;
        mask.width = 3;
        assert.throws(() => mask.update(), /injected mask/);
        interrupt = false;
        refresh();
        engine.resize(8, 8);
        const scene = engine.createScene(), camera = engine.createCamera({ x: 4, y: 4 });
        await scene.ready;
        scene.addSprite({ texture: source, alpha: .5 });
        const beforeReject = draws;
        assert.throws(() => engine.render(scene, camera, mask.texture), /expected a render target/);
        assert.throws(() => engine.resizeRenderTarget(mask.texture, 4, 4), /expected a render target/);
        mask.update();
        assert.equal(draws, beforeReject);
        assert.equal(engine.stats.targetBytes, beforeMask + 8 * 8 * 4);
        engine.writeTexture(mask.texture, new Uint8Array(8 * 8 * 4));
        refresh();
        const target = engine.createRenderTarget(8, 8);
        engine.render(scene, camera, target);
        assert.equal(engine.stats.passCount, 2);
        engine.resizeRenderTarget(target, 4, 4);
        engine.destroyTexture(target);
        const final = engine.createScene();
        const display = final.addSprite({ texture: mask.texture });
        await final.ready;
        const check = (passes: number) => {
          engine.render(final, camera);
          assert.equal(engine.stats.passCount, passes);
        };
        check(1);
        display.texture = source; check(2);
        display.texture = mask.texture; check(1);
        display.alpha = .75; check(2);
        display.alpha = 1; check(1);
        display.remove();
        const beforeRemove = engine.stats.targetBytes;
        mask.remove();
        assert.equal(engine.stats.targetBytes, beforeRemove - 8 * 8 * 4);
      } finally { engine.destroy(); }
      assert.deepEqual(gpu?.misuse ?? fake.misuse, []);
    } finally { gpu?.restore(); }
  });
}

test('layer masks retain their inputs, reuse a single output and release after consumers', async () => {
  const engine = await open();
  const source = engine.createRenderTarget(16, 8);
  const alpha = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([0, 0, 0, 128]) });
  const before = engine.stats.targetBytes;
  const mask = await createLayerMask(engine, source, { ...pose, mask: alpha });
  const scene = engine.createScene();
  const sprite = scene.addSprite({ texture: mask.texture });
  assert.throws(() => engine.destroyTexture(source), /referenced/);
  assert.throws(() => engine.destroyTexture(alpha), /referenced/);
  assert.throws(() => mask.remove(), /referenced/);
  mask.update();
  mask.inverse = true;
  mask.rotation = Math.PI / 3;
  mask.x++;
  mask.update();
  assert.equal(engine.stats.targetBytes, before + 16 * 8 * 4);
  sprite.remove();
  mask.remove();
  mask.remove();
  assert.equal(engine.stats.targetBytes, before);
  assert.throws(() => mask.update(), /removed/);
  engine.destroyTexture(alpha);
  engine.destroyTexture(source);
  engine.destroy();
});

test('layer mask validates pose and ownership before allocating and checks size after resize', async () => {
  const engine = await open();
  const source = engine.createRenderTarget(16, 8);
  const before = engine.stats.targetBytes;
  await assert.rejects(createLayerMask(engine, source, { ...pose, width: 0, mask: 'rect' }), /pose/);
  await assert.rejects(createLayerMask(engine, source, { ...pose, mask: { ...source } }), /RGBA/);
  assert.equal(engine.stats.targetBytes, before);
  const mask = await createLayerMask(engine, source, { ...pose, mask: 'ellipse' });
  mask.x = NaN;
  assert.throws(() => mask.update(), /pose/);
  mask.x = 1;
  engine.resizeRenderTarget(source, 8, 8);
  assert.throws(() => mask.update(), /size/);
  engine.resizeRenderTarget(source, 16, 8);
  mask.update();
  engine.destroy();
  mask.remove();
});
