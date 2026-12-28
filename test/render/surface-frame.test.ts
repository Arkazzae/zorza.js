import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parallax } from '../../examples/parallax-check/parallax.ts';
import { checkHookDesc, createHookRegistry, hookForwardWgsl, registerHooks } from '../../src/render/hooks.ts';
import { hookForwardGlsl } from '../../src/render/gl/hooks.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { materialHookIds } from '../../src/render/materials.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { forwardVertexGlsl, forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import '../support/material-options.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const names = new Set(HOOK_ENGINE_NAMES);
const desc = {
  name: 'rock', surfaceFrame: true, wgsl: parallax, textures: ['reliefHeight'],
  params: { relief: 'vec4f', tile: 'vec4f' } as const,
};

test('one UV adjustment before all four primary samples, original gradients, no vertex derivatives', () => {
  for (const extra of ['', 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base *= s.view; return o; }']) {
    const def = { id: 1, ...checkHookDesc({ ...desc, wgsl: parallax + extra }, names) };
    const text = hookForwardWgsl(forwardModuleWgsl(0), def);
    assert.equal(text.match(/let uv = hookUv\(in, front\)/g)?.length, 1);
    assert.equal(text.match(/, materialSampler, uv, dpdx\(in.uv.xy\), dpdy\(in.uv.xy\)/g)?.length, 4);
    const o = optionsOf(0, 0, 0, false);
    const { vertex, fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), def);
    assert.doesNotMatch(vertex, /adjustUv|dFdx|textureGrad/);
    assert.equal(fragment.match(/vec2 uv = hookUv\(\)/g)?.length, 1);
    assert.equal(fragment.match(/, dFdx\(v_uv.xy\), dFdy\(v_uv.xy\)/g)?.length, 4);
    assert.match(fragment, /viewDirection\(v_world\)/);
  }
});

test('legacy positional surface constructors and helpers named adjustUv retain their meaning', () => {
  const wgsl = `fn adjustUv(k: f32) -> f32 { return k; }
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  return SurfaceHookIn(s.base, adjustUv(s.alpha), s.normal, s.roughness, s.metallic, s.occlusion, s.emissive, s.world, s.uv, s.time, s.user);
}`;
  const def = { id: 1, ...checkHookDesc(desc, names) };
  assert.throws(() => materialHookIds([resolveMaterial({ name: 'cutout', hook: 'rock', alphaMode: 'mask' }, 0)], new Map([['rock', def]]), null, false),
    /cutout.*rock.*alpha mask/);
  const legacy = checkHookDesc({ name: 'legacy', wgsl }, names);
  assert.equal(legacy.adjustUv, false);
  assert.doesNotMatch(hookForwardWgsl(forwardModuleWgsl(0), { id: 1, ...legacy }), /hookTangent|UvHookIn/);
  const old = { name: 'identity', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' };
  const registry = createHookRegistry();
  registerHooks(registry, [old], names);
  assert.throws(() => registerHooks(registry, [{ ...old, surfaceFrame: true }], names), /other source or options/);
  assert.throws(() => checkHookDesc({ ...desc, wgsl: 'fn adjustUv(u: UvHookIn) -> vec3f { return u.view; }' }, names), /rock: 1:.*adjustUv must/);
});

test('the surface frame carries the camera\'s right and up axes, the view matrix\'s first two rows, on both backends', () => {
  const wgsl = `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.cameraRight * 0.5 + s.cameraUp * 0.25; return o; }
fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * dot(s.cameraUp, l.direction); }`;
  const def = { id: 1, ...checkHookDesc({ name: 'axes', surfaceFrame: true, wgsl }, names) };
  const text = hookForwardWgsl(forwardModuleWgsl(0), def);
  const axes = 'vec3f(frame.view[0][0], frame.view[1][0], frame.view[2][0]), vec3f(frame.view[0][1], frame.view[1][1], frame.view[2][1])';
  assert.match(text, /struct SurfaceHookIn \{[^}]*tangent: vec4f, cameraRight: vec3f, cameraUp: vec3f \}/);
  // The surface function's input and the light function's surface, each built once.
  assert.equal(text.split(`hookTangent(in, s0.ng), ${axes})`).length - 1, 2);
  const o = optionsOf(0, 0, 0, false);
  const { fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), def);
  assert.equal(fragment.split('hookTangent(s0.ng), vec3(frame.view[0][0], frame.view[1][0], frame.view[2][0]), vec3(frame.view[0][1], frame.view[1][1], frame.view[2][1]))').length - 1, 2);
  // The UV stage sees them too; without surfaceFrame the fields do not exist.
  const uv = { id: 2, ...checkHookDesc({ ...desc, wgsl: `${parallax}\nfn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base *= s.cameraUp; return o; }` }, names) };
  assert.ok(hookForwardWgsl(forwardModuleWgsl(0), uv).includes(`hookTangent(in, ng), ${axes}));`));
  assert.throws(() => checkHookDesc({ name: 'plain', wgsl }, names), /cameraRight/);
});
