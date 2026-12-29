// A surface hook's optional outputs (src/render/hooks.ts surfaceOutputs, withSurfaceOutputs; gl/hooks.ts): detected as
// named fields, composed into every forward text a hooked material can use on both backends, absent from a hook that
// names neither, refused on an unlit material. examples/surface-output-check holds the pictures on a GPU.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  loadCoatText, forwardModuleWgsl, MODULE_ADDITIVE, MODULE_CLEARCOAT, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_PLACED,
  MODULE_SPECULAR,
} from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { irradianceGridWgsl } from '../../shaders/irradiance-grid.wgsl.ts';
import { irradianceGridGlsl } from '../../shaders/gl/irradiance-grid.glsl.ts';
import { INPUT_AMBIENT, INPUT_SPECULAR, screenInputsWgsl } from '../../shaders/screen-inputs.wgsl.ts';
import { forwardFragmentGlsl, forwardVertexGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { hookForwardGlsl } from '../../src/render/gl/hooks.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { checkHookDesc, engineModuleNames, HOOK_ENVIRONMENT, hookEnvironment, hookForwardWgsl, surfaceOutputs, type HookDef } from '../../src/render/hooks.ts';
import { materialHookIds, FEATURE_GLASS, FEATURE_SPECULAR_SHIFT, SPECULAR_BOTH_MAPS, TEX_ALL, UNLIT, TEX_BASE } from '../../src/render/materials.ts';
import '../support/material-options.ts';
await loadCoatText();
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const surface = (body: string): string => `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; ${body} return o; }`;
const BOTH = surface('o.ambient = vec3f(0.2); o.reflection = vec3f(0.4);');
const LIGHT = 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * (l.color * l.shadow); }';
const def = (wgsl: string, extra: Partial<Parameters<typeof checkHookDesc>[0]> = {}): HookDef => ({ id: 1, ...checkHookDesc({ name: 'h', wgsl, ...extra }, NAMES) });
const count = (text: string, s: string): number => text.split(s).length - 1;

test('an output is named as a field; a parameter, an attribute and a comment of the name are not it', () => {
  assert.deepEqual(surfaceOutputs(BOTH), ['ambient', 'reflection']);
  assert.deepEqual(surfaceOutputs(surface('// o.ambient\n o.base = s.params.ambient + s.attributes . reflection; /* o.reflection */')), []);
  assert.deepEqual(surfaceOutputs(surface('let ambient = vec3f(1.0); o.base = ambient;')), []);
  const d = def(surface('o.ambient = vec3f(0.2);'));
  assert.deepEqual([d.ambient, d.reflection], [true, undefined]);
  // A light function alone reads them, and nothing writes them.
  const lit = def('fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return s.ambient; }');
  assert.deepEqual([lit.ambient, lit.reflection], [undefined, undefined]);
  assert.equal(hookEnvironment([]), HOOK_ENVIRONMENT);
});

test('a hook that names neither composes the text it did', () => {
  const plain = def(surface('o.base = s.base * 0.5;'));
  for (const f of [0, MODULE_CLEARCOAT | MODULE_SPECULAR]) {
    const text = hookForwardWgsl(forwardModuleWgsl(f), plain);
    assert.ok(!/hookAmbient|hookReflection|ambient: vec3f|reflection: vec3f/.test(text));
    assert.equal(count(text, '!lightmapped && frame.time.w == 0.0)'), 1);
  }
});

test('custom is two values of the hook\'s own: written by surface, read by light, zero when nothing writes it', () => {
  const both = def(`${surface('o.custom = vec2f(s.uv.x, 1.0);')}\nfn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.color * s.custom.x; }`);
  assert.deepEqual([both.custom, both.ambient, both.reflection], [true, undefined, undefined]);
  const lit = def('fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.color * s.custom.y; }');
  assert.equal(lit.custom, undefined);
  const wgsl = hookForwardWgsl(forwardModuleWgsl(0), both);
  assert.equal(count(wgsl, 'var<private> hookCustom: vec2f;'), 1);
  assert.match(wgsl, /fn hookLightSurface[\s\S]*?s0\.emissive, hookCustom, /);
  assert.match(wgsl, /fn hookSurfaceApply[\s\S]*?s0\.emissive, vec2f\(0\.0\), /);
  // It is no light of the engine's: the indirect terms are the stock ones.
  assert.equal(count(wgsl, '!lightmapped && frame.time.w == 0.0)'), 1);
  assert.match(hookForwardWgsl(forwardModuleWgsl(0), lit), /fn hookLightSurface[\s\S]*?s0\.emissive, vec2f\(0\.0\), /);
  for (const word of [0, TEX_ALL, UNLIT | TEX_BASE]) {
    const o = optionsOf(word, 0, 0, false);
    const { fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), both);
    assert.equal(count(fragment, 'vec2 hookCustom;'), 1, `word ${word}`);
    assert.ok(fragment.indexOf('vec2 hookCustom;') < fragment.indexOf('hookCustom = h.custom;'), `word ${word}`);
    assert.ok(!fragment.includes('vec3 hookCustom'), `word ${word}`);
  }
  // Unused: the text to the byte.
  const plain = def(surface('o.base = s.base * 0.5;'));
  assert.ok(!/custom: vec2f|hookCustom/.test(hookForwardWgsl(forwardModuleWgsl(0), plain)));
});

test('WebGPU: both outputs compose into every forward text, the lightmaps, the grid and the coat included', () => {
  const d = def(`${BOTH}\n${LIGHT}`);
  for (const f of [0, MODULE_PLACED, MODULE_EXTENDED, MODULE_SPECULAR, MODULE_FOG, MODULE_DISPLAY_COLOR, MODULE_ADDITIVE, MODULE_CLEARCOAT, MODULE_CLEARCOAT | MODULE_SPECULAR | MODULE_FOG]) {
    for (const grid of [false, true]) {
      const stock = forwardModuleWgsl(f);
      const text = hookForwardWgsl(grid ? irradianceGridWgsl(stock) : stock, d);
      const where = `module ${f}, grid ${grid}`;
      assert.equal(count(text, 'var<private> hookAmbient: vec3f;'), 1, where);
      assert.equal(count(text, 'if (hookAmbient.x >= 0.0) { indirectDiffuse = hookAmbient; }'), 1, where);
      assert.equal(count(text, 'if (hookReflection.x >= 0.0) { prefiltered = hookReflection; }'), 1, where);
      assert.equal(count(text, 'textureSampleLevel(envCube, envSampler, direction, lod).rgb * frame.exposure.y, hookReflection'), (f & MODULE_CLEARCOAT) !== 0 ? 2 : 1, where);
      // The light function reads what the surface function wrote.
      assert.match(text, /fn hookLightSurface[\s\S]*?s0\.emissive, hookAmbient, hookReflection, /, where);
      assert.match(text, /fn hookSurfaceApply[\s\S]*?s0\.emissive, vec3f\(-1\.0\), vec3f\(-1\.0\), /, where);
    }
  }
});

test('WebGL 2: both outputs compose into the same programs', () => {
  const d = def(`${BOTH}\n${LIGHT}`);
  for (const word of [0, TEX_ALL, TEX_ALL | FEATURE_GLASS, TEX_ALL | (SPECULAR_BOTH_MAPS << FEATURE_SPECULAR_SHIFT)]) {
    for (const custom of [false, true]) {
      for (const grid of [false, true]) {
        const o = optionsOf(word, 0, 0, custom);
        const stock = forwardFragmentGlsl(o);
        const { fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), grid ? irradianceGridGlsl(stock) : stock, d);
        const where = `word ${word}, custom ${custom}, grid ${grid}`;
        assert.equal(count(fragment, 'if (hookAmbient.x >= 0.0) { indirectDiffuse = hookAmbient; }'), 1, where);
        assert.equal(count(fragment, 'if (hookReflection.x >= 0.0) { prefiltered = hookReflection; }'), 1, where);
      }
    }
  }
});

test('an unlit material refuses the outputs and takes a light function, which its program leaves out', () => {
  const hooks = new Map([['out', { ...def(BOTH), id: 1 }], ['toon', { ...def(`${surface('o.base = s.base;')}\n${LIGHT}`), id: 2 }]]);
  const unlit = (hook: string) => resolveMaterial({ name: 'u', unlit: true, hook }, 0);
  assert.throws(() => materialHookIds([unlit('out')], hooks, null, false), /material 0 \(u\): hook 'out' writes ambient or reflection light, and an unlit material draws its base colour without any/);
  assert.deepEqual([...materialHookIds([unlit('toon'), resolveMaterial({ name: 'add', alphaMode: 'additive', hook: 'toon' }, 1)], hooks, null, false)], [2, 2]);
  const o = optionsOf(UNLIT | TEX_BASE, 0, 0, false);
  const { fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), hooks.get('toon')!);
  assert.ok(!fragment.includes('direct += hookLightApply(') && fragment.includes('hookSurfaceApply(sampleSurface('));
});

test('a field of a struct of the hook\'s own is no output, and an output beside it still is', () => {
  const look = (n: string): string => `struct Look { ${n}: vec3f, key: vec3f }\nfn look() -> Look { return Look(vec3f(0.1), vec3f(0.2)); }\n`;
  for (const n of ['ambient', 'reflection', 'custom'] as const) {
    assert.deepEqual(surfaceOutputs(`${look(n)}${surface(`let l = look(); o.emissive = l.${n} + l.key;`)}`), [], n);
  }
  assert.deepEqual(surfaceOutputs(`${look('ambient')}${surface('let l = look(); o.ambient = l.ambient;')}`), ['ambient']);
  assert.deepEqual(surfaceOutputs(`${look('ambient')}fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var a = s; let b = a; var c = b; c.ambient = look().key; return c; }`), ['ambient']);
  assert.deepEqual(surfaceOutputs(`${look('reflection')}fn tint(v: SurfaceHookIn) -> SurfaceHookIn { return v; }\n${surface('var t = tint(s); t.reflection = vec3f(1.0); o = t;')}`), ['reflection']);
  assert.deepEqual(surfaceOutputs(`${look('ambient')}fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return s.ambient; }`), ['ambient']);
  // A struct named only in a comment changes nothing.
  assert.deepEqual(surfaceOutputs(`// struct Look { ambient: vec3f }\n${surface('o.ambient = vec3f(1.0);')}`), ['ambient']);
  const own = `${look('ambient')}${surface('o.emissive = look().ambient;')}`;
  assert.equal(def(own).ambient, undefined);
});

const SHARE = surface('o.screenReflection = s.uv.x;');

test('screenReflection is a share: one until written, clamped, and no light of the engine\'s', () => {
  assert.deepEqual(surfaceOutputs(SHARE), ['screenReflection']);
  // It is not the reflection output, and writing that one changes no share.
  const reflection = def(surface('o.reflection = vec3f(0.4);'));
  assert.deepEqual([reflection.reflection, reflection.screenReflection], [true, undefined]);
  const d = def(`${SHARE}\n${LIGHT}`);
  assert.deepEqual([d.screenReflection, d.reflection, d.ambient], [true, undefined, undefined]);
  const stock = forwardModuleWgsl(0), text = hookForwardWgsl(stock, d);
  assert.equal(count(text, 'var<private> hookScreenReflection: f32;'), 1);
  assert.equal(count(text, 'hookScreenReflection = saturate(h.screenReflection);'), 1);
  assert.match(text, /fn hookSurfaceApply[\s\S]*?s0\.emissive, 1\.0, /);
  assert.match(text, /fn hookLightSurface[\s\S]*?s0\.emissive, hookScreenReflection, /);
  assert.equal(count(text, '!lightmapped && frame.time.w == 0.0)'), 1);
  const plain = hookForwardWgsl(stock, def(surface('o.base = s.base * 0.5;')));
  assert.ok(!/screenReflection|hookScreenReflection/.test(plain));
});

test('the screen-space outputs take the share from the specular light and from the reflectance, and nothing else', () => {
  const stock = forwardModuleWgsl(MODULE_EXTENDED), d = def(SHARE);
  for (const inputs of [INPUT_SPECULAR, INPUT_SPECULAR | INPUT_AMBIENT]) {
    const text = screenInputsWgsl(hookForwardWgsl(stock, d), inputs);
    assert.equal(count(text, 's.occlusion, vec3f(0.0), vec3f(1.0)) * hookScreenReflection;'), 1);
    assert.equal(count(text, 'vec4f(screenSpecularOut * hookScreenReflection, 0.0)'), 2);
    assert.equal(count(text, 'vec4f(screenAmbientOut, 0.0)'), inputs & INPUT_AMBIENT ? 2 : 0);
  }
  // Fog fades what the reflection puts back, share included.
  assert.equal(count(screenInputsWgsl(hookForwardWgsl(forwardModuleWgsl(MODULE_FOG), d), INPUT_SPECULAR), 'applyFog(vec4f(screenSpecularOut * hookScreenReflection, 0.0), clip).rgb'), 2);
  assert.ok(!screenInputsWgsl(hookForwardWgsl(stock, d), INPUT_AMBIENT).includes('* hookScreenReflection'));
  assert.ok(!screenInputsWgsl(stock, INPUT_SPECULAR).includes('hookScreenReflection'));
});

test('WebGL 2 takes the share and draws what it drew', () => {
  const d = def(`${SHARE}\n${LIGHT}`);
  for (const word of [0, TEX_ALL]) {
    const o = optionsOf(word, 0, 0, false);
    const { fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), d);
    assert.equal(count(fragment, 'float hookScreenReflection;'), 1);
    assert.equal(count(fragment, 'hookScreenReflection = h.screenReflection;'), 1);
    assert.match(fragment, /s0\.emissive, 1\.0, /);
    assert.ok(fragment.indexOf('float hookScreenReflection;') < fragment.indexOf('hookScreenReflection = h.screenReflection;'));
  }
});

test('an unlit material refuses the share as it refuses the other outputs', () => {
  const hooks = new Map([['out', { ...def(SHARE), id: 1 }]]);
  assert.throws(() => materialHookIds([resolveMaterial({ name: 'u', unlit: true, hook: 'out' }, 0)], hooks, null, false), /hook 'out' writes ambient or reflection light/);
});
