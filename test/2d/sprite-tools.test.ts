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
