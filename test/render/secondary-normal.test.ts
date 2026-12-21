import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forwardModuleWgsl, MODULE_PLACED, MODULE_SECONDARY_UV } from '../../shaders/forward.wgsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { FEATURE_SECONDARY_UV, TEX_NORMAL, UVX_NORMAL } from '../../src/render/materials.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

test('double-sided normal maps turn the complete frame after secondary UV reconstruction', () => {
  // If UV1 duplicates UV0, a tangent-space tilt towards +U must point towards -T on either back face.
  // Rebuilding T and B after the flip would restore +T and +B while leaving N reversed.
  for (const placed of [false, true]) {
    const wgsl = forwardModuleWgsl(MODULE_SECONDARY_UV | (placed ? MODULE_PLACED : 0));
    const glsl = forwardFragmentGlsl(optionsOf(FEATURE_SECONDARY_UV | TEX_NORMAL | (placed ? UVX_NORMAL : 0), 0, 0));
    for (const text of [wgsl, glsl]) {
      const tangent = text.indexOf('t = normalize(planeU);');
      const bitangent = text.indexOf('b = ', tangent);
      const flip = text.indexOf('if (!front) { ng = -ng; t = -t; b = -b; }');
      const shade = text.indexOf('s.n = normalize(t * tn.x + b * tn.y + ng * tz);');
      assert.ok(tangent >= 0 && tangent < bitangent && bitangent < flip && flip < shade);
    }
  }
});
