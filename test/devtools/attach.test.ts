import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attach, createTrace, exportTrace, readTrace, statistics, watchQueue } from '../../src/devtools/index.ts';
import { createEngine, lookAt, type Engine, type SceneContent } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { installFakeWebGpu, type FakeWebGpu } from '../render/fakes.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

const box: MeshDesc = {
  name: 'box', layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
  indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
  aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
};
const content: SceneContent = { meshes: [box], statics: [{ mesh: 0 }] };

/** Makes every timestamp readback hold a 5 ms span for each pass: begin 1 ms, end 6 ms. */
function timeReadbacks(): void {
  const gpu = (navigator as unknown as { gpu: { requestAdapter(): Promise<{ requestDevice(d?: object): Promise<GPUDevice> }> } }).gpu;
  const adapter = gpu.requestAdapter.bind(gpu);
  gpu.requestAdapter = async () => {
    const a = await adapter(), device = a.requestDevice;
    a.requestDevice = async (d?: object) => {
      const made = await device(d), createBuffer = made.createBuffer.bind(made);
      made.createBuffer = (desc: GPUBufferDescriptor) => {
        const buffer = createBuffer(desc);
        if (desc.label?.startsWith('timestamps.readback')) {
          buffer.getMappedRange = () => new BigUint64Array(Array.from({ length: desc.size / 8 }, (_, i) => i % 2 ? 6_000_000n : 1_000_000n)).buffer;
        }
        return buffer;
      };
      return made;
    };
    return a;
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

async function webgpu(timestamps: boolean, run: (engine: Engine, fake: FakeWebGpu) => Promise<void>): Promise<void> {
  const fake = installFakeWebGpu();
  timeReadbacks();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium', timestamps, onError: m => { throw new Error(m); } });
    await run(engine, fake);
    engine.destroy();
  } finally {
    fake.restore();
  }
}

test('WebGPU: late timestamps reach the row of the frame that was drawn', async () => {
  await webgpu(true, async (engine) => {
    const scene = await engine.createScene(content), camera = engine.createCamera();
    const trace = createTrace();
    const attachment = attach(engine, trace);
    assert.throws(() => attach(engine, createTrace()), /already attached/);
    // Three draws before any readback resolves: stats then hold only the last one.
    for (let f = 1; f <= 3; f++) engine.frame(scene, camera, f * 16);
    await settle();
    engine.frame(scene, camera, 64);
    await settle();
    engine.cut();
    engine.frame(scene, camera, 80);
    const rows = trace.frames();
    assert.deepEqual(rows.map(r => r.gpuMs), [null, null, 5, 5, null]);
    assert.deepEqual(rows.map(r => r.arrivedOn), [null, null, 4, 5, null]);
    assert.equal(trace.counters.dropped, 2);
    assert.deepEqual(rows.map(r => r.intervalMs), [null, 16, 16, 16, 16]);
    assert.ok(rows.every(r => r.callerMs !== null && r.view === 0 && r.drawCalls > 0));
    assert.ok(rows[4].marks.includes('cut'));
    assert.equal(trace.meta.backend, 'webgpu');
    assert.deepEqual(trace.meta.adapter, { vendor: 'fake', architecture: 'fake', fallback: false });
    const file = readTrace(exportTrace(trace));
    assert.deepEqual([file.meta.quality, file.meta.scale, file.meta.viewport], ['medium', engine.stats.renderScale, { width: 64, height: 48 }]);
    attachment.detach();
    attachment.detach();
  });
});

test('WebGPU without timers, and a view list: a row per view, GPU time missing', async () => {
  await webgpu(false, async (engine) => {
    const scene = await engine.createScene(content), camera = engine.createCamera(), side = engine.createCamera();
    const views = await engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: 32, height: 48 } }, { camera: side, rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    const trace = createTrace();
    attach(engine, trace);
    for (let f = 1; f <= 3; f++) { engine.frameViews(scene, views, f * 16); await settle(); }
    assert.deepEqual(trace.frames().map(r => [r.frame, r.view]), [[1, 0], [1, 1], [2, 0], [2, 1], [3, 0], [3, 1]]);
    assert.ok(trace.frames().every(r => r.gpuMs === null));
    assert.deepEqual([statistics(trace.frames()).gpu.count, statistics(trace.frames()).gpu.p95], [0, null]);
    assert.ok(!readTrace(exportTrace(trace)).instrumentation.includes('gpu-timestamps'));
  });
});

test('an upscaled view that keeps its picture over a change of the render scale is no history reset; a cut is one', async () => {
  const fake = installFakeWebGpu({ width: 320, height: 160 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', msaa: 1, onError: m => { throw new Error(m); } });
    engine.resize(320, 160, 1);
    const scene = await engine.createScene(content), camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    await createUpscaler(scene);
    const views = await engine.prepareViews(scene, [{ camera }]), trace = createTrace();
    attach(engine, trace);
    const marks: Record<number, readonly string[]> = {};
    for (let f = 1; f <= 24; f++) {
      if (f === 16) engine.post.renderScale = 0.75;
      if (f === 20) views.cut(0);
      engine.frameViews(scene, views, f * 16);
      await settle();
      marks[f] = trace.at(trace.length - 1).marks.filter(m => m === 'historyReset');
      if (f === 16) assert.ok(views.record(0).colorAge > 0 && views.record(0).reason === 'resize', 'the upscaler kept the colour');
    }
    assert.deepEqual([marks[16], marks[20], marks[24]], [[], ['historyReset'], []]);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('WebGPU view lists: each view row gets its own GPU span, once', async () => {
  await webgpu(true, async (engine) => {
    const scene = await engine.createScene(content), camera = engine.createCamera(), side = engine.createCamera();
    const views = await engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: 32, height: 48 } }, { camera: side, rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    const trace = createTrace();
    attach(engine, trace);
    for (let f = 1; f <= 5; f++) { engine.frameViews(scene, views, f * 16); await settle(); }
    const rows = trace.frames();
    assert.equal(rows.length, 10);
    const timed = rows.filter(r => r.gpuMs !== null);
    // Both views of the frames whose readbacks came back while the trace listened.
    assert.ok(timed.length >= 4 && timed.length % 2 === 0, String(timed.length));
    for (const r of timed) assert.equal(r.gpuMs, 5, `frame ${r.frame} view ${r.view}`);
    for (const view of [0, 1]) {
      assert.equal(timed.filter(r => r.view === view).length, timed.length / 2, `view ${view}`);
    }
    // Nothing arrived twice: every sample found a row of its own that had none.
    assert.equal(trace.counters.dropped, 0);
  });
});

test('the start loop is recorded after each frame, and detaching twice leaves the engine as it was', async () => {
  await webgpu(false, async (engine, fake) => {
    const scene = await engine.createScene(content), camera = engine.createCamera();
    const methods = () => [engine.frame, engine.frameViews, engine.start, engine.cut];
    const before = methods();
    const trace = createTrace();
    const attachment = attach(engine, trace);
    assert.ok(methods().every((m, i) => m !== before[i]));
    let after = 0, updates = 0;
    engine.start(scene, camera, () => { updates++; }, () => { after++; });
    for (const now of [100, 116, 149]) assert.equal(fake.stepFrame(now), 1);
    assert.deepEqual(trace.frames().map(r => [r.intervalMs, r.callerMs]), [[null, null], [16, null], [33, null]]);
    attachment.detach();
    attachment.detach();
    assert.deepEqual(methods(), before);
    fake.stepFrame(166);
    engine.cut();
    assert.deepEqual([trace.length, after, updates], [3, 4, 4]);
    engine.stop();
    // A second trace can attach once the first is gone.
    attach(engine, createTrace()).detach();
    // An update that destroys the scene ends the frame before anything is drawn.
    const again = createTrace();
    attach(engine, again);
    engine.frame(scene, camera, 200, () => scene.destroy());
    assert.equal(again.length, 0);
  });
});

test('WebGL 2: CPU phases and intervals are recorded, GPU time is missing', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium' });
  const scene = await engine.createScene(content), camera = engine.createCamera();
  const trace = createTrace();
  const attachment = attach(engine, trace);
  for (let f = 1; f <= 3; f++) engine.frame(scene, camera, f * 16);
  const rows = trace.frames();
  assert.deepEqual(rows.map(r => [r.intervalMs, r.gpuMs]), [[null, null], [16, null], [16, null]]);
  assert.equal(readTrace(exportTrace(trace)).meta.backend, 'webgl2');
  attachment.detach();
  engine.destroy();
  assert.throws(() => attach(engine, trace), /destroyed/);
});

test('a busy queue records a skipped callback, distinct from the draws', () => {
  let busy = false, draws = 0;
  const queue = { pending: 0, available: true, trySubmit: (draw: () => void) => (busy ? null : (draw(), Promise.resolve('complete' as const))) };
  const original = queue.trySubmit, trace = createTrace();
  const attachment = watchQueue(queue, trace);
  void queue.trySubmit(() => { draws++; });
  busy = true;
  assert.equal(queue.trySubmit(() => { draws++; }), null);
  queue.available = false;
  queue.trySubmit(() => {});
  assert.deepEqual([draws, trace.length, trace.skipped().length, trace.skipped()[0].reason], [1, 0, 1, 'queue']);
  attachment.detach();
  attachment.detach();
  assert.equal(queue.trySubmit, original);
});
