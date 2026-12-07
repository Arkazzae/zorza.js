// Backend selection (src/gpu/backend.ts): 'auto' falls through to WebGL 2 only while the canvas is unbound and
// records why it passed WebGPU over; a forced backend starts or names its reason; the support query predicts 'auto'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBackendPreference, checkBackendSupport, checkWebGL2On, openBackend } from '../../src/gpu/backend.ts';
import { destroyGl, NO_WEBGL2 } from '../../src/gpu/gl.ts';
import { destroyGpu, PROBE_RGBA8, probeDevice } from '../../src/gpu/gpu.ts';
import { REQUIREMENTS_URL } from '../../src/gpu/support.ts';
import { createFakeGl, FakeCanvas } from './fake-gl.ts';
import '../render/fakes.ts'; // the WebGPU usage constants

const nav = navigator as unknown as Record<string, unknown>;

interface ProbeFake {
  /** What the probe's readback holds (default: the right pixel). */
  pixel?: readonly number[];
  /** An uncaptured GPU error the device reports when the probe submits. */
  drawError?: string;
  /** The readback's mapAsync rejects with this, or never settles ('hang'). */
  map?: Error | 'hang';
}

/** A device that runs the start-up probe (gpu.ts probeDevice) as `probe` says, counting what it made and released. */
function probeDeviceFake(probe: ProbeFake = {}) {
  const made = { textures: 0, buffers: 0, released: 0, submits: 0, prevented: 0 };
  const listeners = new Set<(e: unknown) => void>();
  const device = {
    destroyed: false, features: new Set<string>(), limits: {},
    addEventListener(type: string, f: (e: unknown) => void) { if (type === 'uncapturederror') listeners.add(f); },
    removeEventListener(type: string, f: (e: unknown) => void) { if (type === 'uncapturederror') listeners.delete(f); },
    listeners,
    lost: new Promise(() => {}),
    destroy() { device.destroyed = true; },
    createTexture() { made.textures++; return { createView: () => ({}), destroy() { made.released++; } }; },
    createBuffer() {
      made.buffers++;
      return {
        mapAsync: () => probe.map === 'hang' ? new Promise(() => {}) : probe.map ? Promise.reject(probe.map) : Promise.resolve(),
        getMappedRange: () => new Uint8Array(probe.pixel ?? PROBE_RGBA8).buffer,
        unmap() {}, destroy() { made.released++; },
      };
    },
    createShaderModule: () => ({}),
    createRenderPipelineAsync: async () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({ setPipeline() {}, draw() {}, end() {} }), copyTextureToBuffer() {}, finish: () => ({}),
    }),
    queue: {
      submit() {
        made.submits++;
        if (probe.drawError) for (const f of listeners) f({ error: { message: probe.drawError }, preventDefault() { made.prevented++; } });
      },
    },
  };
  return { device, made };
}

/** A navigator.gpu whose adapter gives `device` (or rejects requestDevice with `deviceError`). */
function installGpu(options: { adapter?: boolean; deviceError?: Error; probe?: ProbeFake } = {}) {
  const { device, made } = probeDeviceFake(options.probe);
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
  return { device, made, restore: () => { delete nav.gpu; } };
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

test('backend: the start-up probe draws and reads back before the canvas is touched, and releases what it made', async () => {
  const gpu = installGpu();
  try {
    const context = { configure() {}, unconfigure() {} };
    const canvas = new FakeCanvas(createFakeGl().gl, 64, 48, context);
    const opened = await openBackend(canvas.canvas, 'f', {});
    assert.equal(opened.backend, 'webgpu');
    assert.deepEqual(opened.skipped, []);
    assert.deepEqual([gpu.made.textures, gpu.made.buffers, gpu.made.released, gpu.made.submits], [1, 1, 2, 1]);
    assert.deepEqual(canvas.asked, ['webgpu']);
    destroyGpu(opened.gpu!);
  } finally {
    gpu.restore();
  }
});

test('backend: a probe that fails falls through in auto, with its stage, and is a WebGPU error when forced', async () => {
  const cases: [ProbeFake, string, RegExp][] = [
    [{ pixel: [255, 0, 0, 255] }, 'pixel', /drew rgba\(255, 0, 0, 255\) in a test draw of rgba\(51, 102, 204, 255\) over rgba\(255, 0, 0, 255\)/],
    [{ pixel: [0, 0, 0, 0] }, 'pixel', /drew rgba\(0, 0, 0, 0\)/],
    [{ drawError: 'pipeline refused' }, 'draw', /failed a test draw: pipeline refused/],
    [{ map: new Error('device lost while mapping') }, 'readback', /did not return a test draw: device lost while mapping/],
  ];
  for (const [probe, stage, message] of cases) {
    const auto = installGpu({ probe });
    try {
      const canvas = new FakeCanvas(createFakeGl().gl, 64, 48, { configure() {}, unconfigure() {} });
      const opened = await openBackend(canvas.canvas, 'createEngine', {});
      assert.equal(opened.backend, 'webgl2', stage);
      assert.equal(opened.skipped.length, 1);
      assert.equal(opened.skipped[0].stage, stage);
      assert.match(opened.skipped[0].message, message);
      assert.deepEqual(canvas.asked, ['webgl2'], 'no WebGPU context was asked for: the canvas stayed free');
      assert.equal(auto.device.destroyed, true, 'the device that failed is destroyed');
      assert.equal(auto.made.released, auto.made.textures + auto.made.buffers, 'the probe released its texture and buffer');
      assert.equal(auto.device.listeners.size, 0, 'the probe removed its error listener');
      if (probe.drawError) assert.equal(auto.made.prevented, 1, 'the error the probe caught does not reach the console');
      destroyGl(opened.gl!);
    } finally {
      auto.restore();
    }
    const forced = installGpu({ probe });
    try {
      const canvas = new FakeCanvas(createFakeGl().gl, 64, 48, { configure() {}, unconfigure() {} });
      await assert.rejects(openBackend(canvas.canvas, 'createEngine', { backend: 'webgpu' }), (e: Error) => {
        assert.equal(e.name, 'EngineError');
        assert.match(e.message, /^createEngine: WebGPU started, but the device /);
        assert.match(e.message, message);
        return true;
      });
      assert.deepEqual(canvas.asked, [], 'a forced start that failed its probe left the canvas alone');
      assert.equal(forced.device.destroyed, true);
    } finally {
      forced.restore();
    }
  }
});

test('backend: a readback that never comes fails the probe at its timeout', async () => {
  const { device, made } = probeDeviceFake({ map: 'hang' });
  const result = await probeDevice(device as unknown as GPUDevice, 20);
  assert.deepEqual(result, { stage: 'readback', message: 'The device did not return a test draw: no result within 20 ms' });
  assert.equal(made.released, 2);
  assert.equal(await probeDevice(probeDeviceFake().device as unknown as GPUDevice), null);
});

test('backend: a failure after the canvas was bound is a WebGPU error, forced or auto, naming the fresh canvas', async () => {
  for (const backend of ['auto', 'webgpu'] as const) {
    const gpu = installGpu();
    try {
      const refusing = { configure() { throw new Error('format refused'); }, unconfigure() {} };
      const bound = new FakeCanvas(createFakeGl().gl, 64, 48, refusing);
      await assert.rejects(openBackend(bound.canvas, 'createEngine', { backend }),
        /^EngineError: createEngine: WebGPU failed after the canvas was bound to it \(configure\): format refused .*fresh canvas/);
      assert.deepEqual(bound.asked, ['webgpu'], backend);
      assert.equal(gpu.device.destroyed, true, 'the started device is destroyed');
    } finally {
      gpu.restore();
    }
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
