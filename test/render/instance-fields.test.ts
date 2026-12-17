// Instance fields (src/render/instance-fields.ts; SceneOptions.instanceFields, HookDesc.instance): the layout and its
// defaults, the prefix rule that keeps a hook's offsets the engine's for its life, the glue that reads a slot's block
// behind the transform slots, and the dynamic set's blocks on the fake device: spawn, reuse, setField, the bulk view,
// growth and the refusals. examples/hook-render-check holds the GPU side to placements (renderFields).

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { checkHookDesc, engineModuleNames, hookDepthWgsl, hookForwardWgsl, type HookDef, type HookDesc } from '../../src/render/hooks.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { prepareDynamic, setDynamicField, spawnDynamic } from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { checkHookFields } from '../../src/render/hook-streams.ts';
import { packInstanceFields, writeGivenFields } from '../../src/render/instance-fields.ts';
import { RESERVED_WORDS } from '../../src/gpu/hooks/glsl-reserved.ts';
import { countingDevice, fakeContent, frustum, installFakeWebGpu } from './fakes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const FIELDS = { dir: 'vec3f', amount: 'f32', shade: { type: 'vec4f', default: [1, 0.5, 0.25, 1] }, spare: 'f32' } as const;
const HOOK: HookDesc = {
  name: 'fields', maxDisplacement: 1, castShadows: true, instance: { dir: 'vec3f', amount: 'f32', shade: 'vec4f' },
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + v.instance.dir * v.instance.amount, v.normal, v.tangent); }
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.instance.shade.rgb; return o; }`,
};
const defOf = (d: HookDesc): HookDef => ({ id: 1, ...checkHookDesc(d, NAMES) });

test('the layout packs as hook parameters do, 16 floats at most, with each field\'s default', () => {
  const layout = packInstanceFields(FIELDS, RESERVED_WORDS)!;
  assert.deepEqual(layout.fields.map((f) => [f.name, f.offset, f.width]), [['dir', 0, 3], ['amount', 3, 1], ['shade', 4, 4], ['spare', 8, 1]]);
  assert.deepEqual([layout.vec4s, layout.floats], [3, 12]);
  assert.deepEqual([...layout.defaults], [0, 0, 0, 0, 1, 0.5, 0.25, 1, 0, 0, 0, 0]);
  assert.equal(packInstanceFields(undefined, RESERVED_WORDS), null);
  assert.equal(packInstanceFields({}, RESERVED_WORDS), null);
  assert.throws(() => packInstanceFields({ a: 'vec4f', b: 'vec4f', c: 'vec4f', d: 'vec4f', e: 'f32' }, RESERVED_WORDS), /instanceFields: fields take at most 16 floats \(four vec4f, each field within one\); e does not fit/);
  assert.throws(() => packInstanceFields({ a: { type: 'vec2f', default: [1] } }, RESERVED_WORDS), /instanceFields: a's default: a is a vec2f, which takes 2 numbers/);
  assert.throws(() => packInstanceFields({ a: { type: 'f32', default: Number.NaN } }, RESERVED_WORDS), /a has NaN, not a finite number/);
  assert.throws(() => packInstanceFields({ input: 'f32' }, RESERVED_WORDS), /field name input is a word GLSL reserves/);
  assert.throws(() => packInstanceFields({ loop: 'f32' }, RESERVED_WORDS), /instanceFields: field name loop is a word WGSL reserves/);
  assert.throws(() => packInstanceFields(['f32'], RESERVED_WORDS), /instanceFields: expected an object/);
});

test('a hook reads the first fields of the scene\'s layout, in its order, or the scene is refused naming it', () => {
  const layout = packInstanceFields(FIELDS, RESERVED_WORDS);
  const def = defOf(HOOK);
  assert.equal(def.instanceBlocks, 2);
  assert.doesNotThrow(() => checkHookFields(def, layout));
  assert.doesNotThrow(() => checkHookFields(defOf({ ...HOOK, name: 'none', instance: undefined, wgsl: HOOK.wgsl.replaceAll('v.instance.dir * v.instance.amount', 'vec3f(0.0)').replace('s.instance.shade.rgb', 'vec3f(1.0)') }), null));
  assert.throws(() => checkHookFields(def, null), /hook fields reads instance fields \(dir: vec3f, amount: f32, shade: vec4f\), but the scene declares none/);
  assert.throws(() => checkHookFields(def, packInstanceFields({ amount: 'f32', dir: 'vec3f', shade: 'vec4f' }, RESERVED_WORDS)),
    /which must be the first fields of the scene's, in its order \(amount: f32, dir: vec3f, shade: vec4f\)/);
  assert.throws(() => checkHookFields(def, packInstanceFields({ dir: 'vec3f', amount: 'f32' }, RESERVED_WORDS)), /must be the first fields/);
  // A hook's own instance fields are a game's names too.
  assert.throws(() => checkHookDesc({ name: 'words', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }', instance: { loop: 'f32' } }, NAMES),
    /hook words: instance field name loop is a word WGSL reserves/);
  // A surface hook's attributes and field blocks share six varyings.
  assert.throws(() => checkHookDesc({
    name: 'wide', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }',
    attributes: { a: 'f32', b: 'f32', c: 'f32' }, instance: { p: 'vec4f', q: 'vec4f', r: 'vec4f', t: 'vec4f' },
  }, NAMES), /a surface hook gets its attributes and instance fields through at most 6 varyings .*; it needs 7/);
});

test('the glue reads a slot\'s block behind the transform slots at the frame\'s stride, and hands a surface hook its blocks', () => {
  const def = defOf(HOOK);
  const forward = hookForwardWgsl(forwardModuleWgsl(0), def);
  assert.ok(forward.includes('return transforms[arrayLength(&transforms) / (2u + stride) * 2u + slot * stride + k];'));
  assert.ok(forward.includes('fn hookInstanceOf(b0: vec4f, b1: vec4f) -> HookInstance {\n  return HookInstance(b0.xyz, b0.w, b1.xyzw);'));
  assert.equal(forward.split('hookUserOf(f.inst), hookInstanceAt(f.inst.transform, u32(frame.shadowAtlas.z)));').length - 1, 2);
  assert.equal(forward.split('  o.hookInst1 = hookInstanceBlock(f.inst.transform, u32(frame.shadowAtlas.z), 1u);').length - 1, 2);
  assert.ok(forward.includes('@location(9) @interpolate(flat) hookInst0: vec4f,\n  @location(10) @interpolate(flat) hookInst1: vec4f,'));
  assert.ok(forward.includes('in.hookUser, hookInstanceOf(in.hookInst0, in.hookInst1)));'));
  const depth = hookDepthWgsl(shadowDepthWgsl, def);
  assert.equal(depth.split('hookUserOf(f.inst), hookInstanceAt(f.inst.transform, u32(shadowView.hook.z)));').length - 1, 2);
});

const flag = buildMesh({ name: 'flag', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2], material: 1 });
const ground = buildMesh({ name: 'ground', positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
const content = (statics: unknown[] = []): SceneContent => ({
  meshes: [ground, flag], materials: [{ name: 'ground' }, { name: 'flag', hook: 'fields' }], statics: [{ mesh: 0, position: [0, 0, 0] }, ...statics],
  lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
}) as SceneContent;

test('spawns, reused slots, setField, the bulk view and growth keep each slot\'s block; a stock scene has none', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene(content(), { hooks: [HOOK], instanceFields: FIELDS, dynamicCapacity: 2 } as SceneOptions);
    const block = (h: number): number[] => [...scene.fields.subarray(scene.slotOf(h) * scene.fieldStride, (scene.slotOf(h) + 1) * scene.fieldStride)];
    assert.equal(scene.fieldStride, 12);
    assert.deepEqual([scene.fieldOffset('dir'), scene.fieldOffset('amount'), scene.fieldOffset('shade'), scene.fieldOffset('spare'), scene.fieldOffset('nope')], [0, 3, 4, 8, -1]);
    const a = scene.spawn(1, { fields: { dir: [0, 1, 0], amount: 0.5 } });
    assert.deepEqual(block(a), [0, 1, 0, 0.5, 1, 0.5, 0.25, 1, 0, 0, 0, 0], 'the defaults, then the spawn\'s own');
    scene.setField(a, 'shade', 0.25, 0.25, 0.25, 1);
    assert.deepEqual(block(a).slice(4, 8), [0.25, 0.25, 0.25, 1]);
    const b = scene.spawn(1);
    scene.fields[scene.slotOf(b) * scene.fieldStride + scene.fieldOffset('spare')] = 7;
    scene.markFields(scene.slotOf(b), 1);
    // The third spawn grows the set: every block moves with it.
    const before = scene.fields;
    const c = scene.spawn(1, { fields: { amount: 2 } });
    assert.notEqual(scene.fields, before, 'the set grew');
    assert.deepEqual(block(a), [0, 1, 0, 0.5, 0.25, 0.25, 0.25, 1, 0, 0, 0, 0]);
    assert.equal(block(b)[8], 7);
    engine.frame(scene, engine.createCamera(), 0);
    // A slot given back and taken again starts from the defaults.
    const cSlot = scene.slotOf(c);
    scene.despawn(c);
    engine.frame(scene, engine.createCamera(), 16);
    const d = scene.spawn(1);
    assert.equal(scene.slotOf(d), cSlot);
    assert.deepEqual(block(d), [0, 0, 0, 0, 1, 0.5, 0.25, 1, 0, 0, 0, 0]);
    assert.doesNotThrow(() => scene.setField(c, 'amount', 9), 'a stale handle does nothing');
    assert.deepEqual(block(d)[3], 0);
    assert.throws(() => scene.setField(d, 'nope', 1), /setField: 'nope' is not one of the scene's instance fields/);
    assert.throws(() => scene.setField(d, 'dir', 1, 2), /setField: dir is a vec3f: 3 finite numbers/);
    assert.throws(() => scene.spawn(1, { fields: { nope: 1 } }), /spawn: 'nope' is not one of the scene's instance fields \(dir, amount, shade, spare\)/);
    assert.throws(() => scene.spawn(1, { fields: { amount: [1, 2] } }), /spawn: amount is a f32, which takes a number/);
    scene.destroy();
    // Statics with fields are placed instanced; the scene's hooks must read a prefix; fields and stretch do not mix yet.
    const withStatic = await engine.createScene(content([{ mesh: 1, position: [0, 0, 0], fields: { amount: 1 } }]), { hooks: [HOOK], instanceFields: FIELDS } as SceneOptions);
    assert.equal((withStatic.internal as unknown as { world: { mergedStatics: number } }).world.mergedStatics, 1, 'the ground merges, the flag with fields does not');
    withStatic.destroy();
    await assert.rejects(engine.createScene(content(), { hooks: [HOOK], instanceFields: { amount: 'f32', dir: 'vec3f', shade: 'vec4f' } } as SceneOptions), /hook fields reads instance fields/);
    await assert.rejects(engine.createScene(content(), { hooks: [HOOK], instanceFields: FIELDS, stretch: ['ground'] } as SceneOptions), /instanceFields: not yet in a scene with per-axis instance scale/);
    await assert.rejects(engine.createScene({ ...content([{ mesh: 1, position: [0, 0, 0], fields: { amount: 1 } }]), materials: [{ name: 'ground' }, { name: 'flag' }] } as SceneContent),
      /static 1: fields given, but the scene declares no instance fields/);
    // A stock scene: no fields, an empty view, transform buffers of the size they always had.
    const stock = await engine.createScene({ ...content(), materials: [{ name: 'ground' }, { name: 'flag' }] } as SceneContent, { dynamicCapacity: 2 });
    assert.deepEqual([stock.fields.length, stock.fieldStride], [0, 0]);
    assert.throws(() => stock.spawn(1, { fields: { amount: 1 } }), /spawn: fields given, but the scene declares no instance fields/);
    assert.throws(() => stock.setField(stock.spawn(1), 'amount', 1), /setField: the scene declares no instance fields/);
    stock.destroy();
    // Fields without hooks: the words WGSL and GLSL reserve load with the fields alone, and refuse one at createScene.
    const plain = { ...content(), materials: [{ name: 'ground' }, { name: 'flag' }] } as SceneContent;
    const unhooked = await engine.createScene(plain, { instanceFields: FIELDS } as SceneOptions);
    assert.equal(unhooked.fieldStride, 12);
    unhooked.destroy();
    await assert.rejects(engine.createScene(plain, { instanceFields: { input: 'f32' } }),
      /instanceFields: field name input is a word GLSL reserves, so the hook could not run on WebGL 2/);
    await assert.rejects(engine.createScene(plain, { instanceFields: { loop: 'f32' } }), /instanceFields: field name loop is a word WGSL reserves/);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('one setField uploads one block and an unchanged value none; a set without fields keeps its buffer; no allocation', () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const { device, counts } = countingDevice();
  const { arena, materials } = fakeContent([1]);
  const layout = packInstanceFields(FIELDS, RESERVED_WORDS)!;
  const N = 1000;
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, N, N, undefined, null, null, 0, layout);
  const stock = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, N, N);
  const size = (x: typeof set): number => (x.stores.transformBuffer as unknown as { size: number }).size;
  assert.equal(size(stock), (N + 1) * 32, 'the transform buffer a set without fields always had');
  assert.equal(size(set), (N + 1) * (32 + 48), 'slots, then a block of three vec4f each');
  const slots = new Int32Array(N);
  for (let i = 0; i < N; i++) slots[i] = spawnDynamic(set, arena, materials, 0);
  const planes = frustum();
  const now = performance.now;
  (performance as unknown as { now: () => number }).now = () => 0;
  try {
    prepareDynamic(set, arena, planes, 0, 0, 10);
    let before = counts.transformBytes;
    setDynamicField(set, slots[5], 'amount', 0.5);
    prepareDynamic(set, arena, planes, 0, 0, 10);
    assert.equal(counts.transformBytes - before, 48, 'one block');
    before = counts.transformBytes;
    setDynamicField(set, slots[5], 'amount', 0.5);
    prepareDynamic(set, arena, planes, 0, 0, 10);
    assert.equal(counts.transformBytes - before, 0, 'an unchanged value uploads nothing');
    // An f32 and a vec4f on every instance each frame, their upload, and the fields a spawn gives, written in place.
    const values: number[] = [{} as unknown as number];
    values.length = 0;
    for (let k = 0; k < 64; k++) values.push(0.001 + k / 64);
    const given = { dir: [0, 1, 0], amount: 0.25 }, scratch = new Float32Array(layout.floats);
    const frame = (f: number): void => {
      for (let i = 0; i < N; i++) {
        const v = values[(f + i) & 63];
        setDynamicField(set, slots[i], 'amount', v);
        setDynamicField(set, slots[i], 'shade', v, 0.5, v, 1);
      }
      writeGivenFields(layout, scratch, 0, given, 'spawn');
      prepareDynamic(set, arena, planes, 0, 0, 10);
    };
    for (let f = 0; f < 600; f++) frame(f);
    let best = Infinity;
    for (let round = 0; round < 3 && best >= 64 * 1024; round++) {
      gc();
      const heap = process.memoryUsage().heapUsed;
      for (let f = 0; f < 300; f++) frame(f);
      best = Math.min(best, process.memoryUsage().heapUsed - heap);
    }
    assert.ok(best < 64 * 1024, `the heap grew ${best} B over 300 frames of 2 000 setField calls (the best of three rounds)`);
  } finally {
    (performance as unknown as { now: () => number }).now = now;
  }
});

test('a hook keeps its pipelines across scenes whose layouts differ past its fields; WebGL 2 draws them too, without stretch', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  try {
    const labels: string[] = [], sizes = new Map<string, number[]>();
    const dev = fake.device() as unknown as Record<string, (d: { label?: string; size?: number }) => unknown>;
    for (const k of ['createRenderPipeline', 'createRenderPipelineAsync', 'createBuffer']) {
      const f = dev[k]?.bind(dev);
      if (f === undefined) continue;
      dev[k] = (d) => {
        labels.push(String(d.label));
        if (k === 'createBuffer') sizes.set(String(d.label), [...(sizes.get(String(d.label)) ?? []), d.size ?? 0]);
        return f(d);
      };
    }
    // V = 3, then V = 2 (the hook's fields alone): the stride is the scene's, the hook's offsets its own.
    const wide = await engine.createScene(content([{ mesh: 1, position: [0, 0, 0], fields: { amount: 1 } }]), { hooks: [HOOK], instanceFields: FIELDS } as SceneOptions);
    assert.equal(wide.fieldStride, 12);
    wide.destroy();
    const before = labels.filter((l) => l.includes('hook-fields')).length;
    assert.ok(before > 0);
    sizes.clear();
    const narrow = await engine.createScene(content([{ mesh: 1, position: [0, 0, 0], fields: { amount: 1 } }]),
      { hooks: [HOOK], instanceFields: { dir: 'vec3f', amount: 'f32', shade: 'vec4f' }, dynamicCapacity: 8 } as SceneOptions);
    assert.equal(narrow.fieldStride, 8);
    assert.equal(labels.filter((l) => l.includes('hook-fields')).length, before, 'no hook pipeline is made again');
    assert.deepEqual(sizes.get('dynamic transforms'), [9 * (32 + 32)], 'slots, then a block of two vec4f each');
    assert.deepEqual(sizes.get('static transforms'), [2 * (32 + 32)], 'the null slot and the static\'s, then their blocks');
    narrow.destroy();
    sizes.clear();
    (await engine.createScene({ ...content([{ mesh: 1, position: [0, 0, 0] }]), materials: [{ name: 'ground' }, { name: 'flag' }] } as SceneContent, { dynamicCapacity: 8, mergeStatics: false })).destroy();
    assert.deepEqual(sizes.get('dynamic transforms'), [9 * 32], 'a scene without fields: the buffer it always had');
    assert.deepEqual(sizes.get('static transforms'), [3 * 32], 'the null slot, the ground and the flag (nothing merged), no blocks');
  } finally {
    engine.destroy();
    fake.restore();
  }
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const glEngine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    // WebGL 2 keeps the blocks behind its transform table's slots, at the same stride (test/render/gl-hooks.test.ts).
    const scene = await glEngine.createScene(content([{ mesh: 1, position: [0, 0, 0], fields: { amount: 1 } }]), { hooks: [HOOK], instanceFields: FIELDS } as SceneOptions);
    assert.equal(scene.fieldStride, 12);
    scene.setField(scene.spawn(1), 'amount', 0.5);
    glEngine.frame(scene, glEngine.createCamera(), 16);
    scene.destroy();
    await assert.rejects(glEngine.createScene(content([{ mesh: 1, position: [0, 0, 0], scale: [1, 2, 1] }]), { hooks: [HOOK], instanceFields: FIELDS } as SceneOptions),
      /instanceFields: not yet in a scene with per-axis instance scale \(a static placed with one\)/);
    await assert.rejects(glEngine.createScene(content(), { hooks: [HOOK], instanceFields: FIELDS, stretch: true } as SceneOptions),
      /instanceFields: not yet in a scene with per-axis instance scale \(SceneOptions.stretch\)/);
    // Fields without hooks, as on WebGPU.
    const plain = { ...content(), materials: [{ name: 'ground' }, { name: 'flag' }] } as SceneContent;
    const unhooked = await glEngine.createScene(plain, { instanceFields: FIELDS } as SceneOptions);
    assert.equal(unhooked.fieldStride, 12);
    unhooked.destroy();
    await assert.rejects(glEngine.createScene(plain, { instanceFields: { input: 'f32' } }),
      /instanceFields: field name input is a word GLSL reserves, so the hook could not run on WebGL 2/);
    await assert.rejects(glEngine.createScene(plain, { instanceFields: { loop: 'f32' } }), /instanceFields: field name loop is a word WGSL reserves/);
  } finally {
    glEngine.destroy();
  }
});
