// The WebGPU start (renderer.ts createRenderer, createScene, ensureEffects), on the fake WebGPU: createEngine waits for
// no pipeline; createScene waits for the engine's (output, ambient, mips), its own variants, the shadow set when it
// casts and the effects whose setting is on; a failure of the engine's rejects every createScene with its text and
// reaches onError once; an effect turned on later compiles from that moment, as load work, and draws once it exists.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createEngine, lookAt, type Engine, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import { installFakeWebGpu } from './fakes.ts';

function quad(): MeshDesc {
  return {
    name: 'q', layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  };
}

const PLAIN: MaterialDesc = { name: 'plain', color: [1, 1, 1] };

function content(casts = false): SceneContent {
  return {
    meshes: [quad()], textures: [], materials: [PLAIN], statics: [{ mesh: 0, position: [0, 0, 0] }],
    lights: [{ kind: 'directional', direction: [0, -1, 0.2], color: [1, 1, 1], intensity: 2, castShadows: casts }],
  } as unknown as SceneContent;
}

interface Rig {
  fake: ReturnType<typeof installFakeWebGpu>;
  /** Pipeline labels created, in order. */
  created: string[];
  /** Shader module labels created, in order. */
  modules: string[];
  /** Pipeline labels set in render passes since the last take(). */
  take(): string[];
  /** Pipelines whose label matches reject; modules whose label matches report a compilation error. */
  failing: { pipeline: RegExp | null; module: RegExp | null };
}

/** The fake WebGPU with its device wrapped: what compiles, what each frame draws with, and injected failures. */
function rig(options: Parameters<typeof installFakeWebGpu>[0] = {}): Rig {
  const fake = installFakeWebGpu(options);
  const created: string[] = [], modules: string[] = [];
  let used: string[] = [];
  const failing: Rig['failing'] = { pipeline: null, module: null };
  type Device = Record<string, (...a: never[]) => unknown>;
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Device> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      const createModule = device.createShaderModule as (m: { label: string }) => { getCompilationInfo: () => Promise<unknown> };
      device.createShaderModule = ((m: { label: string }) => {
        const module = createModule(m);
        modules.push(m.label);
        if (failing.module?.test(m.label)) {
          module.getCompilationInfo = () => Promise.resolve({ messages: [{ type: 'error', lineNum: 1, linePos: 1, message: 'injected error' }] });
        }
        return module;
      }) as never;
      const createPipeline = device.createRenderPipelineAsync as (p: { label: string }) => Promise<unknown>;
      device.createRenderPipelineAsync = ((p: { label: string }) => {
        created.push(p.label);
        return failing.pipeline?.test(p.label) ? Promise.reject(new Error('injected pipeline failure')) : createPipeline(p);
      }) as never;
      const createEncoder = device.createCommandEncoder as () => { beginRenderPass: (p: unknown) => { setPipeline: (p: { label?: string }) => void } };
      device.createCommandEncoder = (() => {
        const encoder = createEncoder();
        const begin = encoder.beginRenderPass;
        encoder.beginRenderPass = (p: unknown) => {
          const pass = begin(p);
          const set = pass.setPipeline;
          pass.setPipeline = (pipeline) => { used.push(pipeline.label ?? ''); set(pipeline); };
          return pass;
        };
        return encoder;
      }) as never;
      // Static chunks and shadows draw through render bundles, recorded with their own setPipeline.
      const createBundle = device.createRenderBundleEncoder as (d: unknown) => { setPipeline: (p: { label?: string }) => void };
      device.createRenderBundleEncoder = ((d: unknown) => {
        const bundle = createBundle(d);
        const set = bundle.setPipeline;
        bundle.setPipeline = (pipeline) => { used.push(pipeline.label ?? ''); set(pipeline); };
        return bundle;
      }) as never;
      return device;
    };
    return adapter;
  };
  return { fake, created, modules, failing, take: () => { const out = used; used = []; return out; } };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

function cameraOf(engine: Engine) {
  const camera = engine.createCamera();
  lookAt(camera, 0, 3, 6, 0, 0, 0);
  return camera;
}

test('createEngine compiles no forward variant and waits for no pipeline; createScene waits for the engine\'s and its own', async () => {
  const r = rig({ slowPipelines: true });
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    assert.deepEqual(r.created.filter((l) => l.startsWith('forward.')), [], 'no base variant at the start');
    assert.ok(r.created.some((l) => l.startsWith('output')) && r.created.includes('ambient') && r.created.some((l) => l.startsWith('mipmap.')),
      'output, ambient and mips are issued at the start');
    assert.ok(!r.created.some((l) => l.startsWith('bloom') || l.startsWith('post.exposure') || l.startsWith('post.dof')), 'no effect pipeline before a setting or a frame asks');
    assert.ok(r.created.includes('post.depth'), 'the depth resolve every scene may read is issued at the start');
    const scene = await engine.createScene(content());
    const camera = cameraOf(engine);
    engine.frame(scene, camera, 0);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.ok(r.take().some((l) => l.startsWith('forward.')));
    engine.destroy();
  } finally {
    r.fake.restore();
  }
});

test('a delayed screen shader error rejects its own scene and leaves a plain scene usable', async () => {
  const r = rig();
  r.failing.module = /^output\.screen\.broken/;
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high' });
    try {
      const screen = { name: 'broken', wgsl: 'fn distort(c: ScreenHookIn) -> vec2f { return c.uv; }' };
      await assert.rejects(engine.createScene(content(), { screen }), /output\.screen\.broken.*injected error/);
      const plain = await engine.createScene(content());
      engine.frame(plain, cameraOf(engine), 0);
      assert.equal(engine.stats.lateCompiles, 0);
    } finally { engine.destroy(); }
  } finally { r.fake.restore(); }
});

test('a shadow compilation error only rejects scenes that cast shadows', async () => {
  const r = rig();
  r.failing.module = /^shadow\.depth$/;
  const errors: string[] = [];
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high', onError: (message) => errors.push(message) });
    try {
      const plain = await engine.createScene(content(false));
      await assert.rejects(engine.createScene(content(true)), /shadow\.depth.*injected error/);
      engine.frame(plain, cameraOf(engine), 0);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /shadow\.depth.*injected error/);
    } finally { engine.destroy(); }
  } finally { r.fake.restore(); }
});

test('a scene with a shadow-casting light has its shadows in the first frame; one without waits for no shadow pipeline', async () => {
  const r = rig({ slowPipelines: true });
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    const camera = cameraOf(engine);
    const plain = await engine.createScene(content(false));
    engine.frame(plain, camera, 0);
    assert.ok(!r.take().some((l) => l.startsWith('shadow.')), 'a scene that casts nothing draws no shadow pass');
    const casting = await engine.createScene(content(true));
    engine.frame(casting, camera, 16);
    assert.ok(r.take().some((l) => l.startsWith('shadow.')), 'the shadow pass runs in the first frame of a casting scene');
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
  } finally {
    r.fake.restore();
  }
});

for (const [what, failing] of [
  ['a pipeline', { pipeline: /^ambient$/, module: null }],
  ['a compilation report', { pipeline: null, module: /^output$/ }],
] as const) {
  test(`${what} of the engine's that fails rejects every createScene with the same text and reaches onError once`, async () => {
    const r = rig();
    Object.assign(r.failing, failing);
    const errors: string[] = [];
    try {
      const engine = await createEngine(r.fake.canvas, { tier: 'high', fixedDt: 1 / 60, onError: (m) => errors.push(m) });
      const first = await engine.createScene(content()).then(() => null, (e: Error) => e.message);
      const second = await engine.createScene(content()).then(() => null, (e: Error) => e.message);
      assert.ok(first !== null && /injected/.test(first), String(first));
      assert.equal(second, first);
      await settle();
      assert.deepEqual(errors, [first]);
      engine.destroy();
    } finally {
      r.fake.restore();
    }
  });
}

test('an engine that never makes a scene still reports a failed engine pipeline through onError', async () => {
  const r = rig();
  r.failing.pipeline = /^output/;
  const errors: string[] = [];
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high', onError: (m) => errors.push(m) });
    await settle();
    assert.equal(errors.length, 1);
    assert.match(errors[0], /pipeline output.*injected pipeline failure/);
    engine.destroy();
  } finally {
    r.fake.restore();
  }
});

test('two createScene calls at once compile each pipeline once and both wait for it', async () => {
  const r = rig({ slowPipelines: true });
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    const [a, b] = await Promise.all([engine.createScene(content(true)), engine.createScene(content(true))]);
    const labels = r.created.filter((l) => l.startsWith('forward.'));
    assert.ok(labels.length > 0);
    assert.equal(new Set(labels).size, labels.length, 'no variant compiled twice');
    const camera = cameraOf(engine);
    engine.frame(a, camera, 0);
    engine.frame(b, camera, 16);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
  } finally {
    r.fake.restore();
  }
});

test('destroying the engine while its pipelines or a scene compile reports nothing and misuses nothing', async () => {
  for (const during of ['start', 'scene'] as const) {
    const r = rig({ slowPipelines: true, lostDeviceNoOps: true });
    const errors: string[] = [];
    try {
      const engine = await createEngine(r.fake.canvas, { tier: 'high', onError: (m) => errors.push(m) });
      const scene = during === 'scene' ? engine.createScene(content(true)).then(() => null, (e: Error) => e.message) : null;
      engine.post.bloom = 0.1;
      engine.destroy();
      await scene;
      await settle();
      assert.deepEqual(errors, [], during);
      assert.deepEqual(r.fake.misuse, [], during);
    } finally {
      r.fake.restore();
    }
  }
});

/** Frames until every pipeline of the effects shows in a frame; the labels a frame then draws with. */
async function framesToEffects(engine: Engine, r: Rig, scene: Awaited<ReturnType<Engine['createScene']>>, from: number): Promise<{ frames: number; labels: string[] }> {
  const camera = cameraOf(engine);
  for (let frame = 0; frame < 20; frame++) {
    engine.frame(scene, camera, (from + frame) * 16);
    const labels = r.take();
    if (labels.some((l) => l.startsWith('bloom.')) && labels.some((l) => l.startsWith('post.exposure')) && labels.some((l) => l.startsWith('post.dof'))) {
      // The passes of the post chain only: ambient and the probe pass depend on when the frame runs, not on the effects.
      return { frames: frame + 1, labels: [...new Set(labels.filter((l) => /^(bloom|post|output)/.test(l)))].sort() };
    }
    await settle();
  }
  return { frames: -1, labels: [] };
}

test('effects turned on before createScene, between it and the first frame or at frame 30 end with the same passes, no late compile', async () => {
  const results: Record<string, { frames: number; labels: string[] }> = {};
  for (const when of ['before', 'between', 'frame 30'] as const) {
    const r = rig({ slowPipelines: true });
    try {
      const engine = await createEngine(r.fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
      const on = (): void => { engine.post.bloom = 0.1; engine.post.autoExposure = true; engine.post.depthOfField = true; };
      if (when === 'before') on();
      const scene = await engine.createScene(content(true));
      let from = 0;
      if (when === 'between') on();
      if (when === 'frame 30') {
        const camera = cameraOf(engine);
        for (; from < 30; from++) { engine.frame(scene, camera, from * 16); await settle(); }
        r.take();
        on();
      }
      results[when] = await framesToEffects(engine, r, scene, from);
      assert.equal(engine.stats.lateCompiles, 0, when);
      engine.destroy();
    } finally {
      r.fake.restore();
    }
  }
  assert.equal(results.before.frames, 1, 'on before createScene: in the first frame');
  assert.ok(results.between.frames > 1, 'turned on after createScene: drawn once compiled');
  assert.equal(results['frame 30'].frames, 1, 'at frame 30 the background compile has long finished');
  assert.deepEqual(results.between.labels, results.before.labels);
  assert.deepEqual(results['frame 30'].labels, results.before.labels);
});

test('a setting turned on after createScene compiles from the first frame, before the effects nobody asked for', async () => {
  const r = rig({ slowPipelines: true });
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    const scene = await engine.createScene(content());
    engine.post.depthOfField = true;
    assert.ok(!r.created.some((l) => l.startsWith('bloom') || l.startsWith('post.dof')), 'a write issues nothing: the settings are plain fields');
    assert.equal(typeof Object.getOwnPropertyDescriptor(engine.post, 'bloom')!.get, 'undefined');
    const camera = cameraOf(engine);
    const effects = (): string[] => r.created.filter((l) => /^(bloom|post\.exposure|post\.dof)/.test(l));
    engine.frame(scene, camera, 0);
    assert.deepEqual(effects(), ['post.dof.prefilter', 'post.dof.tiles', 'post.dof.gather'], 'the first frame issues what is on, all of it');
    // The effects nobody asked for follow, one pipeline a frame, with its shader module.
    engine.frame(scene, camera, 16);
    assert.equal(effects().length, 4);
    assert.ok(r.modules.includes('bloom') && !r.modules.includes('post.exposure'), r.modules.join());
    engine.frame(scene, camera, 32);
    assert.equal(effects().length, 5);
    // Turned on now, bloom with auto exposure takes all it still needs in this frame.
    engine.post.autoExposure = true;
    engine.frame(scene, camera, 48);
    assert.equal(effects().length, 7, effects().join());
    for (let f = 0; f < 4; f++) { await settle(); engine.frame(scene, camera, 64 + f * 16); }
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
  } finally {
    r.fake.restore();
  }
});

test('destroying the engine while effect pipelines wait for their frames issues nothing more and reports nothing', async () => {
  const r = rig({ slowPipelines: true });
  const errors: string[] = [];
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high', fixedDt: 1 / 60, onError: (m) => errors.push(m) });
    const scene = await engine.createScene(content());
    engine.frame(scene, cameraOf(engine), 0);
    const issued = r.created.length;
    engine.destroy();
    await settle();
    assert.equal(r.created.length, issued);
    assert.deepEqual(errors, []);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.fake.restore();
  }
});

test('an effect pipeline that fails rejects nothing: onError hears it once and the frames draw without it', async () => {
  const r = rig();
  r.failing.pipeline = /^bloom\./;
  const errors: string[] = [];
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high', fixedDt: 1 / 60, onError: (m) => errors.push(m) });
    engine.post.bloom = 0.1;
    const scene = await engine.createScene(content());
    const camera = cameraOf(engine);
    for (let frame = 0; frame < 3; frame++) { engine.frame(scene, camera, frame * 16); await settle(); }
    assert.equal(errors.length, 1);
    assert.match(errors[0], /bloom.*injected pipeline failure/);
    assert.ok(!r.take().some((l) => l.startsWith('bloom.')));
    engine.destroy();
  } finally {
    r.fake.restore();
  }
});

test('views: a temporal target view keeps its own effect settings; a first frame of views issues the engine\'s effects', async () => {
  const r = rig({ slowPipelines: true });
  try {
    const engine = await createEngine(r.fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    engine.post.bloom = 0.2;
    const scene = await engine.createScene({
      ...content(), textures: [{ usage: 'color', target: { width: 64, height: 32 } }],
    } as unknown as SceneContent);
    const camera = cameraOf(engine), portal = cameraOf(engine);
    // The target view's settings turn its bloom off on a record of its own, not on the engine's.
    const views = await engine.prepareViews(scene, [{ camera: portal, destination: 0, temporalScale: 1 }, { camera }]);
    assert.equal(engine.post.bloom, 0.2, 'the engine keeps its bloom');
    engine.post.bloom = 0;
    engine.frameViews(scene, views, 0);
    // The first frame, of views, issued the engine's own effects; the views' chains have theirs.
    assert.ok(r.created.some((l) => l.startsWith('post.dof')), 'depth of field issued for the engine');
    await settle();
    engine.post.bloom = 0.3;
    engine.post.depthOfField = true;
    engine.frame(scene, camera, 16); // issues all that bloom and depth of field still need
    await settle();
    r.take();
    engine.frame(scene, camera, 32);
    const labels = r.take();
    assert.ok(labels.some((l) => l.startsWith('bloom.')) && labels.some((l) => l.startsWith('post.dof')), labels.join());
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
  } finally {
    r.fake.restore();
  }
});
