// zorzajs/screen-effects' ambientOcclusion and screenReflections on the fake device: what the factories and createScene
// refuse, which passes a frame takes, and that everything made for a scene goes with it. Pictures are
// examples/screen-effects-check's.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { createDecals } from '../../src/decals/index.ts';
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
