import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forwardModuleWgsl, MODULE_DISPERSION, MODULE_GLASS, MODULE_GLASS_FALLBACK } from '../../shaders/forward.wgsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { volumeForwardGlsl } from '../../shaders/gl/volume-glass.glsl.ts';
import { volumeGlassWgsl } from '../../shaders/volume-glass.wgsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { MATERIAL_FLOATS, MG_ATTENUATION, REGION_GLASS } from '../../src/render/material-layout.ts';
import { buildMaterialTables, FEATURE_DISPERSION, FEATURE_GLASS, FEATURE_GLASS_FALLBACK } from '../../src/render/materials.ts';
import { preprocess } from './glsl-text.ts';
import '../support/material-options.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const glass = { transmission: 0.9, thickness: 1.5, dispersion: 1, attenuationDistance: 3, attenuationColor: [0.2, 0.5, 1] };
const words = (refractionEdgeFade?: number) => buildMaterialTables([{ name: 'pool', glass: { ...glass, refractionEdgeFade } }], 0);

test('refraction fade validates a finite fraction of the short side, including on an inactive glass material', () => {
  for (const bad of [-0.01, 0.5001, Infinity, NaN, '0.25' as unknown as number]) {
    assert.throws(() => words(bad), /material 0 \(pool\).*glass\.refractionEdgeFade.*\[0, 0\.5\]/);
  }
  assert.throws(() => buildMaterialTables([{ glass: { transmission: 0, refractionEdgeFade: -1 } }], 0), /refractionEdgeFade/);
});

test('one existing glass word carries the width, with no change to physical parameters, pipeline or default', () => {
  const ordinary = words(), width = REGION_GLASS * MATERIAL_FLOATS + MG_ATTENUATION + 3;
  assert.deepEqual(words(0).data, ordinary.data);
  assert.equal(ordinary.data[width], 0);
  for (const amount of [0.06, 0.5]) {
    const faded = words(amount);
    assert.deepEqual(faded.featuresOf, ordinary.featuresOf);
    const expected = ordinary.data.slice();
    expected[width] = amount;
    assert.deepEqual(faded.data, expected);
  }
});

test('the blended fallback keeps the original alpha class and skips refraction', () => {
  const materials = (['opaque', 'mask', 'blend'] as const).map(alphaMode => ({ alphaMode, glass: { ...glass, refractionEdgeFade: 0.25 } }));
  const fallback = buildMaterialTables(materials, 0, null, true);
  assert.deepEqual(materials.map((_, i) => fallback.data[(REGION_GLASS * 3 + i) * MATERIAL_FLOATS + MG_ATTENUATION + 3]), [0, 1, 2]);
  const wgsl = forwardModuleWgsl(MODULE_GLASS | MODULE_GLASS_FALLBACK);
  const glsl = preprocess(forwardFragmentGlsl(optionsOf(FEATURE_GLASS | FEATURE_GLASS_FALLBACK, 0, 0))).join('\n');
  for (const text of [wgsl, glsl]) assert.doesNotMatch(text, /glassBackground|refractionEdgeFade|opaqueColor/);
});

test('each refraction tap uses the active viewport, roughness and volume transport, including dispersion', () => {
  for (const spread of [false, true]) {
    const wgsl = volumeGlassWgsl(forwardModuleWgsl(MODULE_GLASS | (spread ? MODULE_DISPERSION : 0)), false);
    const glsl = volumeForwardGlsl(forwardFragmentGlsl(optionsOf(FEATURE_GLASS | (spread ? FEATURE_DISPERSION : 0), 0, 0)), true, false);
    for (const text of [wgsl, glsl]) {
      assert.match(text, /s\.refractionEdgeFade \* min\(frame\.viewport\.x, frame\.viewport\.y\)/);
      assert.match(text, /mix\(glassBackground\([^\n]+\.xy, lod.*background, weightExit\)/);
      assert.match(text, /background = volumeSegment\(background, pixel, [^\n]+true\);[\s\S]*?return background;/);
      assert.match(text, /distance = length\(ray\)/);
    }
  }
});
