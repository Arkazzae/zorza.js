// zorzajs/pass-times on the fake devices of both backends: which queries each pass writes, how the read-back times are
// named and summed, what WebGL 2 does with its one query at a time, and that everything goes again.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { createPassTimes } from '../../src/pass-times/index.ts';
import { PASS_TIMERS } from '../../src/render/pass-timers.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const SAME = { name: 'same', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' };
const LIST: ScreenPassDesc[] = [{ name: 'first', hook: SAME, output: {} }, { name: 'second', hook: SAME }];
/** A macrotask: the readbacks' promises have run. */
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

function content(): SceneContent {
  const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  return { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] } as unknown as SceneContent;
}

interface Stamps { querySet: { label: string }; beginningOfPassWriteIndex?: number; endOfPassWriteIndex?: number }
type Timed = { label?: string; timestampWrites?: Stamps };

/** The render passes encoded from now on, by label with the timestamps they write. */
function passes(fake: ReturnType<typeof installFakeWebGpu>): Timed[] {
  const list: Timed[] = [];
  const device = fake.device() as unknown as { createCommandEncoder(): { beginRenderPass(p: Timed): unknown } };
  const create = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = () => {
    const e = create(), begin = e.beginRenderPass.bind(e);
    e.beginRenderPass = (p) => { list.push({ label: p.label, timestampWrites: p.timestampWrites && { ...p.timestampWrites } }); return begin(p); };
    return e;
  };
  return list;
}

/** Every read-back of pass times says that the pass of query pair p took p + 1 milliseconds. */
function script(fake: ReturnType<typeof installFakeWebGpu>): void {
  const device = fake.device() as unknown as { createBuffer(d: { label?: string; size: number }): { getMappedRange(): ArrayBuffer } };
  const create = device.createBuffer.bind(device);
  device.createBuffer = (d) => {
    const buffer = create(d);
    if (d.label?.startsWith('pass times readback')) {
      buffer.getMappedRange = () => {
        const words = new Uint32Array(d.size / 4);
        for (let p = 0; p < PASS_TIMERS.length + LIST.length; p++) words[p * 4 + 2] = (p + 1) * 1_000_000;
        return words.buffer;
      };
    }
    return buffer;
  };
}

const E = PASS_TIMERS.length;

test('WebGPU: each pass of a list is stamped and read back under its name, and remove() takes it all out', async () => {
  const fake = installFakeWebGpu({ timestamps: true });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const scene = await engine.createScene(content(), { screen: LIST });
    engine.frame(scene, camera, 16);
    const bytes = engine.stats.bufferBytes;
    script(fake);
    const times = await createPassTimes(scene);
    assert.equal(times.available, true);
    assert.deepEqual([Object.keys(times.screen), Object.keys(times.engine)], [['first', 'second'], [...PASS_TIMERS]]);
    await assert.rejects(createPassTimes(scene), /already has pass times/);
    const seen = passes(fake);
    engine.frame(scene, camera, 32);
    const chain = seen.filter((p) => p.label?.startsWith('screen pass'));
    assert.deepEqual(chain.map((p) => [p.label, p.timestampWrites!.querySet.label, p.timestampWrites!.beginningOfPassWriteIndex, p.timestampWrites!.endOfPassWriteIndex]),
      [['screen pass first', 'pass times', 2 * E, 2 * E + 1], ['screen pass second', 'pass times', 2 * E + 2, 2 * E + 3]]);
    engine.frame(scene, camera, 48);
    await settle();
    assert.equal(times.samples, 1);
    assert.deepEqual({ ...times.screen }, { first: E + 1, second: E + 2 });
    // A resting pass reads 0, not its last time.
    scene.screen!.pass('first').enabled = false;
    for (const at of [52, 56]) { engine.frame(scene, camera, at); await settle(); }
    assert.deepEqual({ ...times.screen }, { first: 0, second: E + 2 });
    scene.screen!.pass('first').enabled = true;
    seen.length = 0;
    times.remove();
    engine.frame(scene, camera, 64);
    assert.ok(seen.filter((p) => p.label?.startsWith('screen pass')).every((p) => p.timestampWrites === undefined));
    assert.equal(engine.stats.bufferBytes, bytes, 'the queries\' buffers are gone');
    assert.ok(![...fake.live].some((r) => r.label === 'pass times'));
    (await createPassTimes(scene)).remove();
    scene.destroy();
    await assert.rejects(createPassTimes(scene), /destroyed/);
    engine.destroy();
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

test("WebGPU: the views of a list write their engine passes and their chain's to queries of their own, summed", async () => {
  const fake = installFakeWebGpu({ timestamps: true });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    const camera = engine.createCamera(), other = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    lookAt(other, 3, 2, 3, 0, 0, 0);
    const scene = await engine.createScene(content(), { screen: LIST });
    script(fake);
    const times = await createPassTimes(scene);
    const list = await engine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 48 } }, { camera: other, rect: { x: 32, y: 0, width: 32, height: 48 } }]);
    const seen = passes(fake);
    for (let f = 1; f <= 4; f++) engine.frameViews(scene, list, f * 16);
    await settle();
    const forward = seen.filter((p) => p.label === 'forward').slice(0, 2);
    assert.ok(forward.every((p) => p.timestampWrites?.querySet.label === 'pass times'));
    assert.notEqual(forward[0].timestampWrites!.querySet, undefined);
    // Two views: every pass that ran twice over. main is pair 0, output pair 1.
    assert.deepEqual([times.engine.main, times.engine.output, times.engine.bloom, times.screen.first, times.screen.second],
      [2, 4, 0, 2 * (E + 1), 2 * (E + 2)]);
    seen.length = 0;
    times.remove();
    engine.frameViews(scene, list, 96);
    assert.ok(seen.every((p) => p.timestampWrites === undefined || p.timestampWrites.querySet.label !== 'pass times'));
    list.release();
    engine.destroy();
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

test('WebGPU: another scene drawing between the frames of a view list leaves every view in the sums', async () => {
  const fake = installFakeWebGpu({ timestamps: true });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    const camera = engine.createCamera(), other = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    lookAt(other, 3, 2, 3, 0, 0, 0);
    const scene = await engine.createScene(content(), { screen: LIST }), beside = await engine.createScene(content());
    script(fake);
    const times = await createPassTimes(scene);
    const list = await engine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 48 } }, { camera: other, rect: { x: 32, y: 0, width: 32, height: 48 } }]);
    for (let f = 1; f <= 6; f++) {
      engine.frameViews(scene, list, f * 16);
      engine.frame(beside, camera, f * 16);
      await settle();
    }
    assert.deepEqual([times.engine.main, times.screen.first], [2, 2 * (E + 1)]);
    list.release();
    engine.destroy();
  } finally { fake.restore(); }
});

for (const [what, post] of [['bloom', { bloom: 0.4 }], ['auto exposure', { bloom: 0, autoExposure: true }]] as const) {
  test(`WebGPU: views with ${what} go on drawing after remove()`, async () => {
    const fake = installFakeWebGpu({ timestamps: true });
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      Object.assign(engine.post, post);
      const camera = engine.createCamera(), other = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      lookAt(other, 3, 2, 3, 0, 0, 0);
      const scene = await engine.createScene(content());
      const list = await engine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 48 } }, { camera: other, rect: { x: 32, y: 0, width: 32, height: 48 } }]);
      engine.frameViews(scene, list, 16);
      const times = await createPassTimes(scene), seen = passes(fake);
      const stamped = () => seen.filter((p) => p.timestampWrites?.querySet.label === 'pass times').map((p) => p.label);
      for (let f = 2; f <= 4; f++) engine.frameViews(scene, list, f * 16);
      assert.ok(stamped().includes('bloom down 0'), 'the effect\'s passes are timed');
      times.remove();
      seen.length = 0;
      for (let f = 5; f <= 8; f++) engine.frameViews(scene, list, f * 16);
      assert.ok(seen.some((p) => p.label === 'bloom down 0'));
      assert.deepEqual(stamped(), []);
      assert.deepEqual(fake.misuse, []);
      engine.destroy();
    } finally { fake.restore(); }
  });
}

test('WebGPU without timestamps: available is false and nothing is stamped', async () => {
  const fake = installFakeWebGpu({ timestamps: true });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low', timestamps: false });
    const scene = await engine.createScene(content(), { screen: LIST });
    const times = await createPassTimes(scene);
    assert.equal(times.available, false);
    const seen = passes(fake);
    engine.frame(scene, engine.createCamera(), 16);
    assert.ok(seen.every((p) => p.timestampWrites === undefined));
    engine.destroy();
  } finally { fake.restore(); }
});

test('WebGL 2: one query at a time, so each pass has its own and the frame\'s is held back', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'EXT_disjoint_timer_query_webgl2'] });
  const gl = fake.gl as unknown as Record<string, unknown> & { QUERY_RESULT_AVAILABLE: number };
  let open: object | null = null, nested = 0;
  gl.createQuery = () => ({});
  gl.deleteQuery = () => {};
  gl.getQuery = () => open;
  gl.beginQuery = (_t: number, q: object) => { if (open !== null) nested++; open = q; };
  gl.endQuery = () => { open = null; };
  gl.getQueryParameter = (_q: unknown, p: number) => (p === gl.QUERY_RESULT_AVAILABLE ? true : 2_000_000);
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const scene = await engine.createScene(content(), { screen: LIST });
    for (let f = 1; f < 4; f++) engine.frame(scene, camera, f * 16);
    await settle();
    assert.equal(engine.stats.gpuMs.total, 2);
    const times = await createPassTimes(scene);
    assert.equal(times.available, true);
    const dropped = engine.stats.gpuSamplesDropped;
    for (let f = 4; f < 8; f++) { engine.frame(scene, camera, f * 16); await settle(); }
    assert.deepEqual({ ...times.screen }, { first: 2, second: 2 });
    scene.screen!.pass('first').enabled = false;
    for (let f = 8; f < 11; f++) { engine.frame(scene, camera, f * 16); await settle(); }
    assert.deepEqual({ ...times.screen }, { first: 0, second: 2 });
    scene.screen!.pass('first').enabled = true;
    assert.deepEqual([times.engine.main, nested, open], [0, 0, null]);
    assert.ok(engine.stats.gpuSamplesDropped! >= dropped! + 4);
    times.remove();
    const before = engine.stats.gpuSamplesDropped;
    engine.frame(scene, camera, 128);
    assert.equal(engine.stats.gpuSamplesDropped, before, 'the frame is timed again');
    assert.equal(open, null);
  } finally { engine.destroy(); }
  assert.deepEqual(fake.misuse, []);
});

test('WebGL 2: the queries of a view list that is gone are deleted', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'EXT_disjoint_timer_query_webgl2'] });
  const gl = fake.gl as unknown as Record<string, unknown> & { QUERY_RESULT_AVAILABLE: number };
  const queries = new Set<object>();
  let open: object | null = null;
  gl.createQuery = () => { const q = {}; queries.add(q); return q; };
  gl.deleteQuery = (q: object) => { queries.delete(q); };
  gl.getQuery = () => open;
  gl.beginQuery = (_t: number, q: object) => { open = q; };
  gl.endQuery = () => { open = null; };
  gl.getQueryParameter = (_q: unknown, p: number) => (p === gl.QUERY_RESULT_AVAILABLE ? true : 2_000_000);
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    const camera = engine.createCamera(), other = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    lookAt(other, 3, 2, 3, 0, 0, 0);
    const scene = await engine.createScene(content(), { screen: LIST });
    const without = queries.size;
    await createPassTimes(scene);
    const prepare = () => engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: 32, height: 48 } }, { camera: other, rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    let time = 0;
    const draw = async (list: Awaited<ReturnType<typeof prepare>>, frames: number): Promise<void> => {
      for (let f = 0; f < frames; f++) { engine.frameViews(scene, list, time += 16); await settle(); }
    };
    const first = await prepare();
    await draw(first, 3);
    const steady = queries.size;
    assert.ok(steady > without);
    first.release();
    const second = await prepare();
    await draw(second, 3);
    const both = queries.size;
    assert.ok(both > steady, 'the new list has timers of its own');
    await draw(second, 130);
    assert.equal(queries.size, steady, 'the old list\'s timers are gone');
    second.release();
    scene.destroy();
    assert.equal(queries.size, without);
  } finally { engine.destroy(); }
  assert.deepEqual(fake.misuse, []);
});

test('WebGL 2: a timed scene that draws none of its passes leaves the next scene of the task its queries', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'EXT_disjoint_timer_query_webgl2'] });
  const gl = fake.gl as unknown as Record<string, unknown> & { QUERY_RESULT_AVAILABLE: number };
  let open: object | null = null;
  gl.createQuery = () => ({});
  gl.deleteQuery = () => {};
  gl.getQuery = () => open;
  gl.beginQuery = (_t: number, q: object) => { open = q; };
  gl.endQuery = () => { open = null; };
  gl.getQueryParameter = (_q: unknown, p: number) => (p === gl.QUERY_RESULT_AVAILABLE ? true : 2_000_000);
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const bare = await engine.createScene(content()), scene = await engine.createScene(content(), { screen: LIST });
    await createPassTimes(bare);
    const times = await createPassTimes(scene);
    for (let f = 1; f < 6; f++) {
      engine.frame(bare, camera, f * 16);
      engine.frame(scene, camera, f * 16);
      await settle();
    }
    assert.deepEqual({ ...times.screen }, { first: 2, second: 2 });
    assert.equal(open, null);
  } finally { engine.destroy(); }
  assert.deepEqual(fake.misuse, []);
});
