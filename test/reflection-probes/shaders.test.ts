// The probe edit of the forward texts (shaders/reflection-probes.wgsl.ts and its GLSL twin): every environment sample
// of every module kind goes through the probes, over the clear coat, the hooks' reflection output and the grid too.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  forwardModuleWgsl, loadCoatText, loadGlassText, MODULE_CLEARCOAT, MODULE_EXTENDED, MODULE_FOG, MODULE_GLASS,
  MODULE_GLASS_FALLBACK, MODULE_MORPH, MODULE_PLACED, MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import { forwardLobesWgsl } from '../../shaders/lobes.wgsl.ts';
import { forwardLobesGlsl } from '../../shaders/gl/lobes.glsl.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { LOBES } from '../../src/render/lobes.ts';
import { materialFeatures, materialFeatures2, optional } from '../../src/render/materials.ts';
import { irradianceGridWgsl } from '../../shaders/irradiance-grid.wgsl.ts';
import { reflectionProbesWgsl } from '../../shaders/reflection-probes.wgsl.ts';
import { reflectionProbesGlsl } from '../../shaders/gl/reflection-probes.glsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { checkHookDesc, engineModuleNames, hookForwardWgsl } from '../../src/render/hooks.ts';
import { hookForwardGlsl } from '../../src/render/gl/hooks.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { forwardVertexGlsl } from '../../shaders/gl/forward.glsl.ts';
import '../support/material-options.ts';
import { ALPHA_BLEND, ALPHA_MASK, FEATURE_CLEARCOAT, FEATURE_FOG, TEX_ALL, UNLIT } from '../../src/render/materials.ts';
import { frameSpecializedWgsl, FRAME_ENV_GGX, FRAME_ENV_LEGACY } from '../../src/render/forward-frame.ts';

await loadGlassText();
await loadCoatText();
optional.m = LOBES;

const count = (text: string, part: string): number => text.split(part).length - 1;
const MODULES = [
  0, MODULE_PLACED, MODULE_EXTENDED, MODULE_EXTENDED | MODULE_MORPH, MODULE_SPECULAR, MODULE_STRETCH, MODULE_FOG,
  MODULE_CLEARCOAT, MODULE_PLACED | MODULE_EXTENDED | MODULE_SPECULAR | MODULE_STRETCH | MODULE_FOG,
  MODULE_GLASS | MODULE_GLASS_FALLBACK, MODULE_GLASS,
];

/** No sample of the environment cube is left outside roomRadiance. */
function allThroughProbes(edited: string, sample: 'textureSampleLevel' | 'textureLod', what: string): void {
  const samples = count(edited, `${sample}(envCube,`);
  // The point is the WGSL text's private copy of in.world, or the WebGL 2 text's varying itself.
  const point = sample === 'textureSampleLevel' ? 'roomPoint' : 'v_world';
  const wrapped = count(edited, `roomRadiance(${point}, `);
  assert.ok(samples >= 3, what);
  assert.equal(wrapped, samples, what);
  assert.equal(count(edited, '(single + multiple) * frame.exposure.y'), 0, what);
  assert.equal(count(edited, 'roomPoint = P;'), sample === 'textureSampleLevel' ? 1 : 0, what);
}

test('every forward module reads its environment samples through the probes', () => {
  for (const features of MODULES) {
    const edited = reflectionProbesWgsl(forwardModuleWgsl(features));
    allThroughProbes(edited, 'textureSampleLevel', `module ${features}`);
    for (const frame of [FRAME_ENV_GGX, FRAME_ENV_LEGACY]) frameSpecializedWgsl(forwardModuleWgsl(features), frame, 'm');
  }
});

test('the frame sets\' constants and the irradiance grid leave the probe edit its places', () => {
  for (const frame of [FRAME_ENV_GGX, FRAME_ENV_LEGACY]) {
    allThroughProbes(reflectionProbesWgsl(frameSpecializedWgsl(forwardModuleWgsl(0), frame, 'm')), 'textureSampleLevel', `frame ${frame}`);
  }
  allThroughProbes(reflectionProbesWgsl(irradianceGridWgsl(forwardModuleWgsl(MODULE_SPECULAR))), 'textureSampleLevel', 'grid');
});

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const MIRROR = {
  id: 1,
  ...checkHookDesc({ name: 'mirror', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.reflection = vec3f(1.0); return o; }' }, NAMES),
};

test('a hook\'s reflection output still replaces the light the probes give', () => {
  for (const features of [0, MODULE_CLEARCOAT]) {
    const edited = reflectionProbesWgsl(hookForwardWgsl(forwardModuleWgsl(features), MIRROR));
    allThroughProbes(edited, 'textureSampleLevel', `hooked ${features}`);
    // The hook's choice is outside the probe lookup: the hook's own light is not mixed with a room's.
    assert.match(edited, /let sharp = select\(roomRadiance\(.*, hookReflection, hookReflection\.x >= 0\.0\);/);
  }
});

test('a WebGL 2 hook\'s reflection output still replaces the light the probes give', async () => {
  for (const custom of [false, true]) {
    const o = optionsOf(0, 0, 0, custom);
    await loadForwardText(o);
    const edited = reflectionProbesGlsl(hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), MIRROR).fragment);
    assert.equal(count(edited, 'roomRadiance(v_world, '), count(edited, 'textureLod(envCube,'), `custom ${custom}`);
    assert.match(edited, /hookReflection/);
  }
});

test('the material lobes keep the samples the probe edit replaces', async () => {
  const lobes = [
    { sheen: { color: [1, 0, 0], roughness: 0.5 } }, { anisotropy: { strength: 0.5 } }, { iridescence: { strength: 1 } },
    { diffuseRoughness: { roughness: 0.5 } }, { anisotropy: { strength: 0.5 }, clearcoat: { factor: 1 } },
  ];
  for (const extra of lobes) {
    const m = resolveMaterial({ name: 'm', ...extra } as never, 0);
    const word2 = materialFeatures2(m);
    assert.ok(word2 !== 0, JSON.stringify(extra));
    const features = MODULE_SPECULAR | ('clearcoat' in extra ? MODULE_CLEARCOAT : 0);
    const wgsl = reflectionProbesWgsl(forwardLobesWgsl(forwardModuleWgsl(features), word2));
    allThroughProbes(wgsl, 'textureSampleLevel', JSON.stringify(extra));
    const o = optionsOf(materialFeatures(m), 0, 0, true, 0, word2);
    await loadForwardText(o);
    const glsl = reflectionProbesGlsl(forwardLobesGlsl(forwardFragmentGlsl(o), word2));
    assert.equal(count(glsl, 'roomRadiance(v_world, '), count(glsl, 'textureLod(envCube,'), JSON.stringify(extra));
  }
});

test('a text that draws no environment light is returned as it is', () => {
  const lines = '@fragment fn fs_main() -> @location(0) vec4f { return vec4f(1.0); }';
  assert.equal(reflectionProbesWgsl(lines), lines);
  assert.equal(reflectionProbesGlsl(lines), lines);
});

test('every WebGL 2 forward fragment reads its environment samples through the probes', async () => {
  for (const word of [0, TEX_ALL, FEATURE_FOG, FEATURE_CLEARCOAT]) {
    for (const alpha of [0, ALPHA_MASK, ALPHA_BLEND]) {
      for (const custom of [false, true]) {
        const o = optionsOf(word, 0, alpha, custom);
        await loadForwardText(o);
        const edited = reflectionProbesGlsl(forwardFragmentGlsl(o));
        // The text holds the studio's and the custom environment's blocks and the preprocessor keeps one.
        const samples = count(edited, 'textureLod(envCube,');
        assert.equal(count(edited, 'roomRadiance(v_world, '), samples, `word ${word} alpha ${alpha} custom ${custom}`);
      }
    }
  }
  const unlit = optionsOf(UNLIT, 0, 0);
  await loadForwardText(unlit);
  const text = forwardFragmentGlsl(unlit);
  assert.doesNotThrow(() => reflectionProbesGlsl(text));
});
