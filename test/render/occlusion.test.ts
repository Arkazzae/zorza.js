// zorzajs/occlusion on a fake device: what it builds and encodes, how it is refused,
// and that it frees what it made, with remove() or with the scene. The picture itself is checked on a GPU (examples/occlusion-check, the tracks' mode
// occlusion).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type SceneContent, type SceneOptions, type ViewList } from '../../src/engine.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { createPassTimes } from '../../src/pass-times/index.ts';
import { createWaters } from '../../src/water/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';

const triangle = (name: string) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
const at = (x: number, mesh: number, material: number) => ({ mesh, position: [x, 0, -5] as [number, number, number], materials: [material] });

// Opaque (0), alpha-masked (1) and blended (2). Instanced statics, so every placement is a record of its own.
const content = (): SceneContent => ({
  meshes: [triangle('a'), triangle('b')],
  materials: [{ unlit: true }, { unlit: true, alphaMode: 'mask' }, { unlit: true, alphaMode: 'blend', alpha: 0.5 }],
  statics: [at(0, 0, 0), at(1, 0, 0), at(2, 0, 0), at(3, 0, 1), at(4, 0, 1), at(5, 1, 0), at(6, 1, 0), at(7, 0, 2)],
});

interface Recorded { passes: string[]; bundles: Map<string, number> }

/** Records the passes each frame encodes and the indirect draws of every bundle. */
function record(fake: FakeWebGpu): Recorded {
  const device = fake.device() as unknown as GPUDevice;
  const out: Recorded = { passes: [], bundles: new Map() };
  const createEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (...args) => {
    const encoder = createEncoder(...args);
    const render = encoder.beginRenderPass.bind(encoder), compute = encoder.beginComputePass.bind(encoder);
    encoder.beginRenderPass = (d) => { out.passes.push(d.label!); return render(d); };
    encoder.beginComputePass = (d) => { out.passes.push(d!.label!); return compute(d); };
    return encoder;
  };
  const createBundle = device.createRenderBundleEncoder.bind(device);
  device.createRenderBundleEncoder = (d) => {
    const enc = createBundle(d), draw = enc.drawIndexedIndirect.bind(enc);
    out.bundles.set(d.label!, 0);
    enc.drawIndexedIndirect = (b, offset) => { out.bundles.set(d.label!, out.bundles.get(d.label!)! + 1); draw(b, offset); };
    return enc;
  };
  return out;
}

async function withEngine(run: (engine: Engine, fake: FakeWebGpu, recorded: Recorded) => Promise<void>): Promise<void> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60 });
  try {
    await run(engine, fake, record(fake));
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
}

test('the timed main pass ends on its own query, also when the pass splits after the culling was made', async () => {
  const fake = installFakeWebGpu({ timestamps: true });
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60 });
  try {
    const ends = new Map<string, number>();
    const device = fake.device() as unknown as GPUDevice;
    const createEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = createEncoder(...args), render = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (d) => {
        if (d.timestampWrites !== undefined) ends.set(d.label!, d.timestampWrites.endOfPassWriteIndex!);
        return render(d);
      };
      return encoder;
    };
    const { scene, camera } = await frame(engine);
    const { split } = (scene as unknown as { internal: { split: { force: boolean } } }).internal;
    split.force = true;
    engine.frame(scene, camera, 32);
    const plain = ends.get('forward A');
    split.force = false;
    await createOcclusionCulling(scene);
    engine.frame(scene, camera, 48);
    engine.frame(scene, camera, 64);
    split.force = true;
    ends.clear();
    engine.frame(scene, camera, 80);
    assert.equal(typeof plain, 'number');
    assert.equal(ends.get('forward A'), plain);
  } finally { engine.destroy(); fake.restore(); }
});

interface Stamped { label: string; set: { destroyed?: boolean } | undefined }

/** A culled scene on a device with timestamps: the passes each frame begins, with the query set each one writes. */
async function withTimedCulling(
  run: (engine: Engine, scene: Scene, draw: (frames: number, views?: ViewList) => Promise<void>, open: () => Promise<ViewList>, passes: Stamped[]) => Promise<void>,
): Promise<void> {
  const fake = installFakeWebGpu({ timestamps: true });
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60 });
  try {
    const passes: Stamped[] = [];
    const device = fake.device() as unknown as GPUDevice, createEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = createEncoder(...args), render = encoder.beginRenderPass.bind(encoder), compute = encoder.beginComputePass.bind(encoder);
      const keep = (d: { label?: string; timestampWrites?: { querySet: object } } | undefined): void => {
        passes.push({ label: d!.label!, set: d!.timestampWrites?.querySet });
      };
      encoder.beginRenderPass = (d) => { keep(d); return render(d); };
      encoder.beginComputePass = (d) => { keep(d); return compute(d); };
      return encoder;
    };
    const scene = await engine.createScene(content(), {}), camera = engine.createCamera(), side = engine.createCamera();
    lookAt(camera, 3, 0, 4, 3, 0, -5);
    lookAt(side, 6, 0, 4, 3, 0, -5);
    await createOcclusionCulling(scene);
    let time = 0;
    const draw = async (frames: number, views?: ViewList): Promise<void> => {
      for (let i = 0; i < frames; i++) {
        if (views) engine.frameViews(scene, views, time += 16);
        else engine.frame(scene, camera, time += 16);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };
    const half = fake.canvas.width / 2, height = fake.canvas.height;
    const open = (): Promise<ViewList> => engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: half, height } }, { camera: side, rect: { x: half, y: 0, width: half, height } },
    ]);
    await run(engine, scene, draw, open, passes);
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
}

/**
 * The culled frames begun since the last call: none names a query set that has gone, and the first pass of the culling
 * and the main pass, which between them stamp the main pass's span, write the same one, or none without pass times.
 */
function stamped(passes: Stamped[], timed: boolean, what: string): void {
  const own = passes.splice(0).filter((p) => p.label === 'occlusion early cull' || p.label === 'forward');
  assert.ok(own.some((p) => p.label === 'occlusion early cull'), `${what}: culled`);
  for (let i = 0; i < own.length; i++) {
    assert.notEqual(own[i].set?.destroyed, true, `${what}: ${own[i].label} names a destroyed query set`);
    assert.equal(own[i].set !== undefined, timed, `${what}: ${own[i].label}`);
    if (own[i].label === 'forward' && own[i - 1]?.label === 'occlusion early cull') assert.equal(own[i].set, own[i - 1].set, `${what}: one span`);
  }
}

for (const views of [false, true]) {
  const name = views ? 'a view list' : 'the single camera';
  test(`${name} of a culled scene takes up pass times made after its first frame, lets them go and takes new ones`, async () => {
    await withTimedCulling(async (_engine, scene, draw, open, passes) => {
      const list = views ? await open() : undefined;
      await draw(3, list);
      stamped(passes, !views, 'before');
      let times = await createPassTimes(scene);
      await draw(3, list);
      passes.splice(0, passes.length - 40);
      stamped(passes, true, 'with pass times');
      times.remove();
      await draw(3, list);
      stamped(passes, !views, 'after remove()');
      times = await createPassTimes(scene);
      await draw(3, list);
      passes.splice(0, passes.length - 40);
      stamped(passes, true, 'with new pass times');
      times.remove();
    });
  });
}

test('a view list drawn again after a long stretch of the single camera names no query set that has gone', async () => {
  await withTimedCulling(async (_engine, scene, draw, open, passes) => {
    await createPassTimes(scene);
    const list = await open();
    await draw(3, list);
    await draw(130);
    passes.length = 0;
    await draw(3, list);
    passes.splice(0, passes.length - 40);
    stamped(passes, true, 'the list again');
  });
});

test('a frame of a culled scene is not drawn straight into the canvas, and is again after remove()', async () => {
  await withEngine(async (engine, _fake, recorded) => {
    engine.post.directOutput = true;
    // Lit opaque materials only: a scene that can draw straight into the canvas.
    const scene = await engine.createScene({ meshes: [triangle('a')], materials: [{}], statics: [at(0, 0, 0)] });
    const camera = engine.createCamera();
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.direct, true);
    const culling = await createOcclusionCulling(scene);
    recorded.passes.length = 0;
    engine.frame(scene, camera, 32);
    assert.equal(engine.stats.direct, false);
    assert.ok(recorded.passes.includes('forward late'), 'the culling draws');
    culling.remove();
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.direct, true);
  });
});

test('readHidden() copies the history and the boxes, and frees what it read them through', async () => {
  await withEngine(async (engine) => {
    const { scene, camera } = await frame(engine);
    const culling = await createOcclusionCulling(scene);
    assert.equal((await culling.readHidden()).length, 0, 'before a culled frame');
    engine.frame(scene, camera, 32);
    engine.frame(scene, camera, 48);
    const bytes = engine.stats.bufferBytes;
    assert.equal((await culling.readHidden()).length, 0, 'the fake device hides nothing');
    assert.equal(engine.stats.bufferBytes, bytes);
    culling.remove();
    assert.equal((await culling.readHidden()).length, 0, 'after remove()');
  });
});

async function frame(engine: Engine, options: SceneOptions = {}) {
  const scene = await engine.createScene(content(), { mergeStatics: false, ...options });
  const camera = engine.createCamera();
  engine.frame(scene, camera, 16);
  return { scene, camera };
}

const mainPasses = (passes: readonly string[]) => passes.filter(p => p.startsWith('forward') || p.startsWith('occlusion'));
const CULLED = ['occlusion early cull', 'forward early', 'occlusion pyramid and late cull', 'forward late', 'forward'];

test('two phases around the pyramid ahead of the main pass, one indirect draw per pipeline, material and mesh', async () => {
  await withEngine(async (engine, _fake, recorded) => {
    const { scene, camera } = await frame(engine);
    assert.deepEqual(mainPasses(recorded.passes), ['forward']);
    const culling = await createOcclusionCulling(scene);
    // The first culled frame makes the depth readable and draws the ordinary way.
    engine.frame(scene, camera, 32);
    recorded.passes.length = 0;
    engine.frame(scene, camera, 48);
    assert.deepEqual(mainPasses(recorded.passes), CULLED);
    // Groups: mesh a opaque, mesh a masked, mesh b opaque. The masked one never occludes, so the early phase has two
    // draws. The blended static is no candidate.
    assert.equal(recorded.bundles.get('static.occlusion.early'), 2);
    assert.equal(recorded.bundles.get('static.occlusion.late'), 3);
    assert.deepEqual([culling.stats.active, culling.stats.reason, culling.stats.candidates, culling.stats.groups], [true, '', 7, 3]);
    assert.equal(engine.stats.lateCompiles, 0);
    culling.remove();
    recorded.passes.length = 0;
    engine.frame(scene, camera, 64);
    assert.deepEqual(mainPasses(recorded.passes), ['forward']);
    assert.deepEqual([culling.stats.active, culling.stats.reason], [false, 'removed']);
  });
});

test('a surface hook is culled and hides, a vertex hook and a custom shader stay out', async () => {
  await withEngine(async (engine, _fake, recorded) => {
    const tint = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }';
    const lift = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }';
    const scene = await engine.createScene({
      meshes: [triangle('a')], materials: [{ hook: 'tint' }, { hook: 'tint', alphaMode: 'mask' }, { hook: 'lift' }],
      statics: [at(0, 0, 0), at(1, 0, 1), at(2, 0, 2)],
    }, { mergeStatics: false, hooks: [{ name: 'tint', wgsl: tint }, { name: 'lift', wgsl: lift, maxDisplacement: 1 }] });
    const camera = engine.createCamera();
    engine.frame(scene, camera, 16);
    const culling = await createOcclusionCulling(scene);
    assert.equal(culling.stats.candidates, 2, 'the two surface-hooked statics');
    engine.frame(scene, camera, 32);
    engine.frame(scene, camera, 48);
    assert.equal(recorded.bundles.get('static.occlusion.early'), 1, 'only the opaque one hides');
    assert.equal(recorded.bundles.get('static.occlusion.late'), 2);
  });
});

for (const clip of [undefined, [0, 1, 0, 1]]) test(`beside a ${clip === undefined ? '' : 'clipped '}view into a texture the canvas view is culled and the other drawn whole`, async () => {
  await withEngine(async (engine, _fake, recorded) => {
    const scene = await engine.createScene({
      meshes: [triangle('a')], textures: [{ usage: 'color', target: { width: 16, height: 16 } }],
      materials: [{ unlit: true }, { unlit: true, colorTexture: 0 }], statics: [at(0, 0, 0), { ...at(1, 0, 1), visibility: 2 }],
    }, { mergeStatics: false });
    const camera = engine.createCamera(), mirror = engine.createCamera();
    const culling = await createOcclusionCulling(scene);
    lookAt(mirror, 0, -2, 0, 0, 0, -5);
    // Temporal, so that the material showing the target is moved to other programs and its chunk recorded again.
    const views = await engine.prepareViews(scene, [{ camera: mirror, destination: 0, mask: 1, ...(clip === undefined ? {} : { clip }) }, { camera, temporalScale: 1 }]);
    for (let i = 1; i < 4; i++) { engine.frameViews(scene, views, i * 16); await null; }
    recorded.passes.length = 0;
    engine.frameViews(scene, views, 80);
    assert.equal(recorded.passes.filter(p => p === 'occlusion early cull').length, 1, 'one view is culled');
    assert.equal(recorded.passes.filter(p => p === 'forward early').length, 1);
    views.release();
    culling.remove();
  });
});

test('remove() and destroying the scene both return the buffer bytes', async () => {
  await withEngine(async (engine) => {
    const camera = engine.createCamera(), plain = await engine.createScene(content());
    engine.frame(plain, camera, 16);
    const base = engine.stats.bufferBytes;
    for (const remove of [true, false]) {
      const { scene, camera: c } = await frame(engine);
      const without = engine.stats.bufferBytes;
      const culling = await createOcclusionCulling(scene, { counters: true });
      engine.frame(scene, c, 32);
      engine.frame(scene, c, 48);
      assert.ok(engine.stats.bufferBytes > without);
      if (remove) {
        culling.remove();
        engine.frame(scene, c, 64);
        assert.equal(engine.stats.bufferBytes, without);
      }
      scene.destroy();
      engine.frame(plain, camera, 80);
      assert.equal(engine.stats.bufferBytes, base);
    }
  });
});

test('bad options, a second call and a destroyed scene are refused by name', async () => {
  await withEngine(async (engine) => {
    const { scene } = await frame(engine);
    for (const options of [1, 'yes', { counter: true }]) {
      await assert.rejects(createOcclusionCulling(scene, options as never), /createOcclusionCulling: options is/);
    }
    const first = createOcclusionCulling(scene);
    await assert.rejects(createOcclusionCulling(scene), /already has occlusion culling/);
    await first;
    await assert.rejects(createOcclusionCulling(scene), /already has occlusion culling/);
    const gone = await frame(engine);
    const pending = createOcclusionCulling(gone.scene);
    gone.scene.destroy();
    await assert.rejects(pending, /destroyed/);
    await assert.rejects(createOcclusionCulling(gone.scene), /destroyed/);
  });
});

type Scene = Awaited<ReturnType<Engine['createScene']>>;

/** The culling's own settings, which tests set: the time a frame gives to taking sources in. */
const inner = (culling: object): { budget: number } => (culling as { culling: { budget: number } }).culling;

let now = 100;
const step = (engine: Engine, scene: Scene): void => { engine.frame(scene, engine.createCamera(), now += 16); };

/** A commit whose work ends in the frames drawn while it is pending. */
async function commit(engine: Engine, scene: Scene, change: (e: ReturnType<Scene['edit']>) => void): Promise<void> {
  const edit = scene.edit();
  change(edit);
  let settled = false;
  const done = edit.commit().finally(() => { settled = true; });
  for (let i = 0; i < 200 && !settled; i++) { await new Promise((r) => setTimeout(r, 0)); step(engine, scene); }
  await done;
}

/** The instances the chunks' opaque and masked draws hold, which is what the culling has to test here. */
function records(scene: Scene): number {
  const world = scene.internal.world;
  let n = 0;
  for (let c = 0; c < world.chunkCount; c++) {
    const list = world.casterLists[c];
    for (let i = 0; i < list.count; i++) n += list.data[i * 5 + 4];
  }
  return n;
}

/** A level of one cell: statics of both meshes, opaque and masked, in `group`. */
const level = (cell: number, group: number) => [0, 1, 2].map((k) => ({ mesh: k % 2, position: [cell * 16 + k, 0, -5] as [number, number, number], materials: [k % 2], group }));

test('statics a commit adds, replaces and removes are tested from the frame that draws them', async () => {
  await withEngine(async (engine, fake, recorded) => {
    const plain = await engine.createScene(content());
    step(engine, plain);
    const base = engine.stats.bufferBytes;
    const { scene } = await frame(engine, { editable: true });
    const culling = await createOcclusionCulling(scene);
    // Everything is taken in by the frame that first draws it; the spreading has its own test.
    inner(culling).budget = Infinity;
    const check = (what: string): void => {
      recorded.passes.length = 0;
      step(engine, scene);
      assert.equal(culling.stats.candidates, records(scene), what);
      assert.ok(recorded.passes.includes('forward late'), what);
    };
    check('the build');
    await commit(engine, scene, (e) => { e.addStatics(level(3, 1)); e.addStatics(level(4, 2)); });
    check('two new chunks');
    // One chunk recorded again and another emptied by one commit.
    await commit(engine, scene, (e) => { e.removeStatics(1); e.addStatics(level(3, 3).slice(0, 2)); e.removeStatics(2); });
    check('replaced and removed together');
    // Commits in consecutive frames, the second of a chunk the first one made.
    await commit(engine, scene, (e) => e.addStatics(level(5, 4)));
    step(engine, scene);
    await commit(engine, scene, (e) => { e.removeStatics(4); e.addStatics(level(6, 5)); });
    check('consecutive commits');
    // Many chunks at once: the pool and the chunk list outgrow their buffers.
    await commit(engine, scene, (e) => { for (let c = 0; c < 60; c++) e.addStatics(level(10 + c, 100 + c)); });
    check('sixty chunks');
    const dispatched = fake.created.computePipeline;
    culling.remove();
    await commit(engine, scene, (e) => { e.removeStatics(5); e.addStatics(level(7, 6)); });
    step(engine, scene);
    const again = await createOcclusionCulling(scene);
    inner(again).budget = Infinity;
    step(engine, scene);
    assert.equal(again.stats.candidates, records(scene), 'switched on again after a commit');
    assert.equal(fake.created.computePipeline, dispatched, 'its pipelines are the ones it had');
    again.remove();
    scene.destroy();
    step(engine, plain);
    assert.equal(engine.stats.bufferBytes, base, 'all of it freed with the scene');
  });
});

test('a scene destroyed while a commit is being built takes the culling with it', async () => {
  await withEngine(async (engine) => {
    const { scene } = await frame(engine, { editable: true });
    await createOcclusionCulling(scene);
    step(engine, scene);
    const edit = scene.edit();
    edit.addStatics(level(3, 1));
    const done = edit.commit().then(() => null, (error: Error) => error);
    await new Promise((r) => setTimeout(r, 0));
    scene.destroy();
    await done;
    const other = await frame(engine);
    step(engine, other.scene);
  });
});

/**
 * Keeps what writeBuffer put into the pool's candidates and into each view's history: the fake device runs no shader,
 * so this is what a cull would read.
 */
function watch(fake: FakeWebGpu): { held: () => number; zeroed: Map<object, Set<number>> } {
  const device = fake.device() as unknown as GPUDevice, write = device.queue.writeBuffer.bind(device.queue);
  let candidates: Uint32Array | null = null, of: object | null = null, end = 0;
  const zeroed = new Map<object, Set<number>>();
  device.queue.writeBuffer = (buffer, offset, data, from?, size?) => {
    const b = buffer as GPUBuffer & { label: string; size: number };
    if (b.label === 'occlusion candidates') {
      if (of !== b) { of = b; candidates = new Uint32Array(b.size / 4); }
      candidates!.set(data as Uint32Array, offset / 4);
    }
    if (b.label === 'occlusion uniform') end = new Float32Array((data as ArrayBuffer))[43];
    if (b.label === 'occlusion history') {
      let records = zeroed.get(b);
      if (!records) zeroed.set(b, records = new Set());
      for (let k = 0; k < (data as Uint32Array).length; k++) records.add(offset / 4 + k);
    }
    write(buffer, offset, data, from, size);
  };
  // Candidates the cull would test: 8 words each, the fourth the group, the last the chunk and flags.
  const held = (): number => {
    let n = 0;
    for (let o = 0; o < end * 8; o += 8) if (candidates![o + 3] !== 0xffffffff) n++;
    return n;
  };
  return { held, zeroed };
}

test('ranges that sources leave are emptied and taken again, and the pool is laid out anew only when it must', async () => {
  await withEngine(async (engine, fake) => {
    const { scene } = await frame(engine, { editable: true });
    const pool = watch(fake);
    const culling = await createOcclusionCulling(scene);
    inner(culling).budget = Infinity;
    const check = (what: string, layouts: number): void => {
      step(engine, scene);
      assert.equal(culling.stats.candidates, records(scene), what);
      assert.equal(pool.held(), records(scene), `${what}: no stale record is left to test`);
      assert.equal(culling.stats.layouts, layouts, what);
    };
    check('the build', 1);
    await commit(engine, scene, (e) => { for (let c = 0; c < 20; c++) e.addStatics(level(10 + c, 100 + c)); });
    check('twenty cells, in the room to spare', 1);
    await commit(engine, scene, (e) => e.removeStatics(105));
    check('one removed', 1);
    await commit(engine, scene, (e) => e.addStatics([{ mesh: 1, position: [800, 0, -5], materials: [0], group: 200 }]));
    check('another mesh in the freed range', 1);
    await commit(engine, scene, (e) => { e.removeStatics(200); e.addStatics(level(15, 201)); });
    check('removed and added in one commit', 1);
    await commit(engine, scene, (e) => { e.removeStatics(0); });
    check('the build chunks left in place', 1);
    await commit(engine, scene, (e) => { for (let c = 0; c < 15; c++) e.removeStatics(100 + c); });
    check('mostly holes', 2);
    culling.remove();
    scene.destroy();
  });
});

test('a view that has not drawn through several commits takes all of them up', async () => {
  await withEngine(async (engine, fake, recorded) => {
    const { scene, camera } = await frame(engine, { editable: true });
    const pool = watch(fake);
    const list = await engine.prepareViews(scene, [{ camera: engine.createCamera(), rect: { x: 0, y: 0, width: 32, height: 48 } }]);
    const culling = await createOcclusionCulling(scene);
    inner(culling).budget = Infinity;
    let time = 1000;
    const main = (): void => { engine.frame(scene, camera, time += 16); };
    const views = (): void => { engine.frameViews(scene, list, time += 16); };
    main(); views(); main(); views();
    assert.equal(pool.zeroed.size, 0, 'a fresh history needs no emptying');
    await commit(engine, scene, (e) => e.addStatics(level(3, 1)));
    main();
    await commit(engine, scene, (e) => e.addStatics(level(4, 2)));
    main();
    pool.zeroed.clear();
    recorded.bundles.clear();
    views();
    const late = [...pool.zeroed.values()];
    assert.equal(late.length, 1);
    assert.equal(late[0].size, 6, 'both new cells start with no history');
    assert.equal(recorded.bundles.get('static.occlusion.late'), 2, 'the last new source recorded, both its draws');
    assert.equal(culling.stats.candidates, records(scene));
  });
});

/**
 * What each main pass drew: the bundles it executed, the chunks the cull admitted and the candidates each admitted
 * chunk has in the pool.
 */
function drawnBy(fake: FakeWebGpu): (scene: Scene, what: string) => number {
  const device = fake.device() as unknown as GPUDevice, write = device.queue.writeBuffer.bind(device.queue);
  let candidates = new Uint32Array(0), admitted = new Uint32Array(0), of: object | null = null, end = 0;
  const executed = new Set<GPURenderBundle>();
  device.queue.writeBuffer = (buffer, offset, data, from?, size?) => {
    const b = buffer as GPUBuffer & { label: string; size: number };
    if (b.label === 'occlusion candidates') {
      if (of !== b) { of = b; candidates = new Uint32Array(b.size / 4); }
      candidates.set(data as Uint32Array, offset / 4);
    }
    if (b.label === 'occlusion uniform') end = new Float32Array(data as ArrayBuffer)[43];
    if (b.label === 'occlusion chunks') admitted = (data as Uint32Array).slice();
    write(buffer, offset, data, from, size);
  };
  const createEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (...args) => {
    const encoder = createEncoder(...args), render = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (d) => {
      const pass = render(d), run = pass.executeBundles.bind(pass);
      if (d.label === 'forward') pass.executeBundles = (bundles) => { const all = [...bundles]; for (const b of all) executed.add(b); run(all); };
      return pass;
    };
    return encoder;
  };
  // Every visible chunk is drawn one way: admitted with all its records, or by its own bundle. Returns how many by the latter.
  return (scene, what) => {
    const { world, vis } = scene.internal;
    let own = 0;
    for (let i = 0; i < vis.visibleCount; i++) {
      const c = vis.visible[i], list = world.casterLists[c];
      if (list.count === 0) continue;
      const whole = executed.has(world.opaqueBundles[c]![0]);
      assert.equal(admitted[c] === 1, !whole, `${what}: chunk ${c} is drawn once`);
      if (whole) { own++; continue; }
      let held = 0, records = 0;
      for (let k = 0; k < end; k++) if (candidates[k * 8 + 3] !== 0xffffffff && (candidates[k * 8 + 7] & 0xffffff) === c) held++;
      for (let k = 0; k < list.count; k++) records += list.data[k * 5 + 4];
      assert.equal(held, records, `${what}: chunk ${c} is culled whole`);
    }
    executed.clear();
    return own;
  };
}

test('what a commit adds is taken in over frames, and every chunk is drawn one way while it waits', async () => {
  await withEngine(async (engine, fake) => {
    // From far enough back that every cell the test adds is in the view.
    const scene = await engine.createScene(content(), { editable: true });
    const camera = engine.createCamera({ far: 2000 });
    lookAt(camera, 100, 0, 600, 100, 0, -5);
    const draw = (): void => { engine.frame(scene, camera, now += 16); };
    for (let i = 0; i < 4; i++) draw();
    const check = drawnBy(fake);
    const culling = await createOcclusionCulling(scene);
    for (let i = 0; i < 2; i++) { draw(); check(scene, 'the build'); }
    // One source a frame.
    inner(culling).budget = 0;
    const change = async (work: (e: ReturnType<Scene['edit']>) => void): Promise<number> => {
      const edit = scene.edit();
      work(edit);
      await edit.commit();
      draw();
      return check(scene, 'after a commit');
    };
    const own = await change((e) => { for (let c = 0; c < 8; c++) e.addStatics(level(2 + c, 100 + c)); });
    assert.ok(own >= 6, `most of eight new chunks wait, ${own}`);
    assert.equal(culling.stats.waiting, own);
    // A commit every frame while others wait: a chunk that waits removed, one that waits replaced, one culled removed.
    await change((e) => { e.removeStatics(106); e.addStatics(level(12, 112)); });
    await change((e) => { e.removeStatics(107); e.addStatics(level(9, 207)); });
    await change((e) => e.removeStatics(100));
    for (let i = 0; i < 12; i++) await change((e) => e.addStatics([{ mesh: i % 2, position: [(20 + i) * 16, 0, -5], materials: [0], group: 300 + i }]));
    const left0 = culling.stats.waiting;
    for (let i = 0; i < 40 && culling.stats.waiting > 0; i++) { draw(); check(scene, 'catching up'); }
    assert.ok(left0 > 0);
    assert.equal(culling.stats.waiting, 0);
    draw();
    assert.equal(check(scene, 'caught up'), 0);
    assert.equal(culling.stats.candidates, records(scene));
    scene.destroy();
  });
});

/** From now on, per call: the early and late bundles recorded since the last one, and the bind groups made for them. */
function recording(fake: FakeWebGpu): () => { bundles: number; binds: number } {
  const device = fake.device() as unknown as GPUDevice;
  let bundles = 0, binds = 0;
  const encoder = device.createRenderBundleEncoder.bind(device), group = device.createBindGroup.bind(device);
  device.createRenderBundleEncoder = (d) => { if (/^static\.occlusion\.(early|late)$/.test(d.label!)) bundles++; return encoder(d); };
  device.createBindGroup = (d) => { if (d.label === 'draw.static.occlusion') binds++; return group(d); };
  return () => { const out = { bundles, binds }; bundles = binds = 0; return out; };
}

/** Forty meshes, so that the statics of createScene are one source of forty groups. */
const many = (): SceneContent => ({
  meshes: Array.from({ length: 40 }, (_, i) => triangle(`m${i}`)), materials: [{ unlit: true }, { unlit: true }],
  statics: Array.from({ length: 40 }, (_, i) => ({ mesh: i, position: [i % 8, (i / 8) | 0, -5] as [number, number, number] })),
});

test('a culling made over a drawn scene records a step a frame at no budget, and each frame draws every chunk once', async () => {
  await withEngine(async (engine, fake) => {
    const scene = await engine.createScene(many(), { editable: true, mergeStatics: false });
    const camera = engine.createCamera({ far: 2000 });
    lookAt(camera, 100, 0, 600, 100, 0, -5);
    const draw = (): void => { engine.frame(scene, camera, now += 16); };
    for (let c = 0; c < 6; c++) await commit(engine, scene, (e) => e.addStatics(level(2 + c, 100 + c)));
    draw();
    const check = drawnBy(fake), made = recording(fake);
    const culling = await createOcclusionCulling(scene);
    inner(culling).budget = 0;
    let frames = 0, left = Infinity;
    do {
      draw();
      check(scene, `frame ${frames}`);
      const step = made();
      // One step: an early and a late bundle of at most 32 groups.
      assert.ok(step.bundles <= 2 && step.binds <= 64, `frame ${frames}: ${step.bundles} bundles, ${step.binds} bind groups`);
      assert.ok(culling.stats.waiting <= left);
      left = culling.stats.waiting;
    } while (++frames < 40 && culling.stats.waiting > 0);
    assert.equal(culling.stats.waiting, 0);
    // Six edited chunks, and the forty groups of the build in two steps.
    assert.ok(frames >= 8, `${frames} frames`);
    draw();
    assert.equal(check(scene, 'caught up'), 0);
    assert.deepEqual(made(), { bundles: 0, binds: 0 });
  });
});

test('a culling made before the first frame records everything in it, and a view that comes later takes the budget', async () => {
  await withEngine(async (engine, fake) => {
    const scene = await engine.createScene(many(), { mergeStatics: false });
    const camera = engine.createCamera(), side = engine.createCamera();
    lookAt(camera, 4, 2, 6, 4, 2, -5);
    lookAt(side, 8, 2, 4, 4, 2, -5);
    const made = recording(fake);
    const culling = await createOcclusionCulling(scene);
    inner(culling).budget = 0;
    engine.frame(scene, camera, now += 16);
    assert.equal(culling.stats.waiting, 0);
    assert.equal(made().binds, 80);
    const half = fake.canvas.width / 2, height = fake.canvas.height;
    const list = await engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: half, height } }, { camera: side, rect: { x: half, y: 0, width: half, height } },
    ]);
    for (let f = 0; f < 2; f++) {
      engine.frameViews(scene, list, now += 16);
      const step = made();
      assert.ok(step.bundles <= 4 && step.binds <= 128, `frame ${f} of the list: ${step.binds} bind groups`);
    }
    assert.equal(culling.stats.waiting, 0);
  });
});

test('a view catching up records the chunk nearest its camera first', async () => {
  await withEngine(async (engine, fake) => {
    const scene = await engine.createScene(content(), { editable: true });
    const camera = engine.createCamera({ far: 2000 });
    lookAt(camera, 1, 0, 600, 1, 0, -5);
    const draw = (): void => { engine.frame(scene, camera, now += 16); };
    // Far to near, so that the order they came in is not the order they are wanted in.
    for (const [group, z] of [[1, 100], [2, 300], [3, 500]]) {
      await commit(engine, scene, (e) => e.addStatics([{ mesh: 0, position: [0, 0, z], materials: [0], group }]));
    }
    draw();
    const drawn = drawnBy(fake), made = recording(fake);
    const culling = await createOcclusionCulling(scene);
    inner(culling).budget = 0;
    draw();
    assert.equal(made().bundles, 2);
    const { vis } = scene.internal, nearest = vis.visible[0];
    assert.ok(scene.internal.chunkCenter[nearest * 3 + 2] > 400, 'the nearest chunk is the one at 500 m');
    // All the others are still drawn by their own bundles.
    assert.equal(drawn(scene, 'first frame'), vis.visibleCount - 1);
  });
});

test('a view whose culling hides next to nothing draws without it, counts now and then, and takes it up again', async () => {
  await withEngine(async (engine, fake, recorded) => {
    // What the counters read back: instances admitted, outside the view, hidden.
    const counts = [100, 0, 0];
    const device = fake.device() as unknown as GPUDevice, create = device.createBuffer.bind(device);
    device.createBuffer = (d) => {
      const buffer = create(d);
      if (d.label === 'occlusion readback') {
        buffer.getMappedRange = () => { const words = new Uint32Array(d.size / 4); words.set(counts); return words.buffer; };
      }
      return buffer;
    };
    const { scene, camera } = await frame(engine);
    const culling = await createOcclusionCulling(scene);
    let time = 16;
    const passes = async (): Promise<string[]> => {
      recorded.passes.length = 0;
      engine.frame(scene, camera, time += 16);
      await new Promise((r) => setTimeout(r, 0));
      return recorded.passes.filter((p) => p.startsWith('occlusion') || p.startsWith('forward'));
    };
    const until = async (suspended: boolean): Promise<number> => {
      let n = 0;
      while (culling.stats.suspended !== suspended && n < 200) { await passes(); n++; }
      return n;
    };
    await passes();
    const took = await until(true);
    assert.ok(took >= 30 && took < 60, `suspended after ${took} frames`);
    const seen = new Set<string>();
    let probes = 0;
    for (let i = 0; i < 90; i++) {
      const p = await passes();
      seen.add(p.join(', '));
      if (p.length > 1) probes++;
    }
    assert.deepEqual([...seen].sort(), ['forward', 'forward, occlusion pyramid and late cull']);
    assert.equal(probes, 3);
    // Between the two thresholds it stays as it is; above the upper one the next probe takes it up.
    counts[2] = 4;
    assert.equal(await until(false), 200);
    counts[2] = 20;
    assert.ok(await until(false) <= 40);
    assert.deepEqual(await passes(), ['occlusion early cull', 'forward early', 'occlusion pyramid and late cull', 'forward late', 'forward']);
    assert.equal(await until(true), 200);
  });
});

test('webgl2 draws the ordinary way and says why', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  try {
    const { scene } = await frame(engine);
    const culling = await createOcclusionCulling(scene);
    assert.deepEqual([culling.stats.active, culling.stats.reason], [false, 'webgl2']);
    culling.remove();
  } finally { engine.destroy(); }
});

/** Commits published one after another with no frame between them: without frames a ready edit publishes on a timer. */
async function unseen(scene: Scene, ...changes: ((e: ReturnType<Scene['edit']>) => void)[]): Promise<void> {
  // The engine's timer keeps no process alive.
  const alive = setInterval(() => {}, 10);
  try {
    for (const change of changes) {
      const edit = scene.edit();
      change(edit);
      await edit.commit();
    }
  } finally { clearInterval(alive); }
}

/** `count` statics in one cell: an edit of its own buffers, which a large count makes too big for the pool's room. */
const crowd = (cell: number, group: number, count: number) => Array.from({ length: count }, (_, i) =>
  ({ mesh: 0, position: [cell * 16 + (i % 8), 0, -5] as [number, number, number], materials: [0], group }));

/** A culled editable scene that has drawn, with room for every source to be taken in by one frame. */
async function edited(engine: Engine) {
  const { scene } = await frame(engine, { editable: true });
  const culling = await createOcclusionCulling(scene);
  inner(culling).budget = Infinity;
  step(engine, scene);
  return { scene, culling };
}

// Each of these fails at the submit (fake.misuse) if an encoder of the culling outlives a buffer it binds.
test('small commits and one too large for the pool, all between two frames', async () => {
  await withEngine(async (engine) => {
    const { scene, culling } = await edited(engine);
    const layouts = culling.stats.layouts;
    await unseen(scene, (e) => e.addStatics(level(3, 1)), (e) => e.addStatics(level(4, 2)), (e) => e.addStatics(crowd(5, 3, 6000)));
    step(engine, scene);
    assert.equal(culling.stats.layouts, layouts + 1);
    assert.equal(culling.stats.candidates, records(scene));
  });
});

test('a source that goes in the frame that takes others in', async () => {
  await withEngine(async (engine) => {
    const { scene, culling } = await edited(engine);
    await commit(engine, scene, (e) => e.addStatics(level(3, 1)));
    step(engine, scene);
    await unseen(scene, (e) => e.addStatics(level(4, 2)), (e) => e.removeStatics(1), (e) => e.addStatics(level(5, 3)));
    step(engine, scene);
    assert.equal(culling.stats.candidates, records(scene));
  });
});

test('a chunk recorded again and again between two frames', async () => {
  await withEngine(async (engine) => {
    const { scene, culling } = await edited(engine);
    await commit(engine, scene, (e) => e.addStatics(level(3, 1)));
    step(engine, scene);
    await unseen(scene, (e) => e.addStatics(level(3, 2)), (e) => e.addStatics(level(3, 3)), (e) => { e.removeStatics(2); e.removeStatics(3); });
    step(engine, scene);
    assert.equal(culling.stats.candidates, records(scene));
  });
});

test('the culling removed, or the scene destroyed, right after commits', async () => {
  await withEngine(async (engine) => {
    for (const end of ['remove', 'destroy'] as const) {
      const { scene, culling } = await edited(engine);
      await unseen(scene, (e) => e.addStatics(level(3, 1)), (e) => e.addStatics(crowd(4, 2, 6000)));
      if (end === 'remove') { culling.remove(); step(engine, scene); }
      else scene.destroy();
      const other = await frame(engine);
      step(engine, other.scene);
    }
  });
});

/** A culled editable scene of three chunks of the build: the second and third are all that draws their mesh. */
async function corners(engine: Engine) {
  const picture = { name: 'moss', usage: 'color' as const, image: { width: 4, height: 4, data: new Uint8Array(64).fill(200) } };
  const row = (mesh: number, cell: number, group?: number) => [0, 1, 2].map((k) => (
    { mesh, position: [cell * 64 + k, 0, -5] as [number, number, number], ...(group === undefined ? {} : { group }) }));
  const scene = await engine.createScene({
    meshes: [triangle('wall'), triangle('rock'), buildMesh({ name: 'mossy', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2], material: 1 })],
    materials: [{ unlit: true }, { unlit: true, colorTexture: 0 }], textures: [picture],
    statics: [...row(0, 0), ...row(0, 1), ...row(1, -2, 1), ...row(2, 3, 2)],
  }, { editable: true, mergeStatics: false });
  const culling = await createOcclusionCulling(scene);
  inner(culling).budget = Infinity;
  step(engine, scene);
  return { scene, culling };
}

/** A second view of the scene, whose bundles are recorded from the sources as they are now. */
async function secondView(engine: Engine, scene: Scene): Promise<void> {
  const list = await engine.prepareViews(scene, [{ camera: engine.createCamera() }]);
  engine.frameViews(scene, list, now += 16);
  engine.frameViews(scene, list, now += 16);
  list.release();
}

// Each of these fails at the submit or at a bundle (fake.misuse) if a view still records what the last chunk that drew it left.
test('a group of the build released with its mesh, material and texture', async () => {
  await withEngine(async (engine) => {
    const { scene, culling } = await corners(engine);
    await commit(engine, scene, (e) => { e.removeStatics(2); e.release({ meshes: [2], materials: [1], textures: [0] }); });
    step(engine, scene);
    step(engine, scene);
    await secondView(engine, scene);
    assert.equal(culling.stats.candidates, records(scene));
  });
});

test('a mesh of the build replaced, then the old one released and another view recorded', async () => {
  await withEngine(async (engine) => {
    const { scene, culling } = await corners(engine);
    await commit(engine, scene, (e) => e.replaceMesh(1, buildMesh({ name: 'rock', positions: [-2, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] })));
    step(engine, scene);
    await commit(engine, scene, (e) => { e.removeStatics(1); e.release({ meshes: [1] }); });
    step(engine, scene);
    await secondView(engine, scene);
    assert.equal(culling.stats.candidates, records(scene));
  });
});

test('a water is drawn in a culled frame too, between the parts of the split main pass', async () => {
  await withEngine(async (engine, _fake, recorded) => {
    const { scene, camera } = await frame(engine);
    await createOcclusionCulling(scene);
    await createWaters(scene, [{ bounds: [-5, -10, 10, 2], height: -0.5 }]);
    engine.frame(scene, camera, 32);
    engine.frame(scene, camera, 48);
    recorded.passes.length = 0;
    engine.frame(scene, camera, 64);
    const order = recorded.passes.filter((p) => /^(forward|water)/.test(p));
    assert.deepEqual(order, ['forward early', 'forward late', 'forward A', 'water', 'forward B']);
  });
});

test('each view hands the cull the levels of its own depth pyramid', async () => {
  await withEngine(async (engine, fake) => {
    const { scene, camera } = await frame(engine);
    const list = await engine.prepareViews(scene, [{ camera: engine.createCamera(), rect: { x: 0, y: 0, width: 24, height: 40 } }]);
    const culling = await createOcclusionCulling(scene);
    inner(culling).budget = Infinity;
    const device = fake.device() as unknown as GPUDevice, write = device.queue.writeBuffer.bind(device.queue);
    // What an upload says of the view's size, and of the first level in the table behind it.
    const uploads: { size: number[]; level: number[] }[] = [];
    device.queue.writeBuffer = (buffer, offset, data, from?, size?) => {
      if ((buffer as GPUBuffer & { label: string }).label === 'occlusion uniform') {
        const f = new Float32Array(data as ArrayBuffer), u = new Uint32Array(data as ArrayBuffer);
        uploads.push({ size: [f[40], f[41]], level: [u[49], u[50]] });
      }
      write(buffer, offset, data, from, size);
    };
    let time = 3000;
    for (let i = 0; i < 2; i++) {
      engine.frame(scene, camera, time += 16);
      engine.frameViews(scene, list, time += 16);
    }
    engine.frame(scene, camera, time += 16);
    assert.ok(new Set(uploads.map((u) => u.size.join('x'))).size > 1, 'views of two sizes');
    for (const u of uploads) assert.deepEqual(u.level, u.size.map((n) => (n + 1) >> 1), `a view of ${u.size.join('x')}`);
  });
});

test('a suspended view that an edit leaves behind catches up between its probes', async () => {
  await withEngine(async (engine, fake) => {
    // Seven steps of recording: a mesh is a draw group, and group 7 is one placement alone.
    const meshes = Array.from({ length: 201 }, (_, i) => triangle(`m${i}`));
    const statics = [...Array.from({ length: 200 }, (_, i) => at(i % 10, i, 0)), { ...at(0, 200, 0), group: 7 }];
    const scene = await engine.createScene({ ...content(), meshes, statics }, { editable: true, mergeStatics: false });
    // The counters a view reads back: admitted, outside, hidden.
    let counts = [100, 0, 50];
    const device = fake.device() as unknown as GPUDevice, createBuffer = device.createBuffer.bind(device);
    device.createBuffer = (d) => {
      const buffer = createBuffer(d);
      if (d.label === 'occlusion readback') buffer.getMappedRange = () => {
        const words = new Uint32Array(d.size / 4);
        words.set(counts);
        return words.buffer;
      };
      return buffer;
    };
    const culling = await createOcclusionCulling(scene);
    // One step a frame, whatever the machine's speed.
    inner(culling).budget = 0;
    const draw = async (): Promise<void> => { step(engine, scene); await new Promise(setImmediate); };
    for (let i = 0; i < 20; i++) await draw();
    assert.equal(culling.stats.waiting, 0);
    counts = [100, 0, 0];
    for (let i = 0; i < 100 && !culling.stats.suspended; i++) await draw();
    assert.ok(culling.stats.suspended, 'nothing was hidden');
    await commit(engine, scene, (e) => e.removeStatics(7));
    counts = [100, 0, 50];
    let frames = 0;
    for (; culling.stats.suspended && frames < 600; frames++) await draw();
    assert.ok(frames <= 90, `culls again after ${frames} frames`);
  });
});

test('records past what one dimension of a dispatch holds are culled in rows', async () => {
  await withEngine(async (engine, fake) => {
    const dispatched: number[][] = [];
    const device = fake.device() as unknown as GPUDevice, createEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = createEncoder(...args), begin = encoder.beginComputePass.bind(encoder);
      encoder.beginComputePass = (d) => {
        const pass = begin(d), dispatch = pass.dispatchWorkgroups.bind(pass);
        if (d?.label === 'occlusion early cull') pass.dispatchWorkgroups = (x, y = 1, z = 1) => { dispatched.push([x, y]); dispatch(x, y, z); };
        return pass;
      };
      return encoder;
    };
    const statics = Array.from({ length: 700 }, (_, i) => at(i % 10, 0, 0));
    const scene = await engine.createScene({ ...content(), statics }, { mergeStatics: false });
    const culling = await createOcclusionCulling(scene);
    const fault = (culling as unknown as { culling: { fault: { row: number } } }).culling.fault;
    assert.equal(fault.row, 65535);
    const camera = engine.createCamera();
    lookAt(camera, 4, 0, 6, 4, 0, -5);
    const last = (): number[] => { engine.frame(scene, camera, now += 16); return dispatched.at(-1)!; };
    last();
    const [whole, one] = last();
    assert.equal(one, 1);
    assert.ok(whole >= 11, `700 records are ${whole} groups of 64`);
    fault.row = 3;
    const [x, y] = last();
    assert.ok(x <= 3 && y > 1 && x * y >= whole && x * y < whole + y, `${x} by ${y} for ${whole}`);
  });
});

test('the pyramid figures are of the view drawn last, not of the one resized last', async () => {
  await withEngine(async (engine, fake) => {
    const scene = await engine.createScene(content()), camera = engine.createCamera(), side = engine.createCamera();
    lookAt(camera, 3, 0, 4, 3, 0, -5);
    lookAt(side, 6, 0, 4, 3, 0, -5);
    const culling = await createOcclusionCulling(scene);
    const { width, height } = fake.canvas;
    let time = 0;
    const size = (): number[] => [culling.stats.pyramidWidth, culling.stats.pyramidHeight];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 3; i++) { engine.frame(scene, camera, time += 16); await settle(); }
    const whole = size();
    assert.ok(whole[0] > 0);
    const views = await engine.prepareViews(scene, [{ camera: side, rect: { x: 0, y: 0, width: Math.floor(width / 4), height } }]);
    for (let i = 0; i < 3; i++) { engine.frameViews(scene, views, time += 16); await settle(); }
    assert.ok(size()[0] < whole[0], `the quarter view has its own: ${size()}`);
    engine.frame(scene, camera, time += 16);
    assert.deepEqual(size(), whole);
    views.release();
    culling.remove();
  });
});
