// createReflectionProbes on a scene (src/reflection-probes/) on the fake WebGPU and WebGL 2: the variants are compiled
// with the probes while the scene loads, the static bundles are recorded again, a probe is filled when it is added,
// frames compile nothing, what cannot be done is refused, and the scene takes it all with it.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type SceneContent } from '../../src/engine.ts';
import { screenReflections } from '../../src/screen-effects/index.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { probeBoxes } from '../../src/render/probe-boxes.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({
  meshes: [quad, { ...quad, name: 'pane', submeshes: quad.submeshes.map((s) => ({ ...s, material: 1 })) }],
  textures: [], materials: [{ name: 'wall' }, { name: 'glass', alphaMode: 'blend' }], lights: [],
  statics: [
    { mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 },
    { mesh: 1, position: [0, 0, 1], rotation: [0, 0, 0, 1], scale: 1 },
  ],
});
const face = () => ({ width: 4, height: 4, data: new Uint8Array(64).fill(128) });
const room = (engine: Engine) => engine.createEnvironment({ faces: [face(), face(), face(), face(), face(), face()] }, { size: 32 });
const HALL = { position: [0, 0, 0] as const, size: [8, 4, 8] as const, fade: 0.5 };

function watch(device: GPUDevice): { label: string; code: string }[] {
  const seen: { label: string; code: string }[] = [];
  const module = device.createShaderModule.bind(device);
  device.createShaderModule = (d) => { seen.push({ label: d.label ?? '', code: d.code }); return module(d); };
  return seen;
}

test('webgpu: a load step compiles the variants with the probes, records the chunks again, and frames compile nothing', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const scene = await engine.createScene(content(), { keepMergedSources: true });
    engine.frame(scene, camera, 16);
    const hall = await room(engine);
    const seen = watch(fake.device()!);
    const world = scene.internal.world, group = scene.internal.frameBindGroup, frameSet = scene.internal.frameSet;
    const opaque = world.opaqueBundles.slice();

    const probes = await createReflectionProbes(scene, { max: 4, size: 64 });
    const forward = seen.filter((m) => m.label.startsWith('forward'));
    assert.ok(forward.length > 0 && forward.every((m) => m.code.includes('roomRadiance(roomPoint, ')), forward.map((m) => m.label).join());
    assert.equal(scene.internal.frameSet, frameSet | 2048);
    // Particles and lines are made for the engine's layout of group 0: their group stays.
    assert.equal(scene.internal.frameBindGroup, group);
    assert.notEqual(world.resources.frameBindGroup, group);
    assert.equal(scene.internal.dynamicResources.frameBindGroup, world.resources.frameBindGroup);
    for (let c = 0; c < world.chunkCount; c++) if (opaque[c] !== null) assert.notEqual(world.opaqueBundles[c], opaque[c], 'a new array, for occlusion culling');

    const probe = probes.add({ ...HALL, environment: hall });
    probe.replace(hall);
    hall.destroy();
    // The post effects the engine makes in its own time are not the scene's.
    const compiledForward = (): number => seen.filter((m) => m.label.startsWith('forward')).length;
    const compiled = compiledForward();
    probe.position = [1, 0, 0];
    for (let f = 2; f < 6; f++) engine.frame(scene, camera, f * 16);
    assert.equal(compiledForward(), compiled);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    assert.equal(probes.count, 1);
    assert.throws(() => probes.add({ ...HALL, environment: hall }), /must be live/);
    assert.throws(() => probes.add({ ...HALL, environment: undefined as never }), /give an environment/);
    assert.equal(probes.count, 1);
    await assert.rejects(createReflectionProbes(scene, { max: 4 }), /already has reflection probes/);

    scene.destroy();
    assert.throws(() => probe.remove(), /destroyed/);
    assert.equal([...fake.live].filter((r) => String(r.label).startsWith('reflection probe')).length, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: a scene without probes in the same engine compiles the stock text', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const first = await engine.createScene(content());
    await createReflectionProbes(first, { max: 1, size: 64 });
    const seen = watch(fake.device()!);
    const second = await engine.createScene({ ...content(), materials: [{ name: 'wall', unlit: true }, { name: 'glass', alphaMode: 'blend' }] });
    assert.ok(seen.every((m) => !m.code.includes('roomRadiance')));
    second.destroy();
    first.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: the refusals: no scene, a destroyed scene, an upscaler attached first, bad options', async () => {
  const fake = installFakeWebGpu({ width: 1280, height: 720 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', msaa: 1 });
    await assert.rejects(createReflectionProbes(null as never, { max: 1 }), /expected a scene/);
    await assert.rejects(createReflectionProbes({} as never, { max: 1 }), /expected a scene/);
    const scene = await engine.createScene(content());
    await assert.rejects(createReflectionProbes(scene, { max: 1, layers: 4 } as never), /unknown option "layers"/);
    await assert.rejects(createReflectionProbes(scene, { max: 0 }), /1 to 64/);
    await assert.rejects(createReflectionProbes(scene, { max: 65 }), /1 to 64/);
    await assert.rejects(createReflectionProbes(scene, { max: 1, size: 100 }), /power of two/);
    await assert.rejects(createReflectionProbes(scene, { max: 1, cellSize: 0 }), /cellSize/);
    const upscaler = await createUpscaler(scene);
    await assert.rejects(createReflectionProbes(scene, { max: 1 }), /before createUpscaler/);
    upscaler.remove();
    // A refusal leaves the scene free to try again.
    await createReflectionProbes(scene, { max: 1, size: 64 });
    const gone = await engine.createScene(content());
    gone.destroy();
    await assert.rejects(createReflectionProbes(gone, { max: 1 }), /destroyed/);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: a scene that draws straight into the canvas moves that way too', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    engine.post.directOutput = true;
    const scene = await engine.createScene({ ...content(), materials: [{ name: 'wall' }, { name: 'pane' }] });
    assert.notEqual(scene.internal.direct, null);
    await createReflectionProbes(scene, { max: 1, size: 64 });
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

test('webgl2: the scene moves to programs with the probes, a probe is filled, and frames compile nothing', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const scene = await engine.createScene(content());
    const hall = await room(engine);
    const internal = scene.internal as unknown as { forwardMode: number; variants: unknown[]; dynamicResources: { pipelines: unknown[] } };
    const before = internal.variants, mode = internal.forwardMode, linked = fake.created.Program!;
    const probes = await createReflectionProbes(scene, { max: 4, size: 64 });
    assert.equal(internal.forwardMode, mode | 512);
    assert.notEqual(internal.variants, before);
    assert.equal(internal.dynamicResources.pipelines, internal.variants);
    assert.deepEqual(Object.keys(internal.variants), Object.keys(before), 'every variant the scene had');
    assert.ok(fake.created.Program! > linked);
    const after = fake.created.Program;
    const probe = probes.add({ ...HALL, environment: hall });
    probe.position = [1, 0, 0];
    hall.destroy();
    for (let f = 1; f < 4; f++) engine.frame(scene, camera, f * 16);
    assert.equal(fake.created.Program, after);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.throws(() => probe.replace(hall), /must be live/);
    scene.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
  }
});

test('webgl2: without float colour buffers the probes are refused', async () => {
  const fake = createFakeGl({ extensions: [] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  try {
    const scene = await engine.createScene(content());
    await assert.rejects(createReflectionProbes(scene, { max: 1 }), /EXT_color_buffer_float/);
    scene.destroy();
  } finally {
    engine.destroy();
  }
});

const MARKS = [{ name: 'soot', color: [0, 0, 0, 1] as const }];
const boxes = () => probeBoxes({ maxBoxes: 2, maxProbes: 16 });
const ORDERS = [['decals', 'probes'], ['probes', 'decals']] as const;

for (const order of ORDERS) {
  const attach = async (scene: Awaited<ReturnType<Engine['createScene']>>): Promise<void> => {
    for (const which of order) {
      if (which === 'decals') await createDecals(scene, { materials: MARKS, textureSize: 4 });
      else await createReflectionProbes(scene, { max: 2, size: 64 });
    }
  };

  test(`webgpu: probe boxes, then ${order.join(' and then ')} on one scene: one group holds them all`, async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      const scene = await engine.createScene(content(), { irradianceGrid: boxes() });
      const device = fake.device()!, groups: number[][] = [];
      const make = device.createBindGroup.bind(device);
      device.createBindGroup = (d) => {
        if (d.label === 'frame.extended') groups.push([...d.entries].map((e) => e.binding));
        return make(d);
      };
      const seen = watch(device);
      await attach(scene);
      const latest = seen.filter((m) => m.label.startsWith('forward'));
      assert.ok(latest.some((m) => m.code.includes('roomRadiance(roomPoint, ') && m.code.includes('decalApply(in, &s)')));
      for (const binding of [7, 12, 13, 14, 15]) assert.ok(groups.at(-1)!.includes(binding), `binding ${binding}: ${groups.at(-1)}`);
      assert.equal(new Set(groups.at(-1)).size, groups.at(-1)!.length);
      assert.equal(scene.internal.frameSet & (2048 | 1 << 20), 2048 | 1 << 20);
      const camera = engine.createCamera();
      engine.frame(scene, camera, 16);
      engine.frame(scene, camera, 32);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
      scene.destroy();
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally {
      fake.restore();
    }
  });

  test(`webgl2: probe boxes, then ${order.join(' and then ')} on one scene: one text holds them all, each on units of its own`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
    try {
      const scene = await engine.createScene(content(), { irradianceGrid: boxes() });
      const before = fake.named('shaderSource').length;
      await attach(scene);
      const texts = fake.named('shaderSource').slice(before).map((c) => c[2] as string);
      assert.ok(texts.some((t) => t.includes('roomRadiance(v_world, ') && t.includes('  decalApply(s);')));
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      engine.frame(scene, camera, 16);
      const units = new Map(fake.named('uniform1i').map((c) => [(c[1] as { uniform: string }).uniform, c[2] as number]));
      const four = ['roomData', 'roomProbes', 'decalData', 'decalMaps'].map((name) => units.get(name));
      assert.ok(four.every((unit) => unit !== undefined), [...units.keys()].join());
      assert.equal(new Set(four).size, 4, `two textures each, none shared: ${four.join()}`);
      assert.equal(engine.stats.lateCompiles, 0);
      scene.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally {
      engine.destroy();
    }
  });
}

test('webgl2: a material that would take more fragment samplers than the context has is refused with the count', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 7 });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  try {
    const scene = await engine.createScene(content());
    const mode = (scene.internal as unknown as { forwardMode: number }).forwardMode;
    await assert.rejects(createReflectionProbes(scene, { max: 1, size: 64 }),
      /probes add 2 fragment texture units, and a material of the scene would then take 8 of this WebGL 2 context's 7/);
    assert.equal((scene.internal as unknown as { forwardMode: number }).forwardMode, mode);
    scene.destroy();
  } finally {
    engine.destroy();
  }
});

test('webgpu: with screen-space reflections, the target a reflection replaces holds the probes\' light', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const coated = { ...content(), materials: [{ name: 'wall', clearcoat: { strength: 1 } }, { name: 'glass', alphaMode: 'blend' as const }] };
    const scene = await engine.createScene(coated, { screen: screenReflections() });
    const seen = watch(fake.device()!);
    await createReflectionProbes(scene, { max: 1, size: 64 });
    const inputs = seen.filter((m) => m.label.startsWith('inputs') && m.code.includes('screenSpecularOut = '));
    assert.ok(inputs.length > 0, seen.map((m) => m.label).join());
    for (const { code, label } of inputs) {
      assert.ok(code.includes('roomRadiance(roomPoint, '), label);
      // The environment's intensity is inside the lookup: none is left on the split off term.
      assert.ok(!code.includes('(single + multiple) * frame.exposure.y'), label);
    }
    engine.frame(scene, engine.createCamera(), 16);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
