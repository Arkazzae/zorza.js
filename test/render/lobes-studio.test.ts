// The lobe text on WebGL 2 where no custom environment's text is loaded: a file of its own, as a loaded text stays
// loaded for the process.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { forwardLobesGlsl } from '../../shaders/gl/lobes.glsl.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { LOBES } from '../../src/render/lobes.ts';
import { optional, materialFeatures, materialFeatures2 } from '../../src/render/materials.ts';

optional.m = LOBES;
await loadForwardText({ glass: false, clearcoat: false, specular: true, secondaryUv: false, customEnvironment: false });

test('the lobe text composes with a forward text that has no custom environment in it', () => {
  const m = resolveMaterial({ name: 'm', anisotropy: { strength: 1 }, iridescence: { strength: 1 }, sheen: { color: [1, 1, 1] } }, 0);
  const word2 = materialFeatures2(m);
  const text = forwardFragmentGlsl(optionsOf(materialFeatures(m), 0, 0, false, 0, word2));
  assert.doesNotMatch(text, /vec3 customEnvironment\(Surface s,/);
  const lobes = forwardLobesGlsl(text, word2);
  assert.match(lobes, /brdfLobes\(s, N, V, L/);
  assert.doesNotMatch(lobes, /lobeMetalScatter\(/);
});
