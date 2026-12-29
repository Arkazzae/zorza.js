// Portable hooks on WebGL 2 (src/render/gl/hooks.ts): the same names refused as on WebGPU, a surface hook composed into
// the forward programs with its user values and time, a hook name the engine's GLSL also declares renamed in the
// translation, its parameters, attributes, instance fields and textures, and a light hook called in place of the BRDF
// term in both light loops. On a GPU (Apple M5, Chrome) examples/hook-render-check?backend=webgl2 holds each hooked
// frame to its hook-free twin, and examples/light-hook-check?backend=webgl2 each light hook's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { checkHookDesc, engineModuleNames } from '../../src/render/hooks.ts';
import { HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { shadowDepthFragmentGlsl, shadowDepthVertexGlsl } from '../../shaders/gl/shadow.glsl.ts';
import { TAA_MOVERS_HOOK_ANCHOR, TAA_MOVERS_MAIN_ANCHOR, taaMoversVertexGlsl } from '../../shaders/gl/taa-movers.glsl.ts';
import { hookDepthGlsl, hookForwardGlsl, hookMoversGlsl } from '../../src/render/gl/hooks.ts';
import { F_SHADOW_ATLAS } from '../../src/render/material-layout.ts';
import { forwardFragmentGlsl, loadForwardText, forwardFragmentSamplers, forwardVertexGlsl, UNIT_HOOK_TEXTURES } from '../../shaders/gl/forward.glsl.ts';
import { FEATURE_FOG, FEATURE_GLASS, FEATURE_SPECULAR_SHIFT, SPECULAR_BOTH_MAPS, TEX_ALL, TEX_BASE, UNLIT } from '../../src/render/materials.ts';
import { preprocess, samplersOf } from './glsl-text.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

test('the engine names a hook may not take are written out as the WGSL declares them', () => {
  // On a mismatch, write [...engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl)].sort() into hook-engine-names.ts.
  assert.deepEqual([...HOOK_ENGINE_NAMES], [...engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl)].sort());
});

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const halve = `
fn tableCoord(x: f32) -> f32 { return x * 0.5; }
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  o.base = s.base * tableCoord(1.0) * (1.0 + 0.0 * s.time + 0.0 * s.user.x);
  return o;
}`;
const content = (hook: string): SceneContent => ({
  meshes: [panel],
  materials: [{ name: 'plain' }, { name: 'hooked', hook }],
  statics: [{ mesh: 0, position: [0, 0, 0], materials: [1] }, { mesh: 0, position: [0, 0, -2], materials: [0] }],
  lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1 }],
});

test('webgl2 wind and relief use only their own helpers in colour, shadow and motion shaders', () => {
  const wgsl = `
struct BarkUv { uv: vec2f }
const barkScale = 0.05;
fn vertex(v: VertexHookIn) -> VertexHookOut {
  return VertexHookOut(v.position + windOffset(v.time), v.normal, v.tangent);
}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  o.base *= reliefColour(BarkUv(s.uv)) * barkGain(s.time);
  return o;
}
fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * lightGain(s.time); }
fn windOffset(t: f32) -> vec3f { return vec3f(barkGain(t), 0.0, 0.0); }
fn reliefColour(p: BarkUv) -> vec3f { return reliefTap(p.uv).rgb; }
fn reliefTap(uv: vec2f) -> vec4f { return textureSampleGrad(barkMap, hookSampler, uv, dpdx(uv), dpdy(uv)); }
fn barkGain(t: f32) -> f32 { return sin(t) * barkScale; }
fn lightGain(t: f32) -> f32 { return 1.0 + barkGain(t); }
fn unusedTap(x: f32) -> f32 { return fwidth(x); }`;
  const def = { id: 1, ...checkHookDesc({ name: 'bark', wgsl, maxDisplacement: 0.05, castShadows: true, textures: ['barkMap'] }, new Set(HOOK_ENGINE_NAMES)) };
  const o = optionsOf(0, 0, 0, false);
  const { vertex, fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), def);
  const shadow = { skinned: false, stretch: false, mask: true, morph: false };
  const depth = hookDepthGlsl(shadowDepthVertexGlsl(shadow, ''), shadowDepthFragmentGlsl(shadow), def);
  const motion = hookMoversGlsl(taaMoversVertexGlsl(0, ''), def, TAA_MOVERS_MAIN_ANCHOR, TAA_MOVERS_HOOK_ANCHOR);
  for (const stage of [vertex, depth.vertex, motion]) {
    assert.match(stage, /vec3 windOffset\(/);
    assert.match(stage, /float barkGain\(/);
    assert.doesNotMatch(stage, /reliefColour|reliefTap|lightGain|unusedTap|dFdx\(|dFdy\(|textureGrad\(/);
  }
  assert.doesNotMatch(depth.fragment, /reliefTap|windOffset/);
  assert.doesNotMatch(fragment, /windOffset|unusedTap/);
  for (const part of ['struct BarkUv', 'barkScale', 'float barkGain(', 'float lightGain(', 'reliefColour(', 'reliefTap(', 'textureGrad(barkMap,', 'dFdx(', 'dFdy(']) {
    assert.ok(fragment.includes(part), part);
  }
});

test('webgl2 surface hook: composed after sampleSurface, user values as a flat varying, a clashing name renamed', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content('halve'), { hooks: [{ name: 'halve', wgsl: halve }] });
  const sources = fake.named('shaderSource').map(c => c[2] as string);
  const fragment = sources.find(t => t.includes('Surface hookSurfaceApply(Surface s0)'));
  assert.ok(fragment !== undefined, 'a hooked fragment stage');
  assert.ok(fragment.includes('Surface s = hookSurfaceApply(sampleSurface(gl_FrontFacing));'));
  assert.ok(fragment.includes('flat in vec3 v_hookUser;'));
  // The hook's tableCoord would clash with the engine's (TABLE_GLSL): the translation renames the hook's.
  assert.ok(/float tableCoord_+\(float x_*\)/.test(fragment), 'the hook\'s helper renamed');
  assert.ok(fragment.includes('ivec2 tableCoord(uint i)'), 'the engine\'s kept');
  const vertex = sources.find(t => t.includes('v_hookUser = uintBitsToFloat(uvec3(f.inst.pad0, f.inst.pad1, f.inst.pad2));'));
  assert.ok(vertex !== undefined, 'the vertex stage writes the user values');
  // The plain material keeps the engine's program: two forward programs, one of them hooked.
  assert.equal(sources.filter(t => t.includes('Surface s = sampleSurface(gl_FrontFacing);')).length, 1);
  scene.add(0, { materials: [1] }).user.set(0.5, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.drawCalls, 2, 'a draw a program');
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 hooks: a hook may not declare the engine\'s names, as on WebGPU', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  await assert.rejects(engine.createScene(content('clash'), { hooks: [{ name: 'clash', wgsl: `fn finishVertex() {}\n${halve}` }] }), /finishVertex/);
  engine.destroy();
});

test('webgl2 hook parameters: a surface hook reads its material\'s block of region 8, which Material.params writes', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const tint = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.params.tint * s.params.k; return o; }';
  const c = content('tint');
  const scene = await engine.createScene({ ...c, materials: [c.materials![0], { name: 'hooked', hook: 'tint', hookParams: { tint: [1, 0.5, 0.25], k: 0.5 } }] },
    { hooks: [{ name: 'tint', wgsl: tint, params: { tint: 'vec3f', k: 'f32' } }] });
  const fragment = fake.named('shaderSource').map(x => x[2] as string).find(t => t.includes('Surface hookSurfaceApply(Surface s0)'))!;
  assert.ok(fragment.includes('HookParams hookParamsOf(uint material, uint stride)'));
  assert.ok(fragment.includes('MaterialParams b = readMaterial(8u * stride + material);'));
  assert.ok(fragment.includes('return HookParams(b.baseColor.xyz, b.baseColor.w);'), 'tint in xyz, k in w of the first vec4');
  assert.ok(fragment.includes(', v_hookUser, hookParamsOf(v_ids.x, frame.counts.w)));'));
  engine.frame(scene, camera, 16);
  // A new value is written into the material table's dirty range on the next frame.
  scene.materials[1].params.k = 0.25;
  fake.calls.length = 0;
  engine.frame(scene, camera, 32);
  assert.ok(fake.named('texSubImage2D').length >= 1, 'the material table updated');
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 vertex hook: composed after skinning in the forward stage and, when it casts, in the depth programs, whose views redraw each frame', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 2, 5, 0, 0, 0);
  const lift = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.params.k * v.time, 0.0), v.normal, v.tangent); }';
  const c = content('lift');
  const scene = await engine.createScene({
    ...c, materials: [c.materials![0], { name: 'hooked', hook: 'lift', hookParams: { k: 0.5 } }],
    lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }],
  },
    { hooks: [{ name: 'lift', wgsl: lift, maxDisplacement: 2, castShadows: true, params: { k: 'f32' } }] });
  const sources = fake.named('shaderSource').map(x => x[2] as string);
  const forward = sources.find(t => t.includes('VertexHookOut hooked = vertex(VertexHookIn(local, hn, ht, a_uv.xy * f.inst.uv0.xy + f.inst.uv0.zw, frame.time.x,'));
  assert.ok(forward !== undefined, 'the forward vertex stage calls the hook');
  assert.ok(forward.indexOf('local = hooked.position;') < forward.indexOf('vec3 world = f.ps.xyz + quatRotate(f.q, local * f.ps.w);'));
  assert.ok(forward.includes('hookParamsOf(f.inst.material, frame.counts.w)') && forward.includes('uniform highp sampler2D materials;'));
  const depth = sources.find(t => t.includes('uniform vec4 shadowHook;'));
  assert.ok(depth !== undefined && depth.includes('shadowHook.x') && depth.includes('hookParamsOf(f.inst.material, uint(shadowHook.y))'), 'the depth stage');
  // Only the static with the vertex hook gets its two units of displacement.
  const { dynamic, arena } = scene.internal;
  assert.equal(dynamic.cullRadius[1], Math.fround(arena.cullRadius[0] + 2));
  assert.equal(dynamic.cullRadius[2], arena.cullRadius[0]);
  // Each frame redraws the shadow views (the casters move with time) and sets the time on the hooked depth program.
  for (const time of [16, 32]) {
    fake.calls.length = 0;
    engine.frame(scene, camera, time);
    assert.ok(engine.stats.shadowViewsUpdated > 0, `frame ${time}: views redrawn`);
    assert.ok(fake.named('uniform4f').length > 0, `frame ${time}: the hook's time and stride`);
  }
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 hooked material that casts no shadow links no depth program', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  const lift = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }';
  await engine.createScene(content('still'), { hooks: [{ name: 'still', wgsl: lift, maxDisplacement: 0 }] });
  const sources = fake.named('shaderSource').map(x => x[2] as string);
  assert.ok(sources.some(t => t.includes('VertexHookOut hooked = vertex(')), 'the forward stage runs it');
  assert.ok(!sources.some(t => t.includes('uniform vec4 shadowHook;')), 'no hooked depth program');
  engine.destroy();
});

test('webgl2 casting hook without parameters or textures: its material draws apart from a plain one on the same textures', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 2, 5, 0, 0, 0);
  const still = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }';
  const scene = await engine.createScene({ ...content('still'), lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }] },
    { hooks: [{ name: 'still', wgsl: still, maxDisplacement: 0, castShadows: true }] });
  // The sort key holds no feature index: the material's group (materials.ts materialGroupKeys) keeps the two apart.
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.drawCalls, 2, 'a draw a program');
  const draws = fake.calls.filter(x => x[0] === 'drawElementsInstanced');
  assert.ok(draws.length >= 4 && draws.every(x => x[5] === 1), 'one instance a draw, in the shadow views too');
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 hook attributes: the hook\'s stream at its locations, moved with the base vertex; a surface hook reads them interpolated', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const bent = buildMesh({
    name: 'bent', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3],
    attributes: [{ name: 'bend', size: 1, values: [0, 0, 1, 1] }],
  });
  const wgsl = `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend, 0.0), v.normal, v.tangent); }
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * (1.0 - 0.5 * s.attributes.bend); return o; }`;
  const scene = await engine.createScene({
    meshes: [panel, bent], materials: [{ name: 'plain' }, { name: 'bent', hook: 'bend' }],
    statics: [{ mesh: 0, position: [0, 0, -2], materials: [0] }, { mesh: 1, position: [0, 0, 0], materials: [1] }],
  }, { hooks: [{ name: 'bend', wgsl, maxDisplacement: 1, attributes: { bend: 'f32' } }] });
  const sources = fake.named('shaderSource').map(x => x[2] as string);
  const vertex = sources.find(t => t.includes('layout(location = 6) in float a_hook0;'));
  assert.ok(vertex !== undefined && vertex.includes(', HookAttributes(a_hook0))') && vertex.includes('v_hookAttr0 = a_hook0;'));
  assert.ok(sources.some(t => t.includes('in float v_hookAttr0;') && t.includes('HookAttributes(v_hookAttr0)')), 'the fragment stage');
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  // The hooked draw binds a vertex array of its own, whose location 6 reads the stream (4 bytes a vertex).
  const pointers = fake.named('vertexAttribPointer').filter(c => c[1] === 6);
  assert.ok(pointers.length >= 1 && pointers.every(c => c[5] === 4), 'the stream at location 6, stride 4');
  assert.ok(fake.named('enableVertexAttribArray').some(c => c[1] === 6));
  assert.equal(engine.stats.drawCalls, 2);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 instance fields: read from the blocks behind the transform slots, at the stride the frame and the depth uniform carry', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 2, 5, 0, 0, 0);
  const wgsl = `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.instance.lift, 0.0), v.normal, v.tangent); }
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.instance.wear; return o; }`;
  const c = content('worn');
  // Six floats: two vec4 blocks, wear in the first and lift in the second (each field inside one vec4).
  const instanceFields = { tint: 'vec3f', wear: 'f32', lift: { type: 'f32', default: 0.5 } } as const;
  const scene = await engine.createScene({ ...c, lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }] }, {
    instanceFields, hooks: [{ name: 'worn', wgsl, maxDisplacement: 1, castShadows: true, instance: { tint: 'vec3f', wear: 'f32', lift: 'f32' } }],
  });
  const sources = fake.named('shaderSource').map(x => x[2] as string);
  const forward = sources.find(t => t.includes('VertexHookOut hooked = vertex(') && !t.includes('uniform vec4 shadowHook;'))!;
  assert.ok(forward.includes('return texelFetch(transforms, tableCoord(stretchBase + slot * stride + k), 0);'), 'the block read');
  assert.ok(forward.includes('return HookInstance(b0.xyz, b0.w, b1.x);'), 'tint, wear and lift from their blocks');
  assert.ok(forward.includes(', hookInstanceAt(f.inst.transform, uint(frame.shadowAtlas.z))));'), 'the vertex hook reads them');
  assert.ok(forward.includes('v_hookInst1 = hookInstanceBlock(f.inst.transform, uint(frame.shadowAtlas.z), 1u);'), 'and hands them on');
  assert.ok(sources.some(t => t.includes('flat in vec4 v_hookInst1;') && t.includes(', hookInstanceOf(v_hookInst0, v_hookInst1)));')), 'the fragment stage');
  const depth = sources.find(t => t.includes('uniform vec4 shadowHook;'))!;
  assert.ok(depth.includes(', hookInstanceAt(f.inst.transform, uint(shadowHook.z)))).position;'), 'the depth stage, its stride in the uniform');
  const h = scene.add(0, { materials: [1], params: { wear: 0.25 } });
  h.params.lift = 1;
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  // The stride, two vec4s, in the frame's shadowAtlas.z and the hooked depth program's shadowHook.z.
  const frame = fake.named('bufferSubData').map(x => x[3] as Float32Array).find(d => d instanceof Float32Array && d.length >= F_SHADOW_ATLAS + 4)!;
  assert.equal(frame[F_SHADOW_ATLAS + 2], 2);
  assert.ok(fake.named('uniform4f').some(x => x[4] === 2), 'the depth uniform');
  assert.equal(engine.stats.drawCalls, 2, 'the hooked static with the spawned instance, and the plain static');
  scene.destroy();
  // With per-axis instance scale too, the blocks of two vec4s get a third for the ratios, and the hook reads at that stride.
  const stretched = await engine.createScene({ ...c, lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }], statics: [...c.statics!, { mesh: 0, position: [0, 0, 0], scale: [1, 2, 1], materials: [1] }] }, {
    instanceFields, hooks: [{ name: 'worn', wgsl, maxDisplacement: 1, castShadows: true, instance: { tint: 'vec3f', wear: 'f32', lift: 'f32' } }],
  });
  fake.calls.length = 0;
  stretched.add(0, { materials: [1], scale: 1 });
  engine.frame(stretched, camera, 32);
  assert.ok(fake.named('uniform4f').some(x => x[4] === 3), 'the depth uniform: the stride with the ratios');
  stretched.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 hook textures: the material\'s, at the hook units with its sampler; past the stage\'s samplers the material fails at load', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const pixels = new Uint8Array(4 * 4 * 4).fill(128);
  const grain = { name: 'grain', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * textureSample(grain, hookSampler, s.uv).rgb; return o; }', textures: ['grain'] };
  const c = content('grain');
  const scene = await engine.createScene({
    ...c, textures: [{ name: 'g', usage: 'color', image: { width: 4, height: 4, data: pixels } }],
    materials: [c.materials![0], { name: 'hooked', hook: 'grain', hookTextures: { grain: 0 } }],
  }, { hooks: [grain] });
  const fragment = fake.named('shaderSource').map(x => x[2] as string).find(t => t.includes('Surface hookSurfaceApply(Surface s0)'))!;
  assert.ok(fragment.includes('uniform highp sampler2D grain;') && fragment.includes('texture(grain, '));
  // Its sampler uniform points at the first hook unit, and the material's group binds the texture there.
  assert.ok(fake.named('uniform1i').some(x => x[2] === UNIT_HOOK_TEXTURES));
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  let unit = -1;
  const bound: number[] = [];
  for (const call of fake.calls) {
    if (call[0] === 'activeTexture') unit = (call[1] as number) - fake.gl.TEXTURE0;
    if (call[0] === 'bindTexture' && unit === UNIT_HOOK_TEXTURES) bound.push(unit);
  }
  assert.ok(bound.length >= 1, 'the hook texture bound at its unit');
  scene.destroy();
  // A fully mapped lit material in a custom-environment-free scene declares 12 fragment samplers: 5 more do not fit 16.
  const many = { name: 'many', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }', textures: ['t0', 't1', 't2', 't3', 't4'] };
  const full = { name: 'full', hook: 'many', colorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 0, specular: { strengthTexture: 0, colorTexture: 3 } };
  const tex = (name: string, usage: string) => ({ name, usage, image: { width: 4, height: 4, data: pixels } });
  await assert.rejects(engine.createScene({
    ...c, textures: [tex('b', 'color'), tex('n', 'normal'), tex('o', 'orm'), tex('s', 'specular')] as SceneContent['textures'],
    materials: [c.materials![0], full as never],
  }, { hooks: [many] }), /material 1 \(full\): hook 'many' samples 5 textures where the engine's shaders already sample 12 in the fragment stage, of the 16 this device allows/);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

const LIGHT = 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * (l.color * l.shadow); }';

test('webgl2 light hook: both light loops call it with the engine\'s term and the shadow apart, in every lit text', () => {
  const lit = { id: 1, ...checkHookDesc({ name: 'lit', wgsl: LIGHT }, new Set(HOOK_ENGINE_NAMES)) };
  const both = { id: 2, ...checkHookDesc({ name: 'both', wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }\n${LIGHT}` }, new Set(HOOK_ENGINE_NAMES)) };
  const count = (text: string, part: string): number => text.split(part).length - 1;
  for (const word of [0, TEX_ALL, TEX_ALL | FEATURE_GLASS, TEX_ALL | (SPECULAR_BOTH_MAPS << FEATURE_SPECULAR_SHIFT), FEATURE_FOG]) {
    for (const custom of [false, true]) {
      const o = optionsOf(word, 0, 0, custom);
      const where = `word ${word}, custom ${custom}`;
      const { fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), lit);
      const call = 'direct += hookLightApply(hookSurf, LightHookIn(L, V, N, NoL, NoV, radiance, hookShadow, LIGHT_BRDF(L, NoL), ';
      assert.equal(count(fragment, `${call}li, light.info.x & 255u, d2 * invDist));`), 1, `${where}: which local light`);
      assert.equal(count(fragment, `${call}frame.directional[k + 1u], light.info.x & 255u, 0.0));`), 1, `${where}: which directional light`);
      assert.equal(count(fragment, 'direct += LIGHT_BRDF(L, NoL) * radiance;'), 0, where);
      // The shadow stays apart from the radiance the hook gets, which takes it after the call, for a coat's line.
      assert.equal(count(fragment, 'radiance *='), 2, where);
      assert.equal(count(fragment, '));\n    radiance *= hookShadow;'), 2, where);
      assert.equal(count(fragment, '  SurfaceHookIn hookSurf = hookLightSurface(s);'), 1, where);
      assert.ok(fragment.indexOf('vec3 hookLightApply(SurfaceHookIn s, LightHookIn l)') < fragment.indexOf('vec3 shadeSurface(Surface s)'), where);
      // The engine's text has a local named light: the translation renames the hook's function.
      assert.match(fragment, /return light_+\(s, l\);/, where);
      // A light hook alone keeps the entry as it is; with a surface hook, the surface it sees is the hooked one.
      assert.ok(fragment.includes('void main() {\n  Surface s = sampleSurface(gl_FrontFacing);'), where);
      const withSurface = hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), both).fragment;
      assert.ok(withSurface.includes('Surface s = hookSurfaceApply(sampleSurface(gl_FrontFacing));'), where);
      assert.equal(count(withSurface, '// ---- hook both'), 1, `${where}: the glue once`);
    }
  }
});

test('webgl2 light hook: a scene draws it, and an unlit material naming one draws without it', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content('lit'), { hooks: [{ name: 'lit', wgsl: LIGHT }] });
  assert.ok(fake.named('shaderSource').some(c => (c[2] as string).includes('direct += hookLightApply(hookSurf,')));
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.drawCalls, 2, 'the hooked material apart from the plain one');
  scene.destroy();
  const c = content('lit');
  // An unlit material takes it and leaves the light function out.
  (await engine.createScene({ ...c, materials: [c.materials![0], { name: 'flat', unlit: true, hook: 'lit' }] }, { hooks: [{ name: 'lit', wgsl: LIGHT }] })).destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('the fragment sampler count matches what each program\'s text declares', () => {
  for (const word of [0, TEX_ALL, TEX_ALL | FEATURE_GLASS, UNLIT | TEX_BASE, TEX_ALL | (SPECULAR_BOTH_MAPS << FEATURE_SPECULAR_SHIFT)]) {
    for (const custom of [false, true]) {
      const o = optionsOf(word, 0, 0, custom);
      assert.equal(forwardFragmentSamplers(o), samplersOf(preprocess(forwardFragmentGlsl(o))).length, `word ${word}, custom ${custom}`);
    }
  }
});

test('webgl2 temporal antialiasing: a vertex-hooked static draws the invalid velocity with its hook, linked with the scene; a plain static does not', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  engine.post.taa = true;
  const camera = engine.createCamera();
  lookAt(camera, 0, 2, 5, 0, 0, 0);
  const lift = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.params.k * v.time, 0.0), v.normal, v.tangent); }';
  const c = content('lift');
  const scene = await engine.createScene({ ...c, materials: [c.materials![0], { name: 'hooked', hook: 'lift', hookParams: { k: 0.5 } }] },
    { hooks: [{ name: 'lift', wgsl: lift, maxDisplacement: 2, params: { k: 'f32' } }] });
  const sources = fake.named('shaderSource').map(x => x[2] as string);
  const movers = sources.find(t => t.includes('uniform MoversView') && t.includes('vertex(VertexHookIn(local, hn, ht, a_uv.xy * f.inst.uv0.xy + f.inst.uv0.zw, mv.hook.x,'));
  assert.ok(movers !== undefined, 'the hooked movers program linked as the scene loads');
  assert.ok(movers.includes('hookParamsOf(f.inst.material, uint(mv.hook.y))') && movers.includes('invalid = true;'), 'its parameters, and the invalid velocity');
  assert.ok(movers.indexOf('invalid = true;') < movers.indexOf('vec4 world = vec4(f.ps.xyz + quatRotate(f.q, local * f.ps.w), 1.0);'), 'before the world position');
  const draws = (t: number): number => {
    fake.calls.length = 0;
    engine.frame(scene, camera, t);
    return fake.calls.filter(x => x[0] === 'drawElementsInstanced').length;
  };
  draws(16);
  const pipelines = engine.stats.pipelines;
  draws(32);
  const on = draws(48);
  assert.equal(engine.stats.pipelines, pipelines, 'no program linked as the frames draw');
  // The movers' block carries the hook's time and material stride, the stride as the float of the scene's material
  // count (the shader takes uint(mv.hook.y)), not the bits of the frame uniform's u32 word read as a float.
  const block = fake.named('bufferSubData').map(x => x[3]).filter((x): x is Float32Array => x instanceof Float32Array && x.length === 64).at(-1)!;
  const materials = (scene.internal as unknown as GlRenderScene).materials.count;
  assert.ok(block[60] > 0, `time ${block[60]}`);
  assert.ok(materials >= 2 && Number.isInteger(materials));
  assert.equal(block[61], materials, `stride ${block[61]}`);
  engine.post.taa = false;
  const off = draws(64);
  assert.equal(on, off + 1, `the hooked static drawn again, the plain one not: ${on} against ${off}`);
  assert.equal(engine.stats.gpuErrors, 0);
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
