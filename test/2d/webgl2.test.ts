// The WebGL 2 renderer of the 2D engine under a fake context (test/gpu/fake-gl.ts): uploads keep the caller's byte
// layout, each batch points the instanced attributes at its first quad, the linear-light target follows the canvas
// size, and teardown, context loss and a second engine on the same canvas leave nothing behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine2D, type EngineOptions2D } from '../../src/2d/engine.ts';
import { QUAD_BYTES } from '../../src/2d/scene.ts';
import { createChunkedSurface } from '../../src/2d/chunked-surface.ts';
import { createShapes } from '../../src/2d/shapes.ts';
import { createColorMap } from '../../src/2d/color-map-object.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

async function rig(width = 64, height = 48, onError?: (message: string) => void, options: EngineOptions2D = {}) {
  const fake = createFakeGl();
  const canvas = new FakeCanvas(fake.gl, width, height);
  const engine = await createEngine2D(canvas.canvas, { backend: 'webgl2', onError, ...options });
  return { fake, canvas, engine };
}

const liveKinds = (fake: FakeGl): string[] => [...fake.live].map(o => o.kind).sort();

test('WebGL 2 2D: the engine reports its backend and links every program at start-up', async () => {
  const { fake, engine } = await rig();
  assert.equal(engine.backend, 'webgl2');
  assert.deepEqual(engine.skippedBackends, []);
  assert.equal(engine.stats.lateCompiles, 0);
  assert.equal(engine.stats.fallbackAdapter, false);
  assert.equal(fake.named('linkProgram').length, 2);
  assert.deepEqual(liveKinds(fake), ['Framebuffer', 'Program', 'Program', 'Sampler', 'Texture', 'Texture', 'VertexArray', 'VertexArray'],
    'programs, arrays, the sampler, the white texture and the canvas-sized target; shaders are gone');
  assert.equal(engine.stats.targetBytes, 64 * 48 * 4);
  assert.equal(engine.stats.textureBytes, 4);
  engine.destroy();
});

test('WebGL 2 2D: region uploads honour the byte offset, whole-pixel strides by row length, others a row at a time', async () => {
  const { fake, engine } = await rig();
  const { gl } = fake;
  const texture = engine.createTexture({ width: 2, height: 2 });
  fake.calls.length = 0;
  engine.writeTextureRegion(texture, { x: 0, y: 0, width: 2, height: 2 }, new Uint8Array(32), { offset: 3, bytesPerRow: 11 });
  assert.deepEqual(fake.named('texSubImage2D').map(c => [c[3], c[4], c[5], c[6], c[10]]), [[0, 0, 2, 1, 3], [0, 1, 2, 1, 14]]);
  assert.deepEqual(fake.named('pixelStorei'), [], 'no row length for a stride of 11 bytes');

  fake.calls.length = 0;
  const column = new Uint8ClampedArray(24);
  engine.writeTextureRegion(texture, { x: 1, y: 0, width: 1, height: 2 }, column, { offset: 4, bytesPerRow: 12 });
  const sub = fake.named('texSubImage2D');
  assert.deepEqual(sub.map(c => [c[3], c[4], c[5], c[6], c[7], c[8], c[10]]), [[1, 0, 1, 2, gl.RGBA, gl.UNSIGNED_BYTE, 4]]);
  assert.equal(sub[0][9], column, 'the caller\'s array is passed as is');
  assert.deepEqual(fake.named('pixelStorei').map(c => [c[1], c[2]]), [[gl.UNPACK_ROW_LENGTH, 3], [gl.UNPACK_ROW_LENGTH, 0]]);

  fake.calls.length = 0;
  engine.writeTexture(texture, new Uint8Array(16));
  assert.deepEqual(fake.named('texSubImage2D').map(c => [c[3], c[4], c[5], c[6], c[10]]), [[0, 0, 2, 2, 0]]);
  engine.destroy();
});

test('WebGL 2 2D: each batch draws from its first quad; an unchanged scene uploads nothing', async () => {
  const { fake, engine } = await rig();
  const { gl } = fake;
  const a = engine.createTexture({ width: 1, height: 1 }), b = engine.createTexture({ width: 1, height: 1 });
  const scene = engine.createScene({ spriteCapacity: 8, lineCapacity: 1, clearColor: [0.25, 0.5, 1] });
  const camera = engine.createCamera({ x: 32, y: 24 });
  for (const texture of [a, a, b, a]) scene.addSprite({ texture, x: 4, y: 4, width: 8, height: 8 });
  scene.addLine({ x0: 0, y0: 0, x1: 10, y1: 0, layer: 1 });
  fake.calls.length = 0;
  engine.render(scene, camera);
  assert.equal(engine.stats.drawCalls, 4);
  const draws = fake.named('drawArraysInstanced').map(c => c[4]);
  assert.deepEqual(draws, [2, 1, 1, 1]);
  const origins = fake.named('vertexAttribPointer').filter(c => c[1] === 0).map(c => c[6]);
  assert.deepEqual(origins, [0, 2, 3, 4].map(start => start * QUAD_BYTES));
  const tints = fake.named('vertexAttribPointer').filter(c => c[1] === 3).map(c => [c[2], c[5], c[6]]);
  assert.deepEqual(tints[1], [4, QUAD_BYTES, 2 * QUAD_BYTES + 40]);
  const upload = fake.named('bufferSubData');
  assert.deepEqual(upload.map(c => [c[2], c[4], c[5]]), [[0, 0, 5 * QUAD_BYTES / 4]]);
  const clear = fake.named('clearBufferfv')[0];
  assert.deepEqual(Array.from(clear[3] as Float32Array), [0.25, 0.5, 1, 1]);
  // The present pass reads the target and writes the canvas: framebuffer null, three vertices.
  assert.deepEqual(fake.named('drawArrays').map(c => [c[2], c[3]]), [[0, 3]]);
  assert.equal(fake.named('bindFramebuffer').at(-1)![2], null);
  assert.equal(fake.named('enable')[0][1], gl.BLEND);

  fake.calls.length = 0;
  engine.render(scene, camera);
  assert.deepEqual(fake.named('bufferSubData'), []);
  assert.equal(engine.stats.instanceUploadBytes, 0);
  assert.deepEqual(fake.named('createTexture'), [], 'steady frames make nothing');
  engine.destroy();
});

test('WebGL 2 2D: a resize replaces the target once, at the next frame', async () => {
  const { fake, engine } = await rig(64, 48);
  const scene = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
  const camera = engine.createCamera();
  engine.render(scene, camera);
  engine.resize(100, 50, 1.5);
  fake.calls.length = 0;
  engine.render(scene, camera);
  engine.render(scene, camera);
  assert.equal(fake.named('createTexture').length, 1);
  assert.equal(fake.named('deleteTexture').length, 1);
  assert.equal(engine.stats.targetBytes, 150 * 75 * 4);
  engine.destroy();
});

test('WebGL 2 2D: scene and engine teardown return every object and byte; a second engine starts on the canvas', async () => {
  const { fake, canvas, engine } = await rig();
  const before = { buffer: engine.stats.bufferBytes, live: fake.live.size };
  const scene = engine.createScene({ spriteCapacity: 4, lineCapacity: 4 });
  const texture = engine.createTexture({ width: 4, height: 4, data: new Uint8Array(64) });
  scene.addSprite({ texture });
  engine.render(scene, engine.createCamera());
  assert.throws(() => engine.destroyTexture(texture), /still referenced/);
  scene.destroy();
  assert.equal(engine.stats.bufferBytes, before.buffer);
  engine.destroyTexture(texture);
  assert.equal(fake.live.size, before.live);
  engine.destroy();
  engine.destroy();
  assert.deepEqual(liveKinds(fake), []);
  assert.equal(canvas.listeners, 0);
  assert.deepEqual(fake.misuse, []);
  assert.throws(() => engine.createScene(), /destroyed/);

  const again = await createEngine2D(canvas.canvas, { backend: 'webgl2' });
  again.render(again.createScene(), again.createCamera());
  again.destroy();
  assert.deepEqual(liveKinds(fake), []);
  assert.deepEqual(fake.misuse, []);
});

test('WebGL 2 2D: context loss is reported once, keeps the context restorable and stops the engine', async () => {
  const messages: string[] = [];
  const { fake, canvas, engine } = await rig(64, 48, m => messages.push(m));
  const scene = engine.createScene();
  const lost = new Event('webglcontextlost', { cancelable: true });
  fake.lost = true;
  canvas.dispatchEvent(lost);
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
  assert.equal(lost.defaultPrevented, true);
  assert.equal(engine.lost, true);
  assert.deepEqual(messages, ['WebGL 2 context lost']);
  assert.equal(engine.stats.gpuErrors, 1);
  assert.throws(() => engine.render(scene, engine.createCamera()), /lost its WebGL 2 context/);

  // The browser restores the context and the host starts a new engine on it before it destroys the old one:
  // the old engine must not delete its dead objects or unbind the new engine's state on the restored context.
  fake.lost = false;
  const next = await createEngine2D(canvas.canvas, { backend: 'webgl2' });
  fake.calls.length = 0;
  engine.destroy();
  assert.deepEqual(fake.calls, [], 'a lost engine touches the restored context not at all');
  assert.deepEqual(fake.misuse, []);
  next.render(next.createScene(), next.createCamera());
  next.destroy();
  assert.equal(canvas.listeners, 0);
});

test('2D targets reject a feedback loop, retain their handle when resized and release every resource', async () => {
  const { fake, engine } = await rig(64, 48, undefined, { renderTargets: true });
  const camera = engine.createCamera(), source = engine.createScene(), sink = engine.createScene();
  const start = engine.stats.targetBytes;
  const target = engine.createRenderTarget(17, 15);
  assert.equal(engine.stats.targetBytes, start + 17 * 15 * 4);
  const marker = sink.addSprite({ texture: target });
  assert.throws(() => engine.render(sink, camera, target), /destination/);
  assert.throws(() => engine.destroyTexture(target), /referenced/);
  fake.calls.length = 0;
  engine.render(source, camera, target);
  assert.deepEqual(fake.named('viewport').at(-1)?.slice(1), [0, 0, 17, 15]);
  assert.equal(fake.named('drawArrays').length, 0);
  assert.throws(() => engine.resizeRenderTarget(target, 0, 4), /dimensions/);
  engine.resizeRenderTarget(target, 12, 12);
  assert.equal(target.width, 12);
  assert.equal(target.height, 12);
  assert.equal(engine.stats.targetBytes, start + 12 * 12 * 4);
  engine.render(sink, camera);
  assert.equal(engine.stats.visibleItems, 1);
  marker.remove();
  engine.destroyTexture(target);
  assert.equal(engine.stats.targetBytes, start);
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

test('capture waits asynchronously, supports concurrent captures, and reuses a completed target', async () => {
  const { fake, engine } = await rig(64, 48, undefined, { renderTargets: true });
  const camera = engine.createCamera(), scene = engine.createScene();
  const options = { width: 15, height: 7 };
  const out = new Uint8Array(15 * 7 * 4);
  fake.calls.length = 0;
  const first = engine.capture(scene, camera, { ...options, out });
  const second = engine.capture(scene, camera, options);
  assert.equal(fake.named('readPixels').length, 2);
  assert.equal(fake.named('getBufferSubData').length, 0);
  assert.equal(fake.named('createTexture').length, 2);
  engine.resize(100, 100, 1.25);
  assert.equal(await first, out);
  assert.equal((await second).length, out.length);
  assert.equal(fake.named('getBufferSubData').length, 2);
  assert.equal(fake.named('deleteSync').length, 2);
  await engine.capture(scene, camera, options);
  assert.equal(fake.named('createTexture').length, 2);
  assert.equal(fake.named('deleteTexture').length, 1);
  await assert.rejects(engine.capture(scene, camera, { ...options, out: new Uint8Array(4) }), /output buffer/);

  const pending = engine.capture(scene, camera, options);
  engine.destroy();
  await assert.rejects(pending, /destroyed/);
  assert.equal(fake.live.size, 0);
});

test('capture awaiting a WebGL fence rejects on context loss', async () => {
  const { fake, canvas, engine } = await rig(64, 48, undefined, { renderTargets: true });
  const scene = engine.createScene(), camera = engine.createCamera();
  const pending = engine.capture(scene, camera, { width: 10, height: 10 });
  fake.lost = true;
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
  await assert.rejects(pending, /lost its WebGL 2 context/);
  assert.equal(fake.named('getBufferSubData').length, 0);
  assert.equal(engine.stats.targetBytes, 64 * 48 * 4);
  engine.destroy();
});

test('WebGL 2 data regions count bytes and convert padded offsets to source elements', async () => {
  const { fake, engine } = await rig();
  const { gl } = fake;
  const data = engine.createTexture({ width: 4, height: 3, format: 'r16uint' });
  assert.equal(engine.stats.textureBytes, 4 + 4 * 3 * 2);
  fake.calls.length = 0;
  engine.writeTextureRegion(data, { x: 2, y: 1, width: 2, height: 2 }, new Uint16Array(12), { offset: 4, bytesPerRow: 8 });
  assert.deepEqual(fake.named('texSubImage2D').map(c => [c[3], c[4], c[7], c[8], c[10]]),
    [[2, 1, gl.RED_INTEGER, gl.UNSIGNED_SHORT, 2]]);
  const scene = engine.createScene({ colorMaps: ['r16uint'] }), camera = engine.createCamera();
  assert.throws(() => scene.addSprite({ texture: data }), /data texture requires/);
  const palette = engine.createTexture({ width: 4, height: 1 });
  const map = createColorMap({ mode: 'index', palette });
  assert.throws(() => engine.createScene().addSprite({ texture: data, colorMap: map }), /colour maps over r16uint textures were not declared/);
  assert.throws(() => engine.render(scene, camera), /still compiling/);
  await scene.ready;
  const item1 = scene.addSprite({ texture: data, colorMap: map });
  const item2 = scene.addSprite({ texture: data, colorMap: map });
  engine.render(scene, camera);
  assert.equal(engine.stats.drawCalls, 1);
  assert.equal(engine.stats.textureUploadBytes, 8);
  assert.throws(() => engine.destroyTexture(palette), /referenced/);
  item1.remove();
  assert.throws(() => engine.destroyTexture(palette), /referenced/);
  item2.remove();
  engine.destroyTexture(palette);
  engine.destroyTexture(data);
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

test('2D shapes from createShapes belong to the one scene that takes them', async () => {
  const { engine } = await rig();
  const sparks = createShapes({ capacity: 2 });
  assert.throws(() => sparks.circle(1, 1, 1, { emission: 1 }), /emission was not declared/, 'no scene took the batch yet');
  const scene = engine.createScene({ emission: true, shapes: [sparks] });
  assert.ok(sparks.circle(1, 1, 1, { emission: 1 }));
  assert.throws(() => engine.createScene({ shapes: [sparks] }), /distinct batches from createShapes/);
  const twice = createShapes({ capacity: 1 });
  assert.throws(() => engine.createScene({ shapes: [twice, twice] }), /distinct batches from createShapes/);
  assert.throws(() => engine.createScene({ shapes: [{ capacity: 1 } as never] }), /distinct batches from createShapes/);
  scene.destroy();
  assert.throws(() => sparks.circle(1, 1, 1), /destroyed/);
  engine.destroy();
});

test('2D colour maps come from createColorMap, and setRange reaches every scene that draws one', async () => {
  const { fake, engine } = await rig();
  const palette = engine.createTexture({ width: 4, height: 1 });
  const data = engine.createTexture({ width: 2, height: 2, format: 'r8' });
  const first = engine.createScene({ colorMaps: ['r8'] }), second = engine.createScene({ colorMaps: ['r8'] });
  assert.throws(() => first.addSprite({ texture: data, colorMap: { mode: 'index', palette } as never }), /createColorMap/);
  const heat = createColorMap({ mode: 'range', palette, min: 0, max: 1 });
  const a = first.addSprite({ texture: data, colorMap: heat }), b = second.addSprite({ texture: data, colorMap: heat });
  await Promise.all([first.ready, second.ready]);
  heat.setRange(2, 6);
  const camera = engine.createCamera();
  for (const scene of [first, second]) {
    fake.calls.length = 0;
    engine.render(scene, camera);
    const words = fake.named('uniform4fv').map(call => [...(call[2] as Float32Array)]);
    assert.ok(words.some(w => w[2] === 2 && w[3] === 0.25), 'both scenes draw the new range');
  }
  a.remove();
  b.remove();
  heat.setRange(0, 1);
  first.destroy();
  heat.setRange(0, 2);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('2D createChunkedSurface takes only an open scene of an open engine', async () => {
  const { engine } = await rig();
  const other = await rig();
  const scene = engine.createScene({ spriteCapacity: 4, lineCapacity: 0 });
  const foreign = other.engine.createScene({ spriteCapacity: 4, lineCapacity: 0 });
  assert.throws(() => createChunkedSurface({} as never, { width: 4, height: 4, tileSize: 4 }), /destroyed or belongs to another engine/);
  other.engine.destroy();
  assert.throws(() => createChunkedSurface(foreign, { width: 4, height: 4, tileSize: 4 }), /destroyed/);
  scene.destroy();
  assert.throws(() => createChunkedSurface(scene, { width: 4, height: 4, tileSize: 4 }), /destroyed|another engine/);
  engine.destroy();
});

test('2D chunked surface drops its page textures after its scene is destroyed', async () => {
  const { fake, engine } = await rig();
  const originalTextureBytes = engine.stats.textureBytes;
  const scene = engine.createScene({ spriteCapacity: 4, lineCapacity: 0 });
  const surface = createChunkedSurface(scene, { width: 21, height: 17, tileSize: 8, pageLimit: 16 });
  assert.equal(surface.pageCount, 4);
  assert.equal(engine.stats.textureBytes - originalTextureBytes, 21 * 17 * 4);
  scene.destroy();
  surface.destroy();
  assert.equal(engine.stats.textureBytes, originalTextureBytes);
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

test('WebGL 2 2D compiles declared programs with the scene, never while drawing, and refuses undeclared features', async () => {
  const { fake, engine } = await rig(64, 48, undefined, {
    spriteHooks: [{ name: 'tinted', wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { return i.tint; }' }],
  });
  const camera = engine.createCamera();
  assert.throws(() => engine.createRenderTarget(4, 4), /render targets and capture were not declared/);
  await assert.rejects(engine.capture(engine.createScene(), camera, { width: 4, height: 4 }), /render targets and capture were not declared/);
  assert.throws(() => engine.createScene({ colorMaps: ['rgba8'] }), /data texture formats/);
  const linked = fake.named('linkProgram').length;
  const plain = engine.createScene();
  assert.equal(fake.named('linkProgram').length, linked, 'a scene that declares nothing compiles nothing');
  engine.render(plain, camera);
  const scene = engine.createScene({ emission: true, shapes: [createShapes({ capacity: 2 })], colorMaps: ['r8', 'r16uint'] });
  // Emissive quads, shapes, two colour maps and the emissive hook, handed to the driver as the scene is created.
  assert.equal(fake.named('linkProgram').length, linked + 5);
  const data = engine.createTexture({ width: 2, height: 2, format: 'r8' });
  const palette = engine.createTexture({ width: 4, height: 1 });
  assert.throws(() => createChunkedSurface(plain, { width: 4, height: 4, tileSize: 4, format: 'rg8', colorMap: createColorMap({ mode: 'index', palette }) }),
    /colour maps over rg8 textures were not declared/);
  scene.addSprite({ texture: data, colorMap: createColorMap({ mode: 'index', palette }), emission: 1 });
  scene.addSprite({ texture: palette, hook: { name: 'tinted' } });
  assert.throws(() => engine.render(scene, camera), /still compiling; await scene.ready/);
  await scene.ready;
  const again = engine.createScene({ emission: true, colorMaps: ['r16uint'] });
  assert.equal(fake.named('linkProgram').length, linked + 5, 'a later scene reuses what earlier scenes compiled');
  engine.render(again, camera);
  fake.calls.length = 0;
  engine.render(scene, camera);
  engine.render(scene, camera);
  assert.deepEqual(fake.named('linkProgram'), []);
  assert.equal(engine.stats.lateCompiles, 0);
  engine.destroy();
  assert.equal(fake.live.size, 0);
  assert.deepEqual(fake.misuse, []);
});

test('WebGL 2 2D loads its variants with the first scene that declares a program; blend modes alone compile nothing', async () => {
  const { fake, engine } = await rig();
  const camera = engine.createCamera();
  const texture = engine.createTexture({ width: 1, height: 1 });
  const linked = fake.named('linkProgram').length;
  const blended = engine.createScene({ blendModes: ['add', 'multiply'] });
  blended.addSprite({ texture, blend: 'add' });
  blended.addSprite({ texture, blend: 'multiply' });
  blended.addSprite({ texture });
  assert.throws(() => blended.addSprite({ texture, hook: { name: 'water' } }), /unknown hook 'water'/, 'an engine without hooks loads no hook records');
  await blended.ready;
  engine.render(blended, camera);
  assert.equal(fake.named('linkProgram').length, linked, 'blend modes are GL state: they compile nothing and load no variants');
  assert.deepEqual(fake.named('blendFuncSeparate').map(call => call.slice(1, 3)),
    [[fake.gl.ONE, fake.gl.ONE], [fake.gl.DST_COLOR, fake.gl.ONE_MINUS_SRC_ALPHA], [fake.gl.ONE, fake.gl.ONE_MINUS_SRC_ALPHA]],
    'add, multiply, then alpha for the last batch');
  const scene = engine.createScene({ emission: true });
  assert.equal(fake.named('linkProgram').length, linked, 'the variants load before the scene\'s program starts');
  assert.throws(() => engine.render(scene, camera), /still compiling; await scene.ready/);
  await scene.ready;
  assert.equal(fake.named('linkProgram').length, linked + 1);
  const shapes = engine.createScene({ shapes: [createShapes({ capacity: 1 })] });
  assert.equal(fake.named('linkProgram').length, linked + 2, 'once they are loaded, a scene\'s program starts as the scene is created');
  await shapes.ready;
  engine.render(scene, camera);
  engine.render(blended, camera);
  assert.equal(engine.stats.lateCompiles, 0);
  engine.destroy();
  assert.equal(fake.live.size, 0);
  assert.deepEqual(fake.misuse, []);
});

test('WebGL 2 2D drops programs still compiling when the engine is destroyed', async () => {
  const { fake, engine } = await rig(64, 48, undefined, { renderTargets: true });
  const linked = fake.named('linkProgram').length;
  const scene = engine.createScene({ emission: true });
  assert.equal(fake.named('linkProgram').length, linked + 1);
  engine.destroy();
  await assert.rejects(scene.ready, /destroyed/);
  assert.equal(fake.live.size, 0);
  assert.deepEqual(fake.misuse, []);
});

test('WebGL 2 2D shapes on the SDR bloom path write the emission output its quads write', async () => {
  const { fake, engine } = await rig(64, 48, undefined, { bloom: { strength: 0.5, forceSdr: true } });
  assert.equal(engine.bloomMode, 'sdr');
  fake.calls.length = 0;
  const scene = engine.createScene({ shapes: [createShapes({ capacity: 1 })] });
  await scene.ready;
  const shape = fake.named('shaderSource').map(call => call[2] as string).find(source => source.includes('uPixelWorld') && source.includes('outColor'));
  assert.match(shape!, /layout\(location = 1\) out vec4 bloomEmission;/);
  assert.match(shape!, /\n {2}bloomEmission = vec4\(vTint\.rgb \* vStyle\.w \* alpha, alpha\);\n}/);
  engine.render(scene, engine.createCamera());
  assert.equal(engine.stats.lateCompiles, 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('WebGL 2 2D: context loss before the event stops a linked program becoming ready', async () => {
  const { fake, engine } = await rig(64, 48, undefined, { renderTargets: true });
  try {
    const linked = fake.named('linkProgram').length;
    const detached = fake.named('detachShader').length;
    const scene = engine.createScene({ emission: true });
    const waiting = engine.createScene({ emission: true });
    assert.equal(fake.named('linkProgram').length, linked + 1);
    fake.lost = true;
    // The browser has changed isContextLost(), but has not dispatched webglcontextlost.
    await Promise.all([
      assert.rejects(scene.ready, /2D engine lost its WebGL 2 context/),
      assert.rejects(waiting.ready, /2D engine lost its WebGL 2 context/),
    ]);
    assert.equal(fake.named('detachShader').length, detached, 'the dead program was not finalized');
  } finally {
    engine.destroy();
  }
});

test('WebGL 2 2D: loss before the event also rejects a waiting blend-only declaration', async () => {
  const { fake, engine } = await rig();
  try {
    const scene = engine.createScene({ blendModes: ['add'] });
    fake.lost = true;
    await assert.rejects(scene.ready, /2D engine lost its WebGL 2 context/);
  } finally {
    engine.destroy();
  }
});

test('2D startup reads inherited backend options and skips unrelated getters', async () => {
  const fake = createFakeGl(), canvas = new FakeCanvas(fake.gl, 64, 48);
  const errors: string[] = [];
  class Options {
    get backend() { return 'webgl2' as const; }
    get powerPreference() { return 'low-power' as const; }
    get onError() { return (message: string) => errors.push(message); }
  }
  const options = Object.defineProperty(new Options(), 'unrelated', {
    enumerable: true, get() { throw new Error('unrelated option read'); },
  });
  const engine = await createEngine2D(canvas.canvas, options);
  try {
    assert.deepEqual(engine.skippedBackends, []);
    assert.equal((canvas.attributes[0] as WebGLContextAttributes).powerPreference, 'low-power');
    fake.lost = true;
    canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    assert.deepEqual(errors, ['WebGL 2 context lost']);
  } finally { engine.destroy(); }
});
