import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addRenderGroup, createApp2D, type AppOptions2D, type TextApp2D } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { fakeRasterizer } from './text-fixtures.ts';

test('createApp2D needs no options and returns a ready scene without starting the loop', async () => {
  const gpu = installFakeWebGpu({ width: 96, height: 64 });
  try {
    const app = await createApp2D(gpu.canvas);
    try {
      assert.equal(app.engine.backend, 'webgpu');
      assert.equal(app.camera.zoom, 1);
      assert.ok(!('createFont' in app.engine) && !('addText' in app.scene));
      app.scene.addSprite({ texture: app.engine.createTexture({ width: 2, height: 2 }) });
      app.engine.render(app.scene, app.camera);
      assert.equal(app.engine.stats.visibleItems, 1);
    } finally { app.destroy(); }
    assert.ok(app.scene.destroyed);
  } finally { gpu.restore(); }
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`createApp2D ${backend} prepares declared variants and returns text methods on the engine and scene`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ width: 96, height: 64 }) : undefined;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl().gl, 96, 64).canvas;
    try {
      const app = await createApp2D(canvas, {
        backend, engine: { text: true }, scene: { textCapacity: 1, glyphCapacity: 8, blendModes: ['add'] },
        camera: { x: 8, y: 4, zoom: 2, pixelSnap: true },
      });
      try {
        const typed: TextApp2D = app;
        const { engine, scene, camera } = typed;
        assert.equal(engine.backend, backend);
        assert.deepEqual([camera.x, camera.y, camera.zoom, camera.pixelSnap], [8, 4, 2, true]);
        const font = engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
        scene.addText({ font, text: 'AV', size: 8 });
        engine.render(scene, camera);
        assert.ok(engine.stats.visibleItems > 0);
        assert.equal(engine.stats.lateCompiles, 0);
      } finally { app.destroy(); }
    } finally { gpu?.restore(); }
  });
}

test('createApp2D snapshots inherited options before its first await and ignores unrelated getters', async () => {
  const fake = createFakeGl(), canvas = new FakeCanvas(fake.gl);
  const reads: string[] = [];
  let x = 7;
  class Settings {
    get backend() { reads.push('backend'); return 'webgl2' as const; }
    get text() { reads.push('text'); return true as const; }
  }
  const engine = new Settings();
  Object.defineProperty(engine, 'other', { enumerable: true, get() { throw new Error('unrelated'); } });
  const scene = { get picking() { reads.push('picking'); return true; } };
  const camera = { get x() { reads.push('x'); return x; } };
  const pending = createApp2D(canvas.canvas, { engine, scene, camera });
  x = 20;
  assert.deepEqual(reads, ['backend', 'text', 'picking', 'x']);
  const app = await pending;
  try {
    assert.equal(app.camera.x, 7);
    assert.equal(typeof app.engine.createFont, 'function');
    assert.equal(app.scene.pick(0, 0), null);
    assert.deepEqual(reads, ['backend', 'text', 'picking', 'x']);
  } finally { app.destroy(); }
});

test('app.start waits for the current scene.ready, queues a frame and can be stopped', async t => {
  const fake = createFakeGl(), canvas = new FakeCanvas(fake.gl);
  const app = await createApp2D(canvas.canvas, { backend: 'webgl2' });
  const request = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  const cancel = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  t.after(() => {
    app.destroy();
    if (request) Object.defineProperty(globalThis, 'requestAnimationFrame', request);
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    if (cancel) Object.defineProperty(globalThis, 'cancelAnimationFrame', cancel);
    else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
  });
  const frames = new Map<number, FrameRequestCallback>();
  let scheduled = 0;
  globalThis.requestAnimationFrame = fn => { frames.set(++scheduled, fn); return scheduled; };
  globalThis.cancelAnimationFrame = id => { frames.delete(id); };
  const cancelled = app.start();
  app.stop();
  await cancelled;
  assert.equal(frames.size, 0);
  const first = app.scene.ready;
  const ticks: number[] = [];
  const opening = app.start((dt, time) => ticks.push(dt, time));
  addRenderGroup(app.scene);
  assert.notEqual(app.scene.ready, first);
  let ready = false;
  void app.scene.ready.then(() => { ready = true; });
  await opening;
  assert.ok(ready);
  assert.deepEqual(ticks, []);
  assert.equal(frames.size, 1);
  const frame = frames.get(scheduled)!;
  frames.delete(scheduled);
  frame(100);
  assert.deepEqual(ticks, [0, 0]);
  app.stop();
  assert.equal(frames.size, 0);
  await app.start();
  assert.equal(frames.size, 1);
  app.destroy();
  assert.equal(frames.size, 0);
  await assert.rejects(app.start(), /destroyed/);
  assert.equal(fake.live.size, 0);
  assert.equal(canvas.listeners, 0);
});

test('invalid app options and conflicting backends fail before requesting a context', async () => {
  const canvas = new FakeCanvas(createFakeGl().gl);
  for (const invalid of [null, 1, 'webgpu', []]) {
    await assert.rejects(createApp2D(canvas.canvas, invalid as never), /options must be an object/);
    for (const key of ['engine', 'scene', 'camera']) {
      await assert.rejects(createApp2D(canvas.canvas, { [key]: invalid }), new RegExp(key + ' must be an object'));
    }
  }
  await assert.rejects(createApp2D(canvas.canvas, { backend: 'webgl2', engine: { backend: 'webgl2' } }), /set backend only once/);
  assert.deepEqual(canvas.asked, []);
});

test('scene and camera errors release the engine', async () => {
  const fake = createFakeGl(), canvas = new FakeCanvas(fake.gl);
  const cases: [AppOptions2D, RegExp][] = [
    [{ scene: { spriteCapacity: -1 } }, /invalid sprite or line capacity/],
    [{ camera: { zoom: 0 } }, /positive zoom/],
  ];
  for (const [options, expected] of cases) {
    await assert.rejects(createApp2D(canvas.canvas, { backend: 'webgl2', ...options }), expected);
    assert.equal(fake.live.size, 0);
    assert.equal(canvas.listeners, 0);
    assert.deepEqual(fake.misuse, []);
  }
});

test('a scene.ready rejection releases the engine and the partially prepared scene', async () => {
  const faults = { compileError: undefined as string | undefined };
  const fake = createFakeGl(faults), canvas = new FakeCanvas(fake.gl);
  // The scene allocates its quad buffers before compiling its emission program. Allow all startup programs.
  const allocate = fake.gl.createBuffer;
  fake.gl.createBuffer = () => {
    faults.compileError = 'scene failure';
    return allocate();
  };
  await assert.rejects(createApp2D(canvas.canvas, { backend: 'webgl2', scene: { emission: true } }), /scene failure/);
  assert.equal(fake.live.size, 0);
  assert.equal(canvas.listeners, 0);
  assert.deepEqual(fake.misuse, []);
});
