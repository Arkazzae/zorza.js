import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine2D, loadSpriteTools2D } from '../../src/2d/index.ts';
import type { DrawScene, Scene2D } from '../../src/2d/scene.ts';
import type { Sprite2D } from '../../src/2d/sprite-objects.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

// Sprite-tool groups still hand out slots, not objects, so picking answers null over their members. These two read
// what a test can still observe: how many visible sprites the pick index finds under a point (hit masks and clips
// included), and whether a slot's drawn quad covers it. Where one hit is found and the slot covers the point, that
// slot is the one pick would name.
function hits(scene: Scene2D, x: number, y: number): number {
  return scene.pickAll(x, y, Array<Sprite2D | null>(8).fill(null));
}

function covers(scene: Scene2D, slot: number, x: number, y: number): boolean {
  const s = scene as DrawScene;
  s.flushObjects();
  const q = s.records, o = slot * 14;
  const px = x - q[o], py = y - q[o + 1], det = q[o + 2] * q[o + 5] - q[o + 3] * q[o + 4];
  if (det === 0) return false;
  const u = (px * q[o + 5] - py * q[o + 4]) / det, v = (q[o + 2] * py - q[o + 3] * px) / det;
  return u >= 0 && u < 1 && v >= 0 && v < 1;
}

/** The one sprite under the point is the group slot `slot`. */
function only(scene: Scene2D, slot: number, x: number, y: number): void {
  assert.equal(hits(scene, x, y), 1, `one hit at ${x}, ${y}`);
  assert.ok(covers(scene, slot, x, y), `slot ${slot} covers ${x}, ${y}`);
}

/** Two group slots overlap at the point, `top` made later; which one draws on top is painter order, not checked here. */
function both(scene: Scene2D, below: number, top: number, x: number, y: number): void {
  assert.equal(hits(scene, x, y), 2, `two hits at ${x}, ${y}`);
  assert.ok(covers(scene, below, x, y) && covers(scene, top, x, y), `slots ${below} and ${top} cover ${x}, ${y}`);
}

async function setup(spriteCapacity = 32) {
  const { gl } = createFakeGl();
  const canvas = new FakeCanvas(gl, 128, 96).canvas;
  const engine = await createEngine2D(canvas, { backend: 'webgl2', picking: true });
  const scene = engine.createScene({ spriteCapacity, batchTextures: true, picking: true });
  const texture = engine.createTexture({ width: 8, height: 8 });
  const camera = engine.createCamera({ x: 64, y: 48 });
  const tools = await loadSpriteTools2D();
  await scene.ready;
  return { tools, engine, scene, camera, texture };
}

test('group transforms preserve painter order and anchors, refresh hits, and leave cameras independent', async () => {
  const { tools, engine, scene, camera, texture } = await setup();
  const group = tools.createGroup(scene, { x: 24, y: 12, scale: 2 });
  const a = group.addSprite({ texture, x: 4, y: 2, anchorX: 0.5, anchorY: 0.5 });
  const b = group.addSprite({ texture, x: 4, y: 2, rotation: Math.PI / 2 });
  const other = scene.addSprite({ texture, x: 24, y: 20 });
  both(scene, a, b, 30, 18);
  only(scene, a, 33, 18);
  assert.ok(scene.pick(30, 21) === other);
  group.setTransform(48, 48, Math.PI / 2, 1);
  assert.equal(hits(scene, 30, 18), 0);
  both(scene, a, b, 44, 50);
  engine.render(scene, camera);
  assert.equal(engine.stats.drawCalls, 1);
  group.setTransform(48, 48, Math.PI / 2, 1);
  engine.render(scene, camera);
  assert.equal(engine.stats.instanceUploadBytes, 0);
  assert.throws(() => group.setTransform(0, 0, 0, -1), /positive scale/);
  both(scene, a, b, 44, 50);
  group.setVisible(false);
  assert.equal(hits(scene, 44, 50), 0);
  const c = group.addSprite({ texture, x: 0, y: 0 });
  assert.equal(hits(scene, 45, 54), 0);
  group.setVisible(true);
  both(scene, a, c, 45, 54);
  group.remove(c);
  assert.throws(() => group.remove(other.slot), /member sprite/);
  group.destroy();
  assert.throws(() => group.addSprite({ texture }), /destroyed/);
  assert.ok(scene.pick(30, 21) === other);
  other.remove();
  engine.destroyTexture(texture);
  engine.destroy();
});

test('moving an intact group allocates no steady frame data', async () => {
  const { runProbe } = await import('../support/probe-process.ts');
  const { fileURLToPath } = await import('node:url');
  const file = fileURLToPath(new URL('./group-alloc-probe.ts', import.meta.url));
  const result = await runProbe(['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', file]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"sampledBytes":0/);
});

test('nine-slice panels preserve corners and proportionally collapse when narrower than both edges', async () => {
  const { tools, engine, scene, camera, texture } = await setup();
  const options = { texture, x: 10, y: 6, width: 60, height: 18, left: 2, right: 3, top: 1, bottom: 2 };
  const panel = tools.nineSlice(scene, options);
  assert.equal(panel.handles.length, 9);
  only(scene, panel.handles[0], 11.9, 6);
  only(scene, panel.handles[1], 12, 6);
  only(scene, panel.handles[4], 66, 15);
  only(scene, panel.handles[8], 67, 22);
  engine.render(scene, camera);
  assert.equal(engine.stats.drawCalls, 1);
  panel.destroy();
  const small = tools.nineSlice(scene, { ...options, width: 2.5, height: 1.5 });
  assert.equal(small.handles.length, 4);
  only(scene, small.handles[0], 10.9, 6.25);
  only(scene, small.handles[3], 11.1, 6.75);
  assert.throws(() => tools.nineSlice(scene, { ...options, right: 6 }), /source centre/);
  engine.destroy();
});

test('tiling wraps signed atlas offsets, crops edge tiles and never leaks on capacity failure', async () => {
  const { tools, engine, scene, camera, texture } = await setup(10);
  const region = { x: 2, y: 1, width: 4, height: 5 };
  const panel = tools.tile(scene, { texture, region, width: 7, height: 7, offsetX: -1, offsetY: 2 });
  assert.equal(panel.handles.length, 6);
  only(scene, panel.handles[0], 0, 0);
  only(scene, panel.handles[1], 1, 0);
  only(scene, panel.handles[5], 5, 3);
  assert.equal(hits(scene, 7, 5), 0);
  const pixels = new Uint8Array(8 * 8 * 4);
  pixels[(3 * 8 + 5) * 4 + 3] = 255;
  scene.setHitMask(texture, pixels);
  only(scene, panel.handles[0], 0, 0);
  assert.equal(hits(scene, 1, 0), 0);
  only(scene, panel.handles[1], 4, 0);
  assert.throws(() => tools.tile(scene, { texture, width: 2.5, height: 4 }), /safe integers/);
  assert.throws(() => tools.tile(scene, { texture, width: 128, height: 128 }), /capacity/);
  engine.render(scene, camera);
  assert.equal(engine.stats.visibleItems, 6);
  panel.destroy();
  engine.destroyTexture(texture);
  engine.destroy();
});

test('group clipping crops world quads and atlas UVs, respects hidden members and restores the original region', async () => {
  const { tools, engine, scene, camera, texture } = await setup();
  const group = tools.createGroup(scene, { x: 16, y: 8, scale: 2 });
  const a = group.addSprite({ texture, x: 4, y: 4, anchorX: 0.5, anchorY: 0.5 });
  const b = group.addSprite({ texture, x: 8, y: 0 });
  group.setClip({ x: 2.5, y: 0, width: 4, height: 8 });
  engine.render(scene, camera);
  assert.equal(engine.stats.visibleItems, 1);
  assert.equal(hits(scene, 20, 12), 0);
  only(scene, a, 21, 12);
  assert.equal(hits(scene, 29, 12), 0);
  const found = Array<Sprite2D | null>(2).fill(null);
  assert.equal(scene.pickRect(17, 14, 20, 18, found), 0);
  const pixels = new Uint8Array(8 * 8 * 4);
  pixels[(2 * 8 + 3) * 4 + 3] = 255;
  scene.setHitMask(texture, pixels);
  assert.equal(hits(scene, 21, 12), 0);
  only(scene, a, 22, 12);
  scene.setHitMask(texture, null);
  group.setVisible(false);
  group.setVisible(true);
  assert.equal(hits(scene, 33, 12), 0);
  group.setTransform(48, 48, Math.PI / 2);
  assert.equal(hits(scene, 44, 49), 0);
  only(scene, a, 44, 51);
  group.setClip(null);
  only(scene, a, 44, 49);
  only(scene, b, 44, 57);
  assert.throws(() => group.setClip({ x: 0, y: 0, width: -1, height: 1 }), /non-negative/);
  group.addSprite({ texture, rotation: 0.25 });
  assert.throws(() => group.setClip({ x: 0, y: 0, width: 2, height: 2 }), /axis-aligned/);
  engine.destroy();
});

test('coverage masks update a dedicated RGBA texture and its hit test, keeping source pixels unchanged', async () => {
  const { tools, engine, scene } = await setup();
  const data = Uint8Array.of(255, 0, 0, 100, 0, 255, 0, 255);
  const settings = { width: 2, height: 1, data, coverage: Uint8Array.of(127, 255), threshold: 50, picking: scene };
  const initial = engine.stats.textureBytes;
  assert.throws(() => tools.createMask(engine, { ...settings, threshold: 255 }), /threshold/);
  assert.equal(engine.stats.textureBytes, initial);
  const mask = tools.createMask(engine, settings);
  const sprite = scene.addSprite({ texture: mask.texture });
  assert.ok(scene.pick(0, 0) === null);
  assert.ok(scene.pick(1, 0) === sprite);
  assert.throws(() => mask.update(new Uint8Array(1)), /coverage byte/);
  mask.update(Uint8Array.of(255, 0));
  assert.ok(scene.pick(0, 0) === sprite);
  assert.ok(scene.pick(1, 0) === null);
  assert.deepEqual([...data], [255, 0, 0, 100, 0, 255, 0, 255]);
  assert.throws(() => mask.destroy(), /still referenced/);
  sprite.remove();
  mask.destroy();
  mask.destroy();
  assert.throws(() => mask.update(settings.coverage), /destroyed/);
  assert.equal(engine.stats.textureBytes, initial);
  engine.destroy();
});
