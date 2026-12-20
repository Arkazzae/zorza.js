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
