// zorzajs/screen-effects' ambientOcclusion and screenReflections on the fake device: what the factories and createScene
// refuse, which passes a frame takes, and that everything made for a scene goes with it. Pictures are
// examples/screen-effects-check's.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { textureBytes } from '../../src/gpu/resources-webgpu.ts';
import { createEngine, lookAt, type Engine, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { ambientOcclusion, antialias, screenReflections } from '../../src/screen-effects/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

function content(): SceneContent {
  const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  return { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] } as unknown as SceneContent;
}

test('the factories refuse what is out of range or unknown', () => {
  assert.throws(() => ambientOcclusion({ radius: 0 }), /ambientOcclusion radius/);
  assert.throws(() => ambientOcclusion({ slices: 1.5 }), /ambientOcclusion slices/);
  assert.throws(() => ambientOcclusion({ resolution: 0.25 as 0.5 }), /1 or 0\.5/);
  assert.throws(() => screenReflections({ maxRoughness: 2 }), /screenReflections maxRoughness/);
  assert.throws(() => screenReflections({ steps: 1 }), /screenReflections steps/);
  assert.throws(() => screenReflections({ depth: 1 } as never), /depth/);
});

/** The labels of the render passes `frames` frames of a scene with `screen` begin, and the scene's end. */
async function passes(engine: Engine, fake: ReturnType<typeof installFakeWebGpu>, screen: ScreenPassDesc[]): Promise<string[]> {
  const seen: string[] = [];
  const device = fake.device() as unknown as { createCommandEncoder(d?: unknown): { beginRenderPass(p: { label?: string }): unknown } };
  const create = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (d) => {
    const e = create(d), begin = e.beginRenderPass.bind(e);
    e.beginRenderPass = (p) => { seen.push(p.label ?? ''); return begin(p); };
    return e;
  };
  const camera = engine.createCamera();
  lookAt(camera, 0, 3, 5, 0, 0, 0);
  const scene = await engine.createScene(content(), screen.length === 0 ? {} : { screen });
  engine.frame(scene, camera, 16);
  seen.length = 0;
  engine.frame(scene, camera, 32);
  scene.destroy();
  device.createCommandEncoder = create;
  return seen;
}

test('each effect runs its own passes, and nothing of a destroyed scene stays', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const occlusion = await passes(engine, fake, ambientOcclusion());
    const reflections = await passes(engine, fake, screenReflections());
    const both = await passes(engine, fake, [...ambientOcclusion(), ...screenReflections()]);
    const count = (list: string[], part: RegExp): number => list.filter((l) => part.test(l)).length;
    assert.ok(count(occlusion, /occlusion/i) > 0 && count(occlusion, /reflect|trace/i) === 0, occlusion.join(' | '));
    assert.ok(count(reflections, /reflect|trace/i) > 0 && count(reflections, /blur/i) === 0, reflections.join(' | '));
    assert.ok(both.length > occlusion.length && both.length > reflections.length, both.join(' | '));
    engine.destroy();
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

test('createScene refuses what cannot be drawn, or leaves it out with compat skip', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    await assert.rejects(engine.createScene(content(), { screen: [...ambientOcclusion(), ...ambientOcclusion()] }), /ambientOcclusion|one occlusion/);
    const fog = { color: [0.5, 0.5, 0.5] as [number, number, number], near: 1, far: 10, space: 'srgb' as const };
    await assert.rejects(engine.createScene(content(), { screen: screenReflections(), fog }), /display-space fog/);
    const skipped = await engine.createScene(content(), { screen: screenReflections({ compat: 'skip' }), fog });
    assert.equal(skipped.screen, null);
    skipped.destroy();
    engine.destroy();
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

test('passes beside the effects keep naming each other, on both backends', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const run = await passes(engine, fake, [...ambientOcclusion(), ...antialias({ method: 'smaa' })]);
    const smaa = run.filter((l) => l.startsWith('screen pass smaa'));
    assert.equal(smaa.length, 3, run.join(' | '));
    engine.destroy();
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

test('WebGL 2 refuses the effects, and with compat skip draws the other passes without them', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  await assert.rejects(engine.createScene(content(), { screen: ambientOcclusion() }), /not drawn on WebGL 2/);
  const alone = await engine.createScene(content(), { screen: screenReflections({ compat: 'skip' }) });
  assert.equal(alone.screen, null);
  const scene = await engine.createScene(content(), { screen: [...ambientOcclusion({ compat: 'skip' }), ...antialias({ method: 'smaa' })] });
  const camera = engine.createCamera();
  lookAt(camera, 0, 3, 5, 0, 0, 0);
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.gpuErrors, 0);
  scene.destroy();
  alone.destroy();
  engine.destroy();
});

test('a scene with these effects never prepares or takes the direct path into the canvas', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    Object.assign(engine.post, { directOutput: true, bloom: 0, vignette: 0, grain: 0, autoExposure: false });
    const plain = await passes(engine, fake, []);
    assert.ok(plain.includes('forward direct'), plain.join(' | '));
    const effects = await passes(engine, fake, ambientOcclusion());
    assert.ok(!effects.includes('forward direct') && effects.includes('forward A'), effects.join(' | '));
    engine.destroy();
  } finally { fake.restore(); }
});

test('a frame set made after load, as decals make one, writes the extra targets too', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const bank = content().meshes[0];
    const glazed = {
      ...content(), meshes: [bank, { ...bank, name: 'pane', submeshes: bank.submeshes.map((m) => ({ ...m, material: 1 })) }],
      materials: [{ name: 'stone' }, { name: 'pane', alphaMode: 'blend' }], statics: [{ mesh: 0 }, { mesh: 1 }],
    } as unknown as SceneContent;
    const scene = await engine.createScene(glazed, { screen: [...ambientOcclusion(), ...screenReflections()], keepMergedSources: true });
    engine.frame(scene, camera, 16);
    const device = fake.device()!;
    const pipelines: GPURenderPipelineDescriptor[] = [], bundles: GPURenderBundleEncoderDescriptor[] = [];
    const make = device.createRenderPipelineAsync.bind(device), bundle = device.createRenderBundleEncoder.bind(device);
    device.createRenderPipelineAsync = (d) => { pipelines.push(d); return make(d); };
    device.createRenderBundleEncoder = (d) => { bundles.push(d); return bundle(d); };
    const frameSet = scene.internal.frameSet;
    await createDecals(scene, { materials: [{ name: 'soot', color: [0, 0, 0, 1] }], textureSize: 4 });
    assert.notEqual(scene.internal.frameSet, frameSet);
    const own = pipelines.filter((d) => d.label!.startsWith('forward'));
    const blended = own.filter((d) => [...d.fragment!.targets][0]!.blend !== undefined);
    const opaque = own.filter((d) => !blended.includes(d));
    assert.ok(opaque.length > 0 && blended.length > 0, own.map((d) => d.label).join());
    for (const d of opaque) assert.equal([...d.fragment!.targets].length, 4, d.label);
    for (const d of blended) assert.equal([...d.fragment!.targets].length, 1, d.label);
    // The opaque chunks are recorded with the targets their pipelines write, the blended ones with the colour alone.
    const recorded = new Set(bundles.map((d) => `${d.label!.split('.').at(-1)} ${[...d.colorFormats].length}`));
    assert.deepEqual([...recorded].sort(), ['blend 1', 'opaque 4']);
    for (let f = 2; f < 4; f++) engine.frame(scene, camera, f * 16);
    assert.equal(engine.stats.gpuErrors, 0);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

// A wall and a screen that shows it from a second camera: a view into a texture, with no volume to size its targets for.
function watched(): SceneContent {
  const wall = buildMesh({ name: 'wall', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
  return {
    meshes: [wall, { ...wall, name: 'screen', submeshes: wall.submeshes.map((m) => ({ ...m, material: 1 })) }],
    textures: [{ name: 'view', usage: 'color', target: { width: 64, height: 32 } }],
    materials: [{ name: 'wall' }, { name: 'screen', unlit: true, colorTexture: 0 }],
    statics: [{ mesh: 0, visibility: 1 }, { mesh: 1, position: [2, 0, 0], visibility: 2 }],
  } as unknown as SceneContent;
}

/** Makes and destroys five view lists; returns the texture view's passes and composites and the textures left each time. */
async function viewed(tier: 'low' | 'medium' | 'high', screen: ScreenPassDesc[]): Promise<{ passes: string[]; composites: string[]; left: number[] }> {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier });
    const device = fake.device()!;
    const unreadable: string[] = [], log: { pass: string; pipeline?: string }[] = [];
    const bind = device.createBindGroup.bind(device), make = device.createCommandEncoder.bind(device);
    device.createBindGroup = (d) => {
      if (d.label?.startsWith('screen ')) for (const e of d.entries) {
        const texture = (e.resource as unknown as { texture?: { usage: number; label: string } }).texture;
        if (texture !== undefined && (texture.usage & GPUTextureUsage.TEXTURE_BINDING) === 0) unreadable.push(`${d.label}: ${texture.label}`);
      }
      return bind(d);
    };
    device.createCommandEncoder = (d) => {
      const encoder = make(d), begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (p) => {
        const pass = begin(p), set = pass.setPipeline.bind(pass);
        log.push({ pass: p.label! });
        pass.setPipeline = (x) => { log.push({ pass: p.label!, pipeline: x.label }); set(x); };
        return pass;
      };
      return encoder;
    };
    const eye = engine.createCamera(), other = engine.createCamera();
    lookAt(eye, 0, 0, 5, 0, 0, 0);
    lookAt(other, 1, 0, 5, 0, 0, 0);
    const scene = await engine.createScene(watched(), { keepMergedSources: true, screen });
    const specs = [{ camera: other, destination: 0, mask: 1 }, { camera: eye, mask: 3 }];
    let time = 0;
    for (let f = 0; f < 3; f++) engine.frame(scene, eye, time += 16);
    const left: number[] = [];
    for (let round = 0; round < 5; round++) {
      const list = await engine.prepareViews(scene, specs);
      for (let f = 0; f < 3; f++) engine.frameViews(scene, list, time += 16);
      list.release();
      engine.frame(scene, eye, time += 16);
      left.push([...fake.live].filter((r) => r.kind === 'texture').length);
    }
    const list = await engine.prepareViews(scene, specs);
    log.length = 0;
    engine.frameViews(scene, list, time += 16);
    // The texture view is the first of the list: it ends where the canvas view's main pass begins.
    const view = log.slice(0, log.map((c) => c.pass).lastIndexOf('forward A'));
    list.release();
    scene.destroy();
    engine.destroy();
    assert.deepEqual(unreadable, []);
    assert.deepEqual(fake.misuse, []);
    assert.equal(fake.live.size, 0);
    return {
      passes: view.filter((c) => c.pipeline === undefined).map((c) => c.pass),
      composites: view.filter((c) => c.pass === 'screen effects composite' && c.pipeline !== undefined).map((c) => c.pipeline!),
      left,
    };
  } finally { fake.restore(); }
}

test('a view that runs no effect binds none of its depth and leaves no target behind, on every tier', async () => {
  for (const tier of ['low', 'medium', 'high'] as const) {
    for (const screen of [ambientOcclusion(), screenReflections()]) {
      const { passes: seen, composites, left } = await viewed(tier, screen);
      assert.deepEqual([composites, seen.filter((l) => l.startsWith('screen '))], [[], []], tier);
      assert.equal(new Set(left).size, 1, `${tier}: ${left}`);
    }
  }
});

test('a view into a texture runs the effects that asked for those views, and no other', async () => {
  const run = async (occlusion: boolean, reflections: boolean): Promise<{ passes: string; composites: string }> => {
    const { passes: seen, composites, left } = await viewed('low', [...ambientOcclusion({ textureViews: occlusion }), ...screenReflections({ textureViews: reflections })]);
    assert.equal(new Set(left).size, 1, String(left));
    return {
      passes: seen.filter((l) => l.startsWith('screen ')).join(),
      composites: composites.map((l) => /screen\.inputs\.[\d.]+\.([a-z.]+)\./.exec(l)?.[1] ?? l).join(),
    };
  };
  assert.deepEqual(await run(true, false), { passes: 'screen occlusion,screen occlusion blur,screen effects composite', composites: 'take.occlusion' });
  // Reflections alone composite without an occlusion that was never drawn for this view.
  assert.deepEqual(await run(false, true), { passes: 'screen reflection trace,screen effects composite', composites: 'take.alone,give.alone' });
  assert.deepEqual(await run(true, true), {
    passes: 'screen occlusion,screen occlusion blur,screen reflection trace,screen effects composite', composites: 'take.occlusion,take.specular,give',
  });
});

test('the targets the reflections write count eight bytes a sample', () => {
  assert.equal(textureBytes({ format: 'rgba16uint', size: [4, 4], sampleCount: 4, usage: 0 }), 4 * 4 * 8 * 4);
});

test('with occlusion culling its two phases draw into the extra targets, which the main pass then loads', async () => {
  const fake = installFakeWebGpu({ width: 320, height: 240 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const device = fake.device()!;
    const seen = new Map<string, string>(), bundles: GPURenderBundleEncoderDescriptor[] = [];
    const bundle = device.createRenderBundleEncoder.bind(device), create = device.createCommandEncoder.bind(device);
    device.createRenderBundleEncoder = (d) => { bundles.push(d); return bundle(d); };
    device.createCommandEncoder = (d) => {
      const e = create(d), begin = e.beginRenderPass.bind(e);
      e.beginRenderPass = (p) => {
        seen.set(p.label!, [...p.colorAttachments].map((a) => a!.loadOp).join() + ` depth ${p.depthStencilAttachment?.depthLoadOp}`);
        return begin(p);
      };
      return e;
    };
    const many = { ...content(), statics: Array.from({ length: 24 }, (_, i) => ({ mesh: 0, position: [(i % 6) - 3, 0, -(i >> 2)] })) } as unknown as SceneContent;
    const scene = await engine.createScene(many, { screen: [...ambientOcclusion(), ...screenReflections()], keepMergedSources: true });
    const slot = scene.internal.occlusion;
    const frame = (n: number): void => { seen.clear(); engine.frame(scene, camera, n * 16); };
    const culling = await createOcclusionCulling(scene, { counters: true });
    assert.equal(scene.internal.occlusion, slot, 'the effects keep the main pass');
    await assert.rejects(createOcclusionCulling(scene), /already has occlusion culling/);
    for (let f = 1; f < 4; f++) frame(f);
    assert.equal(culling.stats.active, true, culling.stats.reason);
    assert.equal(seen.get('forward early'), 'clear,clear,clear,clear depth clear');
    assert.equal(seen.get('forward late'), 'load,load,load,load depth load');
    assert.equal(seen.get('forward A'), 'load,load,load,load depth load');
    const early = bundles.filter((d) => d.label!.startsWith('static.occlusion'));
    assert.ok(early.length > 0 && early.every((d) => [...d.colorFormats].length === 4), early.map((d) => d.label).join());
    // New targets, and a frame set with decals: the phases follow both.
    engine.resize(200, 120, 1);
    frame(4); frame(5);
    await createDecals(scene, { materials: [{ name: 'soot', color: [0, 0, 0, 1] }], textureSize: 4 });
    bundles.length = 0;
    frame(6); frame(7);
    assert.ok(bundles.every((d) => !d.label!.startsWith('static.occlusion') || [...d.colorFormats].length === 4));
    assert.equal(seen.get('forward early'), 'clear,clear,clear,clear depth clear');
    culling.remove();
    frame(8);
    assert.equal(seen.has('forward early'), false);
    assert.equal(seen.get('forward A'), 'clear,clear,clear,clear depth clear');
    assert.equal(engine.stats.gpuErrors, 0);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

test('beside the screen effects a culling made over a drawn scene records a step a frame at no budget', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    // Forty meshes make forty groups: two steps of 32.
    const meshes = Array.from({ length: 40 }, (_, i) => buildMesh({ name: `m${i}`, positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] }));
    const scene = await engine.createScene({
      meshes, textures: [], materials: [{ name: 'stone' }], statics: meshes.map((_, i) => ({ mesh: i, position: [i % 8, (i / 8) | 0, -5] })),
    } as unknown as SceneContent, { screen: ambientOcclusion(), mergeStatics: false });
    const camera = engine.createCamera();
    lookAt(camera, 4, 3, 8, 4, 2, -5);
    let time = 0;
    for (let f = 0; f < 3; f++) engine.frame(scene, camera, time += 16);
    let bundles = 0;
    const device = fake.device() as unknown as GPUDevice, create = device.createRenderBundleEncoder.bind(device);
    device.createRenderBundleEncoder = (d) => { if (/^static\.occlusion\.(early|late)$/.test(d.label!)) bundles++; return create(d); };
    const culling = await createOcclusionCulling(scene);
    (culling as unknown as { culling: { budget: number } }).culling.budget = 0;
    const steps: number[] = [];
    for (let f = 0; f < 6; f++) {
      bundles = 0;
      engine.frame(scene, camera, time += 16);
      steps.push(bundles);
    }
    assert.ok(steps.every((n) => n <= 2), `bundles a frame: ${steps}`);
    assert.equal(steps.reduce((a, b) => a + b), 4, `two steps of two: ${steps}`);
    assert.equal(culling.stats.waiting, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally { fake.restore(); }
});
