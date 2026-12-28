// Light hooks (src/render/hooks.ts, RFC 20 rung 1 `light`): a hook's `fn light(s: SurfaceHookIn, l: LightHookIn) ->
// vec3f` takes the place of the BRDF term at the end of both light loops of shadeSurface, in every module text a
// hooked material can use (the specular text's brdfSpecular included); a hook without one composes as it did, and an
// unlit material, which has no light loops, cannot name one.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  loadCoatText,
  forwardModuleWgsl, MODULE_BASE_UV, MODULE_CLEARCOAT, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_PLACED, MODULE_SPECULAR,
} from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { hookGlsl } from '../../src/gpu/hooks/wgsl-glsl.ts';
import { glslReserves } from '../../src/gpu/hooks/glsl-reserved.ts';
import {
  checkHookDesc, engineModuleNames, FORWARD_LIGHT_TERM, FORWARD_LIGHTS_ANCHOR, HOOK_ENVIRONMENT, hookDepthWgsl, hookEnvironment, hookForwardWgsl,
  LIGHT_HOOK_IN, type HookDef,
} from '../../src/render/hooks.ts';
import { materialHookIds } from '../../src/render/materials.ts';
import '../support/material-options.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();
// The coat text loads as a scene with a coated material loads it (renderer.ts).
await loadCoatText();

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const ENGINE = 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * (l.color * l.shadow); }';
const TOON = `fn ramp(x: f32) -> f32 { return select(0.25, 1.0, x > 0.5); }
fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return s.base * l.color * ramp(l.NoL * l.shadow); }`;
const TINT = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }';
const def = (wgsl: string, extra: Partial<Parameters<typeof checkHookDesc>[0]> = {}): HookDef => ({ id: 1, ...checkHookDesc({ name: 'h', wgsl, ...extra }, NAMES) });
const count = (text: string, s: string): number => text.split(s).length - 1;

test('a light hook has the fixed signature; LightHookIn exists only for a hook that declares light', () => {
  const d = def(TOON);
  assert.deepEqual([d.vertex, d.surface, d.light], [false, false, true]);
  assert.deepEqual([def(TINT).light, def(`${TINT}\n${ENGINE}`).light], [false, true]);
  assert.throws(() => def('fn light(l: LightHookIn) -> vec3f { return l.color; }'), /light must be fn light\(s: SurfaceHookIn, l: LightHookIn\) -> vec3f, not \(LightHookIn\) -> vec3<f32>/);
  assert.throws(() => def('fn light(s: SurfaceHookIn, l: LightHookIn) -> vec4f { return vec4f(l.color, 1.0); }'), /light must be fn light/);
  // A hook that names LightHookIn without declaring light does not get it.
  assert.throws(() => def(`${TINT}\nfn helper(l: LightHookIn) -> f32 { return l.NoL; }`), /LightHookIn/);
  assert.throws(() => def(`${ENGINE}\nfn hookLightApply() -> f32 { return 1.0; }`), /'hookLightApply' is a name of the engine's shaders/);
  // The environment of a hook without light is the text it always was.
  assert.equal(hookEnvironment([]), HOOK_ENVIRONMENT);
  assert.ok(!HOOK_ENVIRONMENT.includes('LightHookIn'));
  assert.equal(hookEnvironment([], [], [], [], true), HOOK_ENVIRONMENT + LIGHT_HOOK_IN);
  // Its field names are kept as spelled in GLSL.
  for (const field of ['direction', 'view', 'normal', 'NoL', 'NoV', 'color', 'shadow', 'brdf', 'index', 'kind', 'dist', 'LightHookIn']) assert.ok(!glslReserves(field), field);
});

test('the light hook takes the BRDF term of both loops in every module a hooked material uses; the shadow comes apart', () => {
  const light = def(TOON);
  for (const f of [0, MODULE_PLACED, MODULE_EXTENDED, MODULE_SPECULAR, MODULE_FOG, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_PLACED | MODULE_EXTENDED | MODULE_SPECULAR | MODULE_FOG]) {
    const base = forwardModuleWgsl(f);
    assert.equal(base.match(FORWARD_LIGHT_TERM)?.length, 3, `module ${f}: the flat and clustered walks of local lights, and the directional loop`);
    const text = hookForwardWgsl(base, light);
    const term = (f & MODULE_SPECULAR) !== 0 ? 'brdfSpecular(N, V, L, NoV, NoL, a, s.footprint, f0, f90, d0Max, s.specular.a, diffuseColor, ms)' : 'brdf(N, V, L, NoV, NoL, a, s.footprint, f0, diffuseColor, ms)';
    const call = `direct += hookLightApply(hookSurf, LightHookIn(L, V, N, NoL, NoV, radiance, hookShadow, ${term}, `;
    assert.equal(count(text, `${call}li, light.info.x & 255u, d2 * invDist));`), 2, `module ${f}: which local light`);
    assert.equal(count(text, `${call}frame.directional[k + 1u], light.info.x & 255u, 0.0));`), 1, `module ${f}: which directional light`);
    assert.equal(count(text, '{ hookShadow = localShadow(light.info, P, s.ng, L, toLight, d2 * invDist); }'), 2, 'flat and clustered walks');
    assert.equal(count(text, '{ hookShadow = cascadeShadow(light.info.z - 1u, P, s.ng, L, eyeDepth(in.clip.z)); }'), 1);
    assert.equal(count(text, `  let hookSurf = hookLightSurface(in, s);\n${FORWARD_LIGHTS_ANCHOR}`), 1);
    // After the call radiance carries its shadow again, as in the engine's text, for what reads it next.
    assert.equal(count(text, '));\n    radiance *= hookShadow;'), 3, `module ${f}`);
    assert.equal(text.match(FORWARD_LIGHT_TERM), null, 'no loop keeps the engine term');
    // The hook's inputs reach the fragment stage; the surface stays the engine's.
    assert.equal(count(text, '@location(8) @interpolate(flat) hookUser: vec3f,'), 1);
    assert.ok(!text.includes('hookSurfaceApply') && text.includes(LIGHT_HOOK_IN));
  }
  // On a coated material the coat's lobe follows the light term and reads the shadowed radiance.
  const coated = hookForwardWgsl(forwardModuleWgsl(MODULE_CLEARCOAT), def(ENGINE));
  const lobes = coated.split('radiance *= hookShadow;').slice(1);
  assert.equal(lobes.length, 3);
  for (const after of lobes) assert.match(after.slice(0, 200), /coatDirect \+= coatSpecular\(/);
  // With a surface hook too, the light hook sees the surface the surface hook made (shadeSurface's s).
  const both = hookForwardWgsl(forwardModuleWgsl(0), def(`${TINT}\n${TOON}`));
  assert.equal(count(both, 'let s = hookSurfaceApply(in, sampleSurface(in, front));'), 3);
  assert.equal(count(both, 'direct += hookLightApply('), 3, 'the flat and clustered walks of local lights, and the directional loop');
  // A hook without light leaves the loops and declares nothing of it.
  for (const other of [def(TINT), def('fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }', { maxDisplacement: 0 })]) {
    const text = hookForwardWgsl(forwardModuleWgsl(MODULE_SPECULAR), other);
    assert.equal(text.match(FORWARD_LIGHT_TERM)?.length, 3);
    assert.ok(!text.includes('LightHookIn') && !text.includes('hookLight'));
  }
  // The depth module of a light hook that also moves vertices declares LightHookIn, as its source names it.
  const moved = def(`fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }\n${ENGINE}`, { maxDisplacement: 0, castShadows: true });
  assert.ok(hookDepthWgsl(shadowDepthWgsl, moved).includes(LIGHT_HOOK_IN));
});

test('a light hook\'s attributes and instance fields reach the fragment stage as a surface hook\'s do', () => {
  const d = def('fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * l.color * s.attributes.bend; }', { attributes: { bend: 'f32' } });
  const text = hookForwardWgsl(forwardModuleWgsl(0), d);
  assert.equal(count(text, '@location(9) hookAttr0: f32,'), 1);
  assert.equal(count(text, '  o.hookAttr0 = ha.a0;'), 2, 'vs_static and vs_skinned write it');
  assert.match(text, /fn hookLightSurface[\s\S]*HookAttributes\(in\.hookAttr0\)/);
  assert.throws(() => def(TOON, { attributes: { a: 'f32', b: 'f32', c: 'f32', d: 'f32' }, instance: { e: 'vec4f', f: 'vec4f', g: 'vec4f' } }), /a light hook gets its attributes and instance fields through at most 6 varyings/);
});

test('the light function translates to GLSL ES 3.00', () => {
  const glsl = hookGlsl(def(TOON).module);
  assert.match(glsl, /vec3 light\(SurfaceHookIn s, LightHookIn l\)/);
  assert.match(glsl, /l\.NoL \* l\.shadow/);
  assert.ok(!glsl.includes('struct LightHookIn'), 'the environment is the engine\'s to declare');
});

test('an unlit material cannot name a light hook; a surface hook it can', () => {
  const hooks = new Map([['toon', { ...def(TOON), id: 1 }], ['tint', { ...def(TINT), id: 2 }]]);
  const unlit = (hook: string) => resolveMaterial({ name: 'u', unlit: true, hook }, 0);
  assert.throws(() => materialHookIds([unlit('toon')], hooks, null, false), /material 0 \(u\): hook 'toon' has a light function, and an unlit material draws its base colour without lights/);
  assert.deepEqual([...materialHookIds([unlit('tint'), resolveMaterial({ name: 'lit', hook: 'toon' }, 1)], hooks, null, false)], [2, 1]);
});
