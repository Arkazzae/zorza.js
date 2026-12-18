import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D } from '../../src/2d/index.ts';
import { createLayerMask } from '../../src/2d/layer-mask.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

function open() {
  const { gl } = createFakeGl();
  Object.assign(gl, { getContextAttributes: () => ({ alpha: true, premultipliedAlpha: true }) });
  return createEngine2D(new FakeCanvas(gl).canvas, { backend: 'webgl2', transparent: true });
}

const pose = { x: 4, y: 3, width: 8, height: 6 };

test('layer masks retain their inputs, reuse a single output and release after consumers', async () => {
  const engine = await open();
  const source = engine.createRenderTarget(16, 8);
  const alpha = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([0, 0, 0, 128]) });
  const before = engine.stats.targetBytes;
  const mask = await createLayerMask(engine, source, { ...pose, mask: alpha });
  const scene = engine.createScene();
  const sprite = scene.addSprite({ texture: mask.texture });
  assert.throws(() => engine.destroyTexture(source), /referenced/);
  assert.throws(() => engine.destroyTexture(alpha), /referenced/);
  assert.throws(() => mask.remove(), /referenced/);
  mask.update();
  mask.inverse = true;
  mask.rotation = Math.PI / 3;
  mask.x++;
  mask.update();
  assert.equal(engine.stats.targetBytes, before + 16 * 8 * 4);
  sprite.remove();
  mask.remove();
  mask.remove();
  assert.equal(engine.stats.targetBytes, before);
  assert.throws(() => mask.update(), /removed/);
  engine.destroyTexture(alpha);
  engine.destroyTexture(source);
  engine.destroy();
});

test('layer mask validates pose and ownership before allocating and checks size after resize', async () => {
  const engine = await open();
  const source = engine.createRenderTarget(16, 8);
  const before = engine.stats.targetBytes;
  await assert.rejects(createLayerMask(engine, source, { ...pose, width: 0, mask: 'rect' }), /pose/);
  await assert.rejects(createLayerMask(engine, source, { ...pose, mask: { ...source } }), /RGBA/);
  assert.equal(engine.stats.targetBytes, before);
  const mask = await createLayerMask(engine, source, { ...pose, mask: 'ellipse' });
  mask.x = NaN;
  assert.throws(() => mask.update(), /pose/);
  mask.x = 1;
  engine.resizeRenderTarget(source, 8, 8);
  assert.throws(() => mask.update(), /size/);
  engine.resizeRenderTarget(source, 16, 8);
  mask.update();
  engine.destroy();
  mask.remove();
});
