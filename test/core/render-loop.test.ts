import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh, createEngine, createRenderLoop } from '../../src/index.ts';
import { createEngine2D, createRenderLoop as createLoop2D } from '../../src/2d/index.ts';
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
