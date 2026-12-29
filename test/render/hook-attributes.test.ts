// Hooks that read mesh vertex attributes (RFC 20 rung 1; src/render/hooks.ts HookDesc.attributes, hook-streams.ts):
// what a hook may declare, the inputs and varyings composed into the forward and depth modules, the stream of each
// layout at every mesh's base vertex, and the refusals of a mesh without the attributes at createScene, spawn and
// setMaterial. examples/hook-render-check holds the GPU side to twins (the `attributes` and `attribute colour` cases).

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  forwardModuleWgsl, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_PLACED, MODULE_SPECULAR,
} from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { buildHookStreams, hookMeshProblem } from '../../src/render/hook-streams.ts';
import {
  checkHookDesc, createHookRegistry, DEPTH_STATIC_ENTRY, engineModuleNames, FORWARD_STATIC_ENTRY, FORWARD_VERTEX_ANCHOR, HOOK_ENVIRONMENT,
  hookDepthWgsl, hookEnvironment, hookForwardWgsl, hookStreamLayout, packHookAttributes, registerHooks, type HookDef, type HookDesc,
} from '../../src/render/hooks.ts';
import { buildMeshArena } from '../../src/render/meshes.ts';
import { installFakeWebGpu } from './fakes.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const BEND: HookDesc = {
  name: 'bend', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend, 0.0), v.normal, v.tangent); }',
  maxDisplacement: 1, castShadows: true, attributes: { overlay: 'vec3f', bend: 'f32' },
};
const OVERLAY: HookDesc = {
  name: 'overlay', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.attributes.overlay; return o; }',
  attributes: { bend: 'f32', overlay: 'vec3f' },
};
const defOf = (d: HookDesc, id = 1): HookDef => ({ id, ...checkHookDesc(d, NAMES) });

test('attributes pack tight in declaration order, each at a vertex input location of its own, 4 at most', () => {
  const packed = packHookAttributes('h', { overlay: 'vec3f', bend: 'f32', BEND_2: 'vec2f', w: 'vec4f' });
  assert.deepEqual(packed.map((a) => [a.name, a.offset, a.width, a.location]), [['overlay', 0, 3, 6], ['bend', 3, 1, 7], ['BEND_2', 4, 2, 8], ['w', 6, 4, 9]]);
  assert.deepEqual(packHookAttributes('h', undefined), []);
  assert.throws(() => packHookAttributes('h', { a: 'f32', b: 'f32', c: 'f32', d: 'f32', e: 'f32' }), /hook h: reads at most 4 vertex attributes/);
  assert.throws(() => packHookAttributes('h', { _bend: 'f32' }), /attribute name _bend is not a mesh attribute's/);
  assert.throws(() => packHookAttributes('h', { 'a-b': 'f32' }), /attribute name a-b/);
  assert.throws(() => packHookAttributes('h', { loop: 'f32' }), /attribute name loop is a word WGSL reserves/);
  assert.throws(() => packHookAttributes('h', { input: 'f32' }), /attribute name input is a word GLSL reserves/);
  assert.throws(() => packHookAttributes('h', { a__b: 'f32' }), /attribute name a__b is a word GLSL reserves/);
  assert.throws(() => packHookAttributes('h', { bend: 'mat2x2f' }), /attribute bend has type mat2x2f/);
  assert.throws(() => packHookAttributes('h', [1]), /attributes must be an object/);
  const layout = hookStreamLayout(defOf(BEND));
  assert.equal(layout.arrayStride, 16);
  assert.deepEqual([...layout.attributes].map((a) => [a.shaderLocation, a.offset, a.format]), [[6, 0, 'float32x3'], [7, 12, 'float32']]);
});

test('a hook reads them as v.attributes and s.attributes; a name keeps them for the engine\'s life', () => {
  const bend = defOf(BEND);
  assert.equal(bend.attributeStride, 16);
  assert.match(hookEnvironment([], bend.attributes), /struct HookAttributes \{ overlay: vec3f, bend: f32 \}/);
  assert.match(hookEnvironment([], bend.attributes), /user: vec3f, attributes: HookAttributes \}\nstruct VertexHookOut/);
  assert.equal(hookEnvironment([], []), HOOK_ENVIRONMENT);
  assert.throws(() => checkHookDesc({ ...BEND, attributes: undefined }, NAMES), /attributes/, 'no attributes field without a declaration');
  assert.throws(() => checkHookDesc({ ...BEND, attributes: { overlay: 'vec3f' } }, NAMES), /bend/);
  const reg = createHookRegistry();
  registerHooks(reg, [BEND], NAMES);
  assert.throws(() => registerHooks(reg, [{ ...BEND, attributes: { bend: 'f32', overlay: 'vec3f' } }], NAMES), /other source or options/);
});

test('the forward module takes the stream at the entry points; a surface hook gets the attributes through varyings', () => {
  const vertex = hookForwardWgsl(forwardModuleWgsl(0), defOf(BEND));
  assert.ok(!vertex.includes(FORWARD_STATIC_ENTRY) && vertex.includes('fn vs_static(v: StaticIn, @builtin(instance_index) ii: u32, ha: HookAttrIn) -> VsOut {'));
  assert.ok(vertex.includes('fn vs_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32, ha: HookAttrIn) -> VsOut {'));
  assert.ok(vertex.includes('struct HookAttrIn {\n  @location(6) a0: vec3f,\n  @location(7) a1: f32,\n}'));
  assert.equal(vertex.split('hookVertexApply(local, n, t, v.uv, f.inst.uv0, hookUserOf(f.inst), hookAttributesOf(ha));').length - 1, 2);
  assert.ok(!vertex.includes('hookAttr0'), 'a vertex hook alone carries no attribute to the fragment stage');
  const surface = hookForwardWgsl(forwardModuleWgsl(0), defOf(OVERLAY));
  // A surface hook alone still reads the stream in the vertex stage, and hands its attributes on.
  assert.ok(!surface.includes(FORWARD_VERTEX_ANCHOR));
  assert.equal(surface.split('var o = finishVertex(f, local, n, t, select(-1.0, 1.0, v.position.w > 0.5), v.uv);\n  o.hookAttr0 = ha.a0;\n  o.hookAttr1 = ha.a1;\n  return o;').length - 1, 2);
  assert.ok(surface.includes('  @location(9) hookAttr0: f32,\n  @location(10) hookAttr1: vec3f,'));
  assert.ok(surface.includes('in.hookUser, HookAttributes(in.hookAttr0, in.hookAttr1)));'));
  // Depth: a vertex hook's entry points take the stream; a surface hook alone leaves the depth module as it was.
  const depth = hookDepthWgsl(shadowDepthWgsl, defOf(BEND));
  assert.ok(!depth.includes(DEPTH_STATIC_ENTRY) && depth.includes('fn vs_depth_static(v: StaticIn, @builtin(instance_index) ii: u32, ha: HookAttrIn) -> DepthOut {'));
  assert.equal(depth.split('hookUserOf(f.inst), hookAttributesOf(ha));').length - 1, 2);
  assert.equal(hookDepthWgsl(shadowDepthWgsl, defOf(OVERLAY)), shadowDepthWgsl);
});

test('a hook with every input composes into every forward module a hooked material uses, and the depth module', () => {
  const all = defOf({
    name: 'all',
    wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend * v.params.k + v.user.y, 0.0), v.normal, v.tangent); }
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.attributes.overlay * s.params.tint; return o; }`,
    maxDisplacement: 1, castShadows: true, params: { k: 'f32', tint: 'vec3f' }, attributes: { overlay: 'vec3f', bend: 'f32' },
  });
  for (const f of [0, MODULE_PLACED, MODULE_EXTENDED, MODULE_SPECULAR, MODULE_FOG, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_PLACED | MODULE_EXTENDED | MODULE_SPECULAR | MODULE_FOG]) {
    const text = hookForwardWgsl(forwardModuleWgsl(f), all);
    assert.equal(text.split('ha: HookAttrIn) -> VsOut {').length - 1, 2, `module ${f}: vs_static and vs_skinned take the stream`);
    assert.equal(text.split('let hooked = hookVertexApply(local, n, t, v.uv, f.inst.uv0, hookUserOf(f.inst), hookParamsOf(f.inst.material, frame.counts.w), hookAttributesOf(ha));\n  var o = finishVertex(f, hooked.position').length - 1, 2, `module ${f}`);
    assert.equal(text.split('  o.hookAttr1 = ha.a1;\n  return o;').length - 1, 2, `module ${f}: the attributes reach the varyings`);
    assert.ok(text.includes('@location(8) @interpolate(flat) hookUser: vec3f,\n  @location(9) hookAttr0: vec3f,\n  @location(10) hookAttr1: f32,'), `module ${f}`);
    assert.equal(text.split('let s = hookSurfaceApply(in, sampleSurface(in, front));').length - 1, 3, `module ${f}`);
    assert.ok(text.includes('in.hookUser, hookParamsOf(in.ids.x, frame.counts.w), HookAttributes(in.hookAttr0, in.hookAttr1)));'), `module ${f}`);
  }
  const depth = hookDepthWgsl(shadowDepthWgsl, all);
  assert.equal(depth.split('hookUserOf(f.inst), hookParamsOf(f.inst.material, u32(shadowView.hook.y)), hookAttributesOf(ha));').length - 1, 2);
});

/** A 2-vertex-row strip with the given attributes (a vertex's values: its index × 10 + the component). */
function strip(name: string, attributes: { name: string; size: 1 | 2 | 3 | 4 }[], skinned = false) {
  const positions = [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0];
  const values = (size: number) => Array.from({ length: 4 * size }, (_, k) => Math.floor(k / size) * 10 + (k % size));
  return buildMesh({
    name, positions, uvs: [0, 0, 1, 0, 0, 1, 1, 1], indices: [0, 1, 2, 1, 3, 2], material: 0,
    ...(attributes.length > 0 ? { attributes: attributes.map((a) => ({ ...a, values: values(a.size) })) } : {}),
    ...(skinned ? { joints: new Array(16).fill(0), weights: Array.from({ length: 16 }, (_, k) => (k % 4 === 0 ? 1 : 0)) } : {}),
  });
}

test('the stream holds each mesh\'s values at its base vertex in the hook\'s order, zeros elsewhere, and the rows it may draw', () => {
  const plain = strip('plain', []);
  const both = strip('both', [{ name: 'extra', size: 2 }, { name: 'bend', size: 1 }, { name: 'overlay', size: 3 }]);
  const wrongSize = strip('wrong', [{ name: 'bend', size: 2 }, { name: 'overlay', size: 3 }]);
  const skinned = strip('skinned', [{ name: 'overlay', size: 3 }, { name: 'bend', size: 1 }], true);
  const meshes = [plain, both, wrongSize, skinned];
  const arena = buildMeshArena(meshes, 1).tables;
  const def = defOf(BEND, 3);
  assert.equal(hookMeshProblem(plain, def), "hook 'bend' reads vertex attribute overlay (vec3f), which mesh plain does not have");
  assert.equal(hookMeshProblem(wrongSize, def), "hook 'bend' reads vertex attribute bend as f32, but mesh wrong has it with 2 values a vertex");
  assert.equal(hookMeshProblem(both, def), null);
  const { data, rows } = buildHookStreams(meshes, arena, [def, defOf(OVERLAY, 4), defOf({ ...OVERLAY, name: 'none', attributes: undefined, wgsl: OVERLAY.wgsl.replace('s.attributes.overlay', 'vec3f(1.0)') }, 5)]);
  assert.deepEqual([...data.keys()], [3, 4], 'only hooks that read attributes have streams');
  const [stat, skin] = data.get(3)!;
  // Static layout: plain (4 vertices, zeros), both (from vertex 4), wrong (zeros): 12 vertices × 4 floats.
  const f = new Float32Array(stat!.buffer);
  assert.equal(f.length, 12 * 4);
  assert.deepEqual([...f.subarray(0, 16)], new Array(16).fill(0), 'the first mesh has no attributes');
  for (let v = 0; v < 4; v++) assert.deepEqual([...f.subarray((4 + v) * 4, (5 + v) * 4)], [v * 10, v * 10 + 1, v * 10 + 2, v * 10], `vertex ${v} of both`);
  assert.deepEqual([...f.subarray(32)], new Array(16).fill(0), 'a mesh whose bend has another size gets none');
  const s = new Float32Array(skin!.buffer);
  assert.deepEqual([...s.subarray(4, 8)], [10, 11, 12, 10], 'the skinned layout\'s own stream, in the hook\'s order');
  assert.deepEqual([...rows.get(3)!], [0, 1, 0, 1], 'one row a mesh');
  // A layout none of whose meshes has the attributes gets no stream.
  const statOnly = buildHookStreams([plain, both], buildMeshArena([plain, both], 1).tables, [def]);
  assert.deepEqual(statOnly.data.get(3)!.map((x) => x === null), [false, true]);
});

test('createScene, spawn and setMaterial refuse a mesh without the attributes; a scene without such hooks makes no stream', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  const labels: string[] = [];
  const dev = fake.device() as unknown as Record<string, (d: { label?: string }) => unknown>;
  const create = dev.createBuffer.bind(dev);
  dev.createBuffer = (d) => { labels.push(String(d.label)); return create(d); };
  try {
    const ground = buildMesh({ name: 'ground', positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
    const flag = { ...strip('flag', [{ name: 'extra', size: 2 }, { name: 'bend', size: 1 }, { name: 'overlay', size: 3 }]), submeshes: [{ firstIndex: 0, indexCount: 6, material: 1 }] };
    const bare = strip('bare', []);
    const content = (meshes: unknown[], statics: unknown[], hook = 'bend'): SceneContent => ({
      meshes, materials: [{ name: 'ground' }, { name: 'flag', hook }], statics,
      lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
    }) as SceneContent;
    const scene = await engine.createScene(content([ground, flag, bare], [{ mesh: 1, position: [0, 0, 0] }]), { hooks: [BEND] });
    assert.ok(labels.includes('hook bend stream static'), labels.join(', '));
    assert.throws(() => scene.add(2, { materials: [1] }), /spawn: material 1 \(flag\) has a hook that reads vertex attributes mesh 2 \(bare\) does not have/);
    const h = scene.add(2);
    assert.throws(() => h.material = 1, /setMaterial: material 1 \(flag\) on mesh 2 submesh 0: its hook reads vertex attributes the mesh does not have/);
    assert.ok(scene.add(1).alive, 'the mesh with them spawns');
    engine.frame(scene, engine.createCamera(), 0);
    scene.destroy();
    await assert.rejects(engine.createScene(content([ground, flag, bare], [{ mesh: 2, materials: [1], position: [0, 0, 0] }]), { hooks: [BEND] }),
      /static 0: material 1 \(flag\): hook 'bend' reads vertex attribute overlay \(vec3f\), which mesh bare does not have/);
    const wrong = { ...strip('wrong', [{ name: 'bend', size: 2 }, { name: 'overlay', size: 3 }]), submeshes: [{ firstIndex: 0, indexCount: 6, material: 1 }] };
    await assert.rejects(engine.createScene(content([ground, wrong], []), { hooks: [BEND] }),
      /mesh 1 \(wrong\): material 1 \(flag\): hook 'bend' reads vertex attribute bend as f32, but mesh wrong has it with 2 values a vertex/);
    labels.length = 0;
    (await engine.createScene(content([ground, flag], [], 'still'), { hooks: [{ ...BEND, name: 'still', attributes: undefined, wgsl: BEND.wgsl.replace('v.attributes.bend', '0.0') }] })).destroy();
    assert.ok(!labels.some((l) => l.includes('stream')), 'no stream without a hook that reads attributes');
  } finally {
    engine.destroy();
    fake.restore();
  }
});
