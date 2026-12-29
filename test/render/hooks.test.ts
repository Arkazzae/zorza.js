// Portable hooks' registration and composition (src/render/hooks.ts): what a hook description must hold, how names
// live for the engine's life, and that the hook lands at the anchors of the engine's forward and depth shaders (the
// shaders' own text, so a change to them that moves an anchor fails here first).

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  forwardModuleWgsl, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_PLACED, MODULE_SPECULAR,
} from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import {
  checkHookDesc, createHookRegistry, engineModuleNames, FORWARD_SURFACE_ANCHOR, FORWARD_VERTEX_ANCHOR, hookDepthWgsl, hookForwardWgsl, registerCheckedHooks, registerHooks,
  type HookDef,
} from '../../src/render/hooks.ts';
import { registerGlHooks } from '../../src/render/gl/hooks.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const SWAY = `
fn sway(p: vec3f, t: f32) -> vec3f { return vec3f(sin(t + p.y) * 0.1, 0.0, 0.0); }
fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + sway(v.position, v.time) * v.uv.y, v.normal, v.tangent); }
`;
const TINT = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * vec3f(1.0, 0.5, 0.5); return o; }';
const def = (wgsl: string, extra: Partial<HookDef> = {}): HookDef => ({ id: 1, ...checkHookDesc({ name: 'h', wgsl, maxDisplacement: wgsl.includes('fn vertex') ? 0.1 : undefined }, NAMES), ...extra });

test('a hook declares vertex or surface with the fixed signatures; a vertex hook says how far it moves a vertex', () => {
  assert.throws(() => checkHookDesc({ name: 'h', wgsl: 'fn helper() -> f32 { return 1.0; }' }, NAMES), /hook h: declares none of fn vertex, fn surface and fn light/);
  assert.throws(() => checkHookDesc({ name: 'h', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookIn { return v; }', maxDisplacement: 0 }, NAMES),
    /hook h: 1:1: vertex must be fn vertex\(v: VertexHookIn\) -> VertexHookOut, not \(VertexHookIn\) -> VertexHookIn/);
  assert.throws(() => checkHookDesc({ name: 'h', wgsl: SWAY }, NAMES), /a vertex hook needs maxDisplacement/);
  assert.throws(() => checkHookDesc({ name: 'h', wgsl: TINT, maxDisplacement: 1 }, NAMES), /maxDisplacement belongs to a vertex hook/);
  assert.throws(() => checkHookDesc({ name: '1x', wgsl: TINT }, NAMES), /name 1x is not a letter/);
  assert.throws(() => checkHookDesc({ name: 'h', wgsl: `${TINT}\nfn finishVertex() {}` }, NAMES), /hook h: 2:1: 'finishVertex' is a name of the engine's shaders; rename it/);
  assert.throws(() => checkHookDesc({ name: 'h', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { discard; }' }, NAMES), /discard is not portable/);
  const d = checkHookDesc({ name: 'cloth', wgsl: `${SWAY}\n${TINT}`, maxDisplacement: 0.1, castShadows: true }, NAMES);
  assert.deepEqual([d.vertex, d.surface, d.maxDisplacement, d.castShadows], [true, true, 0.1, true]);
});

test('surface frame helper names are reserved for bindings and declarations only on opt-in', () => {
  for (const name of ['hookTangent', 'hookUv']) {
    const desc = { name: 'bark', textures: [name], wgsl: TINT };
    const framed = { ...desc, surfaceFrame: true, wgsl: TINT + '\nfn adjustUv(u: UvHookIn) -> vec2f { return u.uv; }' };
    const collision = new RegExp(`texture name ${name} is a name of the engine`);
    assert.throws(() => checkHookDesc(framed, NAMES), collision);
    assert.throws(() => registerGlHooks(createHookRegistry(), [framed]), collision);
    assert.throws(() => checkHookDesc({ name: 'bark', surfaceFrame: true, wgsl: `${TINT}\nfn ${name}() {}` }, NAMES),
      new RegExp(`'${name}' is a name of the engine`));
    assert.deepEqual(checkHookDesc(desc, NAMES).textures, [name]);
  }
});

test('sparse hook lists fail before claiming any names on either backend', () => {
  const reg = createHookRegistry();
  const descs = [{ name: 'tint', wgsl: TINT }];
  descs.length = 2;
  const error = { name: 'EngineError', message: /hooks: expected/ };
  assert.throws(() => registerHooks(reg, descs, NAMES), error);
  assert.throws(() => registerGlHooks(reg, descs), error);
  assert.throws(() => registerCheckedHooks(reg, descs.map(d => checkHookDesc(d, NAMES))), error);
  assert.equal(reg.byName.size, 0);
});

test('a fragment-only operation reachable from vertex reports the original hook location', () => {
  for (const op of ['dpdx', 'dpdyFine', 'fwidthCoarse', 'textureSample', 'textureSampleBias']) {
    const value = op === 'textureSample' ? 'textureSample(barkMap, hookSampler, p).x'
      : op === 'textureSampleBias' ? 'textureSampleBias(barkMap, hookSampler, p, 0.0).x' : `${op}(p.x)`;
    const wgsl = `fn tap(p: vec2f) -> f32 {
  return ${value};
}
fn through(p: vec2f) -> f32 { return tap(p); }
fn vertex(v: VertexHookIn) -> VertexHookOut {
  return VertexHookOut(v.position * through(v.uv), v.normal, v.tangent);
}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.alpha = through(s.uv); return o; }`;
    assert.throws(() => checkHookDesc({ name: 'bark', wgsl, maxDisplacement: 1, textures: ['barkMap'] }, NAMES),
      new RegExp(`hook bark: 2:10: ${op}.*fragment.*vertex`));
  }
});

test('a name keeps its hook for the engine\'s life: the same description again is the same hook, another is refused', () => {
  const reg = createHookRegistry();
  const [a] = registerHooks(reg, [{ name: 'sway', wgsl: SWAY, maxDisplacement: 0.1 }], NAMES);
  const [b, c] = registerHooks(reg, [{ name: 'sway', wgsl: SWAY, maxDisplacement: 0.1 }, { name: 'tint', wgsl: TINT }], NAMES);
  assert.equal(a, b);
  assert.deepEqual([a.id, c.id], [1, 2]);
  assert.throws(() => registerHooks(reg, [{ name: 'sway', wgsl: SWAY, maxDisplacement: 0.2 }], NAMES), /hook sway: another scene registered this name with other source or options/);
  assert.throws(() => registerHooks(reg, [{ name: 'x', wgsl: TINT }, { name: 'x', wgsl: TINT }], NAMES), /'x' is given twice/);
});

test('the vertex hook goes between skinning and finishVertex, the surface hook after sampleSurface, in every module a hooked material uses', () => {
  const both = def(`${SWAY}\n${TINT}`);
  for (const f of [0, MODULE_PLACED, MODULE_EXTENDED, MODULE_SPECULAR, MODULE_FOG, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_PLACED | MODULE_EXTENDED | MODULE_SPECULAR | MODULE_FOG]) {
    const text = hookForwardWgsl(forwardModuleWgsl(f), both);
    assert.equal(text.split('let hooked = hookVertexApply(local, n, t, v.uv, f.inst.uv0, hookUserOf(f.inst));').length - 1, 2, `module ${f}: vs_static and vs_skinned`);
    assert.equal(text.split('@location(8) @interpolate(flat) hookUser: vec3f,').length - 1, 1, `module ${f}: the user values reach the fragment stage`);
    assert.equal(text.split('let s = hookSurfaceApply(in, sampleSurface(in, front));').length - 1, 3, `module ${f}: fs_opaque, fs_mask, fs_blend`);
    assert.ok(!text.includes(FORWARD_VERTEX_ANCHOR) && !text.includes(FORWARD_SURFACE_ANCHOR));
    assert.match(text, /fn hookVertexApply[\s\S]*frame\.time\.x/);
  }
  // A surface hook alone leaves the vertex stage as it was, and the reverse.
  assert.ok(hookForwardWgsl(forwardModuleWgsl(0), def(TINT)).includes(FORWARD_VERTEX_ANCHOR));
  assert.ok(hookForwardWgsl(forwardModuleWgsl(0), def(SWAY)).includes(FORWARD_SURFACE_ANCHOR));
});

test('the depth module gets the vertex hook, the normal frame it needs and the frame\'s time in the view uniform', () => {
  const text = hookDepthWgsl(shadowDepthWgsl, def(SWAY));
  assert.match(text, /struct ShadowView \{\n {2}viewProj: mat4x4f,\n {2}hook: vec4f,\n\}/);
  assert.equal(text.split('hookVertexApply(').length - 1, 3, 'two entry points and the definition');
  assert.match(text, /fn hookOctDecode/);
  assert.match(text, /shadowView\.hook\.x/);
  assert.equal(hookDepthWgsl(shadowDepthWgsl, def(TINT)), shadowDepthWgsl, 'a surface hook alone does not change the depth module');
});
