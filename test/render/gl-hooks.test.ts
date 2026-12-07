// Portable hooks on WebGL 2 (src/render/gl/hooks.ts): the same names refused as on WebGPU, a surface hook composed into
// the forward programs with its user values and time, a hook name the engine's GLSL also declares renamed in the
// translation, and what WebGL 2 does not draw of a hook yet refused at load, naming the hook. On a GPU (Apple M5,
// Chrome) examples/hook-render-check?backend=webgl2 holds each hooked frame to its hook-free twin.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene/camera.ts';
import { engineModuleNames } from '../../src/render/hooks.ts';
import { HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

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
  scene.setUser(scene.spawn(0, { materials: [1] }), 0.5, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.drawCalls, 2, 'a draw a program');
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 hooks: what WebGL 2 does not draw of a hook yet fails at load, naming the hook', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  const vertex = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }';
  await assert.rejects(engine.createScene(content('lift'), { hooks: [{ name: 'lift', wgsl: vertex, maxDisplacement: 0 }] }),
    /createScene: hook 'lift' has a vertex function, which the WebGL 2 renderer does not draw yet/);
  const attributes = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.attributes.w; return o; }';
  await assert.rejects(engine.createScene(content('wear'), { hooks: [{ name: 'wear', wgsl: attributes, attributes: { w: 'f32' } }] }),
    /createScene: hook 'wear' has vertex attributes, which the WebGL 2 renderer does not draw yet/);
  // The same names as on WebGPU: a hook may not declare the engine's.
  await assert.rejects(engine.createScene(content('clash'), { hooks: [{ name: 'clash', wgsl: `fn finishVertex() {}\n${halve}` }] }), /finishVertex/);
  engine.destroy();
});

test('webgl2 hook parameters: a surface hook reads its material\'s block of region 8, which Scene.setHookParam writes', async () => {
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
  scene.setHookParam(1, 'k', 0.25);
  fake.calls.length = 0;
  engine.frame(scene, camera, 32);
  assert.ok(fake.named('texSubImage2D').length >= 1, 'the material table updated');
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
