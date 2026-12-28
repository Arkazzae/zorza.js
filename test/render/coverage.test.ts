// A mask material with alpha to coverage (MaterialDesc.alphaToCoverage): its second word, the shader texts of both
// backends, drawing straight into the canvas, and what refuses it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EngineError } from '../../src/core/assert.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { forwardStatesGlsl } from '../../shaders/gl/material-states.glsl.ts';
import { forwardStatesWgsl } from '../../shaders/material-states.wgsl.ts';
import { directWgsl } from '../../src/render/forward-direct-text.ts';
import { optionsOf, unsupportedFeatures } from '../../src/render/gl/programs.ts';
import { useStates } from '../../src/render/material-family.ts';
import { ALPHA_MASK, buildResolvedMaterialTables, groupFeatures, materialFeatures, materialFeatures2 } from '../../src/render/materials.ts';
import { STATES } from '../../src/render/material-states.ts';
import { FEATURE_COVERAGE } from '../../src/render/state-layout.ts';
import { materialBiasWgsl } from '../../src/render/upscale-webgpu.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import '../support/material-options.ts';

useStates(STATES);
const CUT: MaterialDesc = { name: 'leaf', alphaMode: 'mask', alphaToCoverage: true };
const tables = (m: MaterialDesc) => buildResolvedMaterialTables([m].map(resolveMaterial), 4, null, false);

test('one bit of the second word, with no group, texture or parameter block', () => {
  assert.equal(materialFeatures2(CUT), FEATURE_COVERAGE);
  assert.equal(materialFeatures2({ ...CUT, unlit: true }), FEATURE_COVERAGE);
  assert.equal(materialFeatures2({ ...CUT, alphaToCoverage: false }), 0);
  assert.equal(groupFeatures(0, FEATURE_COVERAGE), 0);
  assert.equal(STATES.samplers(FEATURE_COVERAGE), 0);
  assert.equal(tables(CUT).data.length, tables({ name: 'leaf', alphaMode: 'mask' }).data.length);
});

test('the WebGPU mask entry writes the samples the sharpened alpha covers, also straight into the canvas', () => {
  const text = forwardStatesWgsl(forwardModuleWgsl(0), FEATURE_COVERAGE);
  assert.match(text, /@builtin\(sample_mask\) mask: u32/);
  assert.match(text, /fn maskColor\(in: VsOut, front: bool\) -> vec4f \{/);
  assert.ok(!text.includes('if (s.alpha < materials[in.ids.x].emissive.w) { discard; }'));
  const direct = directWgsl(text, 'test');
  assert.match(direct, /return Covered\(vec4f\(directColor\(c\.rgb, in\.clip\.xy\), c\.a\), coverMask\);/);
  assert.equal(direct.match(/fn fs_mask\(/g)!.length, 1);
  assert.match(direct, /fn directSolidOpaque\(/);
  // The upscaler's edit of the same text leaves the coverage as it is.
  assert.match(materialBiasWgsl(text, 'test'), /coverMask = u32\(dot\(step\(/);
});

test('the WebGL 2 text hands the sharpened alpha to the samples only where the target has them', async () => {
  await loadForwardText({ glass: false, clearcoat: false, specular: false, secondaryUv: false, customEnvironment: false });
  const o = optionsOf(materialFeatures(CUT), 0, ALPHA_MASK, false, 0, FEATURE_COVERAGE);
  const stock = forwardFragmentGlsl(o);
  assert.equal(forwardStatesGlsl(stock, FEATURE_COVERAGE), stock);
  const text = forwardStatesGlsl(stock, FEATURE_COVERAGE, true);
  assert.match(text, /fragColor = vec4\(color, min\(edge, 1\.0\)\);/);
  assert.match(text, /if \(edge <= 0\.0\) \{ discard; \}/);
  assert.equal(unsupportedFeatures(materialFeatures(CUT), FEATURE_COVERAGE), null);
});

test('it is refused outside mask mode and beside what replaces the mask entry, naming the material', () => {
  const refused = (m: MaterialDesc, message: RegExp): void =>
    assert.throws(() => tables(m), (e: Error) => e instanceof EngineError && message.test(e.message), message.source);
  refused({ name: 'leaf', alphaToCoverage: true }, /^material 0 \(leaf\): alphaToCoverage needs alphaMode 'mask'/);
  refused({ ...CUT, alphaMode: 'blend' }, /needs alphaMode 'mask'/);
  refused({ ...CUT, alphaToCoverage: 1 as never }, /alphaToCoverage must be a boolean/);
  refused({ ...CUT, hook: 'h' }, /alphaToCoverage cannot be combined with a hook/);
  refused({ ...CUT, glass: { transmission: 1 } }, /cannot be combined with glass/);
});
