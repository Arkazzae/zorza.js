// zorzajs/tone (src/render/tone.ts) on the fake WebGPU: what createExposureMeter and createFilmCurve change in a frame,
// what they refuse, and that everything comes back and is released. examples/tone-check holds the pictures on a GPU,
// examples/exposure-check the weighted meter's numbers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import outputWgsl from '../../shaders/output.wgsl.ts';
import { outputFragmentGlsl } from '../../shaders/gl/output.glsl.ts';
import { createEngine, type Engine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { exposureFrame, type RgbaImage } from '../../src/render/exposure-math.ts';
import { composeGlFilm } from '../../src/render/gl/tone.ts';
import { checkFilm } from '../../src/render/tone-shared.ts';
import { composeFilm } from '../../src/render/tone-webgpu.ts';
import { createExposureMeter, createFilmCurve } from '../../src/render/tone.ts';
import { installFakeWebGpu } from './fakes.ts';

const content = {
  meshes: [{
    name: 'q', layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  }],
  textures: [], materials: [{ name: 'plain', color: [1, 1, 1] }], statics: [{ mesh: 0, position: [0, 0, 0] }],
  lights: [{ kind: 'directional', direction: [0, -1, 0.2], color: [1, 1, 1], intensity: 2 }],
} as unknown as SceneContent;

const CURVE = 'fn film(color: vec3f, p: FilmParams) -> vec3f { return max(color / (color + vec3f(1.0)), vec3f(p.black)); }';
const film = { wgsl: CURVE, params: { black: 'f32' as const }, values: { black: 0.02 } };

/** An engine on the fake device, with the labels of the render passes and pipelines each frame uses. */
async function rig(options?: SceneOptions, setup?: (engine: Engine) => void) {
  const fake = installFakeWebGpu();
  let passes: string[] = [], pipelines: string[] = [];
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Record<string, unknown>> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter(), requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      const createEncoder = device.createCommandEncoder as () => { beginRenderPass: (p: { label?: string }) => { setPipeline: (p: { label?: string }) => void } };
      device.createCommandEncoder = () => {
        const encoder = createEncoder(), begin = encoder.beginRenderPass;
        encoder.beginRenderPass = (p) => {
          passes.push(p.label ?? '');
          const pass = begin(p), set = pass.setPipeline;
          pass.setPipeline = (pipeline) => { pipelines.push(pipeline.label ?? ''); set(pipeline); };
          return pass;
        };
        return encoder;
      };
      return device;
    };
    return adapter;
  };
  const engine = await createEngine(fake.canvas, { fixedDt: 1 / 60 });
  setup?.(engine);
  const scene = await engine.createScene(content, options);
  const camera = engine.createCamera({ position: [0, 3, 6] });
  let time = 0;
  const frame = () => { passes = []; pipelines = []; engine.frame(scene, camera, time += 16); return { passes, pipelines }; };
  const live = (label: RegExp): number => [...fake.live].filter(r => label.test(r.label)).length;
  return { fake, engine, scene, frame, live, end: () => { engine.destroy(); fake.restore(); } };
}

test('tone: a film curve is checked by its signature, its names and its values', () => {
  assert.equal(checkFilm(film).blocks, 1);
  assert.equal(checkFilm(film).data[0], Math.fround(0.02));
  assert.equal(checkFilm({ wgsl: 'fn film(c: vec3f) -> vec3f { return c; }' }).blocks, 0);
  assert.throws(() => checkFilm({ wgsl: 'fn curve(c: vec3f) -> vec3f { return c; }' }), /declares no fn film\(color: vec3f\) -> vec3f/);
  assert.throws(() => checkFilm({ wgsl: 'fn film(c: vec3f) -> vec4f { return vec4f(c, 1.0); }' }), /film must be fn film/);
  assert.throws(() => checkFilm({ wgsl: CURVE, params: {} }), /FilmParams/);
  assert.throws(() => checkFilm({ wgsl: 'fn toneMap(c: vec3f) -> vec3f { return c; }\nfn film(c: vec3f) -> vec3f { return toneMap(c); }' }), /'toneMap' is a name of the engine's output shader/);
  assert.throws(() => checkFilm({ ...film, values: { white: 1 } }), /'white' is not a parameter of the film curve \(black\)/);
  assert.throws(() => checkFilm({ ...film, values: { black: NaN } }), /not a finite number/);
  assert.throws(() => checkFilm({ wgsl: CURVE, params: { black: 'i32' as 'f32' } }), /has type i32/);
  assert.throws(() => checkFilm(null as never), /expected \{ wgsl/);
});

test('tone: the film curve takes the place of the tone mapping in both output shaders', () => {
  for (const text of [composeFilm(outputWgsl, checkFilm(film)), composeGlFilm(outputFragmentGlsl(false), checkFilm(film))]) {
    assert.ok(text.includes('if (!displayColor) { srgb = filmed(max(hdr * expo, vec3'));
    assert.ok(!text.includes('srgb = sceneToDisplay(hdr, expo'));
    assert.ok(text.includes('FilmParams(filmValues[0].x)'));
  }
});

test('tone: the meter\'s twin corrects a part of a change and weighs the middle', () => {
  // 4 x 4 texels of one luminance: the metered value is its log2 whatever the weights.
  const flat = (l: number): RgbaImage => ({ width: 4, height: 4, data: new Float32Array(64).fill(l) });
  const params = { key: 0.18, min: 1 / 16, max: 16, snap: true, brighter: 3, darker: 1, dt: 1 / 60 };
  const run = (level: RgbaImage, extra: object) => exposureFrame(level, false, { adapted: 0, multiplier: 1, initialised: false, metered: 0 }, { ...params, ...extra });
  for (const room of [0.02, 0.9]) assert.ok(Math.abs(run(flat(room), { strength: 0.32 }).multiplier / (0.18 / room) ** 0.32 - 1) < 1e-6);
  assert.ok(Math.abs(run(flat(0.5), { strength: 0 }).multiplier - 1) < 1e-12);
  // A bright middle: it counts more with the centre weight, so the exposure goes down.
  const data = new Float32Array(64).fill(0.01);
  for (const i of [5, 6, 9, 10]) data.fill(1, i * 4, i * 4 + 4);
  const spot = { width: 4, height: 4, data };
  assert.ok(run(spot, { centerWeight: 1 }).metered > run(spot, {}).metered + 0.5);
});

test('tone: a scene with a film never draws directly; the direct path returns without a late compile', async () => {
  const r = await rig(undefined, engine => { engine.post.directOutput = true; });
  try {
    const direct = (): boolean => !r.frame().passes.includes('output');
    assert.ok(direct(), 'without a film the frame goes straight to the canvas');
    const curve = await createFilmCurve(r.scene, film);
    assert.ok(!direct());
    assert.ok(r.frame().pipelines.some(p => p.startsWith('output.film.')));
    curve.set('black', 0.05);
    curve.enabled = false;
    assert.ok(direct(), 'disabled');
    curve.enabled = true;
    assert.ok(!direct());
    curve.remove();
    assert.ok(direct(), 'removed');
    assert.equal(r.live(/^film\./), 0);
    assert.equal(r.engine.stats.lateCompiles, 0);
    // Set after remove, it is a new one.
    (await createFilmCurve(r.scene, film)).remove();
  } finally {
    r.end();
  }
});

test('tone: a film curve goes with its scene and refuses what it cannot draw', async () => {
  const r = await rig();
  try {
    await createFilmCurve(r.scene, film);
    await assert.rejects(createFilmCurve(r.scene, film), /the scene has a film curve/);
    await assert.rejects(createFilmCurve({} as never, film), /the scene createScene returned/);
    assert.equal(r.live(/^film\./), 1);
    r.scene.destroy();
    assert.equal(r.live(/^film\./), 0);
    await assert.rejects(createFilmCurve(r.scene, film), /was destroyed/);
    const fog = await r.engine.createScene(content, { fog: { space: 'srgb', density: 0.1 } });
    await assert.rejects(createFilmCurve(fog, film), /display-space fog/);
  } finally {
    r.end();
  }
});

test('tone: the meter draws the exposure until it is removed', async () => {
  const r = await rig(undefined, engine => { engine.post.autoExposure = true; });
  try {
    const metered = (): string => r.frame().pipelines.find(p => p.startsWith('post.exposure')) ?? '';
    assert.equal(metered(), 'post.exposure');
    const meter = await createExposureMeter(r.scene, { strength: 0.32 });
    assert.equal(metered(), 'post.exposure.weighted');
    assert.equal(meter.strength, 0.32);
    assert.throws(() => { meter.strength = 2; }, /from 0 to 1/);
    assert.throws(() => { meter.centerWeight = NaN; }, /from 0 to 1/);
    await assert.rejects(createExposureMeter(r.scene), /the engine has a meter/);
    meter.remove();
    meter.remove();
    assert.equal(metered(), 'post.exposure');
    await assert.rejects(createExposureMeter(r.scene, { strength: -1 }), /strength must be/);
    await createExposureMeter(r.scene);
    assert.equal(metered(), 'post.exposure.weighted');
    r.scene.destroy();
    const next = await r.engine.createScene(content);
    assert.equal(r.engine.stats.lateCompiles, 0);
    (await createExposureMeter(next)).remove();
  } finally {
    r.end();
  }
});

/** The entries of the engine's pipeline cache that belong to film curves. */
const filmEntries = (scene: Awaited<ReturnType<Engine['createScene']>>): string[] => {
  const { cache } = (scene.internal as unknown as { renderer: { cache: { shaderModules: Map<string, unknown>; renderPipelines: Map<string, unknown> } } }).renderer;
  return [...cache.shaderModules.keys(), ...cache.renderPipelines.keys()].filter(k => k.startsWith('output.film'));
};

test('tone: the meter forgets the chain of a released view list', async () => {
  const r = await rig(undefined, engine => { engine.post.autoExposure = true; });
  try {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    await createExposureMeter(r.scene);
    const internal = (r.scene as unknown as { internal: { onFrame(backend: { post: object }, view: unknown): boolean } }).internal;
    const meter = internal.onFrame, chains: WeakRef<object>[] = [];
    internal.onFrame = (backend, view) => { chains.push(new WeakRef(backend.post)); return meter(backend, view); };
    const camera = r.engine.createCamera({ position: [0, 3, 6] });
    // Two in turn: the engine itself still holds what it drew last.
    for (let i = 0; i < 2; i++) {
      const list = await r.engine.prepareViews(r.scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 48 } }]);
      r.engine.frameViews(r.scene, list, 16 * (i + 1));
      list.release();
    }
    internal.onFrame = meter;
    assert.equal(chains.length, 2);
    await new Promise((done) => setTimeout(done));
    gc();
    assert.ok(chains[0].deref() === undefined, 'the first list is still held');
  } finally {
    r.end();
  }
});

test('tone: a removed film curve leaves nothing in the pipeline cache', async () => {
  const r = await rig();
  try {
    for (let i = 0; i < 3; i++) (await createFilmCurve(r.scene, film)).remove();
    assert.deepEqual(filmEntries(r.scene), []);
  } finally {
    r.end();
  }
});

test('tone: a film curve that does not compile says why and breaks no later scene', async () => {
  const r = await rig();
  try {
    const device = r.fake.device() as unknown as {
      createShaderModule: (d: { label: string }) => object;
      createRenderPipelineAsync: (d: { fragment?: { module: { bad?: boolean } } }) => Promise<object>;
    };
    const module = device.createShaderModule.bind(device), pipeline = device.createRenderPipelineAsync.bind(device);
    // The composed text alone fails, as for a name it declares twice; the film's own text passes.
    device.createShaderModule = d => d.label.startsWith('output.film.')
      ? { bad: true, getCompilationInfo: async () => ({ messages: [{ type: 'error', lineNum: 1, linePos: 1, message: "redeclaration of 'screenParams'" }] }) }
      : module(d);
    device.createRenderPipelineAsync = async d => {
      if (d.fragment?.module.bad === true) throw new Error('Invalid ShaderModule');
      return pipeline(d);
    };
    await assert.rejects(createFilmCurve(r.scene, film), /redeclaration of 'screenParams'/);
    assert.deepEqual(filmEntries(r.scene), []);
    (await r.engine.createScene(content)).destroy();
  } finally {
    r.end();
  }
});
