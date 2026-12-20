import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D, fitCameraOnResize, onResize, textureFromCanvas } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

async function rig() {
  return createEngine2D(new FakeCanvas(createFakeGl().gl, 320, 160).canvas, { backend: 'webgl2' });
}

test('resize reports CSS and backing sizes after resizing, including a change in DPR alone', async () => {
  const engine = await rig(), camera = engine.createCamera(), calls: number[][] = [];
  const stop = fitCameraOnResize(engine, camera, { x: 10, y: 20, width: 80, height: 40 });
  const drop = onResize(engine, (...size) => {
    calls.push(size);
    assert.deepEqual(engine.worldToScreen(camera, 50, 40), { x: size[0] / 2, y: size[1] / 2 });
  });
  assert.equal(camera.zoom, 4);
  engine.resize(320, 160, 2);
  engine.resize(320, 160, 2);
  engine.resize(0, 0);
  engine.resize(320, 160, 2);
  engine.resize(160, 80);
  assert.deepEqual(calls, [[320, 160, 320, 160], [320, 160, 640, 320], [320, 160, 640, 320], [160, 80, 160, 80]]);
  assert.equal(camera.zoom, 2);
  const out = { x: 0, y: 0 };
  assert.equal(engine.screenToWorld(camera, 80, 40, out), out);
  assert.deepEqual(engine.screenToWorld(camera, 80, 40), { x: 50, y: 40 });
  drop(); drop(); stop();
  engine.resize(320, 160);
  assert.equal(calls.length, 4);
  assert.equal(camera.zoom, 2);
  engine.destroy();
  assert.throws(() => onResize(engine, () => {}), /destroyed/);
});

test('registration failure removes the listener and destroy stops notification mid-dispatch', async () => {
  const engine = await rig();
  assert.throws(() => onResize(engine, () => { throw Error('layout'); }), /layout/);
  engine.resize(0, 0);
  const off = onResize(engine, () => engine.destroy());
  onResize(engine, () => assert.fail('listener after destroy'));
  engine.resize(80, 80);
  off();
});

test('canvas textures snapshot the entire source once, preserving readback errors', async () => {
  const engine = await rig();
  let reads = 0;
  const source = { width: 4, height: 2, getContext(kind: string) {
    assert.equal(kind, '2d');
    return { getImageData(...rect: number[]) {
      assert.deepEqual(rect, [0, 0, 4, 2]);
      reads++;
      return { data: new Uint8ClampedArray(32) };
    } };
  } } as unknown as HTMLCanvasElement;
  const image = textureFromCanvas(engine, source, { filter: 'linear' });
  assert.deepEqual(image, { width: 4, height: 2, format: 'rgba8' });
  engine.destroyTexture(image);
  source.width = 99999;
  assert.throws(() => textureFromCanvas(engine, source), /GPU limits/);
  source.width = 4;
  assert.equal(reads, 1);
  assert.throws(() => textureFromCanvas(engine, new FakeCanvas(null).canvas), /readable/);
  Object.assign(source, { getContext: () => ({ getImageData() { throw Error('tainted'); } }) });
  assert.throws(() => textureFromCanvas(engine, source), /tainted/);
  engine.destroy();
  assert.throws(() => textureFromCanvas(engine, source), /destroyed/);
});

test('the observer notifies after sizing, then manual resize takes over and stale deliveries stop', async () => {
  const saved = [Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver'), Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')];
  let observer!: ResizeObserverCallback;
  let disconnected = false;
  const canvas = new FakeCanvas(createFakeGl().gl, 100, 50).canvas;
  Object.assign(canvas, {
    style: {}, getAttribute: () => null, removeAttribute() {},
    isConnected: true, getClientRects: () => [{ width: 40, height: 20 }],
  });
  Object.assign(globalThis, {
    ResizeObserver: class {
      constructor(fn: ResizeObserverCallback) { observer = fn; }
      observe() {}
      disconnect() { disconnected = true; }
    },
    getComputedStyle: () => ({ width: '160.5px', height: '80.25px' }),
  });
  const deliver = (width: number, ratio: number) => {
    const box = (k: number) => [{ inlineSize: width * k, blockSize: width * k / 2 }];
    observer([{
      target: canvas, borderBoxSize: box(1), contentRect: { width, height: width / 2 } as DOMRectReadOnly,
      contentBoxSize: box(1), devicePixelContentBoxSize: box(ratio),
    }], {} as ResizeObserver);
  };
  try {
    const engine = await createEngine2D(canvas, { backend: 'webgl2' });
    const calls: number[][] = [];
    onResize(engine, (w, h) => { calls.push([w, h, canvas.width, canvas.height]); });
    assert.deepEqual(calls, [[160.5, 80.25, 161, 80]]);
    assert.deepEqual(engine.worldToScreen(engine.createCamera(), 0, 0), { x: 80.25, y: 40.125 });
    deliver(200, 1);
    deliver(200, 2);
    deliver(200, 2);
    engine.resize(90, 50, 2);
    assert.ok(disconnected);
    deliver(600, 1);
    assert.deepEqual(calls, [[160.5, 80.25, 161, 80], [200, 100, 200, 100], [200, 100, 400, 200], [90, 50, 180, 100]]);
    engine.destroy();
  } finally {
    for (const [i, key] of ['ResizeObserver', 'getComputedStyle'].entries()) {
      if (saved[i]) Object.defineProperty(globalThis, key, saved[i]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
