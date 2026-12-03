import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Camera2D, screenOffset } from '../../src/2d/camera.ts';
import { QUAD_FLOATS } from '../../src/2d/quad.ts';
import { DrawScene, type TextureRecord } from '../../src/2d/scene.ts';
import { createMemory } from '../../src/gpu/resources.ts';

function fixture() {
  const record = (): TextureRecord => ({
    width: 4, height: 4, users: 0, group: {} as GPUBindGroup,
    texture: {} as GPUTexture, target: {} as GPUTexelCopyTextureInfo, origin: { x: 0, y: 0 }, layout: {}, extent: { width: 4, height: 4 },
  });
  const a = { width: 4, height: 4 }, b = { width: 4, height: 4 };
  const white = record(), first = record(), second = record();
  const scene = new DrawScene(createMemory(), {} as GPUBuffer, { r: 0, g: 0, b: 0, a: 1 }, 1000, 4,
    new Map([[a, first], [b, second]]), white, () => {});
  return { scene, a, b, first, second, white };
}

test('2D camera snaps the origin at fractional DPR and preserves the previous view on invalid input', () => {
  const camera = new Camera2D({ x: 10, y: 12, zoom: 2, pixelSnap: true });
  assert.equal(screenOffset(camera.x, camera.zoom, 201, 251, false), 80.5);
  const snapped = screenOffset(camera.x, camera.zoom, 201, 251, camera.pixelSnap);
  assert.equal(snapped * 251 / 201, 101);
  assert.equal(screenOffset(10, 2, 0, 0, true), -20);
  assert.throws(() => camera.setView(0, 0, 0), /positive zoom/);
  assert.equal(camera.x, 10);
  assert.equal(camera.zoom, 2);
});

test('2D scene groups consecutive textures in painter order and keeps creation order after slot reuse', () => {
  const { scene, a, b, first, second, white } = fixture();
  const middle = scene.addSprite({ texture: a, x: 1 });
  const bottom = scene.addSprite({ texture: b, x: 2, layer: -1 });
  scene.addSprite({ texture: b, x: 3 });
  scene.addLine({ x0: 0, y0: 8, x1: 9, y1: 8, layer: 1 });
  scene.addSprite({ texture: a, x: 4 });
  scene.addSprite({ texture: a, x: -40, y: -40 });
  assert.equal(scene.prepare(0, 0, 32, 32), true);
  assert.equal(scene.visible, 5);
  assert.deepEqual(scene.batchGroup.slice(0, scene.batchCount), [second.group, first.group, second.group, first.group, white.group]);

  scene.setLayer(bottom, 0);
  scene.remove(middle);
  const newest = scene.addSprite({ texture: b, x: 5 });
  assert.notEqual(newest, middle);
  assert.throws(() => scene.remove(middle), /stale or invalid/);
  scene.prepare(0, 0, 32, 32);
  assert.deepEqual(scene.batchGroup.slice(0, scene.batchCount), [second.group, first.group, second.group, white.group]);
  assert.deepEqual(Array.from(scene.batchStart.slice(0, scene.batchCount)), [0, 2, 3, 4]);
  assert.deepEqual(Array.from({ length: 4 }, (_, i) => scene.upload[i * QUAD_FLOATS]), [2, 3, 4, 5]);
  assert.equal(scene.prepare(0, 0, 32, 32), false);
  assert.equal(scene.prepare(1, 0, 32, 32), true);
  scene.destroy();
  scene.destroy();
  assert.deepEqual([first.users, second.users, white.users], [0, 0, 0]);
  assert.throws(() => scene.addSprite({ texture: a }), /destroyed/);
});

test('a sprite pose keeps its resized dimensions and rotates around its pivot', () => {
  const { scene, a } = fixture();
  const sprite = scene.addSprite({ texture: a, pivotX: 0.5, pivotY: 1 });
  scene.setSpriteTransform(sprite, 0, 0, 10, 4);
  scene.setSpritePose(sprite, 20, 30, Math.PI / 2);
  scene.prepare(0, 0, 80, 80);
  const [x, y, xx, xy, yx, yy] = scene.upload;
  assert.deepEqual([x, y, xy, yx], [24, 25, 10, -4]);
  assert.ok(Math.abs(xx) < 1e-6 && Math.abs(yy) < 1e-6);
});

test('2D scene packs 1,000 sprites from one atlas in one batch and validates atlas bounds', () => {
  const { scene, a } = fixture();
  for (let i = 0; i < 1000; i++) {
    const handle = scene.addSprite({ texture: a, x: i % 40, y: Math.floor(i / 40) });
    scene.setSpriteRegion(handle, 2, 3, 2, 1);
  }
  assert.throws(() => scene.addSprite({ texture: a }), /sprite capacity/);
  scene.prepare(0, 0, 80, 80);
  assert.equal(scene.batchCount, 1);
  assert.equal(scene.visible, 1000);
  assert.deepEqual(Array.from(scene.upload.slice(6, 10)), [0.5, 0.75, 0.5, 0.25]);
  const line = scene.addLine({ x0: 5, y0: 5, x1: 5, y1: 5 });
  assert.throws(() => scene.setSpriteRegion(line, 0, 0, 1, 1), /expected a sprite handle/);
  assert.throws(() => fixture().scene.addSprite({ texture: { width: 4, height: 4 } }), /belongs to another engine/);
});

test('2D scene update and batch preparation reuse their frame storage', t => {
  const { scene, a } = fixture();
  const handles = new Uint32Array(64);
  for (let i = 0; i < handles.length; i++) handles[i] = scene.addSprite({ texture: a, x: i });
  const frame = (i: number): void => {
    scene.setSpriteTransform(handles[i & 63], i & 63, i & 1, 4, 4);
    scene.setSpriteRegion(handles[(i + 1) & 63], i & 1, 0, 3, 4);
    scene.prepare(0, 0, 80, 80);
  };
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  for (let i = 0; i < 50_000; i++) frame(i);
  gc();
  gc();
  const frames = 100_000, before = process.memoryUsage().heapUsed;
  for (let i = 0; i < frames; i++) frame(i);
  const bytesPerFrame = (process.memoryUsage().heapUsed - before) / frames;
  t.diagnostic(`heap growth ${bytesPerFrame.toFixed(3)} B/frame before GC`);
  assert.ok(bytesPerFrame < 8, `steady-state heap grew ${bytesPerFrame.toFixed(3)} B/frame`);
});
