import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine2D, loadSpriteTools2D } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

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

test('group transforms preserve painter order and pivots, refresh hits, and leave cameras independent', async () => {
  const { tools, engine, scene, camera, texture } = await setup();
  const group = tools.createGroup(scene, { x: 24, y: 12, scale: 2 });
  const a = group.addSprite({ texture, x: 4, y: 2, pivotX: 0.5, pivotY: 0.5 });
  const b = group.addSprite({ texture, x: 4, y: 2, angle: Math.PI / 2 });
  const other = scene.addSprite({ texture, x: 24, y: 20 });
  assert.equal(scene.pick(30, 18), b);
  assert.equal(scene.pick(33, 18), a);
  assert.equal(scene.pick(30, 21), other);
  group.setTransform(48, 48, Math.PI / 2, 1);
  assert.equal(scene.pick(30, 18), 0);
  assert.equal(scene.pick(44, 50), b);
  engine.render(scene, camera);
  assert.equal(engine.stats.drawCalls, 1);
  group.setTransform(48, 48, Math.PI / 2, 1);
  engine.render(scene, camera);
  assert.equal(engine.stats.instanceUploadBytes, 0);
  assert.throws(() => group.setTransform(0, 0, 0, -1), /positive scale/);
  assert.equal(scene.pick(44, 50), b);
  group.setVisible(false);
  assert.equal(scene.pick(44, 50), 0);
  const c = group.addSprite({ texture, x: 0, y: 0 });
  assert.equal(scene.pick(45, 54), 0);
  group.setVisible(true);
  assert.equal(scene.pick(45, 54), c);
  group.remove(c);
  assert.throws(() => group.remove(other), /member sprite/);
  group.destroy();
  assert.throws(() => group.addSprite({ texture }), /destroyed/);
  assert.equal(scene.pick(30, 21), other);
  scene.remove(other);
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
  assert.equal(scene.pick(11.9, 6), panel.handles[0]);
  assert.equal(scene.pick(12, 6), panel.handles[1]);
  assert.equal(scene.pick(66, 15), panel.handles[4]);
  assert.equal(scene.pick(67, 22), panel.handles[8]);
  engine.render(scene, camera);
  assert.equal(engine.stats.drawCalls, 1);
  panel.destroy();
  const small = tools.nineSlice(scene, { ...options, width: 2.5, height: 1.5 });
  assert.equal(small.handles.length, 4);
  assert.equal(scene.pick(10.9, 6.25), small.handles[0]);
  assert.equal(scene.pick(11.1, 6.75), small.handles[3]);
  assert.throws(() => tools.nineSlice(scene, { ...options, right: 6 }), /source centre/);
  engine.destroy();
});

test('tiling wraps signed atlas offsets, crops edge tiles and never leaks on capacity failure', async () => {
  const { tools, engine, scene, camera, texture } = await setup(10);
  const region = { x: 2, y: 1, width: 4, height: 5 };
  const panel = tools.tile(scene, { texture, region, width: 7, height: 7, offsetX: -1, offsetY: 2 });
  assert.equal(panel.handles.length, 6);
  assert.equal(scene.pick(0, 0), panel.handles[0]);
  assert.equal(scene.pick(1, 0), panel.handles[1]);
  assert.equal(scene.pick(5, 3), panel.handles[5]);
  assert.equal(scene.pick(7, 5), 0);
  const pixels = new Uint8Array(8 * 8 * 4);
  pixels[(3 * 8 + 5) * 4 + 3] = 255;
  scene.setHitMask(texture, pixels);
  assert.equal(scene.pick(0, 0), panel.handles[0]);
  assert.equal(scene.pick(1, 0), 0);
  assert.equal(scene.pick(4, 0), panel.handles[1]);
  assert.throws(() => tools.tile(scene, { texture, width: 2.5, height: 4 }), /safe integers/);
  assert.throws(() => tools.tile(scene, { texture, width: 128, height: 128 }), /capacity/);
  engine.render(scene, camera);
  assert.equal(engine.stats.visibleItems, 6);
  panel.destroy();
  engine.destroyTexture(texture);
  engine.destroy();
});
