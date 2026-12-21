// A GPU span per view on both renderers, tagged with its frame and view (ViewList.gpu, stats), and the counts of spans
// that never arrived. The fake devices answer the timer queries with values chosen here.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const content = (): SceneContent => ({
  meshes: [buildMesh({ name: 'triangle', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] })],
  materials: [{ unlit: true }],
});

async function twoViews(engine: Engine) {
  const scene = await engine.createScene(content());
  scene.add(0);
  const list = await engine.prepareViews(scene, [
    { camera: engine.createCamera(), rect: { x: 0, y: 0, width: 32, height: 48 } },
    { camera: engine.createCamera(), rect: { x: 32, y: 0, width: 32, height: 48 }, temporalScale: 1 },
  ]);
  return { scene, list };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test('webgpu: each view resolves its own span between two empty passes, with the raw timestamps', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60 });
  try {
    const device = fake.device() as unknown as GPUDevice;
    // Query 0 to 3: the begin pass's two, then the end pass's two, in nanoseconds.
    const times = [5_000_000, 5_000_100, 7_000_000, 7_500_000];
    const createBuffer = device.createBuffer.bind(device);
    device.createBuffer = (d) => {
      const buffer = createBuffer(d);
      if (d.label?.startsWith('timestamps.readback') && d.size === 32) {
        buffer.getMappedRange = () => new Uint32Array(times.flatMap((t) => [t, 0])).buffer;
      }
      return buffer;
    };
    const order: string[][] = [];
    const createEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = createEncoder(...args), ops: string[] = [];
      order.push(ops);
      const render = encoder.beginRenderPass.bind(encoder), compute = encoder.beginComputePass.bind(encoder);
      const resolve = encoder.resolveQuerySet.bind(encoder);
      encoder.beginRenderPass = (d) => { ops.push('render'); return render(d); };
      encoder.beginComputePass = (d) => { ops.push(d!.label!); return compute(d); };
      encoder.resolveQuerySet = (...a) => { ops.push('resolve'); resolve(...a); };
      return encoder;
    };
    const { scene, list } = await twoViews(engine);
    order.length = 0;
    engine.frameViews(scene, list, 16);
    const frames = order.filter((ops) => ops.includes('view span begin'));
    assert.equal(frames.length, 2);
    for (const ops of frames) {
      assert.equal(ops[0], 'view span begin');
      assert.deepEqual(ops.slice(-2), ['view span end', 'resolve']);
      assert.ok(ops.indexOf('render') > 0);
    }
    assert.equal(list.gpu(0)!.sampleFrame, 0, 'nothing has been read back yet');
    await settle();
    for (let i = 0; i < 2; i++) {
      const g = list.gpu(i)!;
      assert.deepEqual([g.view, g.sampleFrame, g.spanMs, g.beginNs, g.endNs, g.samples, g.dropped, g.expired],
        [i, engine.stats.frame, 2.5, 5_000_000, 7_500_000, 1, 0, 0]);
    }
    assert.throws(() => list.gpu(2), /out of range/);
    // Three readback buffers per view: the fourth frame before any map resolves is not measured.
    for (let f = 2; f <= 5; f++) engine.frameViews(scene, list, f * 16);
    assert.deepEqual([list.gpu(0)!.dropped, list.gpu(1)!.dropped], [1, 1]);
    await settle();
    assert.deepEqual([list.gpu(0)!.samples, list.gpu(1)!.samples], [4, 4]);
    // The stats carry the last view's span.
    engine.frameViews(scene, list, 96);
    assert.equal(engine.stats.gpuSampleView, 1);
    assert.equal(engine.stats.gpuMs.total, 2.5);
    assert.equal(engine.stats.gpuSamplesDropped, 1);
    list.release();
    await settle();
    assert.equal(engine.stats.gpuErrors, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
});

/** A fake context with EXT_disjoint_timer_query_webgl2 whose queries are scripted. */
function timedGl() {
  const fake: FakeGl = createFakeGl({ extensions: ['EXT_color_buffer_float', 'EXT_disjoint_timer_query_webgl2'] });
  const gl = fake.gl as unknown as Record<string, unknown> & { getParameter(p: number): unknown; QUERY_RESULT_AVAILABLE: number; QUERY_RESULT: number };
  const state = { disjoint: false, outer: null as object | null, begun: 0, ended: 0, ns: 3_000_000 };
  const getParameter = gl.getParameter.bind(gl);
  const disjoint = (gl.getExtension as (n: string) => { GPU_DISJOINT_EXT: number })('EXT_disjoint_timer_query_webgl2').GPU_DISJOINT_EXT;
  gl.getParameter = (p: number) => {
    if (p !== disjoint) return getParameter(p);
    const was = state.disjoint;
    state.disjoint = false;
    return was;
  };
  gl.createQuery = () => ({});
  gl.deleteQuery = () => {};
  gl.getQuery = () => state.outer;
  gl.beginQuery = () => { state.begun++; };
  gl.endQuery = () => { state.ended++; };
  gl.getQueryParameter = (_q: unknown, p: number) => (p === gl.QUERY_RESULT_AVAILABLE ? true : state.ns);
  return { gl: fake.gl, state };
}

test('webgl2: spans per view and per single-camera frame, a disjoint GPU expires them, an open query drops them', async () => {
  const { gl, state } = timedGl();
  const engine = await createEngine(new FakeCanvas(gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  try {
    assert.equal(engine.stats.timestampQuery, true);
    const { scene, list } = await twoViews(engine);
    engine.frameViews(scene, list, 16);
    engine.frameViews(scene, list, 32);
    const first = engine.stats.frame - 1;
    for (let i = 0; i < 2; i++) {
      const g = list.gpu(i)!;
      assert.deepEqual([g.view, g.sampleFrame, g.spanMs, g.beginNs, g.endNs, g.samples, g.dropped, g.expired], [i, first, 3, 0, 0, 1, 0, 0]);
    }
    // One disjoint flag, read by the first view's timer, expires the pending query of both.
    state.disjoint = true;
    engine.frameViews(scene, list, 48);
    assert.deepEqual([list.gpu(0)!.expired, list.gpu(1)!.expired], [1, 1]);
    assert.deepEqual([list.gpu(0)!.sampleFrame, list.gpu(1)!.sampleFrame], [first, first]);
    state.outer = {};
    const begun = state.begun;
    engine.frameViews(scene, list, 64);
    assert.equal(state.begun, begun);
    assert.deepEqual([list.gpu(0)!.dropped, list.gpu(1)!.dropped], [1, 1]);
    state.outer = null;
    // A single-camera frame is view 0, on the engine's own timer.
    engine.frame(scene, engine.createCamera(), 80);
    engine.frame(scene, engine.createCamera(), 96);
    assert.equal(engine.stats.gpuSampleView, 0);
    assert.equal(engine.stats.gpuSampleFrame, engine.stats.frame - 1);
    assert.equal(engine.stats.gpuMs.total, 3);
    assert.equal(state.begun, state.ended);
    list.release();
  } finally { engine.destroy(); }
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': timestamps off leaves no span and no timer work', async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const timed = fake ? null : timedGl();
    const canvas = fake?.canvas ?? new FakeCanvas(timed!.gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, timestamps: false });
    try {
      let passes = 0;
      if (fake) {
        const device = fake.device() as unknown as GPUDevice;
        const create = device.createCommandEncoder.bind(device);
        device.createCommandEncoder = (...args) => {
          const encoder = create(...args), compute = encoder.beginComputePass.bind(encoder);
          encoder.beginComputePass = (d) => { passes++; return compute(d); };
          return encoder;
        };
      }
      const { scene, list } = await twoViews(engine);
      engine.frameViews(scene, list, 16);
      assert.equal(list.gpu(0), null);
      assert.equal(list.gpu(1), null);
      assert.equal(engine.stats.timestampQuery, false);
      assert.equal(engine.stats.gpuSampleView, null);
      assert.equal(passes, 0);
      assert.equal(timed?.state.begun ?? 0, 0);
    } finally { engine.destroy(); fake?.restore(); }
  });
}
