// Hooks that sample textures (RFC 20 rung 1; src/render/hooks.ts HookDesc.textures, MaterialDesc.hookTextures): the
// names a hook may give, the bound declarations its environment and the composed modules carry, the group 1 layout
// bits (materials.ts hookGroupOf), each material's textures and their bind group entries, and the layouts a scene
// makes, depth included for a surface hook that casts. examples/hook-render-check holds the GPU side to twins
// (`texture lift`, `texture colour`).

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import {
  checkHookDesc, createHookRegistry, engineModuleNames, hookDepthWgsl, hookEnvironment, hookForwardWgsl, registerHooks, type HookDef, type HookDesc,
} from '../../src/render/hooks.ts';
import { GROUP_HOOK, GROUP_HOOK_TEXTURES_SHIFT, hookGroupOf, materialHookTextures, type MaterialHook } from '../../src/render/materials.ts';
import { createMaterialDefaults, createMaterialSet } from '../../src/render/materials-webgpu.ts';
import { installFakeWebGpu } from './fakes.ts';
import '../support/material-options.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const LIFT: HookDesc = {
  name: 'lift', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, textureSampleLevel(height, hookSampler, v.uv, 0.0).r, 0.0), v.normal, v.tangent); }',
  maxDisplacement: 1, castShadows: true, textures: ['height'],
};
const TINT: HookDesc = {
  name: 'tint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * textureSample(colour, hookSampler, s.uv).rgb * textureSample(grime, hookSampler, s.uv).r; return o; }',
  castShadows: true, textures: ['colour', 'grime'],
};
const defOf = (d: HookDesc, id = 1): HookDef => ({ id, ...checkHookDesc(d, NAMES) });

test('a hook names up to 8 textures, legal in WGSL and GLSL and none of the engine\'s, which its environment binds at 10… with hookSampler at 18', () => {
  assert.deepEqual(defOf(TINT).textures, ['colour', 'grime']);
  assert.equal(hookEnvironment([], [], [], ['colour', 'grime']).split('\n').filter((l) => l.startsWith('@group(1)')).join('\n'),
    '@group(1) @binding(10) var colour: texture_2d<f32>;\n@group(1) @binding(11) var grime: texture_2d<f32>;\n@group(1) @binding(18) var hookSampler: sampler;');
  const bad = (textures: unknown, re: RegExp): void => assert.throws(() => checkHookDesc({ ...TINT, textures: textures as string[] }, NAMES), re);
  bad('colour', /textures must be an array of names/);
  bad(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], /samples at most 8 textures, not 9/);
  bad(['colour', 'colour'], /texture colour is named twice/);
  bad(['baseColorTex', 'grime'], /texture name baseColorTex is a name of the engine's shaders/);
  bad(['normalTex', 'grime'], /texture name normalTex is a name of the engine's shaders/);
  bad(['hookSampler', 'grime'], /texture name hookSampler is a name of the engine's shaders/);
  bad(['sample', 'grime'], /texture name sample is a word GLSL reserves/);
  bad(['loop', 'grime'], /texture name loop is a word WGSL reserves/);
  assert.throws(() => checkHookDesc({ ...TINT, textures: ['colour'] }, NAMES), /grime/, 'an undeclared texture');
  // The engine's bindings are its names too (engineModuleNames reads past their attributes): a hook may not take one.
  assert.throws(() => checkHookDesc({ ...TINT, wgsl: `${TINT.wgsl}\nfn transforms() -> f32 { return 1.0; }` }, NAMES), /'transforms' is a name of the engine's shaders/);
  assert.ok(NAMES.has('materials') && NAMES.has('baseColorTex') && NAMES.has('instances'));
  const reg = createHookRegistry();
  registerHooks(reg, [TINT], NAMES);
  assert.throws(() => registerHooks(reg, [{ ...TINT, textures: ['grime', 'colour'] }], NAMES), /other source or options/);
});

test('the composed modules declare the textures once; a vertex hook\'s depth module too, a surface hook\'s not', () => {
  const forward = hookForwardWgsl(forwardModuleWgsl(0), defOf(LIFT));
  assert.equal(forward.split('@group(1) @binding(10) var height: texture_2d<f32>;').length - 1, 1);
  assert.equal(forward.split('@group(1) @binding(18) var hookSampler: sampler;').length - 1, 1);
  assert.equal(hookDepthWgsl(shadowDepthWgsl, defOf(LIFT)).split('var height: texture_2d<f32>;').length - 1, 1);
  assert.equal(hookDepthWgsl(shadowDepthWgsl, defOf(TINT)), shadowDepthWgsl);
});

test('the group 1 bits: GROUP_HOOK and the texture count for a hook with textures, as before for the others', () => {
  assert.equal(hookGroupOf(defOf(TINT)), GROUP_HOOK | (2 << GROUP_HOOK_TEXTURES_SHIFT));
  assert.equal(hookGroupOf(defOf(LIFT)), GROUP_HOOK | (1 << GROUP_HOOK_TEXTURES_SHIFT));
  assert.equal(hookGroupOf({ vertex: true, params: [{ name: 'k', type: 'f32', width: 1, offset: 0 }], textures: [] }), GROUP_HOOK);
  assert.equal(hookGroupOf({ vertex: false, params: [{ name: 'k', type: 'f32', width: 1, offset: 0 }], textures: [] }), 0);
  assert.equal(hookGroupOf({ vertex: true, params: [], textures: [] }), 0);
});

// A device that records the bind groups made: their layouts and entries.
function recordingDevice(): { device: GPUDevice; groups: { layout: unknown; entries: GPUBindGroupEntry[] }[] } {
  const groups: { layout: unknown; entries: GPUBindGroupEntry[] }[] = [];
  const device = {
    createSampler: (d: GPUSamplerDescriptor) => ({ kind: 'sampler', descriptor: d }),
    createBindGroup: (d: { layout: unknown; entries: GPUBindGroupEntry[] }) => { groups.push(d); return { kind: 'bindGroup' }; },
    createBuffer: (d: GPUBufferDescriptor) => ({ label: d.label, size: d.size, getMappedRange: () => new ArrayBuffer(d.size), unmap() {}, destroy() {} }),
    createTexture: (d: GPUTextureDescriptor) => ({ label: d.label, format: d.format, mipLevelCount: 1, createView: () => ({ view: d.label }), destroy() {} }),
    queue: { writeBuffer() {}, writeTexture() {} },
  };
  return { device: device as unknown as GPUDevice, groups };
}

test('each material gives its textures, white where it gives none; groups differ by them; refusals name the material', async () => {
  await import('./fakes.ts');
  const { device, groups } = recordingDevice();
  const defaults = createMaterialDefaults(device, createMemory(), 8);
  const hooks = new Map<string, MaterialHook>([['tint', defOf(TINT)]]);
  const textures = [0, 1].map((k) => device.createTexture({ label: `t${k}`, size: [4, 4], format: 'rgba8unorm', usage: 0 }));
  const descs: MaterialDesc[] = [
    { name: 'a', hook: 'tint', hookTextures: { colour: 0, grime: 1 } },
    { name: 'b', hook: 'tint', hookTextures: { colour: 0, grime: 1 }, color: [0.5, 0.5, 0.5] },
    { name: 'c', hook: 'tint', hookTextures: { colour: 1 } },
  ];
  const resolved = descs.map(resolveMaterial);
  assert.deepEqual(materialHookTextures(resolved[2], hooks), [1, null]);
  const layouts: number[] = [];
  const set = createMaterialSet(device, createMemory(), { plain: true } as unknown as GPUBindGroupLayout, defaults, resolved,
    [{ name: 't0', usage: 'orm' }, { name: 't1', usage: 'orm' }], textures, (f) => { layouts.push(f); return { features: f } as unknown as GPUBindGroupLayout; }, null, false, false, hooks);
  assert.equal(set.bindGroupOf[0], set.bindGroupOf[1], 'the same textures: one group');
  assert.notEqual(set.bindGroupOf[0], set.bindGroupOf[2]);
  assert.deepEqual(layouts, [GROUP_HOOK | (2 << GROUP_HOOK_TEXTURES_SHIFT), GROUP_HOOK | (2 << GROUP_HOOK_TEXTURES_SHIFT)]);
  const at = (g: number, binding: number): unknown => groups[g].entries.find((e) => e.binding === binding)?.resource;
  assert.deepEqual([at(0, 10), at(0, 11)], [{ view: 't0' }, { view: 't1' }]);
  assert.deepEqual(at(1, 10), { view: 't1' });
  assert.notDeepEqual(at(1, 11), { view: 't0' }, 'grime is white where c gives none');
  assert.equal(at(0, 18), at(0, 1), 'hookSampler is the material\'s sampler');
  const make = (m: MaterialDesc) => createMaterialSet(device, createMemory(), {} as GPUBindGroupLayout, defaults, [resolveMaterial(m, 0)],
    [{ name: 't0', usage: 'orm' }], [textures[0]], () => ({}) as GPUBindGroupLayout, null, false, false, hooks);
  assert.throws(() => make({ name: 'm', hookTextures: { colour: 0 } }), /material 0 \(m\): hookTextures needs a hook/);
  assert.throws(() => make({ name: 'm', hook: 'tint', hookTextures: { nope: 0 } }), /hookTextures: 'nope' is not a texture of hook 'tint' \(colour, grime\)/);
  assert.throws(() => make({ name: 'm', hook: 'tint', hookTextures: { colour: 3 } }), /hookTextures: colour is texture 3, not one of the scene's 1/);
});

test('a scene makes the hook\'s group 1 layout, forward and depth, for a vertex hook and for a surface hook that casts', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  try {
    const labels: string[] = [];
    const dev = fake.device() as unknown as Record<string, (d: { label?: string }) => unknown>;
    for (const k of ['createRenderPipeline', 'createRenderPipelineAsync', 'createPipelineLayout', 'createBindGroupLayout']) {
      const f = dev[k]?.bind(dev);
      if (f !== undefined) dev[k] = (d) => { labels.push(String(d.label)); return f(d); };
    }
    const flag = buildMesh({ name: 'flag', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2], material: 1 });
    const ground = buildMesh({ name: 'ground', positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
    const image = { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) };
    const content = (hook: string, hookTextures: Record<string, number>): SceneContent => ({
      textures: [{ name: 'a', usage: 'orm', image, mipmaps: false }, { name: 'b', usage: 'color', image, mipmaps: false }],
      meshes: [ground, flag], materials: [{ name: 'ground' }, { name: 'flag', hook, hookTextures }],
      statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 0, 0] }],
      lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
    }) as unknown as SceneContent;
    const lift = await engine.createScene(content('lift', { height: 0 }), { hooks: [LIFT], mergeStatics: false });
    // The depth pipelines' group is named by its group features (materials.ts hookGroupOf).
    const depthGroup = (textures: number): string => `shadow.depth.hook.g${GROUP_HOOK | (textures << GROUP_HOOK_TEXTURES_SHIFT)}`;
    for (const l of ['forward.material.hook.t1', 'forward.hook.t1', depthGroup(1)]) assert.ok(labels.includes(l), `${l} in ${labels.join(', ')}`);
    engine.frame(lift, engine.createCamera(), 0);
    lift.destroy();
    const tint = await engine.createScene(content('tint', { colour: 1, grime: 0 }), { hooks: [TINT], mergeStatics: false });
    for (const l of ['forward.material.hook.t2', depthGroup(2), 'shadow.depth.static.opaque.hook-tint']) assert.ok(labels.includes(l), l);
    engine.frame(tint, engine.createCamera(), 0);
    tint.destroy();
    assert.deepEqual(fake.misuse ?? [], []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('a hook\'s textures and the engine\'s stay within the fragment stage\'s 16: 7 on a plain material, 5 on a specular one', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  try {
    const flag = buildMesh({ name: 'flag', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2], material: 1 });
    const image = { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) };
    const names = ['grimeA', 'grimeB', 'grimeC', 'grimeD', 'grimeE', 'grimeF', 'grimeG', 'grimeH'];
    const sampling = (n: number): HookDesc => ({
      name: `sampling${n}`, textures: names.slice(0, n),
      wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * (${names.slice(0, n).map((t) => `textureSample(${t}, hookSampler, s.uv).r`).join(' + ')}); return o; }`,
    });
    const scene = (n: number, specular: boolean) => engine.createScene({
      textures: [{ name: 'w', usage: 'color', image, mipmaps: false }],
      meshes: [flag], materials: [{ name: 'ground' }, { name: 'flag', hook: `sampling${n}`, ...(specular ? { specular: { strengthTexture: 0 } } : {}) }],
      statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [],
    } as unknown as SceneContent, { hooks: [sampling(n)] });
    (await scene(7, false)).destroy();
    await assert.rejects(scene(8, false), /material 1 \(flag\): hook 'sampling8' samples 8 textures where the engine's shaders already sample 9 in the fragment stage, of the 16 this device allows/);
    (await scene(5, true)).destroy();
    await assert.rejects(scene(6, true), /hook 'sampling6' samples 6 textures where the engine's shaders already sample 11/);
  } finally {
    engine.destroy();
    fake.restore();
  }
});
