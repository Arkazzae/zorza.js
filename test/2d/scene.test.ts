import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Camera2D, screenOffset } from '../../src/2d/camera.ts';
import { DrawScene, QUAD_FLOATS, type TextureRecord } from '../../src/2d/scene.ts';
import { createMemory } from '../../src/gpu/resources.ts';

function fixture() {
  const record = (): TextureRecord => ({ width: 4, height: 4, users: 0 });
  const a = { width: 4, height: 4 }, b = { width: 4, height: 4 };
  const white = record(), first = record(), second = record();
  const scene = new DrawScene(createMemory(), null, { r: 0, g: 0, b: 0, a: 1 }, 1000, 4,
    new Map([[a, first], [b, second]]), white, () => {});
  return { scene, a, b, first, second, white };
}

test('2D camera snaps the origin at fractional DPR and preserves the previous view on invalid input', () => {
  const camera = new Camera2D({ x: 10, y: 12, zoom: 2, pixelSnap: true });
  assert.equal(screenOffset({ x: camera.x, y: camera.y, zoom: camera.zoom, pixelSnap: false }, 201, 201, 251, 251)[0], 80.5);
  const snapped = screenOffset(camera, 201, 201, 251, 251)[0];
  assert.equal(snapped * 251 / 201, 101);
  assert.equal(screenOffset(camera, 0, 0, 0, 0)[0], -20);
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
  // Records are compared by identity: the batch key is the texture record itself.
  const names = new Map<TextureRecord | null, string>([[first, 'a'], [second, 'b'], [white, 'white']]);
  const batches = (): (string | undefined)[] => scene.batchTexture.slice(0, scene.batchCount).map(t => names.get(t));
  assert.deepEqual(batches(), ['b', 'a', 'b', 'a', 'white']);

  scene.setLayer(bottom, 0);
  scene.remove(middle);
  const newest = scene.addSprite({ texture: b, x: 5 });
  assert.notEqual(newest, middle);
  assert.throws(() => scene.remove(middle), /stale or invalid/);
  scene.prepare(0, 0, 32, 32);
  assert.deepEqual(batches(), ['b', 'a', 'b', 'white']);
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

function orderHarness(spriteCapacity = 10, lineCapacity = 4) {
  const record = (): TextureRecord => ({ width: 4, height: 4, users: 0 });
  const a = { width: 4, height: 4 };
  const scene = new DrawScene(createMemory(), null, { r: 0, g: 0, b: 0, a: 1 }, spriteCapacity, lineCapacity,
    new Map([[a, record()]]), record(), () => {});
  // The reference keeps what a painter order is defined by: layer, then creation order of live, visible items.
  const items: { handle: number; id: number; layer: number; shown: boolean; line: boolean }[] = [];
  let next = 0, flip = 0;
  const lines = (): number => items.filter(item => item.line).length;
  const add = (line: boolean, layer: number): void => {
    const id = next++;
    const handle = line
      ? scene.addLine({ x0: id, y0: 1, x1: id + 2, y1: 1, layer })
      : scene.addSprite({ texture: a, x: id, y: 1, layer });
    items.push({ handle, id, layer, shown: true, line });
  };
  const compare = (): void => {
    // Alternating bounds make every call rebuild the upload buffer.
    scene.prepare(-10, -10, 100_000 + (flip ^= 1), 100);
    const expected = items.filter(item => item.shown)
      .sort((p, q) => p.layer - q.layer || p.id - q.id).map(item => item.id);
    assert.equal(scene.visible, expected.length);
    assert.deepEqual(Array.from({ length: expected.length }, (_, i) => scene.upload[i * QUAD_FLOATS]), expected);
  };
  return {
    scene, items, compare,
    full: (line: boolean): boolean => line ? lines() >= lineCapacity : items.length - lines() >= spriteCapacity,
    add,
    remove(index: number): void {
      scene.remove(items[index].handle);
      items.splice(index, 1);
    },
    setLayer(index: number, layer: number): void {
      scene.setLayer(items[index].handle, layer);
      items[index].layer = layer;
    },
    setVisible(index: number, shown: boolean): void {
      scene.setVisible(items[index].handle, shown);
      items[index].shown = shown;
    },
  };
}

test('2D scene painter order matches layer then creation order through removals, layer changes and slot reuse', () => {
  const layers = [-2, -1, 0, 1, 2];
  for (let seed = 1; seed <= 200; seed++) {
    const h = orderHarness();
    let state = seed * 2654435761 >>> 0;
    const random = (n: number): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), state | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * n) | 0;
    };
    for (let batch = 0; batch < 80; batch++) {
      for (let step = 1 + random(6); step > 0; step--) {
        const kind = random(10), count = h.items.length, line = random(4) === 0;
        if (kind < 3 && !h.full(line)) h.add(line, layers[random(layers.length)]);
        else if (count === 0) continue;
        else if (kind < 5) h.remove(random(count));
        else if (kind < 8) h.setLayer(random(count), layers[random(layers.length)]);
        else h.setVisible(random(count), random(2) === 0);
      }
      h.compare();
    }
    for (let i = h.items.length; i-- > 0;) h.remove(i);
    h.compare();
    h.add(false, 0);
    h.add(true, -1);
    h.compare();
  }
});

test('2D scene painter order after hiding then moving, same-layer changes, edge removals and refilling', () => {
  const h = orderHarness();
  for (const layer of [0, 0, 0, 1, 1, 1, -1, -1, -1]) h.add(false, layer);
  h.add(true, 0);
  h.compare();

  h.setVisible(1, false);
  h.setLayer(1, 1);
  h.compare();
  h.setVisible(1, true);
  h.compare();
  h.setLayer(4, 1);
  h.setLayer(4, 1);
  h.compare();
  h.setLayer(7, -1);
  h.setLayer(0, 0);
  h.compare();

  // The first, the last and a middle item of a layer, in two layers.
  const ofLayer = (layer: number): number[] => h.items.flatMap((item, i) => item.layer === layer ? [i] : []);
  for (const pick of [(l: number[]) => l[0], (l: number[]) => l[l.length - 1], (l: number[]) => l[l.length >> 1]]) {
    h.remove(pick(ofLayer(-1)));
    h.compare();
  }
  for (const pick of [(l: number[]) => l[0], (l: number[]) => l[l.length - 1], (l: number[]) => l[l.length >> 1]]) {
    h.remove(pick(ofLayer(1)));
    h.compare();
  }

  for (let i = h.items.length; i-- > 0;) h.remove(i);
  h.compare();
  assert.equal(h.scene.visible, 0);
  for (const layer of [1, -1, 0, -1, 1, 0]) h.add(false, layer);
  h.add(true, 0);
  h.compare();
});
