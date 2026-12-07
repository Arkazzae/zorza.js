// Portable hooks in a scene, on the fake WebGPU device (src/render/hooks.ts through the renderer): a hooked material
// draws with custom variants (ARCHITECTURE §20) whose pipelines have the hook composed, forward and depth; a scene
// without hooks creates exactly what it did before; and the combinations slice 1 does not draw are refused at
// createScene, naming the material. examples/hook-render-check holds the GPU side to unhooked twins.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { CUSTOM_VARIANT_FIRST } from '../../src/render/forward-variants.ts';
import { I_USER, INSTANCE_FLOATS } from '../../src/render/instance-layout.ts';
import { MATERIAL_FLOATS, REGION_HOOK } from '../../src/render/material-layout.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { NO_CAST_KEY } from '../../src/render/sort.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const flag = buildMesh({ name: 'flag', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2], material: 1 });
const ground = buildMesh({ name: 'ground', positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
const SWAY: HookDesc = { name: 'sway', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, 0.1 * v.time, 0.0), v.normal, v.tangent); }', maxDisplacement: 1, castShadows: true };
const QUIET: HookDesc = { name: 'quiet', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = vec3f(1.0); return o; }' };

function content(flagMaterial: Record<string, unknown> = {}, extra: Partial<SceneContent> = {}): SceneContent {
  return {
    meshes: [ground, flag],
    materials: [{ name: 'ground' }, { name: 'flag', ...flagMaterial }],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 0, 0] }],
    lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
    ...extra,
  } as SceneContent;
}

/** A fresh engine on the fake device, recording the labels of the pipelines and layouts it creates. */
async function start(): Promise<{ engine: Awaited<ReturnType<typeof createEngine>>; labels: string[]; restore: () => void }> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  const dev = fake.device() as unknown as Record<string, (d: { label?: string }) => unknown>;
  const labels: string[] = [];
  for (const k of ['createRenderPipeline', 'createRenderPipelineAsync', 'createPipelineLayout', 'createBindGroupLayout']) {
    const f = dev[k]?.bind(dev);
    if (f !== undefined) dev[k] = (d) => { labels.push(String(d.label)); return f(d); };
  }
  return { engine, labels, restore: () => { engine.destroy(); fake.restore(); } };
}

test('a hooked material draws with custom variants whose forward and depth pipelines have the hook composed, in runs of its own', async () => {
  const { engine, labels, restore } = await start();
  try {
    const scene = await engine.createScene(content({ hook: 'sway' }), { hooks: [SWAY], mergeStatics: false });
    assert.ok(labels.some((l) => /^forward\.static\.opaque\.back\..*\.hook-sway$/.test(l)), labels.join(', '));
    assert.ok(labels.some((l) => l === 'shadow.depth.static.opaque.hook-sway'), 'the shadow follows the hook');
    const h = scene.spawn(1);
    engine.frame(scene, engine.createCamera(), 0);
    const set = (scene.internal as unknown as { dynamic: { firstItem: Uint32Array; itemVariant: Uint16Array; itemKey: Uint32Array } }).dynamic;
    const it = set.firstItem[h & 0xffff];
    assert.ok(set.itemVariant[it] >= CUSTOM_VARIANT_FIRST, `variant ${set.itemVariant[it]}`);
    assert.ok(set.itemKey[it] < NO_CAST_KEY, 'it casts');
    // A plain material on the same textures keeps a sort key of its own: the key holds no feature index, so the two
    // would otherwise draw in one run, with one of their pipelines.
    const plain = set.firstItem[scene.spawn(1, { materials: [0] }) & 0xffff];
    engine.frame(scene, engine.createCamera(), 16);
    assert.ok(set.itemVariant[plain] < CUSTOM_VARIANT_FIRST);
    assert.notEqual(set.itemKey[plain], set.itemKey[it]);
    scene.destroy();
  } finally {
    restore();
  }
});

test('a hook that casts no shadow keeps its items out of the depth pass: class 3, no depth pipeline made', async () => {
  const { engine, labels, restore } = await start();
  try {
    const scene = await engine.createScene(content({ hook: 'quiet' }), { hooks: [QUIET], mergeStatics: false });
    assert.ok(!labels.some((l) => l.startsWith('shadow.depth') && l.includes('hook')));
    const h = scene.spawn(1);
    engine.frame(scene, engine.createCamera(), 0);
    const set = (scene.internal as unknown as { dynamic: { firstItem: Uint32Array; itemKey: Uint32Array } }).dynamic;
    assert.ok(set.itemKey[set.firstItem[h & 0xffff]] >= NO_CAST_KEY);
    scene.destroy();
  } finally {
    restore();
  }
});

test('a scene without hooks creates the pipelines it did before, with or without an empty hooks list', async () => {
  const runs: string[][] = [];
  for (const options of [{}, { hooks: [] }] as SceneOptions[]) {
    const { engine, labels, restore } = await start();
    try {
      (await engine.createScene(content(), options)).destroy();
      runs.push([...labels].sort());
    } finally {
      restore();
    }
  }
  assert.deepEqual(runs[0], runs[1]);
  assert.ok(!runs[0].some((l) => l.includes('hook')));
});

test('hook parameters: the hook\'s pipelines and groups read them in the vertex stage, setHookParam uploads them; a scene without parameters keeps one region', async () => {
  const LIFT: HookDesc = {
    name: 'lift', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + v.params.lift * v.params.k, v.normal, v.tangent); }',
    maxDisplacement: 2, castShadows: true, params: { lift: 'vec3f', k: 'f32' },
  };
  const { engine, labels, restore } = await start();
  try {
    const scene = await engine.createScene(
      content({ hook: 'lift', hookParams: { lift: [0, 1, 0], k: 0.5 } }, {
        materials: [{ name: 'ground' }, { name: 'flag', hook: 'lift', hookParams: { lift: [0, 1, 0], k: 0.5 } }, { name: 'flag2', hook: 'lift', hookParams: { k: 2 } }],
      } as Partial<SceneContent>),
      { hooks: [LIFT], mergeStatics: false },
    );
    assert.ok(labels.some((l) => /^forward\.static\.opaque\.back\..*\.hook-lift$/.test(l)));
    assert.ok(labels.includes('shadow.depth.static.opaque.hook-lift'));
    // The parameter array reaches the vertex stage through layouts of their own, forward and depth.
    for (const l of ['forward.material.hook', 'forward.hook', 'shadow.depth.hook']) assert.ok(labels.includes(l), l);
    const materials = (scene.internal as unknown as { materials: { count: number; data: Float32Array; bindGroupOf: Uint16Array; dirtyFirst: number; dirtyEnd: number } }).materials;
    assert.equal(materials.data.length, MATERIAL_FLOATS * (REGION_HOOK + 1) * materials.count);
    assert.equal(materials.bindGroupOf[1], materials.bindGroupOf[2], 'materials that differ only in values share a group');
    const block = (REGION_HOOK * materials.count + 2) * MATERIAL_FLOATS;
    assert.deepEqual([...materials.data.subarray(block, block + 4)], [0, 0, 0, 2]);
    scene.setHookParam(2, 'lift', 1, 0, 0);
    assert.deepEqual([...materials.data.subarray(block, block + 4)], [1, 0, 0, 2]);
    assert.ok(materials.dirtyEnd > materials.dirtyFirst);
    engine.frame(scene, engine.createCamera(), 0);
    assert.ok(materials.dirtyEnd <= materials.dirtyFirst, 'the frame uploads it');
    assert.throws(() => scene.setHookParam(0, 'k', 1), /material 0 \(ground\) has no hook parameter k/);
    scene.destroy();
    // A hook without parameters adds no region.
    const sway = await engine.createScene(content({ hook: 'sway' }), { hooks: [SWAY] });
    const plain = (sway.internal as unknown as { materials: { count: number; data: Float32Array } }).materials;
    assert.equal(plain.data.length, MATERIAL_FLOATS * plain.count);
    sway.destroy();
  } finally {
    restore();
  }
});

test('what slice 1 does not draw is refused at createScene, naming the material and the hook', async () => {
  const { engine, restore } = await start();
  try {
    await assert.rejects(engine.createScene(content({ hook: 'nope' }), { hooks: [SWAY] }), /material 1 \(flag\): hook 'nope' is not one of the scene's hooks \(SceneOptions\.hooks\)/);
    await assert.rejects(engine.createScene(content({ hook: 'sway', alphaMode: 'additive' }), { hooks: [SWAY] }), /material 1 \(flag\): hook 'sway': an additive material cannot take a hook yet/);
    const morph = { ...flag, morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(3 * 4 * 2 * 4), scales: [1, 0, 0] } };
    await assert.rejects(engine.createScene(content({ hook: 'sway' }, { meshes: [ground, morph] } as Partial<SceneContent>), { hooks: [SWAY] }),
      /mesh 1 \(flag\): material 1 \(flag\) has a hook, which cannot draw a mesh with morph targets yet/);
    await assert.rejects(engine.createScene(content(), { hooks: [{ ...SWAY, maxDisplacement: 2 }] }), /hook sway: another scene registered this name with other source or options/);
    await assert.rejects(engine.createScene(content(), { hooks: [{ name: 'bad', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { discard; }', maxDisplacement: 0 }] }), /hook bad: 1:47: discard is not portable/);
  } finally {
    restore();
  }
});

test('WebGL 2 draws a casting vertex hook; what it does not draw yet fails at load, naming the hook', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    // test/render/gl-hooks.test.ts follows the composition; here only the build.
    (await engine.createScene(content({ hook: 'sway' }), { hooks: [SWAY] })).destroy();
    const worn: HookDesc = { name: 'worn', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.instance.wear; return o; }', instance: { wear: 'f32' } };
    await assert.rejects(engine.createScene(content({ hook: 'worn' }), { hooks: [worn] }), /createScene: hook 'worn' has instance fields, which the WebGL 2 renderer does not draw yet/);
  } finally {
    engine.destroy();
  }
});

test('a hook WebGPU refuses keeps no name: its corrected source registers under it', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  try {
    // The fake device compiles everything; make it refuse a marker, as WebGPU refuses what the subset lets through.
    const dev = fake.device() as unknown as { createShaderModule: (d: { code: string }) => { getCompilationInfo: () => Promise<unknown> } };
    const create = dev.createShaderModule.bind(dev);
    dev.createShaderModule = (d) => {
      const m = create(d);
      if (d.code.includes('REFUSED')) m.getCompilationInfo = async () => ({ messages: [{ type: 'error', lineNum: d.code.split('\n').findIndex((l) => l.includes('REFUSED')) + 1, linePos: 1, message: 'refused' }] });
      return m;
    };
    const bad = { ...SWAY, wgsl: `${SWAY.wgsl}\nconst REFUSED = 1.0;` };
    await assert.rejects(engine.createScene(content({ hook: 'sway' }), { hooks: [bad] }), /hook sway: WebGPU refuses it: 2:1: refused/);
    (await engine.createScene(content({ hook: 'sway' }), { hooks: [SWAY], mergeStatics: false })).destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('user values: a spawn\'s and a static\'s reach their records, setUser rewrites them, a stale handle does nothing', async () => {
  const { engine, restore } = await start();
  try {
    const scene = await engine.createScene(
      content({ hook: 'quiet' }, { statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 0, 0], user: [1, 2, 3] }] } as Partial<SceneContent>),
      { hooks: [QUIET] },
    );
    const internal = scene.internal as unknown as {
      dynamic: { firstItem: Uint32Array; records: Float32Array };
      world: { mergedStatics: number };
    };
    // The static with user values is instanced (merged geometry has no record to hold them); without them it merges.
    // (examples/hook-render-check reads its record on a GPU: the `user` case.)
    assert.equal(internal.world.mergedStatics, 1, 'the ground merges, the flag with user values does not');
    const plain = await engine.createScene(content({ hook: 'quiet' }), { hooks: [QUIET] });
    assert.equal((plain.internal as unknown as { world: { mergedStatics: number } }).world.mergedStatics, 2);
    plain.destroy();
    const h = scene.spawn(1, { user: [4, 5, 6] });
    engine.frame(scene, engine.createCamera(), 0);
    const set = internal.dynamic, at = (): number[] => [...set.records.subarray(set.firstItem[h & 0xffff] * INSTANCE_FLOATS + I_USER, set.firstItem[h & 0xffff] * INSTANCE_FLOATS + I_USER + 3)];
    assert.deepEqual(at(), [4, 5, 6]);
    scene.setUser(h, 7, 8, 9);
    assert.deepEqual(at(), [7, 8, 9]);
    scene.despawn(h);
    assert.doesNotThrow(() => scene.setUser(h, 1, 1, 1), 'a stale handle does nothing');
    scene.destroy();
  } finally {
    restore();
  }
});
