// engine.loadTexture under fake GPUs, with fetch and createImageBitmap stubbed: the decoded image reaches the GPU with
// straight alpha on both backends, and every failure (request, decode, size, a destroyed engine at each await) rejects
// with the address, makes no texture and closes the bitmap.
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine2D } from '../../src/2d/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

/** A file the stub decodes: a marker byte, then the width and the height as 16-bit numbers. */
const image = (width: number, height: number): Uint8Array => Uint8Array.of(0x89, width & 255, width >> 8, height & 255, height >> 8);

interface Browser {
  /** Addresses fetched, in order. */
  readonly fetched: string[];
  /** Options each decode was given. */
  readonly decoded: ImageBitmapOptions[];
  /** Bitmaps handed out and how many times each was closed. */
  readonly bitmaps: { width: number; height: number; closed: number }[];
  /** Runs inside fetch before it answers, and inside the decode before it resolves. */
  beforeAnswer?: () => void;
  beforeDecode?: () => void;
}

/** Serves `files` by address (a missing one answers 404); `throws` makes fetch reject as a network failure does. */
function stubBrowser(t: TestContext, files: Record<string, Uint8Array>, throws = new Set<string>()): Browser {
  const browser: Browser = { fetched: [], decoded: [], bitmaps: [] };
  const fetch = globalThis.fetch, decode = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
  globalThis.fetch = (async (input: string) => {
    browser.fetched.push(input);
    await Promise.resolve();
    browser.beforeAnswer?.();
    if (throws.has(input)) throw new TypeError('Failed to fetch');
    const file = files[input];
    return file ? new Response(file.slice()) : new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async (blob: Blob, options: ImageBitmapOptions) => {
    browser.decoded.push(options);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    browser.beforeDecode?.();
    if (bytes[0] !== 0x89) throw new DOMException('The source image could not be decoded.', 'InvalidStateError');
    const bitmap = { width: bytes[1] | bytes[2] << 8, height: bytes[3] | bytes[4] << 8, closed: 0, close() { bitmap.closed++; } };
    browser.bitmaps.push(bitmap);
    return bitmap;
  };
  t.after(() => {
    globalThis.fetch = fetch;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = decode;
  });
  return browser;
}

async function glEngine(maxTextureSize?: number) {
  const fake = createFakeGl({ maxTextureSize });
  const engine = await createEngine2D(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2' });
  // From here the calls are the loads'; the start's stay in `setup`.
  const setup = fake.calls.splice(0);
  return { fake, engine, setup };
}

test('2D loadTexture on WebGL 2: the bitmap is uploaded as decoded, with straight alpha, into a texture sprites use', async (t) => {
  const browser = stubBrowser(t, { 'hero.png': image(3, 2) });
  const { fake, engine, setup } = await glEngine();
  const { gl } = fake;
  const before = engine.stats.textureBytes;
  const texture = await engine.loadTexture('hero.png');
  assert.deepEqual(browser.fetched, ['hero.png']);
  assert.deepEqual(browser.decoded, [{ premultiplyAlpha: 'none', colorSpaceConversion: 'none' }]);
  assert.deepEqual({ ...texture }, { width: 3, height: 2, format: 'rgba8' });
  assert.ok(Object.isFrozen(texture));
  const upload = fake.named('texSubImage2D');
  assert.equal(upload.length, 1);
  assert.deepEqual(upload[0].slice(1, 7), [gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE]);
  assert.ok(upload[0][7] === browser.bitmaps[0], 'the bitmap itself is uploaded');
  assert.equal(browser.bitmaps[0].closed, 1, 'closed once, after the upload');
  assert.equal(engine.stats.textureBytes - before, 3 * 2 * 4);
  // The unpack state the upload runs under: no premultiplication, no colour conversion, no flip, whole rows.
  const unpack = new Map<unknown, unknown>();
  for (const call of [...setup, ...fake.calls]) if (call[0] === 'pixelStorei') unpack.set(call[1], call[2]);
  assert.equal(unpack.get(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL), false);
  assert.equal(unpack.get(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL), gl.NONE);
  assert.equal(unpack.get(gl.UNPACK_FLIP_Y_WEBGL), false);
  assert.equal(unpack.get(gl.UNPACK_ROW_LENGTH) ?? 0, 0);

  const scene = engine.createScene();
  await scene.ready;
  scene.addSprite({ texture, width: 3, height: 2 });
  engine.render(scene, engine.createCamera());
  assert.equal(engine.stats.textureUploadBytes, 3 * 2 * 4, 'counted as an upload of this frame');
  scene.destroy();
  engine.destroyTexture(texture);
  assert.equal(engine.stats.textureBytes, before);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('2D loadTexture on WebGPU: the bitmap is copied with straight alpha into a texture the copy may write', async (t) => {
  const browser = stubBrowser(t, { 'https://example.test/hero.png': image(5, 4) });
  const fake = installFakeWebGpu({ timestamps: false });
  t.after(() => fake.restore());
  const engine = await createEngine2D(fake.canvas, { backend: 'webgpu' });
  const device = fake.device()!;
  const usages: number[] = [], copies: [unknown, GPUCopyExternalImageDestInfo, unknown][] = [];
  const createTexture = device.createTexture.bind(device), copy = device.queue.copyExternalImageToTexture.bind(device.queue);
  device.createTexture = ((descriptor: GPUTextureDescriptor) => {
    usages.push(descriptor.usage);
    return createTexture(descriptor);
  }) as GPUDevice['createTexture'];
  device.queue.copyExternalImageToTexture = ((source: GPUCopyExternalImageSourceInfo, destination: GPUCopyExternalImageDestInfo, size: GPUExtent3DDict) => {
    copies.push([source.source, destination, size]);
    copy(source, destination, size);
  }) as GPUQueue['copyExternalImageToTexture'];
  const texture = await engine.loadTexture(new URL('https://example.test/hero.png'));
  assert.deepEqual({ ...texture }, { width: 5, height: 4, format: 'rgba8' });
  assert.equal(copies.length, 1);
  assert.ok(copies[0][0] === browser.bitmaps[0]);
  assert.equal(copies[0][1].premultipliedAlpha, false);
  assert.deepEqual(copies[0][2], { width: 5, height: 4 });
  assert.equal(usages.length, 1);
  assert.ok((usages[0] & GPUTextureUsage.RENDER_ATTACHMENT) !== 0, 'copyExternalImageToTexture writes through a render pass');
  assert.equal(browser.bitmaps[0].closed, 1);
  engine.destroyTexture(texture);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('2D loadTexture reports the HTTP status and URL from a real missing resource', async () => {
  const { engine } = await glEngine();
  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  // Node has fetch but no image decoder. The request must be refused before decoding.
  const decode = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true, value: () => { throw new Error('decoded a missing image'); },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = new URL(`http://127.0.0.1:${address.port}/missing-image.png`);
    await assert.rejects(engine.loadTexture(url), { message: `2D loadTexture: ${url.href} answered with status 404` });
  } finally {
    if (decode) Object.defineProperty(globalThis, 'createImageBitmap', decode);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
    server.close();
    engine.destroy();
  }
});

test('2D loadTexture: a failed request, a network failure and a file that is no image reject with the address', async (t) => {
  const long = `data:image/png;base64,${'A'.repeat(200)}`;
  const browser = stubBrowser(t, { 'notes.txt': Uint8Array.of(1, 2, 3) }, new Set(['https://offline.test/a.png', 'blob:https://game.test/7f3a']));
  const { fake, engine } = await glEngine();
  const bytes = engine.stats.textureBytes;
  await assert.rejects(engine.loadTexture('missing.png'), /2D loadTexture: missing\.png answered with status 404/);
  await assert.rejects(engine.loadTexture('https://offline.test/a.png'), /could not fetch https:\/\/offline\.test\/a\.png \(TypeError: Failed to fetch\)/);
  await assert.rejects(engine.loadTexture('blob:https://game.test/7f3a'),
    /could not fetch blob:https:\/\/game\.test\/7f3a \(TypeError: Failed to fetch\); pass the Blob itself/);
  assert.equal(browser.decoded.length, 0, 'nothing decoded after a failed request');
  await assert.rejects(engine.loadTexture('notes.txt'), /2D loadTexture: notes\.txt is not an image this browser can decode/);
  await assert.rejects(engine.loadTexture(long), (error: Error) => {
    assert.match(error.message, /data:image\/png;base64,A{42}\.\.\. is not an image/);
    assert.ok(!error.message.includes(long), 'a long address is shortened');
    return true;
  });
  assert.equal(engine.stats.textureBytes, bytes);
  assert.equal(fake.named('texSubImage2D').length, 0);
  engine.destroy();
});

test('2D loadTexture: an image over the GPU limit rejects with its size and the limit, and its bitmap is closed', async (t) => {
  const browser = stubBrowser(t, { 'wide.png': image(4097, 1), 'tall.png': image(1, 4097), 'edge.png': image(4096, 1) });
  const { fake, engine } = await glEngine(4096);
  const bytes = engine.stats.textureBytes;
  await assert.rejects(engine.loadTexture('wide.png'), /wide\.png is 4097×1, over the GPU limit of 4096 texels a side/);
  await assert.rejects(engine.loadTexture('tall.png'), /tall\.png is 1×4097/);
  assert.equal(engine.stats.textureBytes, bytes);
  assert.equal(fake.named('texSubImage2D').length, 0);
  const edge = await engine.loadTexture('edge.png');
  assert.equal(edge.width, 4096, 'the limit itself loads');
  assert.deepEqual(browser.bitmaps.map(b => b.closed), [1, 1, 1]);
  engine.destroy();
});

test('2D loadTexture: an engine destroyed before the call, during the request or during the decode makes no texture', async (t) => {
  const browser = stubBrowser(t, { 'a.png': image(2, 2) });
  {
    const { engine } = await glEngine();
    engine.destroy();
    await assert.rejects(engine.loadTexture('a.png'), /2D engine was destroyed/);
    assert.equal(browser.fetched.length, 0);
  }
  {
    // Destroyed in the same task as the call: the module arrives after it.
    const { engine } = await glEngine();
    const loading = engine.loadTexture('a.png');
    engine.destroy();
    await assert.rejects(loading, /2D engine was destroyed/);
    assert.equal(browser.fetched.length, 0);
  }
  {
    const { fake, engine } = await glEngine();
    browser.beforeAnswer = () => engine.destroy();
    await assert.rejects(engine.loadTexture('a.png'), /2D engine was destroyed/);
    browser.beforeAnswer = undefined;
    assert.equal(browser.decoded.length, 0, 'no decode after the engine is gone');
    assert.equal(fake.named('texSubImage2D').length, 0);
  }
  {
    const { fake, engine } = await glEngine();
    browser.beforeDecode = () => engine.destroy();
    await assert.rejects(engine.loadTexture('a.png'), /2D engine was destroyed/);
    browser.beforeDecode = undefined;
    assert.equal(browser.bitmaps.length, 1);
    assert.equal(browser.bitmaps[0].closed, 1, 'the decoded bitmap is closed');
    assert.equal(fake.named('texSubImage2D').length, 0);
    assert.equal(fake.named('createTexture').length, 0);
    assert.deepEqual(fake.misuse, []);
  }
});

test('2D loadTexture: a bad address, options or filter rejects before any request', async (t) => {
  const browser = stubBrowser(t, { 'a.png': image(1, 1) });
  const { engine } = await glEngine();
  await assert.rejects(engine.loadTexture(7 as unknown as string), /expected an address \(a string or a URL\) or a Blob/);
  await assert.rejects(engine.loadTexture('a.png', null as unknown as undefined), /options must be an object/);
  await assert.rejects(engine.loadTexture('a.png', { filter: 'smooth' as 'nearest' }), /filter must be 'nearest' or 'linear'/);
  assert.equal(browser.fetched.length, 0);
  engine.destroy();
});

test('2D loadTexture: a data: address is decoded without a request, base64 or percent-encoded, and a broken one says why', async (t) => {
  const browser = stubBrowser(t, {});
  const { engine } = await glEngine();
  const base64 = `data:image/png;base64,${btoa(String.fromCharCode(...image(2, 3)))}`;
  const a = await engine.loadTexture(base64);
  const b = await engine.loadTexture('data:image/png,%89%04%00%01%00');
  assert.deepEqual([a.width, a.height, b.width, b.height], [2, 3, 4, 1]);
  assert.deepEqual(browser.fetched, [], 'no request for a data: address');
  await assert.rejects(engine.loadTexture('data:image/png;base64,@@@'), /data:image\/png;base64,@@@ is a data: address whose base64 is broken/);
  await assert.rejects(engine.loadTexture('data:image/png,%8'), /broken percent escape at byte 15/);
  await assert.rejects(engine.loadTexture('data:image/png'), /data:image\/png is a data: address without a comma/);
  assert.equal(browser.bitmaps.length, 2);
  engine.destroy();
});

test('2D loadTexture: a Blob is decoded directly, and one that is no image is named by its size', async (t) => {
  const browser = stubBrowser(t, {});
  const { fake, engine } = await glEngine();
  const texture = await engine.loadTexture(new Blob([image(6, 2) as Uint8Array<ArrayBuffer>], { type: 'image/png' }));
  assert.deepEqual([texture.width, texture.height], [6, 2]);
  assert.deepEqual(browser.fetched, []);
  assert.equal(fake.named('texSubImage2D').length, 1);
  await assert.rejects(engine.loadTexture(new Blob(['abc'])), /2D loadTexture: a Blob of 3 bytes is not an image this browser can decode/);
  engine.destroy();
});

test('2D texture: filters are checked before allocation and linear uses the stock pipeline', async (t) => {
  stubBrowser(t, { 'hero.png': image(3, 2) });
  const { engine, fake } = await glEngine();
  const size = { width: 3, height: 2 };
  for (const format of ['r8', 'rg8', 'r16uint', 'r32float'] as const) {
    assert.throws(() => engine.createTexture({ ...size, format, filter: 'linear' }), /linear filtering requires 'rgba8'/);
  }
  assert.throws(() => engine.createTexture({ ...size, filter: 'cubic' as 'linear' }), /filter must be 'nearest' or 'linear'/);
  assert.equal(fake.named('createTexture').length, 0);
  const scene = engine.createScene();
  await scene.ready;
  scene.addSprite({ texture: engine.createTexture({ ...size, filter: 'linear' }) });
  scene.addSprite({ texture: await engine.loadTexture('hero.png', { filter: 'linear' }) });
  scene.addSprite({ texture: engine.createTexture({ ...size, filter: 'nearest' }) });
  engine.render(scene, engine.createCamera());
  assert.equal(fake.named('createProgram').length, 0);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});
