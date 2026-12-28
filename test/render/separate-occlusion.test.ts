// A material with a separate occlusion map (MaterialDesc.occlusion): its second word, parameter block and group, the
// shader texts both backends compile for it, and what refuses it. A material without one keeps everything it had.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EngineError } from '../../src/core/assert.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { forwardModuleWgsl, loadCoatText, MODULE_SECONDARY_UV, MODULE_SPECULAR } from '../../shaders/forward.wgsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { bindStates, forwardStatesGlsl } from '../../shaders/gl/material-states.glsl.ts';
import { forwardStatesWgsl } from '../../shaders/material-states.wgsl.ts';
import { forwardLobesWgsl } from '../../shaders/lobes.wgsl.ts';
import { optionsOf, programKey, unsupportedFeatures } from '../../src/render/gl/programs.ts';
import { useLobes, useStates } from '../../src/render/material-family.ts';
import { MATERIAL_FLOATS } from '../../src/render/material-layout.ts';
import { buildResolvedMaterialTables, checkMaterialOverride, groupFeatures, materialFeatures, materialFeatures2, materialSpecular, optional, FEATURE_SECONDARY_UV } from '../../src/render/materials.ts';
import { STATES } from '../../src/render/material-states.ts';
import { LOBES } from '../../src/render/lobes.ts';
import { LAMP_AREA, LAMP_IES, LAMP_PROJECTOR } from '../../src/lights/lamp-bits.ts';
import { LOBE_MAP_SHIFT, LOBE_SLOTS } from '../../src/render/lobe-layout.ts';
import { AO_BINDING, FEATURE_AO, FEATURE_AO_UV1, GROUP_AO, REGION_STATES, STATE_BITS } from '../../src/render/state-layout.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import '../support/material-options.ts';

useStates(STATES);
const PLAIN: MaterialDesc = { name: 'plain' };
const AO: MaterialDesc = { name: 'paint', occlusion: { texture: 0 }, occlusionStrength: 0.5 };
const tables = (list: MaterialDesc[]) => buildResolvedMaterialTables(list.map(resolveMaterial), 4, null, false);
const refused = (m: MaterialDesc, message: RegExp): void => assert.throws(() => tables([m]), (e: Error) => e instanceof EngineError && message.test(e.message), message.source);

test('the second word: one bit for the map, one for the second UV set, and nothing else moves', () => {
  assert.equal(materialFeatures2(PLAIN), 0);
  assert.equal(materialFeatures2(AO), FEATURE_AO);
  assert.equal(materialFeatures2({ ...AO, secondaryUv: ['occlusion'] }), FEATURE_AO | FEATURE_AO_UV1);
  // The first word, the specular state and the group of the plain slots are the material's without the map.
  assert.equal(materialFeatures(AO), materialFeatures(PLAIN));
  assert.equal(materialSpecular(AO), 0);
  assert.equal(groupFeatures(0, FEATURE_AO), GROUP_AO);
  assert.equal(materialFeatures2({ ...AO, unlit: true }), 0);
});

test('the parameter block holds the placement, and the secondary flag refuses a mesh without the stream', () => {
  const t = tables([PLAIN, { ...AO, occlusion: { texture: 0, uv: [2, 0, 0, 3, 0.25, 0.5] } }, { ...AO, secondaryUv: ['occlusion'] }]);
  const at = (i: number): number => (REGION_STATES * 3 + i) * MATERIAL_FLOATS;
  assert.equal(t.data.length, (REGION_STATES + 1) * 3 * MATERIAL_FLOATS);
  assert.deepEqual(Array.from(t.data.subarray(at(1), at(1) + 6)), [2, 0, 0, 3, 0.25, 0.5]);
  assert.deepEqual(Array.from(t.data.subarray(at(2), at(2) + 6)), [1, 0, 0, 1, 0, 0]);
  assert.equal(t.secondaryOf![1], 0);
  assert.ok(t.secondaryOf![2] !== 0);
});

test('a map is refused where it cannot be drawn, naming the material', () => {
  refused({ ...AO, glass: { transmission: 1 } }, /^material 0 \(paint\): a separate occlusion map cannot be combined with glass/);
  refused({ ...AO, hook: 'h' }, /cannot be combined with a hook/);
  refused({ ...AO, occlusion: { texture: 9 } }, /occlusion\.texture 9 out of range/);
  refused({ ...AO, occlusion: { texture: 0, uv: [1, 0, 0] } }, /occlusion\.uv needs 6/);
  refused({ ...AO, occlusion: { texture: 0, channel: 'g' } as never }, /occlusion\.channel is not a field/);
  refused({ ...AO, animatedUv: ['occlusion' as never] }, /animat/);
  refused({ ...AO, shader: 'mine' } as MaterialDesc, /cannot be combined with a shader definition/);
  refused({ ...AO, alphaMode: 'mask', alphaCutoff: 0.5, colorTexture: 0, ormTexture: 1, impostor: { grid: 8 } }, /cannot be combined with an impostor|takes no occlusion/);
  // An unlit material has no ambient light: the map is left alone, whatever else the material is.
  assert.equal(materialFeatures2({ ...AO, unlit: true }), 0);
  assert.equal(tables([{ ...AO, unlit: true }]).secondaryOf, undefined);
});

test('an override onto a mesh without the second set is refused', () => {
  const t = tables([PLAIN, { ...AO, secondaryUv: ['occlusion'] }]);
  assert.throws(() => checkMaterialOverride(t, 0, 1, 'static 0: submesh 0', 0), /material 1 \(paint\) needs the mesh's secondary UV stream/);
  checkMaterialOverride(t, 0, 1, 'static 0: submesh 0', FEATURE_SECONDARY_UV);
});

test('the WebGPU text reads the map at its own UVs', () => {
  const text = forwardStatesWgsl(forwardModuleWgsl(0), FEATURE_AO);
  assert.match(text, new RegExp(`@group\\(1\\) @binding\\(${AO_BINDING}\\) var aoTex: texture_2d<f32>;`));
  assert.match(text, /s\.occlusion = 1\.0 \+ m\.pbr\.w \* \(textureSample\(aoTex, aoSampler, aoUv\)\.r - 1\.0\);/);
  assert.match(text, /dot\(aoLinear\.xy, uv\)/);
  assert.match(forwardStatesWgsl(forwardModuleWgsl(MODULE_SECONDARY_UV), FEATURE_AO | FEATURE_AO_UV1), /dot\(aoLinear\.xy, in\.secondaryUv\)/);
});

test('the WebGL 2 text reads the map, and the program key and support list take the bits', async () => {
  await loadForwardText({ glass: false, clearcoat: true, specular: false, secondaryUv: true, customEnvironment: false });
  const word = materialFeatures(AO) | FEATURE_SECONDARY_UV;
  const o = optionsOf(word, 0, 0, false, 0, FEATURE_AO | FEATURE_AO_UV1);
  const text = forwardStatesGlsl(forwardFragmentGlsl(o), FEATURE_AO | FEATURE_AO_UV1);
  assert.match(text, /uniform sampler2D aoTex;/);
  assert.match(text, /#ifdef SECONDARY_UV\n    vec2 aoInput = v_secondaryUv;/);
  assert.match(text, /dot\(aoLinear\.xy, aoInput\)/);
  assert.equal(unsupportedFeatures(word, FEATURE_AO | FEATURE_AO_UV1), null);
  assert.notEqual(programKey(o, null), programKey(optionsOf(word, 0, 0), null));
  assert.equal(typeof bindStates, 'function');
});

test('with lobes and a coat the map still applies, and each family keeps its bits', async () => {
  useLobes(LOBES);
  LOBES.wgsl = forwardLobesWgsl;
  STATES.wgsl = forwardStatesWgsl;
  await loadCoatText();
  const m = resolveMaterial({ ...AO, sheen: { color: [1, 1, 1] } }, 0);
  const word2 = materialFeatures2(m);
  assert.equal(word2 & FEATURE_AO, FEATURE_AO);
  assert.equal(word2 & 1, 1);
  const text = optional.m!.wgsl!(forwardModuleWgsl(MODULE_SPECULAR), word2);
  assert.match(text, /brdfLobes\(/);
  assert.match(text, /textureSample\(aoTex/);
});

test('the second word: lobes, states and shaped lights keep to their own bits', () => {
  assert.equal((FEATURE_AO | FEATURE_AO_UV1) & ~STATE_BITS, 0);
  assert.equal(STATE_BITS & (LAMP_AREA | LAMP_IES | LAMP_PROJECTOR), 0);
  // The lobes' highest bits are their two shared-map flags, above the maps.
  assert.ok(LOBE_MAP_SHIFT + LOBE_SLOTS.length + 2 <= 12);
});
