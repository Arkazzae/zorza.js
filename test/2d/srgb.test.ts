import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine2D } from '../../src/2d/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

function surface(alpha = true, antialias = false) {
  const fake = createFakeGl(), { gl } = fake;
  const canvas = new FakeCanvas(gl, 300, 150);
  const calls: number[][] = [];
  const ext = Object.assign(gl, {
    drawingBufferFormat: gl.RGBA8 as GLenum,
    getContextAttributes: () => ({ alpha, antialias, premultipliedAlpha: true }),
    drawingBufferStorage(format: GLenum, width: number, height: number) {
      calls.push([format, width, height]);
      ext.drawingBufferFormat = format;
    },
  });
  const open = (targets = false) => createEngine2D(canvas.canvas, { backend: 'webgl2', renderTargets: targets });
  return { fake, gl, canvas, calls, ext, open };
}

test('direct GL owns one program and no presentation target, even across resize and variant loads', async () => {
  const { fake, gl, calls, open } = surface();
  const engine = await open();
  assert.deepEqual([...fake.live].map(o => o.kind).sort(), ['Program', 'Sampler', 'Texture', 'VertexArray']);
  const basic = engine.createScene(), camera = engine.createCamera();
  const texture = engine.createTexture({ width: 1, height: 1 });
  basic.addSprite({ texture });
  engine.render(basic, camera);
  engine.resize(32, 24, 2);
  const other = engine.createScene({ batchTextures: true });
  await other.ready;
  for (const scene of [basic, other, basic]) {
    engine.render(scene, camera);
    assert.equal(engine.stats.passCount, 1);
    assert.equal(engine.stats.targetBytes, 0);
    assert.equal(engine.stats.lateCompiles, 0);
  }
  assert.deepEqual(calls, [[gl.SRGB8_ALPHA8, 300, 150]]);
  assert.equal(fake.named('drawArraysInstanced').length, 3);
  for (const name of ['createFramebuffer', 'framebufferTexture2D', 'drawArrays', 'readPixels']) {
    assert.equal(fake.named(name).length, 0, name);
  }
  engine.destroy();
  engine.destroy();
  assert.deepEqual(calls.slice(1), [[gl.RGBA8, 64, 48]]);
  assert.equal(fake.live.size, 0);
  assert.deepEqual(fake.misuse, []);
});

test('direct GL still renders to declared textures and can return to the canvas', async () => {
  const { fake, gl, open } = surface();
  const engine = await open(true);
  const camera = engine.createCamera(), scene = engine.createScene();
  const target = engine.createRenderTarget(17, 15);
  engine.render(scene, camera, target);
  engine.render(scene, camera);
  assert.equal(engine.stats.targetBytes, 17 * 15 * 4);
  assert.equal(engine.stats.passCount, 1);
  assert.equal(fake.named('framebufferTexture2D').length, 1);
  assert.equal(fake.named('drawArrays').length, 0);
  assert.deepEqual(fake.named('bindFramebuffer').at(-1)?.slice(1), [gl.FRAMEBUFFER, null]);
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

test('alpha-disabled, unavailable, ignored or rejected storage uses two passes and resizes its texture', async () => {
  for (const reason of ['alpha', 'antialias', 'absent', 'unknown', 'ignored', 'INVALID_ENUM', 'INVALID_OPERATION'] as const) {
    const { gl, ext, fake, open, calls } = surface(reason !== 'alpha', reason === 'antialias');
    let error = gl.NO_ERROR as number;
    if (reason === 'absent') Reflect.set(ext, 'drawingBufferStorage', undefined);
    if (reason === 'unknown') Reflect.set(ext, 'drawingBufferFormat', undefined);
    if (reason === 'ignored') ext.drawingBufferStorage = () => {};
    if (reason === 'INVALID_ENUM' || reason === 'INVALID_OPERATION') {
      ext.drawingBufferStorage = () => { error = gl[reason]; };
      gl.getError = () => { const result = error; error = gl.NO_ERROR; return result; };
    }
    const engine = await open();
    assert.equal(engine.stats.targetBytes, 300 * 150 * 4, reason);
    engine.resize(32, 24, 2);
    engine.render(engine.createScene(), engine.createCamera());
    assert.equal(engine.stats.passCount, 2);
    assert.equal(engine.stats.targetBytes, 64 * 48 * 4);
    assert.equal(fake.named('drawArrays').length, 1);
    engine.destroy();
    assert.equal(fake.live.size, 0);
    assert.deepEqual(calls, []);
  }
});

test('GL allocation failures stay fatal and failed startup frees objects and restores storage', async () => {
  for (const reason of ['memory', 'sampler', 'array'] as const) {
    const { gl, fake, ext, canvas, calls, open } = surface();
    if (reason === 'memory') {
      let failed = false;
      ext.drawingBufferStorage = () => { failed = true; };
      gl.getError = () => failed ? gl.OUT_OF_MEMORY : gl.NO_ERROR;
    } else if (reason === 'sampler') Reflect.set(gl, 'createSampler', () => null);
    else Reflect.set(gl, 'createVertexArray', () => null);
    await assert.rejects(open(), reason === 'memory' ? /WebGL error/ : /could not create/);
    assert.equal(canvas.listeners, 0);
    assert.equal(fake.live.size, 0);
    if (reason !== 'memory') assert.deepEqual(calls.map(c => c[0]), [gl.SRGB8_ALPHA8, gl.RGBA8]);
  }
});

test('transparent output always uses a dedicated presentation pass on a reused direct canvas', async () => {
  const { gl, fake, canvas, open, calls } = surface();
  (await open()).destroy();
  assert.deepEqual(calls.map(c => c[0]), [gl.SRGB8_ALPHA8, gl.RGBA8]);
  calls.length = 0;
  const engine = await createEngine2D(canvas.canvas, { backend: 'webgl2', transparent: true });
  engine.resize(32, 24);
  engine.render(engine.createScene({ clearColor: [1, 0, 0, 0.5] }), engine.createCamera());
  assert.equal(engine.stats.passCount, 2);
  assert.equal(engine.stats.targetBytes, 32 * 24 * 4);
  assert.equal(fake.named('drawArrays').length, 1);
  engine.destroy();
  assert.deepEqual(calls, []);
  (await open()).destroy();
  assert.deepEqual(calls.map(c => c[0]), [gl.SRGB8_ALPHA8, gl.RGBA8]);
  assert.equal(fake.live.size, 0);
});

test('2D reads each declared option once, synchronously, including inherited getters', async () => {
  for (const transparent of [false, true]) {
    const { canvas, calls, gl } = surface();
    const values = { backend: 'webgl2', powerPreference: 'high-performance', onError: undefined,
      timestamps: false, text: false, transparent, renderTargets: false, spriteHooks: undefined, bloom: undefined };
    const reads: string[] = [];
    const prototype = {};
    for (const [key, value] of Object.entries(values)) {
      Object.defineProperty(prototype, key, { get() { reads.push(key); return value; } });
    }
    const options = Object.create(prototype);
    Object.defineProperty(options, 'other', { enumerable: true, get() { throw new Error('unrelated getter'); } });
    const pending = createEngine2D(canvas.canvas, options);
    assert.deepEqual([...reads].sort(), Object.keys(values).sort());
    const engine = await pending;
    assert.deepEqual([...reads].sort(), Object.keys(values).sort());
    assert.deepEqual(calls.map(c => c[0]), transparent ? [] : [gl.SRGB8_ALPHA8]);
    engine.destroy();
  }
});

test('changing options while optional code loads cannot change the chosen canvas mode', async () => {
  const { canvas, calls } = surface();
  const options = { backend: 'webgl2' as const, transparent: true };
  const pending = createEngine2D(canvas.canvas, options);
  options.transparent = false;
  const engine = await pending;
  engine.render(engine.createScene({ clearColor: [0, 0, 0, 0] }), engine.createCamera());
  assert.equal(engine.stats.passCount, 2);
  assert.deepEqual(calls, []);
  engine.destroy();
});

test('a destroyed lost GL engine never resets storage owned by a later engine', async () => {
  const { gl, fake, canvas, open, calls } = surface();
  const engine = await createEngine2D(canvas.canvas, { backend: 'webgl2', onError() {} });
  fake.lost = true;
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
  fake.lost = false;
  const next = await open();
  calls.length = 0;
  engine.destroy();
  assert.deepEqual(calls, []);
  next.destroy();
  assert.deepEqual(calls, [[gl.RGBA8, 300, 150]]);
});
