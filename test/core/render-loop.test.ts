import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh, createEngine, createRenderLoop, onResize } from '../../src/index.ts';
import { createEngine2D, createRenderLoop as createLoop2D } from '../../src/2d/index.ts';
import { appControls } from '../../src/core/app-controls.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

function frames(t: TestContext) {
  const pending = new Map<number, FrameRequestCallback>();
  let next = 0;
  for (const name of ['requestAnimationFrame', 'cancelAnimationFrame'] as const) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, name, saved);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  globalThis.requestAnimationFrame = draw => { pending.set(next, draw); return next++; };
  globalThis.cancelAnimationFrame = id => { pending.delete(id); };
  return {
    idle() { assert.equal(pending.size, 0); },
    step(now: number) {
      assert.equal(pending.size, 1);
      const [id, draw] = pending.entries().next().value!;
      pending.delete(id);
      draw(now);
    },
  };
}

function canvas() { return new FakeCanvas(createFakeGl().gl, 64, 48).canvas; }

function preparation() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

test('an app waits for the latest preparation and only the most recent start can draw', async t => {
  const raf = frames(t);
  const first = preparation(), second = preparation();
  let ready = first.promise, draws = 0;
  const app = appControls({ lost: false, render() { draws++; }, destroy() {} }, { destroyed: false }, {}, () => ready);
  const old = app.start(() => assert.fail('superseded'));
  const steps: number[] = [];
  const current = app.start(dt => steps.push(dt));
  ready = second.promise;
  first.resolve();
  await old;
  raf.idle();
  second.resolve();
  await current;
  assert.equal(draws, 0);
  raf.step(10);
  raf.step(26);
  app.stop();
  await app.start(dt => steps.push(dt));
  raf.step(999);
  app.destroy();
  raf.idle();
  assert.deepEqual(steps, [0, 0.016, 0]);
  assert.equal(draws, 3);
});

test('stop, rejection and destroy during preparation leave no app frame queued', async t => {
  const raf = frames(t);
  let releases = 0;
  const engine = { lost: false, render() { assert.fail(); }, destroy() { releases++; } };
  let preparing = preparation();
  const app = appControls(engine, { destroyed: false }, {}, () => preparing.promise);
  const stopped = app.start();
  app.stop();
  preparing.resolve();
  await stopped;
  raf.idle();
  preparing = preparation();
  const rejected = app.start();
  preparing.reject(new Error('compile'));
  await assert.rejects(rejected, /compile/);
  raf.idle();
  preparing = preparation();
  const last = app.start();
  app.destroy();
  app.destroy();
  preparing.resolve();
  await last;
  assert.equal(releases, 1);
  await assert.rejects(app.start(), /destroyed/);
  raf.idle();
});

test('a still follows 3D layout and DPR changes exactly once until stopped', async t => {
  const raf = frames(t), element = canvas();
  Object.assign(element, {
    hasAttribute: () => false, removeAttribute() {}, style: {},
    getBoundingClientRect: () => ({ width: 64, height: 48 }),
  });
  let observe!: ResizeObserverCallback;
  for (const [name, value] of Object.entries({
    HTMLCanvasElement: FakeCanvas, getComputedStyle: () => ({}),
    ResizeObserver: class {
      constructor(callback: ResizeObserverCallback) { observe = callback; }
      observe() {}
      disconnect() {}
    },
  })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => saved ? void Object.defineProperty(globalThis, name, saved) : void Reflect.deleteProperty(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  const engine = await createEngine(element, { backend: 'webgl2', tier: 'high', onError() {} });
  t.after(() => engine.destroy());
  const mesh = buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  const scene = await engine.createScene({ meshes: [mesh] });
  const widths: number[] = [];
  const loop = createRenderLoop(engine, scene, engine.createCamera(), dt => {
    assert.equal(dt, 0);
    widths.push(element.width);
  });
  const resize = (width: number, ratio = 1) => {
    const box = (k: number) => [{ inlineSize: width * k, blockSize: 48 * k }];
    observe([{
      target: element, borderBoxSize: box(1), contentRect: { width, height: 48 } as DOMRectReadOnly,
      contentBoxSize: box(1), devicePixelContentBoxSize: box(ratio),
    }], {} as ResizeObserver);
  };
  resize(80);
  raf.idle();
  loop.invalidate();
  raf.step(0);
  raf.idle();
  resize(80);
  raf.idle();
  resize(0);
  raf.idle();
  resize(100);
  resize(120);
  assert.equal(element.width, 80);
  raf.step(10000);
  raf.idle();
  resize(120, 2);
  raf.step(30000);
  raf.idle();
  const off = onResize(engine, loop.invalidate);
  raf.step(31000);
  resize(140);
  raf.step(32000);
  raf.idle();
  off();
  loop.stop();
  resize(160);
  raf.idle();
  loop.invalidate();
  raf.step(33000);
  engine.resize(200, 80, 1);
  raf.step(34000);
  resize(180);
  raf.idle();
  assert.deepEqual(widths, [80, 120, 240, 240, 140, 160, 200]);
  loop.start();
  element.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
  raf.step(35000);
  loop.start();
  raf.idle();
  assert.equal(widths.length, 7);
});

test('a failing resize listener does not hide a new size from a still or another listener', async t => {
  const raf = frames(t), engine = await createEngine2D(canvas(), { backend: 'webgl2' });
  t.after(() => engine.destroy());
  const loop = createRenderLoop(engine, engine.createScene(), engine.createCamera());
  let last = 0;
  onResize(engine, width => { if (width === 120) throw new Error('layout'); });
  onResize(engine, width => { last = width; });
  loop.invalidate();
  raf.step(0);
  assert.throws(() => engine.resize(120, 64), /layout/);
  assert.equal(last, 120);
  raf.step(5000);
  engine.resize(120, 64);
  raf.idle();
  loop.stop();
  engine.resize(140, 64);
  raf.idle();
});

test('2D coalesces requests, promotes a still to a running frame and excludes pauses', async t => {
  assert.equal(createLoop2D, createRenderLoop);
  const engine = await createEngine2D(canvas(), { backend: 'webgl2' });
  t.after(() => engine.destroy());
  const raf = frames(t), seen: number[] = [];
  const loop = createLoop2D(engine, engine.createScene(), engine.createCamera(), (dt, time) => {
    assert.equal(engine.stats.frame, seen.length / 2);
    seen.push(dt, time);
  });
  raf.idle();
  loop.invalidate();
  loop.stop(); // Request ID zero is valid.
  raf.idle();
  loop.invalidate();
  loop.invalidate();
  raf.step(0);
  raf.idle();
  loop.invalidate();
  loop.start();
  loop.start();
  raf.step(1000);
  loop.invalidate();
  raf.step(1025);
  raf.step(2025);
  loop.stop();
  raf.idle();
  loop.invalidate();
  raf.step(5000);
  raf.idle();
  loop.start();
  raf.step(6000);
  raf.step(6025);
  loop.stop();
  raf.idle();
  assert.equal(engine.stats.frame, 7);
  assert.deepEqual(seen, [0, 0, 0, 0, 0.025, 0.025, 0.1, 0.125, 0, 0.125, 0, 0.125, 0.025, 0.15]);
});

for (const fixedDt of [0, 0.025, 0.25]) {
  test(`3D keeps native frame timestamps and steps with fixedDt=${fixedDt}`, async t => {
    const engine = await createEngine(canvas(), { backend: 'webgl2', fixedDt });
    t.after(() => engine.destroy());
    const mesh = buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
    const scene = await engine.createScene({ meshes: [mesh] }), camera = engine.createCamera();
    engine.frame(scene, camera, 100);
    const raf = frames(t), seen: number[] = [];
    const loop = createRenderLoop(engine, scene, camera, (dt, time) => {
      assert.equal(engine.clock.frame, 2 + seen.length / 2);
      seen.push(dt, time);
    });
    loop.invalidate();
    raf.step(200);
    raf.idle();
    loop.start();
    raf.step(500);
    raf.step(516);
    loop.stop();
    loop.start();
    raf.step(5000);
    raf.step(5016);
    const step = Math.min(fixedDt || 0.016, 0.1);
    assert.deepEqual(seen, [0, 0, 0, 0, step, step, 0, step, step, step * 2]);
    assert.equal(engine.clock.lastNow, 5016);
    assert.equal(engine.clock.frame, 6);
    assert.equal(engine.clock.dt, fixedDt || 0.016);
    engine.destroy();
    raf.step(5032);
    loop.invalidate();
    loop.start();
    raf.idle();
    assert.equal(seen.length, 10);
  });
}

test('destroy inside a 2D update skips the draw and cancels a reentrant request', async t => {
  const engine = await createEngine2D(canvas(), { backend: 'webgl2' });
  t.after(() => engine.destroy());
  const raf = frames(t), scene = engine.createScene();
  const loop = createRenderLoop(engine, scene, engine.createCamera(), () => {
    loop.invalidate();
    scene.destroy();
  });
  loop.start();
  raf.step(0);
  assert.equal(engine.stats.frame, 0);
  loop.start();
  raf.idle();
});

test('an update can request another still, stop a run or throw without leaking a request', t => {
  const raf = frames(t);
  let draws = 0, updates = 0;
  const engine = { lost: false, render() { draws++; } };
  const loop = createRenderLoop(engine, { destroyed: false }, {}, () => {
    loop.invalidate();
    if (++updates === 2) throw new Error('test failure');
    if (updates === 3) loop.stop();
  });
  loop.invalidate();
  raf.step(0);
  assert.throws(() => raf.step(10), /test failure/);
  raf.idle();
  loop.start();
  raf.step(20);
  raf.idle();
  assert.equal(draws, 2);
});
