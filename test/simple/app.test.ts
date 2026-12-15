import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../src/simple/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

test('a selector starts a lit scene, updates the same camera and rotates boxes by elapsed seconds', async t => {
  const gpu = installFakeWebGpu();
  t.after(() => gpu.restore());
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    querySelector: (selector: string) => selector === '#canvas' ? gpu.canvas : null,
  } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  await assert.rejects(createApp('#missing'), /canvas/);
  const app = await createApp('#canvas', { background: '#ff8000', fixedDt: 0.25 });
  t.after(() => app.destroy());
  const { scene, engine } = app;
  assert.equal(engine.backend, 'webgpu');
  assert.ok(Math.abs(scene.clearColor[1] - 0.21586) < 1e-5);
  const cube = app.box({ color: '#ff5533', size: 1 });
  const first = scene.slotOf(cube.handle);
  assert.ok(Math.abs(scene.internal.dynamic.tint[first * 4 + 1] - 0.090842) < 1e-5);
  app.sun();
  app.sun({ direction: [-1, -1, 0], intensity: 1.5 });
  assert.equal(scene.internal.lights.directionalCount, 1);
  const camera = app.camera({ position: [3, 2, 4] });
  assert.equal(app.camera({ target: [0, 0, 0] }), camera);
  assert.deepEqual([...camera.position], [3, 2, 4]);
  app.loop(dt => cube.rotateY(dt));
  gpu.stepFrame(0);
  assert.equal(engine.stats.triangles, 12);
  const floor = app.box({ size: [4, 0.5, 2], position: [0, -1, 0], color: 0x0080ff });
  const slot = scene.slotOf(floor.handle);
  assert.deepEqual([...scene.transforms.slice(slot * 8, slot * 8 + 4)], [0, -1, 0, 4]);
  assert.deepEqual([...scene.stretch.slice(slot * 4, slot * 4 + 3)], [1, 0.125, 0.5]);
  cube.setPosition(0, 1, 0);
  gpu.stepFrame(16);
  assert.equal(scene.transforms[first * 8 + 1], 1);
  assert.ok(Math.abs(scene.transforms[first * 8 + 5] - Math.sin(0.25)) < 1e-6);
  floor.remove();
  assert.equal(scene.isAlive(floor.handle), false);
  app.stop();
  assert.equal(gpu.pendingFrames(), 0);
  app.loop();
  app.loop(() => app.destroy());
  assert.equal(gpu.pendingFrames(), 1);
  gpu.stepFrame(32);
  assert.equal(gpu.pendingFrames(), 0);
  assert.equal(engine.destroyed, true);
  assert.equal(gpu.live.size, 0);
  assert.deepEqual(gpu.misuse, []);
});

test('canvas and window resizing honour the tier cap and release their listeners', async t => {
  const gpu = installFakeWebGpu();
  t.after(() => gpu.restore());
  const win = Object.assign(new EventTarget(), { devicePixelRatio: 3 });
  const canvas = Object.assign(gpu.canvas, { ownerDocument: { defaultView: win }, clientWidth: 120, clientHeight: 80 });
  let resize: (() => void) | undefined;
  class Observer {
    constructor(callback: () => void) { resize = callback; }
    observe(target: Element) { assert.equal(target, canvas); }
    disconnect() { resize = undefined; }
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: Observer });
  t.after(() => { Reflect.deleteProperty(globalThis, 'ResizeObserver'); });
  const app = await createApp(canvas, { tier: 'high' });
  t.after(() => app.destroy());
  assert.deepEqual([canvas.width, canvas.height], [240, 160]);
  canvas.clientWidth = 100;
  resize!();
  assert.equal(canvas.width, 200);
  win.devicePixelRatio = 1;
  win.dispatchEvent(new Event('resize'));
  assert.equal(canvas.width, 100);
  app.destroy();
  assert.equal(resize, undefined);
  assert.equal(gpu.live.size, 0);
});

test('an unsized canvas stays stable and a failed observer setup releases the engine', async t => {
  const gpu = installFakeWebGpu();
  t.after(() => gpu.restore());
  const canvas = gpu.canvas;
  Object.defineProperties(canvas, {
    ownerDocument: { value: { defaultView: Object.assign(new EventTarget(), { devicePixelRatio: 2 }) } },
    clientWidth: { get: () => canvas.width }, clientHeight: { get: () => canvas.height },
  });
  const app = await createApp(canvas, { autoResize: false });
  app.resize();
  assert.deepEqual([canvas.width, canvas.height], [64, 48]);
  app.destroy();
  class Observer {
    observe() { throw new Error('observe failed'); }
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: Observer });
  t.after(() => { Reflect.deleteProperty(globalThis, 'ResizeObserver'); });
  await assert.rejects(createApp(canvas), /observe failed/);
  assert.equal(gpu.contextConfigured(), false);
  assert.equal(gpu.live.size, 0);
});

test('WebGL 2 draws the box and rejects invalid settings before they change the scene', async () => {
  const fake = createFakeGl(), canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
  await assert.rejects(createApp(canvas, { background: 'wrong' }), /colour/);
  const app = await createApp(canvas, { backend: 'webgl2' });
  try {
    assert.throws(() => app.box({ color: '#00' }), /colour/);
    assert.throws(() => app.box({ size: [1, 0, 2] }), /positive/);
    assert.equal(app.scene.instancesAlive, 0);
    assert.throws(() => app.sun({ intensity: -1 }), /intensity/);
    assert.throws(() => app.sun({ direction: [0, 0, 0] }), /direction/);
    assert.throws(() => app.camera({ position: [NaN, 0, 0] }), /finite/);
    const box = app.box();
    assert.throws(() => box.rotateY(NaN), /finite/);
    box.rotateY(0.5);
    app.sun();
    app.engine.frame(app.scene, app.camera(), 0);
    assert.equal(app.engine.stats.triangles, 12);
  } finally {
    app.destroy();
  }
  assert.equal(fake.live.size, 0);
});

test('JavaScript helpers validate float32 storage and complete triples before changing a live scene', async t => {
  const gpu = installFakeWebGpu();
  t.after(() => gpu.restore());
  for (const options of [null, [], 42, { autoResize: 'false' }]) {
    await assert.rejects(createApp(gpu.canvas, options as never), { name: 'EngineError' });
  }
  assert.equal(gpu.live.size, 0);
  const app = await createApp(gpu.canvas);
  t.after(() => app.destroy());
  const invalid = (fn: () => void) => assert.throws(fn, { name: 'EngineError' });
  for (const value of [null, false, 1, [], 'blue']) {
    invalid(() => app.box(value as never));
    invalid(() => app.sun(value as never));
    invalid(() => app.camera(value as never));
    invalid(() => app.loop(value as never));
  }
  assert.equal(gpu.pendingFrames(), 0);

  const camera = app.camera();
  const prior = [...camera.position];
  app.sun();
  const lights = app.scene.internal.lights.f32;
  const before = lights.slice();
  for (const vector of [null, false, '123', [1, 2], [1, 2, 3, 4], [1, , 3], [1, '2', 3], [1, 2, 1e60]]) {
    invalid(() => app.box({ position: vector as never }));
    invalid(() => app.sun({ direction: vector as never }));
    invalid(() => app.camera({ position: [1, 2, 3], target: vector as never }));
  }
  for (const size of [null, '123', Number.MIN_VALUE, 1e60, [1, 2, 3, 4], [1, 2, Number.MIN_VALUE], [1e-30, 1e30, 1]]) {
    invalid(() => app.box({ size: size as never }));
  }
  invalid(() => app.sun({ direction: [1e-200, 0, 0] }));
  for (const intensity of [1e60, Infinity, NaN, true, '2', null]) invalid(() => app.sun({ intensity: intensity as never }));
  assert.deepEqual(lights, before);
  assert.deepEqual([...camera.position], prior);
  assert.equal(app.scene.instancesAlive, 0);

  const cube = app.box();
  const slot = app.scene.slotOf(cube.handle);
  cube.rotateY(0.25);
  for (const angle of [null, true, '2', Infinity, 1e60]) invalid(() => cube.rotateY(angle as never));
  invalid(() => cube.setPosition(1, 2, 1e60));
  cube.rotateY(0.25);
  const pose = app.scene.transforms.subarray(slot * 8, slot * 8 + 8);
  assert.deepEqual([...pose.slice(0, 4)], [0, 0, 0, 1]);
  assert.equal(pose[5], Math.fround(Math.sin(0.25)));
  cube.rotateY(2e38);
  invalid(() => cube.rotateY(2e38));
  cube.rotateY(-2e38);
  assert.equal(pose[5], 0);
});
