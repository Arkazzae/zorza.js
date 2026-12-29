// Temporal upscaling behind zorzajs/upscale (src/render/upscale.ts and upscale-webgpu.ts) on the fake devices: a scene
// that never asks for it has no upscaler pipeline, target or shader text; with it a single-sample engine draws at the
// raster scale and samples materials with the bias, and disabled, removed or destroyed it gives its resources back;
// where it cannot run it says why; the main pass, a background included, draws one sample; a steady frame creates
// nothing; EngineOptions.msaa 1 makes it single-sample. examples/upscale-check holds the images on a GPU.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent, type ViewList } from '../../src/engine.ts';
import { createBackground } from '../../src/render/background.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { H_OPTIONS } from '../../src/render/volume-layout.ts';
import { UP_BLEND, UP_PREV, UP_RECT, UPSCALE_PARAMS } from '../../src/render/upscale-math.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({ meshes: [panel], materials: [{ name: 'grey' }], statics: [{ mesh: 0, position: [0, 0, 0] }] });

type Fake = ReturnType<typeof installFakeWebGpu>;
const upscaleLive = (fake: Fake): string[] => [...fake.live].filter((r) => r.label.startsWith('upscale')).map((r) => r.label);
const KINDS = ['texture', 'bindGroup', 'bundle', 'pipeline', 'computePipeline', 'buffer', 'shaderModule', 'sampler'] as const;

async function start(msaa: 1 | undefined, tier: 'low' | 'high' = 'high', timestamps = true): Promise<{ fake: Fake; engine: Engine; labels: string[]; samples: string[]; frames(n: number): void; now(): number; restore(): void; scene(): ReturnType<Engine['createScene']> }> {
  const fake = installFakeWebGpu({ timestamps });
  const engine = await createEngine(fake.canvas, { tier, msaa, fixedDt: 1 / 60 });
  const dev = fake.device() as unknown as Record<string, (d: { label?: string; code?: string }) => unknown>;
  const labels: string[] = [];
  for (const k of ['createRenderPipelineAsync', 'createComputePipelineAsync', 'createTexture', 'createShaderModule']) {
    const f = dev[k].bind(dev);
    dev[k] = (d) => { labels.push(`${d.label}${d.code?.includes('materialSample(') ? ' biased' : ''}`); return f(d); };
  }
  // Every pipeline that draws with a depth buffer: its label and sample count.
  const samples: string[] = [];
  const pipeline = dev.createRenderPipelineAsync.bind(dev);
  dev.createRenderPipelineAsync = (d) => {
    const desc = d as { label?: string; depthStencil?: object; multisample?: { count?: number } };
    if (desc.depthStencil !== undefined) samples.push(`${desc.label} ${desc.multisample?.count ?? 1}`);
    return pipeline(d);
  };
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  let t = 0;
  let scene: Awaited<ReturnType<Engine['createScene']>>;
  return {
    fake, engine, labels, samples,
    async scene() { scene = await engine.createScene(content()); return scene; },
    frames(n) { for (let i = 0; i < n; i++) engine.frame(scene, camera, t += 16); },
    now: () => (t += 16),
    restore() { engine.destroy(); fake.restore(); },
  };
}

test('upscale: msaa 1 makes the main pass single-sample; without it the tier keeps its samples', async () => {
  for (const msaa of [4, 2, 0]) await assert.rejects(createEngine({} as HTMLCanvasElement, { msaa: msaa as unknown as 1 }), /msaa must be 1 or left out/);
  for (const [msaa, samples] of [[1, 1], [undefined, 4]] as const) {
    const r = await start(msaa);
    try {
      await r.scene();
      r.frames(1);
      assert.equal(r.engine.stats.msaa, samples);
    } finally {
      r.restore();
    }
  }
});

test('upscale: unasked, a render scale below 1 makes no upscaler pipeline, target or shader text', async () => {
  const r = await start(1);
  try {
    r.engine.post.renderScale = 0.5;
    await r.scene();
    r.frames(4);
    assert.ok(!r.labels.some((l) => l.includes('upscale') || l.includes('biased') || l.startsWith('post.taa')), r.labels.join());
  } finally {
    r.restore();
  }
});

test('upscale: it runs at the raster scale with a material bias; disabled, removed and destroyed, its targets go', async () => {
  const r = await start(1);
  try {
    r.engine.post.renderScale = 0.5;
    const scene = await r.scene();
    const upscaler = await createUpscaler(scene);
    await assert.rejects(createUpscaler(scene), { message: 'createUpscaler: the engine has an upscaler; remove() it first' });
    // Effects nobody asked for are issued after the first frame, one pipeline a frame: let them all go out first.
    r.frames(12);
    assert.deepEqual([upscaler.active, upscaler.reason], [true, '']);
    // 64 x 48 canvas, 32 x 24 raster: log2(1/2) - 1.
    assert.equal(upscaler.mipBias, -2);
    assert.equal(r.engine.stats.renderWidth, 32);
    assert.ok(r.labels.some((l) => l.endsWith(' biased')), 'the scene\'s material textures are sampled with the bias');
    assert.ok(upscaleLive(r.fake).includes('upscale history 0'), upscaleLive(r.fake).join());
    const before = KINDS.map((k) => r.fake.created[k] ?? 0);
    r.frames(6);
    assert.deepEqual(KINDS.map((k) => r.fake.created[k] ?? 0), before, KINDS.join());
    assert.equal(r.engine.stats.lateCompiles, 0);
    const targets = (): string[] => upscaleLive(r.fake).filter((l) => /history|meta|depth|motion|velocity/.test(l));
    upscaler.enabled = false;
    r.frames(2);
    assert.deepEqual([upscaler.active, upscaler.reason, upscaler.mipBias], [false, '', 0]);
    assert.deepEqual(targets(), []);
    upscaler.enabled = true;
    r.frames(2);
    assert.equal(upscaler.active, true);
    upscaler.remove();
    upscaler.remove();
    r.frames(2);
    assert.deepEqual([upscaler.active, upscaler.mipBias], [false, 0]);
    assert.deepEqual(upscaleLive(r.fake), []);
    const again = await createUpscaler(scene);
    r.frames(3);
    assert.equal(again.active, true);
    scene.destroy();
    assert.equal(again.active, false);
    assert.deepEqual(upscaleLive(r.fake), []);
    await assert.rejects(createUpscaler(scene), { message: 'createUpscaler: the scene was destroyed' });
    await assert.rejects(createUpscaler({ destroyed: false }), { message: 'createUpscaler: give the scene createScene returned' });
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.restore();
  }
});

test('upscale: canvas resizes leave no textures of the sizes before', async () => {
  const r = await start(1);
  try {
    r.engine.post.renderScale = 0.5;
    const scene = await r.scene();
    await createUpscaler(scene);
    r.frames(12);
    const at = r.engine.stats.targetBytes;
    for (let i = 0; i < 3; i++) {
      r.engine.resize(128, 96, 1);
      r.frames(3);
      r.engine.resize(64, 48, 1);
      r.frames(3);
    }
    assert.deepEqual([r.engine.stats.targetBytes, upscaleLive(r.fake).filter((label) => label === 'upscale velocity').length], [at, 1]);
  } finally {
    r.restore();
  }
});

test('upscale: a multisampled engine falls back and says why', async () => {
  const r = await start(undefined);
  try {
    r.engine.post.renderScale = 0.5;
    const upscaler = await createUpscaler(await r.scene());
    r.frames(4);
    assert.deepEqual([upscaler.active, upscaler.reason], [false, 'multisampled']);
    assert.ok(!upscaleLive(r.fake).some((l) => /history|meta|motion/.test(l)), upscaleLive(r.fake).join());
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.restore();
  }
});

type Started = Awaited<ReturnType<typeof start>>;

/** Frames of a list with the loads between them finished. */
async function listFrames(r: Started, scene: Parameters<Engine['frameViews']>[0], list: ViewList, n = 8): Promise<void> {
  for (let i = 0; i < n; i++) {
    r.engine.frameViews(scene, list, r.now());
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A started engine on a canvas large enough for views worth upscaling, at render scale 0.5. */
async function startViews(tier: 'low' | 'high' = 'high') {
  const r = await start(1, tier);
  r.engine.resize(256, 128, 1);
  r.engine.post.renderScale = 0.5;
  const scene = await r.scene();
  const camera = r.engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  return { r, scene, camera };
}

const half = (x: number) => ({ x, y: 0, width: 128, height: 128 });

test('upscale: canvas views are upscaled each on its own, and say why when not', async () => {
  const { r, scene, camera } = await startViews();
  try {
    const before = await r.engine.prepareViews(scene, [{ camera, rect: half(0) }, { camera, rect: half(128) }]);
    const upscaler = await createUpscaler(scene);
    const after = await r.engine.prepareViews(scene, [
      { camera, rect: half(0) }, { camera, rect: half(128), upscale: false }, { camera, rect: half(0), temporalScale: 1 },
      { camera, rect: { x: 0, y: 0, width: 63, height: 100 } },
    ]);
    r.engine.frameViews(scene, before, r.now());
    assert.deepEqual([upscaler.view(before, 0).active, upscaler.view(before, 0).reason], [false, 'loading']);
    assert.deepEqual([upscaler.active, upscaler.reason], [false, 'loading']);
    const live = upscaler.view(before, 1);
    await listFrames(r, scene, before);
    assert.deepEqual([upscaler.view(before, 0).active, live.active, live.reason, upscaler.active, upscaler.reason], [true, true, '', true, '']);
    assert.ok(upscaler.mipBias < -1.9);
    await listFrames(r, scene, after);
    assert.deepEqual([0, 1, 2, 3].map((i) => upscaler.view(after, i).reason), ['', 'off', 'temporal-view', 'small']);
    assert.deepEqual([upscaler.active, upscaler.reason], [true, '']);
    upscaler.enabled = false;
    await listFrames(r, scene, before, 2);
    assert.deepEqual([live.active, live.reason, upscaler.active, upscaler.reason], [false, '', false, '']);
    upscaler.enabled = true;
    await listFrames(r, scene, before, 2);
    assert.equal(live.active, true);
    assert.throws(() => upscaler.view(before, 2), /out of range/);
    assert.deepEqual([r.fake.misuse, r.engine.stats.gpuErrors, r.engine.stats.lateCompiles], [[], 0, 0]);
  } finally {
    r.restore();
  }
});

test('upscale: each canvas view copies the last poses before this frame\'s are uploaded', async () => {
  const { r, camera } = await startViews();
  const scene = await r.engine.createScene({ ...content(), meshes: [panel, { ...panel, name: 'mover' }] });
  try {
    const mover = scene.add(1, { position: [0, 0, 0] });
    await createUpscaler(scene);
    const list = await r.engine.prepareViews(scene, [{ camera, rect: half(0) }, { camera, rect: half(128) }]);
    await listFrames(r, scene, list);
    // The queue's order: a copy into a view's previous poses is worth something only before this frame's transforms.
    type Encoder = { copyBufferToBuffer(...a: unknown[]): void; finish(): { kept?: boolean } };
    const dev = r.fake.device() as unknown as {
      queue: { writeBuffer(b: { label: string }, ...a: unknown[]): void; submit(list: { kept?: boolean }[]): void };
      createCommandEncoder(d?: object): Encoder;
    };
    const events: string[] = [], write = dev.queue.writeBuffer.bind(dev.queue), submit = dev.queue.submit.bind(dev.queue);
    const encoder = dev.createCommandEncoder.bind(dev);
    dev.queue.writeBuffer = (b, ...a) => { if (b.label === 'dynamic transforms') events.push('upload'); write(b, ...a); };
    dev.queue.submit = (commands) => { for (const c of commands) if (c.kept) events.push('copy'); submit(commands); };
    dev.createCommandEncoder = (d) => {
      const e = encoder(d), copy = e.copyBufferToBuffer.bind(e), finish = e.finish.bind(e);
      let kept = false;
      e.copyBufferToBuffer = (...a) => { kept ||= (a[2] as { label: string }).label === 'taa previous'; copy(...a); };
      e.finish = () => Object.assign(finish(), { kept });
      return e;
    };
    for (let i = 1; i <= 3; i++) {
      events.length = 0;
      mover.position.set(i / 10, 0, 0);
      r.engine.frameViews(scene, list, r.now());
      // One copy for each of the two views, both ahead of the upload.
      assert.deepEqual(events.slice(0, 3), ['copy', 'copy', 'upload'], `frame ${i}`);
      assert.equal(events.filter((x) => x === 'copy').length, 2, `frame ${i}`);
    }
  } finally {
    r.restore();
  }
});

test('upscale: a canvas view that starts a frame after another one gets its targets without a pause', async () => {
  const { r, scene, camera } = await startViews('low');
  try {
    const list = await r.engine.prepareViews(scene, [{ camera, rect: half(0) }, { camera, rect: half(128) }]);
    const upscaler = await createUpscaler(scene);
    const first = upscaler.view(list, 0), second = upscaler.view(list, 1);
    // One microtask between frames until the first view's instance draws and the second's is not made yet.
    for (let i = 0; i < 2000 && !first.active; i++) {
      r.engine.frameViews(scene, list, r.now());
      await null;
    }
    assert.deepEqual([first.active, second.active, second.reason], [true, false, 'loading']);
    for (let i = 0; i < 2000 && !second.active; i++) {
      r.engine.frameViews(scene, list, r.now());
      await null;
    }
    assert.deepEqual([first.active, second.active], [true, true]);
    for (let i = 0; i < 3; i++) r.engine.frameViews(scene, list, r.now());
    assert.deepEqual([first.active, second.active, upscaler.reason], [true, true, '']);
    assert.deepEqual([r.fake.misuse, r.engine.stats.gpuErrors], [[], 0]);
  } finally {
    r.restore();
  }
});

test('upscale: released lists, resized views and remove() give back what the views took, 50 times', async () => {
  const { r, scene, camera } = await startViews('low');
  try {
    const bytes = () => [r.engine.stats.targetBytes, r.engine.stats.bufferBytes, r.engine.stats.textureBytes];
    const upscaler = await createUpscaler(scene);
    const views = () => r.engine.prepareViews(scene, [{ camera }, { camera, rect: half(0) }]);
    // The first list leaves what the engine keeps: compiled pipelines and the movers' tables.
    const first = await views();
    await listFrames(r, scene, first);
    first.release();
    const base = bytes();
    for (let i = 0; i < 50; i++) {
      const list = await views();
      await listFrames(r, scene, list, 4);
      assert.ok(upscaler.view(list, 1).active && r.engine.stats.targetBytes > base[0]);
      list.release();
      assert.deepEqual(bytes(), base, `release ${i}`);
    }
    const list = await views();
    await listFrames(r, scene, list);
    const at = bytes();
    for (let i = 0; i < 50; i++) {
      r.engine.resize(320, 160, 1);
      await listFrames(r, scene, list, 3);
      r.engine.resize(256, 128, 1);
      await listFrames(r, scene, list, 3);
      assert.deepEqual(bytes(), at, `resize ${i}`);
    }
    upscaler.remove();
    await listFrames(r, scene, list, 3);
    const without = bytes();
    list.release();
    // An engine that never had an upscaler holds the same for the same list.
    const never = await startViews('low');
    try {
      const other = await never.r.engine.prepareViews(never.scene, [{ camera: never.camera }, { camera: never.camera, rect: half(0) }]);
      await listFrames(never.r, never.scene, other, 3);
      assert.equal(without[0], never.r.engine.stats.targetBytes);
    } finally {
      never.r.restore();
    }
    assert.deepEqual([r.fake.misuse, r.engine.stats.gpuErrors], [[], 0]);
  } finally {
    r.restore();
  }
});

test('upscale: directOutput draws the canvas again only while the upscaler is off or removed', async () => {
  const r = await start(1);
  try {
    r.engine.post.directOutput = true;
    const scene = await r.scene();
    r.frames(2);
    assert.equal(r.engine.stats.direct, true, 'the scene can go direct');
    const upscaler = await createUpscaler(scene);
    r.frames(12);
    assert.deepEqual([upscaler.active, r.engine.stats.direct], [true, false]);
    upscaler.enabled = false;
    r.frames(3);
    assert.equal(r.engine.stats.direct, true);
    upscaler.enabled = true;
    r.frames(3);
    assert.deepEqual([upscaler.active, r.engine.stats.direct], [true, false]);
    upscaler.remove();
    r.frames(3);
    assert.equal(r.engine.stats.direct, true);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.restore();
  }
});

// Tier 'low' allocates its scene targets at 0.85 of the canvas, which the upscaler needs at full size.
test('upscale: a tier with smaller targets gets them back while disabled, under dynamic resolution and after remove()', async () => {
  const r = await start(1, 'low');
  try {
    const scene = await r.scene();
    const look = (): number[] => [r.engine.stats.targetBytes, r.engine.stats.renderWidth];
    const settle = async (): Promise<number[]> => {
      for (let i = 0; i < 6; i++) { r.frames(1); await new Promise((done) => setImmediate(done)); }
      return look();
    };
    const never = await settle();
    assert.equal(never[1], 54, '64 × 0.85: the tier clamps the render scale of 1');
    const upscaler = await createUpscaler(scene);
    const on = await settle();
    // The tier's cap on the render scale holds; the output is the canvas's size.
    assert.deepEqual([upscaler.active, on[1]], [true, 54]);
    assert.ok(on[0] > never[0]);
    upscaler.enabled = false;
    assert.deepEqual(await settle(), never, 'disabled');
    upscaler.enabled = true;
    assert.deepEqual(await settle(), on, 'enabled again');
    r.engine.post.dynamicResolution = true;
    const dynamic = await settle();
    assert.deepEqual([upscaler.active, upscaler.reason, dynamic[0]], [true, '', on[0]], 'dynamic resolution');
    assert.ok(dynamic[1] <= never[1], `dynamic resolution: ${dynamic} against ${never}`);
    r.engine.post.dynamicResolution = false;
    assert.deepEqual(await settle(), on);
    upscaler.remove();
    assert.deepEqual(await settle(), never, 'removed');
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.restore();
  }
});

const sky = { sky: { width: 8, height: 4, data: new Uint8Array(128).fill(60) } };

test('upscale: a background draws one sample under it, made before or after', async () => {
  for (const first of ['background', 'upscaler'] as const) {
    const r = await start(1);
    try {
      r.engine.post.renderScale = 0.5;
      const scene = await r.scene();
      if (first === 'background') await createBackground(scene, sky);
      const upscaler = await createUpscaler(scene);
      if (first === 'upscaler') await createBackground(scene, sky);
      r.frames(12);
      assert.equal(upscaler.active, true);
      assert.ok(r.samples.some((l) => l.startsWith('background')), r.samples.join());
      assert.deepEqual(r.samples.filter((l) => !l.endsWith(' 1')), []);
      assert.deepEqual(r.fake.misuse, []);
    } finally {
      r.restore();
    }
  }
});

test('upscale: WebGL 2 draws as without it and says why, background included', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const errors: string[] = [];
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', msaa: 1, fixedDt: 1 / 60, onError: (m) => errors.push(m) });
  try {
    engine.post.renderScale = 0.5;
    const scene = await engine.createScene(content());
    await createBackground(scene, sky);
    const upscaler = await createUpscaler(scene);
    const camera = engine.createCamera();
    for (let i = 0; i < 12; i++) engine.frame(scene, camera, 16 * i);
    assert.deepEqual([upscaler.active, upscaler.reason, upscaler.mipBias], [false, 'webgl2', 0]);
    assert.equal(engine.stats.msaa, 1);
    assert.deepEqual(errors, []);
  } finally {
    engine.destroy();
  }
});

/** Textures made through the fake device under a label that starts with `upscale`, from here on. */
function countTextures(fake: Fake): () => number {
  const dev = fake.device() as unknown as { createTexture(d: { label?: string }): unknown };
  const create = dev.createTexture.bind(dev);
  let made = 0;
  dev.createTexture = (d) => { if (d.label?.startsWith('upscale')) made++; return create(d); };
  return () => made;
}
const liveTextures = (fake: Fake): number => [...fake.live].filter((x) => x.kind === 'texture' && x.label.startsWith('upscale')).length;

test('upscale: maxBytes holds all instances together, in list order, and costs no allocation while it refuses', async () => {
  const { r, scene, camera } = await startViews();
  try {
    // A view of 128 by 128 takes 48 bytes a pixel.
    const one = 48 * 128 * 128;
    const upscaler = await createUpscaler(scene, { maxBytes: one + 1000 });
    const list = await r.engine.prepareViews(scene, [{ camera, rect: half(0) }, { camera, rect: half(128) }]);
    const first = upscaler.view(list, 0), second = upscaler.view(list, 1);
    const bytes = () => r.engine.stats.targetBytes;
    const made = countTextures(r.fake);
    await listFrames(r, scene, list);
    assert.deepEqual([first.active, second.active, second.reason, upscaler.active], [true, false, 'memory', true]);
    assert.equal(liveTextures(r.fake), 8);
    const held = bytes(), count = made();
    await listFrames(r, scene, list, 20);
    assert.deepEqual([made(), bytes()], [count, held], 'a refusal allocates nothing, frame after frame');
    upscaler.maxBytes = Infinity;
    await listFrames(r, scene, list, 2);
    assert.deepEqual([first.active, second.active, bytes() > held], [true, true, true]);
    upscaler.maxBytes = one + 1000;
    await listFrames(r, scene, list, 2);
    assert.deepEqual([first.active, second.active, second.reason, bytes()], [true, false, 'memory', held]);
    upscaler.maxBytes = 0;
    await listFrames(r, scene, list, 2);
    assert.deepEqual([first.reason, second.reason, upscaler.reason, liveTextures(r.fake)], ['memory', 'memory', 'memory', 0]);
    // Engine.frame's instance is refused like a view.
    r.frames(2);
    assert.deepEqual([upscaler.active, upscaler.reason, liveTextures(r.fake)], [false, 'memory', 0]);
    // A released list gives its share to the next one.
    upscaler.maxBytes = one + 1000;
    await listFrames(r, scene, list, 2);
    list.release();
    const next = await r.engine.prepareViews(scene, [{ camera, rect: half(128) }]);
    await listFrames(r, scene, next);
    assert.equal(upscaler.view(next, 0).active, true);
    assert.deepEqual([r.fake.misuse, r.engine.stats.gpuErrors], [[], 0]);
    await assert.rejects(createUpscaler(scene, { maxBytes: -1 }), /maxBytes must be a number/);
  } finally {
    r.restore();
  }
});

test('upscale: textures the device refuses leave the view as without the upscaler until a change', async () => {
  const { r, scene, camera } = await startViews();
  try {
    const dev = r.fake.device() as unknown as { popErrorScope(): Promise<{ message: string } | null> };
    const pop = dev.popErrorScope.bind(dev);
    let full = true;
    dev.popErrorScope = () => pop().then((e) => (full ? { message: 'out of memory' } : e));
    const made = countTextures(r.fake);
    const upscaler = await createUpscaler(scene);
    const list = await r.engine.prepareViews(scene, [{ camera, rect: half(0) }]);
    const view = upscaler.view(list, 0);
    await listFrames(r, scene, list);
    assert.deepEqual([view.active, view.reason, liveTextures(r.fake)], [false, 'memory', 0]);
    const count = made();
    await listFrames(r, scene, list, 20);
    assert.equal(made(), count, 'the same size is not tried again');
    // A resize asks again, with textures of its own, before anything draws with them.
    full = false;
    r.engine.resize(512, 256, 1);
    const other = await r.engine.prepareViews(scene, [{ camera }]);
    await listFrames(r, scene, other);
    assert.equal(upscaler.view(other, 0).active, true);
    // Out of memory at a later resize: the answer comes after the frame.
    full = true;
    r.engine.resize(640, 320, 1);
    await listFrames(r, scene, other);
    assert.deepEqual([upscaler.view(other, 0).active, upscaler.view(other, 0).reason], [false, 'memory']);
    full = false;
    r.engine.resize(512, 256, 1);
    await listFrames(r, scene, other);
    assert.equal(upscaler.view(other, 0).active, true);
    assert.deepEqual([r.fake.misuse, r.engine.stats.gpuErrors], [[], 0]);
  } finally {
    r.restore();
  }
});

test('upscale: a material with the reactive hint has its draws marked, and a scene without one has no such pass', async () => {
  for (const reactive of [false, true]) {
    const r = await start(1);
    try {
      r.engine.post.renderScale = 0.5;
      const scene = await r.engine.createScene({ ...content(), materials: [{ name: 'grey', reactive }] });
      const camera = r.engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      await createUpscaler(scene);
      let t = 0;
      for (let i = 0; i < 8; i++) {
        r.engine.frame(scene, camera, t += 16);
        await new Promise((resolve) => setImmediate(resolve));
      }
      const made = r.labels.filter((l) => l.startsWith('post.upscale.reactive'));
      assert.equal(made.length > 0, reactive, String(made));
      assert.equal([...r.fake.live].some((x) => x.label === 'upscale reactive marks'), reactive);
      assert.deepEqual([r.fake.misuse, r.engine.stats.gpuErrors, r.engine.stats.lateCompiles], [[], 0, 0]);
    } finally {
      r.restore();
    }
  }
});

test('upscale: the history is kept across changes of the render scale, from the raster it was drawn at', async () => {
  const r = await start(1);
  try {
    r.engine.resize(240, 120, 1);
    const scene = await r.scene();
    const upscaler = await createUpscaler(scene);
    const queue = (r.fake.device() as unknown as { queue: { writeBuffer(b: { label: string }, offset: number, data: ArrayBuffer, from?: number, size?: number): void } }).queue;
    const write = queue.writeBuffer.bind(queue);
    let params = new Float32Array(UPSCALE_PARAMS.size / 4);
    queue.writeBuffer = (b, offset, data, from, size) => {
      if (b.label === 'upscale params') params = new Float32Array(data.slice(0));
      write(b, offset, data, from, size);
    };
    r.frames(12);
    assert.equal(upscaler.active, true);
    const made = KINDS.map((k) => r.fake.created[k] ?? 0);
    // Out to the raster that was, at the history's weight: no fresh start, and nothing to make.
    let last = [240, 120];
    for (const scale of [0.75, 0.5, 2 / 3, 1]) {
      r.engine.post.renderScale = scale;
      r.frames(1);
      const now = [Math.round(240 * scale), Math.round(120 * scale)];
      assert.deepEqual([params[UP_RECT], params[UP_RECT + 1], params[UP_PREV], params[UP_PREV + 1], params[UP_BLEND + 1]], [...now, ...last, 0], `scale ${scale}`);
      r.frames(2);
      last = now;
    }
    // A lower scale than any before biases materials further, which makes a sampler: textures and pipelines stay.
    const kept = (counts: number[]) => counts.filter((_, i) => KINDS[i] === 'texture' || KINDS[i].endsWith('ipeline') || KINDS[i] === 'shaderModule');
    assert.deepEqual(kept(KINDS.map((k) => r.fake.created[k] ?? 0)), kept(made));
    assert.deepEqual([upscaler.active, r.fake.misuse, r.engine.stats.gpuErrors], [true, [], 0]);
  } finally {
    r.restore();
  }
});

test('upscale: dynamic resolution that drops the scale keeps the upscaler and its history', async () => {
  const r = await start(1, 'high', false);
  try {
    r.engine.resize(240, 120, 1);
    const scene = await r.scene();
    const upscaler = await createUpscaler(scene);
    const queue = (r.fake.device() as unknown as { queue: { writeBuffer(b: { label: string }, offset: number, data: ArrayBuffer, from?: number, size?: number): void } }).queue;
    const write = queue.writeBuffer.bind(queue);
    const fresh: number[] = [];
    let params = new Float32Array(UPSCALE_PARAMS.size / 4);
    queue.writeBuffer = (b, offset, data, from, size) => {
      if (b.label === 'upscale params') params = new Float32Array(data.slice(0));
      write(b, offset, data, from, size);
    };
    r.frames(12);
    r.engine.post.dynamicResolution = true;
    // Frames of 100 ms: the controller, without GPU timings here, steps down until the lowest scale.
    const camera = r.engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    let now = r.now();
    for (let i = 0; i < 80; i++) {
      r.engine.frame(scene, camera, now += 100);
      if (i > 0) fresh.push(params[UP_BLEND + 1]);
    }
    assert.ok(r.engine.stats.renderWidth < 240 && r.engine.stats.renderScaleChanges > 0, `${r.engine.stats.renderWidth}`);
    assert.deepEqual([upscaler.active, upscaler.reason, fresh.filter((f) => f !== 0).length], [true, '', 0]);
    assert.deepEqual([r.fake.misuse, r.engine.stats.gpuErrors], [[], 0]);
  } finally {
    r.restore();
  }
});

test('upscale: a scene with display-space fog compiles the temporal resolve before its first frame', async () => {
  const r = await start(1);
  try {
    r.engine.post.renderScale = 0.5;
    const scene = await r.engine.createScene(content(), { fog: { space: 'srgb', density: 0.05 } });
    await createUpscaler(scene);
    const camera = r.engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    for (let i = 0; i < 4; i++) {
      r.engine.frame(scene, camera, r.now());
      await new Promise((done) => setTimeout(done, 0));
    }
    assert.equal(r.engine.stats.lateCompiles, 0);
  } finally {
    r.restore();
  }
});

test('upscale: the volumes of an upscaled canvas view take their history', async () => {
  const { r, scene: _scene, camera } = await startViews();
  try {
    const device = r.fake.device()!;
    (device.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
    const taken: number[] = [];
    const queue = device.queue as unknown as { writeBuffer(b: { label?: string }, o: number, d: ArrayBuffer, ...rest: number[]): void };
    const write = queue.writeBuffer.bind(queue);
    queue.writeBuffer = (b, o, d, ...rest) => {
      if (b.label === 'volume history projection') taken.push(new Float32Array(ArrayBuffer.isView(d) ? d.buffer : d, ArrayBuffer.isView(d) ? d.byteOffset : 0)[H_OPTIONS]);
      write(b, o, d, ...rest);
    };
    const scene = await r.engine.createScene(content(), { volumes: [{
      size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 1], halfSize: [1, 1, 1],
      medium: { scattering: [0, 0, 0], extinction: 0.5, emission: [0.5, 0, 0] }, density: new Uint8Array(8).fill(200),
    }] });
    await createUpscaler(scene);
    const list = await r.engine.prepareViews(scene, [0, 128].map((x) => ({ camera, rect: half(x) })));
    for (let i = 0; i < 12; i++) await listFrames(r, scene, list, 1);
    taken.length = 0;
    await listFrames(r, scene, list, 2);
    assert.deepEqual(taken, [1, 1, 1, 1]);
  } finally {
    r.restore();
  }
});

test('upscale: a scene made before the upscaler, other than its own, has the texture bias once it is drawn', async () => {
  const r = await start(1);
  try {
    r.engine.post.renderScale = 0.5;
    const first = await r.engine.createScene(content()), other = await r.engine.createScene(content());
    const camera = r.engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const draw = async (scene: typeof first): Promise<void> => {
      for (let i = 0; i < 6; i++) { r.engine.frame(scene, camera, r.now()); await new Promise((done) => setImmediate(done)); }
    };
    await createUpscaler(first);
    await draw(first);
    // Its static bundles hold the stock pipelines: they are recorded again, with the biased ones.
    const bundles = r.fake.created.bundle ?? 0;
    await draw(other);
    assert.ok((r.fake.created.bundle ?? 0) > bundles);
    assert.equal(r.engine.stats.lateCompiles, 0);
  } finally {
    r.restore();
  }
});

test('upscale: another scene with display-space fog, made after the upscaler, compiles no late pipeline', async () => {
  const r = await start(1, 'low');
  try {
    r.engine.post.renderScale = 0.5;
    r.engine.post.taa = false;
    const first = await r.engine.createScene(content());
    await createUpscaler(first);
    const other = await r.engine.createScene(content(), { fog: { space: 'srgb', density: 0.05 } });
    const camera = r.engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    for (const scene of [first, other]) for (let i = 0; i < 6; i++) {
      r.engine.frame(scene, camera, r.now());
      await new Promise((done) => setTimeout(done, 0));
    }
    assert.equal(r.engine.stats.lateCompiles, 0);
  } finally {
    r.restore();
  }
});

test('upscale: a pass with a history reads nothing from before missed frames when the upscaler is switched on or off', async () => {
  const r = await start(1);
  try {
    r.engine.post.renderScale = 0.5;
    r.engine.post.taa = true;
    // Whether the history input holds something, as each frame's pass was told: its uniform's flag.
    const flags = new Map<object, number>();
    let bound: object | null = null, read: number | undefined;
    const device = r.fake.device() as unknown as {
      createCommandEncoder(): { beginRenderPass(p: { label?: string }): { setBindGroup(i: number, g: { refs: object[] }): void } };
      queue: { writeBuffer(b: { label?: string }, o: number, d: ArrayBuffer, ...rest: []): void };
    };
    const write = device.queue.writeBuffer.bind(device.queue);
    device.queue.writeBuffer = (b, o, d, ...rest) => {
      if (b.label === 'screen.trail.view') flags.set(b, new Float32Array(d)[10]);
      write(b, o, d, ...rest);
    };
    const encoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = () => {
      const e = encoder(), begin = e.beginRenderPass.bind(e);
      e.beginRenderPass = (p) => {
        const pass = begin(p);
        if (p.label !== 'screen pass trail') return pass;
        const bind = pass.setBindGroup.bind(pass);
        pass.setBindGroup = (i, g) => { bind(i, g); bound = g.refs[3]; };
        return pass;
      };
      return e;
    };
    const hook = { name: 'trail', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return mix(hdr, beforeAt(c.uv).rgb, beforeAt(c.uv).a); }' };
    const level = await r.engine.createScene(content(), { screen: [{ name: 'trail', hook, output: {}, history: true, inputs: { before: 'history' } }] });
    const menu = await r.engine.createScene(content());
    const camera = r.engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const draw = async (scene: typeof level): Promise<void> => {
      bound = null;
      r.engine.frame(scene, camera, r.now());
      read = bound === null ? undefined : flags.get(bound);
      for (let k = 0; k < 4; k++) await new Promise((done) => setImmediate(done));
    };
    const settle = async (): Promise<void> => { for (let i = 0; i < 4; i++) await draw(level); };
    const afterMenu = async (change: () => void): Promise<number | undefined> => {
      await settle();
      for (let i = 0; i < 3; i++) await draw(menu);
      change();
      await draw(level);
      return read;
    };
    // TAA's own resolve draws first, as in a game that makes the upscaler later.
    await settle();
    const upscaler = await createUpscaler(level);
    await settle();
    assert.deepEqual([upscaler.active, read], [true, 1]);
    // Off after the menu first: TAA's record is still of this scene, from before the upscaler. Then on again.
    const off = await afterMenu(() => { upscaler.enabled = false; });
    assert.deepEqual([upscaler.active, off], [false, 0], 'switched off');
    // On again after the menu, where the upscaler's record is of this scene, from before it was switched off.
    upscaler.enabled = true;
    await settle();
    upscaler.enabled = false;
    await draw(level);
    for (let i = 0; i < 3; i++) await draw(menu);
    upscaler.enabled = true;
    await draw(level);
    assert.deepEqual([upscaler.active, read], [true, 0], 'switched on again');
  } finally {
    r.restore();
  }
});

test('upscale: a canvas view whose upscaler could not be made says so', async (t) => {
  const { r, scene, camera } = await startViews();
  try {
    const upscaler = await createUpscaler(scene);
    const device = r.fake.device() as unknown as { createBuffer(d: { label?: string }): GPUBuffer };
    const create = device.createBuffer.bind(device);
    device.createBuffer = (d) => {
      if (d.label === 'upscale params') throw new Error('no buffer today');
      return create(d);
    };
    const said = t.mock.method(console, 'error', () => {});
    const list = await r.engine.prepareViews(scene, [{ camera, rect: half(0) }]);
    await listFrames(r, scene, list, 12);
    assert.deepEqual([upscaler.view(list, 0).active, upscaler.view(list, 0).reason, upscaler.reason], [false, 'failed', 'failed']);
    assert.match(said.mock.calls.map((c) => c.arguments.join(' ')).join(), /no buffer today/);
    upscaler.enabled = false;
    await listFrames(r, scene, list, 1);
    assert.equal(upscaler.view(list, 0).reason, '');
  } finally {
    r.restore();
  }
});
