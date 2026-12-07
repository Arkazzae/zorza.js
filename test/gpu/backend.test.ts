// Backend selection (src/gpu/backend.ts): 'auto' falls through to WebGL 2 only while the canvas is unbound and
// records why it passed WebGPU over; a forced backend starts or names its reason; the support query predicts 'auto'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBackendPreference, checkBackendSupport, checkWebGL2On, openBackend } from '../../src/gpu/backend.ts';
import { destroyGl, NO_WEBGL2 } from '../../src/gpu/gl.ts';
import { destroyGpu } from '../../src/gpu/gpu.ts';
import { REQUIREMENTS_URL } from '../../src/gpu/support.ts';
import { createFakeGl, FakeCanvas } from './fake-gl.ts';

const nav = navigator as unknown as Record<string, unknown>;

/** A navigator.gpu whose adapter gives `device` (or rejects requestDevice with `deviceError`). */
function installGpu(options: { adapter?: boolean; deviceError?: Error } = {}) {
  const device = {
    destroyed: false, features: new Set<string>(), limits: {},
    addEventListener() {}, removeEventListener() {},
    lost: new Promise(() => {}),
    destroy() { device.destroyed = true; },
  };
  const limits = { maxBufferSize: 1, maxStorageBufferBindingSize: 1, maxTextureDimension2D: 1, maxTextureArrayLayers: 1, maxUniformBufferBindingSize: 1 };
  nav.gpu = {
    requestAdapter: async () => options.adapter === false ? null : {
      features: new Set<string>(), limits, info: { vendor: 'fake' },
      requestDevice: async () => {
        if (options.deviceError) throw options.deviceError;
        return device;
      },
    },
    getPreferredCanvasFormat: () => 'bgra8unorm',
  };
  return { device, restore: () => { delete nav.gpu; } };
}

test('backend: the option accepts auto, webgpu and webgl2', () => {
  assert.equal(checkBackendPreference(undefined, 'f'), 'auto');
  for (const value of ['auto', 'webgpu', 'webgl2']) assert.equal(checkBackendPreference(value, 'f'), value);
  assert.throws(() => checkBackendPreference('webgl', 'createEngine2D'), /createEngine2D: backend must be 'auto', 'webgpu' or 'webgl2', not "webgl"/);
});

test('backend: forced webgl2 never asks navigator.gpu and leaves the canvas to WebGL', async () => {
  let asked = false;
  Object.defineProperty(navigator, 'gpu', { configurable: true, get() { asked = true; return undefined; } });
  try {
    const fake = createFakeGl();
    const canvas = new FakeCanvas(fake.gl);
    const opened = await openBackend(canvas.canvas, 'f', { backend: 'webgl2' });
    assert.equal(opened.backend, 'webgl2');
    assert.deepEqual(opened.skipped, []);
    assert.equal(asked, false);
    assert.deepEqual(canvas.asked, ['webgl2']);
    destroyGl(opened.gl!);
    assert.equal(canvas.listeners, 0);
  } finally {
    delete nav.gpu;
  }
});

test('backend: auto without navigator.gpu starts WebGL 2 and records the adapter stage', async () => {
  const fake = createFakeGl();
  const canvas = new FakeCanvas(fake.gl);
  const opened = await openBackend(canvas.canvas, 'createEngine2D', {});
  assert.equal(opened.backend, 'webgl2');
  assert.equal(opened.skipped.length, 1);
  const [skipped] = opened.skipped;
  assert.equal(skipped.backend, 'webgpu');
  assert.equal(skipped.stage, 'adapter');
  assert.match(skipped.message, /navigator\.gpu is missing/);
  assert.doesNotMatch(skipped.message, /createEngine:|See https/, 'the reason carries no factory prefix or link');
  destroyGl(opened.gl!);
});

test('backend: auto falls through on a failed device and on a canvas that gives no WebGPU context', async () => {
  const failing = installGpu({ deviceError: new Error('device refused') });
  try {
    const canvas = new FakeCanvas(createFakeGl().gl);
    const opened = await openBackend(canvas.canvas, 'f', {});
    assert.equal(opened.backend, 'webgl2');
    assert.deepEqual(opened.skipped.map(s => [s.stage, s.message]), [['device', 'device refused']]);
    assert.deepEqual(canvas.asked, ['webgl2'], 'no WebGPU context was asked for before the device existed');
    destroyGl(opened.gl!);
  } finally {
    failing.restore();
  }
  const working = installGpu();
  try {
    const canvas = new FakeCanvas(createFakeGl().gl, 64, 48, null);
    const opened = await openBackend(canvas.canvas, 'f', {});
    assert.equal(opened.backend, 'webgl2');
    assert.equal(opened.skipped[0].stage, 'context');
    assert.equal(working.device.destroyed, true, 'the unused device is destroyed');
    assert.deepEqual(canvas.asked, ['webgpu', 'webgl2']);
    destroyGl(opened.gl!);
  } finally {
    working.restore();
  }
});

test('backend: auto starts WebGPU when it can; a failure after the canvas is bound needs a fresh canvas', async () => {
  const gpu = installGpu();
  try {
    let configured = 0;
    const context = { configure() { configured++; }, unconfigure() {} };
    const canvas = new FakeCanvas(createFakeGl().gl, 64, 48, context);
    const opened = await openBackend(canvas.canvas, 'f', {});
    assert.equal(opened.backend, 'webgpu');
    assert.equal(configured, 1);
    assert.deepEqual(canvas.asked, ['webgpu']);
    destroyGpu(opened.gpu!);

    const refusing = { configure() { throw new Error('format refused'); }, unconfigure() {} };
    const bound = new FakeCanvas(createFakeGl().gl, 64, 48, refusing);
    await assert.rejects(openBackend(bound.canvas, 'createEngine2D', {}),
      /createEngine2D: WebGPU failed after the canvas was bound to it \(configure\): format refused .*fresh canvas/);
    assert.deepEqual(bound.asked, ['webgpu'], 'no WebGL 2 context is asked of a bound canvas');
  } finally {
    gpu.restore();
  }
});

test('backend: forced webgpu throws what createGpu throws; nothing at all names both reasons and one link', async () => {
  await assert.rejects(openBackend(new FakeCanvas(createFakeGl().gl).canvas, 'f', { backend: 'webgpu' }),
    (e: Error) => e.name === 'EngineError' && e.message.startsWith('createEngine: This browser does not offer WebGPU'));
  await assert.rejects(openBackend(new FakeCanvas(null).canvas, 'createEngine2D', { backend: 'webgl2' }),
    (e: Error) => e.message === `createEngine2D: ${NO_WEBGL2} See ${REQUIREMENTS_URL}`);
  await assert.rejects(openBackend(new FakeCanvas(null).canvas, 'createEngine2D', {}), (e: Error) => {
    assert.match(e.message, /^createEngine2D: neither backend could start\. WebGPU \(adapter\): This browser does not offer WebGPU.* WebGL 2: The browser gave no WebGL 2 context/);
    assert.equal(e.message.split(REQUIREMENTS_URL).length, 2, 'one link');
    return true;
  });
});

test('backend: a lost WebGL 2 context is an error, not a start', async () => {
  const fake = createFakeGl();
  fake.lost = true;
  await assert.rejects(openBackend(new FakeCanvas(fake.gl).canvas, 'f', { backend: 'webgl2' }), /context is lost/);
});

test('backend: the WebGL 2 support check classifies the renderer and gives the context back', async () => {
  assert.equal(checkWebGL2On(null).status, 'no-canvas');
  assert.equal(checkWebGL2On(new FakeCanvas(null).canvas).status, 'no-webgl2');
  const hardware = createFakeGl({ renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)' });
  const ok = checkWebGL2On(new FakeCanvas(hardware.gl).canvas);
  assert.deepEqual([ok.status, ok.supported, ok.message], ['ok', true, '']);
  assert.match(ok.renderer, /Apple M3/);
  assert.equal(hardware.lost, true, 'WEBGL_lose_context released the disposable context');
  const software = checkWebGL2On(new FakeCanvas(createFakeGl({ renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))' }).gl).canvas);
  assert.deepEqual([software.status, software.supported], ['software-renderer', true]);
  assert.match(software.message, /software/);
  // Node has neither document nor OffscreenCanvas, nor navigator.gpu.
  const support = await checkBackendSupport();
  assert.deepEqual([support.auto, support.webgpu.status, support.webgl2.status], [null, 'no-webgpu', 'no-canvas']);
});
