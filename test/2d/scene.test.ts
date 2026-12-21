import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Camera2D, screenOffset } from '../../src/2d/camera.ts';
import { DrawScene, QUAD_FLOATS, type TextureRecord } from '../../src/2d/scene.ts';
import type { Item2D, Sprite2D } from '../../src/2d/sprite-objects.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { commentIndex, productionModule } from '../../tools/production.ts';

function fixture() {
  const record = (): TextureRecord => ({ width: 4, height: 4, users: 0 });
  const a = { width: 4, height: 4 }, b = { width: 4, height: 4 };
  const white = record(), first = record(), second = record();
  const scene = new DrawScene(createMemory(), null, [0, 0, 0, 1], 1000, 4,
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

  bottom.layer = 0;
  middle.remove();
  const newest = scene.addSprite({ texture: b, x: 5 });
  // The new sprite takes the freed slot; the removed object stays dead and a second remove does nothing.
  assert.ok(newest !== middle);
  assert.equal(newest.slot, middle.slot);
  assert.throws(() => { middle.layer = 0; }, /removed/);
  middle.remove();
  assert.equal(newest.x, 5);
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

test('2D removed sprites and lines: writes and reads fail, alive is false, a second remove does nothing', () => {
  const { scene, a } = fixture();
  const sprite = scene.addSprite({ texture: a, x: 1 }), line = scene.addLine({ x0: 0, y0: 0, x1: 4, y1: 0 });
  const kept = scene.addSprite({ texture: a, x: 7 });
  for (const item of [sprite, line]) {
    const alive = (): boolean => item.alive;
    assert.ok(alive());
    item.remove();
    assert.ok(!alive());
    assert.throws(() => { item.alpha = 0.5; }, /2D item was removed/);
    assert.throws(() => item.alpha, /2D item was removed/);
    assert.throws(() => item.layer, /2D item was removed/);
    item.remove();
    assert.ok(!alive());
  }
  assert.throws(() => { sprite.x = 2; }, /2D item was removed/);
  assert.throws(() => sprite.x, /2D item was removed/);
  assert.throws(() => line.set(0, 0, 2, 0), /2D item was removed/);
  assert.throws(() => line.x1, /2D item was removed/);
  // The second removes freed nothing: two new sprites take the two slots left, one each, and the kept one is untouched.
  const next = scene.addSprite({ texture: a, x: 9 }), last = scene.addSprite({ texture: a, x: 11 });
  assert.deepEqual([next.slot, last.slot].sort(), [sprite.slot, line.slot].sort());
  assert.ok(next !== sprite && last !== sprite);
  assert.throws(() => sprite.x, /2D item was removed/);
  assert.equal(kept.x, 7);
  assert.equal(next.x, 9);
  assert.equal(last.x, 11);
  scene.destroy();
  assert.throws(() => kept.x, /2D scene was destroyed/);
  assert.throws(() => { kept.x = 1; }, /2D scene was destroyed/);
  kept.remove();
});

test('2D options: the development form fails on the names from before 0.8.0, and the production form holds no such check', () => {
  const { scene, a } = fixture();
  const renamed = /angle, pivotX, pivotY and color are now rotation, anchorX, anchorY, and tint with alpha/;
  for (const old of [{ angle: 1 }, { pivotX: 0 }, { pivotY: 0 }, { color: 0xffffff }]) {
    assert.throws(() => scene.addSprite({ texture: a, ...old } as never), renamed, Object.keys(old)[0]);
    assert.throws(() => scene.addLine({ x0: 0, y0: 0, x1: 1, y1: 0, ...old } as never), renamed, Object.keys(old)[0]);
  }
  const root = new URL('../../', import.meta.url).pathname, index = commentIndex(root);
  for (const file of ['src/2d/sprite-objects.ts', 'src/2d/scene.ts', 'src/2d/text-scene.ts']) {
    const source = readFileSync(root + file, 'utf8'), production = productionModule(source, file, index);
    assert.ok(source.includes('checkRenamed'), file);
    assert.ok(!production.includes('checkRenamed') && !production.includes('are now rotation'), `${file}: production form`);
  }
});

test('a sprite pose keeps its resized dimensions and rotates around its pivot', () => {
  const { scene, a } = fixture();
  const sprite = scene.addSprite({ texture: a, anchorX: 0.5, anchorY: 1 });
  sprite.x = 0; sprite.y = 0; sprite.width = 10; sprite.height = 4; sprite.rotation = 0;
  sprite.x = 20; sprite.y = 30; sprite.rotation = Math.PI / 2;
  scene.prepare(0, 0, 80, 80);
  const [x, y, xx, xy, yx, yy] = scene.upload;
  assert.deepEqual([x, y, xy, yx], [24, 25, 10, -4]);
  assert.ok(Math.abs(xx) < 1e-6 && Math.abs(yy) < 1e-6);
});

test('2D scene packs 1,000 sprites from one atlas in one batch and validates atlas bounds', () => {
  const { scene, a } = fixture();
  for (let i = 0; i < 1000; i++) {
    const sprite = scene.addSprite({ texture: a, x: i % 40, y: Math.floor(i / 40) });
    sprite.region = { x: 2, y: 3, width: 2, height: 1 };
  }
  assert.throws(() => scene.addSprite({ texture: a }), /sprite capacity/);
  scene.prepare(0, 0, 80, 80);
  assert.equal(scene.batchCount, 1);
  assert.equal(scene.visible, 1000);
  assert.deepEqual(Array.from(scene.upload.slice(6, 10)), [0.5, 0.75, 0.5, 0.25]);
  const line = scene.addLine({ x0: 5, y0: 5, x1: 5, y1: 5 });
  // A line has no region: the type refuses it, and nothing at run time provides one.
  // @ts-expect-error a line has no region
  void line.region;
  assert.ok(!('region' in line));
  assert.throws(() => fixture().scene.addSprite({ texture: { width: 4, height: 4 } }), /belongs to another engine/);
});

test('2D scene update and batch preparation reuse their frame storage', t => {
  const { scene, a } = fixture();
  const sprites: Sprite2D[] = [];
  for (let i = 0; i < 64; i++) sprites.push(scene.addSprite({ texture: a, x: i }));
  // Regions are made once: the measured frames write fields and assign existing objects only.
  const regions = [{ x: 0, y: 0, width: 3, height: 4 }, { x: 1, y: 0, width: 3, height: 4 }];
  const frame = (i: number): void => {
    const s = sprites[i & 63];
    s.x = i & 63; s.y = i & 1; s.width = 4; s.height = 4; s.rotation = 0;
    sprites[(i + 1) & 63].region = regions[i & 1];
    scene.prepare(0, 0, 80, 80);
  };
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  for (let i = 0; i < 50_000; i++) frame(i);
  // Optimised code that arrives late on a loaded machine spoils the window it arrives in; a real allocation grows
  // every window, so the smallest of up to eight is held to the bound.
  const frames = 100_000;
  let bytesPerFrame = Infinity;
  for (let round = 0; round < 8 && bytesPerFrame >= 8; round++) {
    gc();
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < frames; i++) frame(i);
    bytesPerFrame = Math.min(bytesPerFrame, (process.memoryUsage().heapUsed - before) / frames);
  }
  t.diagnostic(`heap growth ${bytesPerFrame.toFixed(3)} B/frame before GC (the best window)`);
  assert.ok(bytesPerFrame < 8, `steady-state heap grew ${bytesPerFrame.toFixed(3)} B/frame`);
});

function orderHarness(spriteCapacity = 10, lineCapacity = 4) {
  const record = (): TextureRecord => ({ width: 4, height: 4, users: 0 });
  const a = { width: 4, height: 4 };
  const scene = new DrawScene(createMemory(), null, [0, 0, 0, 1], spriteCapacity, lineCapacity,
    new Map([[a, record()]]), record(), () => {});
  // The reference keeps what a painter order is defined by: layer, then creation order of live, visible items.
  const items: { item: Item2D; id: number; layer: number; shown: boolean; line: boolean }[] = [];
  let next = 0, flip = 0;
  const lines = (): number => items.filter(item => item.line).length;
  const add = (line: boolean, layer: number): void => {
    const id = next++;
    const item: Item2D = line
      ? scene.addLine({ x0: id, y0: 1, x1: id + 2, y1: 1, layer })
      : scene.addSprite({ texture: a, x: id, y: 1, layer });
    items.push({ item, id, layer, shown: true, line });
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
      items[index].item.remove();
      items.splice(index, 1);
    },
    setLayer(index: number, layer: number): void {
      items[index].item.layer = layer;
      items[index].layer = layer;
    },
    setVisible(index: number, shown: boolean): void {
      items[index].item.visible = shown;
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

test('2D writes on sprites of every kind, lines and labels, then render, allocate nothing under each inlining flag set', { timeout: 240_000 }, async () => {
  await checkAllocationProbe(new URL('./mixed-alloc-probe.ts', import.meta.url));
});
