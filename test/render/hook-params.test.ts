// Hook parameters (RFC 20 rung 1; src/render/hooks.ts HookDesc.params, MaterialDesc.hookParams): how a hook's
// declaration packs into a material's 12-float block of region 8, what a hook sees, the glue that reads the block in
// the forward and depth stages, the material set's blocks at its stride (its capacity) and Material.params's
// writes. examples/hook-render-check holds the GPU side to baked twins.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { MATERIAL_GROUP, MATERIAL_GROUP_HOOK } from '../../src/render/bindings.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { hookGlsl } from '../../src/gpu/hooks/wgsl-glsl.ts';
import {
  checkHookDesc, createHookRegistry, engineModuleNames, HOOK_ENVIRONMENT, hookDepthWgsl, hookEnvironment, hookForwardWgsl, packHookParams,
  registerHooks, type HookDef, type HookDesc,
} from '../../src/render/hooks.ts';
import { MATERIAL_FLOATS, REGION_HOOK } from '../../src/render/material-layout.ts';
import { materialRegions } from '../../src/render/material-options.ts';
import './fakes.ts'; // the WebGPU usage constants
import { GROUP_HOOK, materialHookGroup, setHookParam, type MaterialHook } from '../../src/render/materials.ts';
import { createMaterialDefaults, createMaterialSet, uploadMaterialParams } from '../../src/render/materials-webgpu.ts';
import '../support/material-options.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const LIFT: HookDesc = {
  name: 'lift',
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + v.params.lift * v.params.k, v.normal, v.tangent); }',
  maxDisplacement: 2, castShadows: true, params: { lift: 'vec3f', k: 'f32', glow: 'vec2f' },
};
const GLOW: HookDesc = {
  name: 'glow',
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.params.tint; return o; }',
  params: { tint: 'vec3f' },
};
const defOf = (d: HookDesc, id = 1): HookDef => ({ id, ...checkHookDesc(d, NAMES) });

test('parameters pack in declaration order, each within one vec4f, 12 floats at most', () => {
  const packed = packHookParams('h', { wind: 'vec3f', phase: 'f32', tint: 'vec2f', gust: 'vec3f', amp: 'f32' });
  assert.deepEqual(packed.map((p) => [p.name, p.offset, p.width]), [['wind', 0, 3], ['phase', 3, 1], ['tint', 4, 2], ['gust', 8, 3], ['amp', 11, 1]]);
  assert.deepEqual(packHookParams('h', undefined), []);
  assert.deepEqual(packHookParams('h', { a: 'vec4f', b: 'vec4f', c: 'vec4f' }).map((p) => p.offset), [0, 4, 8]);
  assert.throws(() => packHookParams('h', { a: 'vec4f', b: 'vec4f', c: 'vec2f', d: 'vec3f' }), /hook h: parameters take at most 12 floats .*; d does not fit/);
  assert.throws(() => packHookParams('h', { a: 'vec3f', b: 'vec2f', c: 'vec3f', d: 'vec2f' }), /d does not fit/, 'padding counts');
  assert.throws(() => packHookParams('h', { a: 'mat4x4f' }), /hook h: parameter a has type mat4x4f, not 'f32', 'vec2f', 'vec3f' or 'vec4f'/);
  assert.throws(() => packHookParams('h', { toString: 'f32b' }), /parameter toString has type f32b/);
  assert.throws(() => packHookParams('h', { Wind: 'f32' }), /parameter name Wind is not a lower-case letter/);
  assert.throws(() => packHookParams('h', { 'a-b': 'f32' }), /parameter name a-b/);
  assert.throws(() => packHookParams('h', ['f32']), /params must be an object/);
  // The engine declares a parameter's name in WGSL and in its GLSL glue as spelled: neither may reserve it.
  for (const n of ['loop', 'if', 'filter']) assert.throws(() => packHookParams('h', { [n]: 'f32' }), new RegExp(`parameter name ${n} is a word WGSL reserves`));
  for (const n of ['input', 'sample', 'float', 'texture', 'mix', 'main']) {
    assert.throws(() => packHookParams('h', { [n]: 'f32' }), new RegExp(`parameter name ${n} is a word GLSL reserves, so the hook could not run on WebGL 2`));
  }
  assert.equal(packHookParams('h', { position: 'f32', time: 'f32' }).length, 2, 'names of other fields are fine: a struct has its own');
});

test('a hook with parameters reads them as v.params and s.params; one without has no params field', () => {
  assert.equal(hookEnvironment([]), HOOK_ENVIRONMENT);
  const lift = defOf(LIFT);
  assert.match(hookEnvironment(lift.params), /struct HookParams \{ lift: vec3f, k: f32, glow: vec2f \}/);
  assert.match(hookEnvironment(lift.params), /user: vec3f, params: HookParams \}\nstruct VertexHookOut/);
  assert.match(hookEnvironment(lift.params), /struct SurfaceHookIn \{.*user: vec3f, params: HookParams \}/);
  assert.equal(defOf(GLOW).params[0].name, 'tint');
  assert.throws(() => checkHookDesc({ ...LIFT, params: undefined }, NAMES), /params/, 'no params field without a declaration');
  assert.throws(() => checkHookDesc({ ...LIFT, params: { lift: 'vec3f' } }, NAMES), /k/, 'an undeclared parameter');
  assert.throws(() => checkHookDesc({ ...GLOW, wgsl: `${GLOW.wgsl}\nstruct HookParams { x: f32 }` }, NAMES), /HookParams/);
  // The checked module translates to GLSL (gpu/hooks/wgsl-glsl.ts); the WebGL 2 glue declares the environment's structs.
  assert.match(hookGlsl(lift.module), /v\.params\.lift \* v\.params\.k/);
});

test('a name keeps its parameters for the engine\'s life', () => {
  const reg = createHookRegistry();
  registerHooks(reg, [LIFT], NAMES);
  assert.equal(registerHooks(reg, [LIFT], NAMES)[0].id, 1);
  assert.throws(() => registerHooks(reg, [{ ...LIFT, params: { lift: 'vec3f', k: 'f32' } }], NAMES), /hook lift: another scene registered this name with other source or options/);
  assert.throws(() => registerHooks(reg, [{ ...LIFT, params: { lift: 'vec3f', glow: 'vec2f', k: 'f32' } }], NAMES), /other source or options/);
});

test('the glue reads the material\'s block of region 8 at the stride: frame.counts.w forward, the view\'s hook.y in depth', () => {
  const lift = defOf(LIFT), glow = defOf(GLOW, 2);
  const forward = hookForwardWgsl(forwardModuleWgsl(0), lift);
  assert.ok(forward.includes(`let b = materials[${REGION_HOOK}u * stride + material];`));
  assert.ok(forward.includes('return HookParams(b.baseColor.xyz, b.baseColor.w, b.emissive.xy);'));
  assert.equal(forward.split('hookUserOf(f.inst), hookParamsOf(f.inst.material, frame.counts.w))').length - 1, 2, 'vs_static and vs_skinned');
  const depth = hookDepthWgsl(shadowDepthWgsl, lift);
  assert.equal(depth.split('hookUserOf(f.inst), hookParamsOf(f.inst.material, u32(shadowView.hook.y)))').length - 1, 2);
  assert.match(depth, /fn hookVertexApply\(local: vec3f, n: vec3f, t: vec3f, uv: vec4f, uv0: vec4f, user: vec3f, params: HookParams\)/);
  const surface = hookForwardWgsl(forwardModuleWgsl(0), glow);
  assert.ok(surface.includes('in.hookUser, hookParamsOf(in.ids.x, frame.counts.w)));'));
  // A hook without parameters composes as it did: no reader, no extra argument.
  const plain = defOf({ ...GLOW, params: undefined, wgsl: GLOW.wgsl.replace('s.params.tint', 'vec3f(0.5)') });
  assert.ok(!hookForwardWgsl(forwardModuleWgsl(0), plain).includes('hookParamsOf'));
});

// A device that records the bind groups made and the layouts they are made with.
function recordingDevice(): { device: GPUDevice; groups: { label?: string; layout: unknown }[] } {
  const groups: { label?: string; layout: unknown }[] = [];
  const texture = (d: GPUTextureDescriptor) => ({ label: d.label, format: d.format, mipLevelCount: d.mipLevelCount ?? 1, createView: () => ({}), destroy() {} });
  const device = {
    createSampler: (d: GPUSamplerDescriptor) => ({ kind: 'sampler', descriptor: d }),
    createBindGroup: (d: { label?: string; layout: unknown }) => { groups.push(d); return { kind: 'bindGroup', layout: d.layout }; },
    createBuffer: (d: GPUBufferDescriptor) => ({ label: d.label, size: d.size, getMappedRange: () => new ArrayBuffer(d.size), unmap() {}, destroy() {} }),
    createTexture: texture,
    queue: { writeBuffer() {}, writeTexture() {} },
  };
  return { device: device as unknown as GPUDevice, groups };
}

const BASE: MaterialDesc = { name: 'm', color: [1, 1, 1] };

test('a material set holds each hooked material\'s values at its capacity\'s stride; setHookParam writes and marks them', () => {
  const { device, groups } = recordingDevice();
  const defaults = createMaterialDefaults(device, createMemory(), 8);
  const lift = defOf(LIFT), glow = defOf(GLOW, 2);
  const hooks = new Map<string, MaterialHook>([['lift', lift], ['glow', glow]]);
  const descs = [
    { ...BASE, name: 'ground' },
    { ...BASE, name: 'a', hook: 'lift', hookParams: { lift: [0, 1, 0], k: 0.5 } },
    { ...BASE, name: 'b', hook: 'lift', hookParams: { lift: [1, 0, 0], k: 2, glow: [3, 4] } },
    { ...BASE, name: 'c', hook: 'glow', hookParams: { tint: [0.25, 0.5, 1] } },
  ].map(resolveMaterial);
  const plainLayout = { name: 'plain' } as unknown as GPUBindGroupLayout;
  const layouts: number[] = [];
  const featureLayout = (f: number): GPUBindGroupLayout => { layouts.push(f); return { name: `features ${f}` } as unknown as GPUBindGroupLayout; };
  const set = createMaterialSet(device, createMemory(), plainLayout, defaults, descs, [], [], featureLayout, null, false, false, hooks, 8);
  assert.equal(set.count, 8);
  assert.equal(set.data.length, MATERIAL_FLOATS * (REGION_HOOK + 1) * 8, 'regions up to 8, at stride 8');
  const block = (i: number): number[] => [...set.data.subarray((REGION_HOOK * 8 + i) * MATERIAL_FLOATS, (REGION_HOOK * 8 + i + 1) * MATERIAL_FLOATS)];
  assert.deepEqual(block(0), new Array(12).fill(0));
  assert.deepEqual(block(1), [0, 1, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(block(2), [1, 0, 0, 2, 3, 4, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(block(3), [0.25, 0.5, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(block(4), new Array(12).fill(0), 'room past the materials stays zero');
  // a and b differ only in their values: one group, made with the vertex-stage layout. c's surface hook needs no
  // layout of its own but takes a group of its own, which keeps its draws apart from the plain material's (the sort
  // key holds no feature index).
  assert.equal(set.bindGroupOf[1], set.bindGroupOf[2]);
  assert.notEqual(set.bindGroupOf[0], set.bindGroupOf[1]);
  assert.notEqual(set.bindGroupOf[0], set.bindGroupOf[3]);
  assert.deepEqual(layouts, [GROUP_HOOK]);
  assert.deepEqual(groups.map((g) => (g.layout as { name: string }).name), ['plain', `features ${GROUP_HOOK}`, 'plain']);
  assert.equal(materialHookGroup(descs[3], hooks), 0);
  // The parameter array binding is the only difference of the vertex-stage layout.
  assert.deepEqual(MATERIAL_GROUP_HOOK.map((b) => b.binding === 0 ? 3 : b.visibility), MATERIAL_GROUP.map((b) => b.binding === 0 ? 3 : b.visibility));
  assert.equal(MATERIAL_GROUP_HOOK[0].visibility, 3);

  setHookParam(set, 2, 'k', 2);
  assert.ok(set.dirtyEnd <= set.dirtyFirst, 'an unchanged value marks nothing');
  setHookParam(set, 2, 'glow', 5, 6);
  assert.deepEqual(block(2), [1, 0, 0, 2, 5, 6, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([set.dirtyFirst, set.dirtyEnd], [(REGION_HOOK * 8 + 2) * MATERIAL_FLOATS, (REGION_HOOK * 8 + 3) * MATERIAL_FLOATS]);
  setHookParam(set, 3, 'tint', 1, 1, 1, 99);
  assert.deepEqual(block(3).slice(0, 4), [1, 1, 1, 0], 'floats past the parameter are not written');
  assert.throws(() => setHookParam(set, 0, 'k', 1), /setHookParam: material 0 \(ground\) has no hook parameter k/);
  assert.throws(() => setHookParam(set, 1, 'nope', 1), /material 1 \(a\) has no hook parameter nope/);
  assert.throws(() => setHookParam(set, 1, 'lift', 1, 2), /lift of material 1 \(a\) is a vec3f: 3 finite numbers/);
  assert.throws(() => setHookParam(set, 1, 'k', Number.NaN), /is a f32: 1 finite numbers/);
  assert.throws(() => setHookParam(set, 8, 'k', 1), /material 8 out of range \(the scene has 8\)/);
  assert.throws(() => setHookParam(set, 4, 'k', 1), /material 4 \(\) has no hook parameter k/, 'an empty slot has none');
});

test('values are checked against the hook: names, widths, numbers; hookParams needs a hook', () => {
  const { device } = recordingDevice();
  const defaults = createMaterialDefaults(device, createMemory(), 8);
  const hooks = new Map<string, MaterialHook>([['lift', defOf(LIFT)], ['plain', defOf({ ...GLOW, name: 'plain', params: undefined, wgsl: GLOW.wgsl.replace('s.params.tint', 'vec3f(0.5)') })]]);
  const make = (m: Partial<MaterialDesc>) => createMaterialSet(device, createMemory(), {} as GPUBindGroupLayout, defaults,
    [resolveMaterial({ ...BASE, ...m }, 0)], [], [], () => ({}) as GPUBindGroupLayout, null, false, false, hooks);
  assert.throws(() => make({ hookParams: { k: 1 } }), /material 0 \(m\): hookParams needs a hook/);
  assert.throws(() => make({ hook: 'lift', hookParams: { nope: 1 } }), /material 0 \(m\): hookParams: 'nope' is not a parameter of hook 'lift' \(lift, k, glow\)/);
  assert.throws(() => make({ hook: 'plain', hookParams: { k: 1 } }), /'k' is not a parameter of hook 'plain' \(it declares none\)/);
  assert.throws(() => make({ hook: 'lift', hookParams: { lift: [1, 2] } }), /lift is a vec3f, which takes 3 numbers/);
  assert.throws(() => make({ hook: 'lift', hookParams: { lift: [1, Number.NaN, 0] } }), /lift has NaN, not a finite number/);
  assert.throws(() => make({ hook: 'lift', hookParams: [1] as never }), /hookParams must be an object/);
  // A hook without parameters, or none set: one region, as before.
  assert.equal(make({ hook: 'plain' }).data.length, MATERIAL_FLOATS * materialRegions(false, false));
  assert.equal(make({ hook: 'lift' }).data.length, MATERIAL_FLOATS * (REGION_HOOK + 1));
});

test('no allocation: an f32 and a vec4f of 64 materials set every frame, and their upload', () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const { device } = recordingDevice();
  const defaults = createMaterialDefaults(device, createMemory(), 8);
  const wind: HookDesc = { ...LIFT, name: 'wind', params: { k: 'f32', dir: 'vec4f' }, wgsl: LIFT.wgsl.replace('v.params.lift', 'v.params.dir.xyz') };
  const hooks = new Map<string, MaterialHook>([['wind', defOf(wind)]]);
  const descs = Array.from({ length: 64 }, (_, i) => resolveMaterial({ ...BASE, name: `m${i}`, hook: 'wind' }, i));
  const set = createMaterialSet(device, createMemory(), {} as GPUBindGroupLayout, defaults, descs, [], [], () => ({}) as GPUBindGroupLayout, null, false, false, hooks);
  const values: number[] = [{} as unknown as number];
  values.length = 0;
  for (let k = 0; k < 64; k++) values.push(0.001 + k / 64);
  const frame = (f: number): void => {
    for (let i = 0; i < 64; i++) {
      const v = values[(f + i) & 63];
      setHookParam(set, i, 'k', v);
      setHookParam(set, i, 'dir', v, 0.5, v, 1);
    }
    uploadMaterialParams(device, set);
  };
  // Under a loaded machine (the whole suite in parallel) the optimised code can arrive after a short warm-up, and the
  // code before it boxes the numbers: the best of three rounds after a longer one is held to the bound. A setter that
  // allocates on every call grows the heap by hundreds of KiB in each round.
  for (let f = 0; f < 6000; f++) frame(f);
  let best = Infinity;
  for (let round = 0; round < 3 && best >= 32 * 1024; round++) {
    gc();
    const heap = process.memoryUsage().heapUsed;
    for (let f = 0; f < 2000; f++) frame(f);
    best = Math.min(best, process.memoryUsage().heapUsed - heap);
  }
  assert.ok(best < 32 * 1024, `the heap grew ${best} B over 2 000 frames of 128 calls (the best of three rounds)`);
});
