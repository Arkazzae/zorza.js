// createDecals on a scene (src/decals/index.ts, webgpu.ts, gl.ts) on the fake WebGPU and WebGL 2: the variants are
// compiled with the decals while the scene loads, blended ones with them off, the static bundles are recorded again,
// frames compile nothing and upload only what changed, what cannot be done is refused, and the scene takes it all.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createDecals, type DecalMaterialDesc } from '../../src/decals/index.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const MARKS: readonly DecalMaterialDesc[] = [{ name: 'soot', color: [0, 0, 0, 1], roughness: 1 }];
const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({
  meshes: [quad, { ...quad, name: 'pane', submeshes: quad.submeshes.map((s) => ({ ...s, material: 1 })) }],
  textures: [], materials: [{ name: 'wall' }, { name: 'glass', alphaMode: 'blend' }], lights: [],
  statics: [
    { mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 },
    { mesh: 1, position: [0, 0, 1], rotation: [0, 0, 0, 1], scale: 1 },
  ],
});

interface Recorded { modules: { label: string; code: string }[]; pipelines: GPURenderPipelineDescriptor[] }

function watch(device: GPUDevice): Recorded {
  const seen: Recorded = { modules: [], pipelines: [] };
  const module = device.createShaderModule.bind(device), pipeline = device.createRenderPipelineAsync.bind(device);
  device.createShaderModule = (d) => { seen.modules.push({ label: d.label ?? '', code: d.code }); return module(d); };
  device.createRenderPipelineAsync = (d) => { seen.pipelines.push(d); return pipeline(d); };
  return seen;
}

test('webgpu: a load step compiles the variants with the decals, records the chunks again, and frames compile nothing', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const scene = await engine.createScene(content(), { keepMergedSources: true });
    engine.frame(scene, camera, 16);
    const seen = watch(fake.device()!);
    const world = scene.internal.world, group = scene.internal.frameBindGroup, frameSet = scene.internal.frameSet;
    const opaque = world.opaqueBundles.slice(), bundles = fake.created.bundle;

    const decals = await createDecals(scene, { materials: MARKS, max: 4, textureSize: 4 });
    assert.ok(seen.modules.length > 0 && seen.modules.every((m) => m.code.includes('decalApply(in, &s)')), seen.modules.map((m) => m.label).join());
    const blended = (d: GPURenderPipelineDescriptor): boolean => [...d.fragment!.targets][0]!.blend !== undefined;
    assert.ok(seen.pipelines.some(blended) && seen.pipelines.some((d) => !blended(d)));
    for (const d of seen.pipelines) assert.equal(d.fragment!.constants?.DECALS, blended(d) ? 0 : undefined, d.label);
    assert.notEqual(scene.internal.frameSet, frameSet);
    // Particles and lines are made for the engine's layout of group 0: their group stays.
    assert.equal(scene.internal.frameBindGroup, group);
    assert.notEqual(world.resources.frameBindGroup, group);
    assert.equal(scene.internal.dynamicResources.frameBindGroup, world.resources.frameBindGroup);
    assert.ok(fake.created.bundle > bundles!);
    for (let c = 0; c < world.chunkCount; c++) if (opaque[c] !== null) assert.notEqual(world.opaqueBundles[c], opaque[c], 'a new array, for occlusion culling');

    // The post effects the engine makes in its own time are not the scene's.
    const forward = (): number => [...seen.pipelines, ...seen.modules].filter((d) => d.label!.startsWith('forward')).length;
    const compiled = forward();
    decals.add({ material: 'soot', position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1] });
    for (let f = 2; f < 6; f++) engine.frame(scene, camera, f * 16);
    assert.equal(forward(), compiled);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    assert.equal(decals.count, 1);
    await assert.rejects(createDecals(scene, { materials: MARKS }), /already has decals/);

    const spawned = scene.add('quad');
    const riding = decals.add({ material: 'soot', position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1], parent: spawned });
    engine.frame(scene, camera, 100);
    spawned.remove();
    engine.frame(scene, camera, 116);
    assert.equal(riding.alive, false, 'the decal leaves with its parent');
    assert.equal(decals.count, 1);

    scene.destroy();
    assert.throws(() => decals.clear(), /destroyed/);
    assert.deepEqual([...fake.live].filter((r) => r.label === 'decals' || r.label === 'decal maps').length, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: a scene without decals in the same engine compiles the stock text', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const first = await engine.createScene(content());
    await createDecals(first, { materials: MARKS, textureSize: 4 });
    const seen = watch(fake.device()!);
    const second = await engine.createScene({ ...content(), materials: [{ name: 'wall', unlit: true }, { name: 'glass', alphaMode: 'blend' }] });
    assert.ok(seen.modules.every((m) => !m.code.includes('decal')));
    assert.ok(seen.pipelines.every((d) => d.fragment?.constants?.DECALS === undefined));
    second.destroy();
    first.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: the refusals: another scene kind, a destroyed scene, an upscaler attached first, bad options', async () => {
  const fake = installFakeWebGpu({ width: 1280, height: 720 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', msaa: 1 });
    await assert.rejects(createDecals(null as never, { materials: MARKS }), /expected a scene/);
    await assert.rejects(createDecals({} as never, { materials: MARKS }), /expected a scene/);
    const scene = await engine.createScene(content());
    await assert.rejects(createDecals(scene, { materials: MARKS, size: 4 } as never), /unknown option "size"/);
    await assert.rejects(createDecals(scene, { materials: [] }), /1 to 64/);
    const upscaler = await createUpscaler(scene);
    await assert.rejects(createDecals(scene, { materials: MARKS }), /call createDecals before createUpscaler/);
    upscaler.remove();
    const gone = await engine.createScene(content());
    gone.destroy();
    await assert.rejects(createDecals(gone, { materials: MARKS }), /destroyed/);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgl2: the scene moves to programs with the decals, binds its two textures, and compiles nothing late', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const scene = await engine.createScene(content());
    const internal = scene.internal as unknown as { forwardMode: number; variants: unknown[]; dynamicResources: { pipelines: unknown[] } };
    const before = internal.variants, mode = internal.forwardMode, linked = fake.created.Program!;
    const decals = await createDecals(scene, { materials: MARKS, max: 4, textureSize: 4 });
    assert.equal(internal.forwardMode, mode | 1 << 27);
    assert.notEqual(internal.variants, before);
    assert.equal(internal.dynamicResources.pipelines, internal.variants);
    assert.deepEqual(Object.keys(internal.variants), Object.keys(before), 'every variant the scene had');
    assert.ok(fake.created.Program! > linked);
    const after = fake.created.Program;
    decals.add({ material: 'soot', position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1] });
    for (let f = 1; f < 4; f++) engine.frame(scene, camera, f * 16);
    assert.equal(fake.created.Program, after);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
  }
});

test('webgpu: a scene that draws straight into the canvas moves that way too', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    engine.post.directOutput = true;
    const scene = await engine.createScene({ ...content(), materials: [{ name: 'wall' }, { name: 'pane' }] });
    assert.notEqual(scene.internal.direct, null);
    await createDecals(scene, { materials: MARKS, textureSize: 4 });
    const direct = scene.internal.direct!;
    assert.equal(direct.frame, scene.internal.frameSet | 32);
    assert.equal(direct.resources.frameBindGroup, scene.internal.world.resources.frameBindGroup);
    engine.frame(scene, engine.createCamera(), 16);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});
