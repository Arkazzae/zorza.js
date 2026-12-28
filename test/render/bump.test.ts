// A material with a height map (MaterialDesc.bump): its second word, parameter blocks and group, the shader texts both
// backends compile for it, which statics it keeps out of merging, and what refuses it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EngineError } from '../../src/core/assert.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { forwardModuleWgsl, MODULE_SECONDARY_UV, MODULE_STRETCH } from '../../shaders/forward.wgsl.ts';
import { forwardVertexGlsl, forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { bumpVertexGlsl, forwardStatesGlsl } from '../../shaders/gl/material-states.glsl.ts';
import { forwardStatesWgsl } from '../../shaders/material-states.wgsl.ts';
import { glVertexLayout } from '../../src/render/gl/vertex.ts';
import { optionsOf, unsupportedFeatures } from '../../src/render/gl/programs.ts';
import { useStates } from '../../src/render/material-family.ts';
import { MATERIAL_FLOATS } from '../../src/render/material-layout.ts';
import { buildResolvedMaterialTables, groupFeatures, materialFeatures, materialFeatures2, optional } from '../../src/render/materials.ts';
import { STATES } from '../../src/render/material-states.ts';
import { BUMP_BINDING, FEATURE_AO, FEATURE_BUMP, GROUP_AO, GROUP_BUMP, REGION_STATES } from '../../src/render/state-layout.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import '../support/material-options.ts';

useStates(STATES);
const PLAIN: MaterialDesc = { name: 'plain' };
const BUMP: MaterialDesc = { name: 'wall', bump: { texture: 0, factor: 0.25 } };
const tables = (list: MaterialDesc[]) => buildResolvedMaterialTables(list.map(resolveMaterial), 4, null, false);

test('the second word and group: one bit each, beside the occlusion map; nothing else moves', () => {
  assert.equal(materialFeatures2(BUMP), FEATURE_BUMP);
  assert.equal(materialFeatures2({ ...BUMP, occlusion: { texture: 1 } }), FEATURE_AO | FEATURE_BUMP);
  assert.equal(materialFeatures(BUMP), materialFeatures(PLAIN));
  assert.equal(materialFeatures2({ ...BUMP, unlit: true }), 0);
  assert.equal(groupFeatures(0, FEATURE_BUMP), GROUP_BUMP);
  assert.equal(groupFeatures(0, FEATURE_AO | FEATURE_BUMP), GROUP_AO | GROUP_BUMP);
  // The height map's group bit is the sign bit: it stays apart from a hook's texture shape id below it.
  assert.equal(GROUP_BUMP >>> 24 & 127, 0);
  assert.deepEqual(STATES.bindings(GROUP_BUMP).map(b => b.binding), [BUMP_BINDING, BUMP_BINDING + 1]);
});

test('the parameter blocks hold the placement, the factor, the space and the UV set', () => {
  const t = tables([PLAIN, { ...BUMP, bump: { texture: 0, factor: -0.5, heightSpace: 'world', uv: [2, 0, 0, 3, 0.25, 0.5] }, secondaryUv: ['bump'] }]);
  const block = (region: number): Float32Array => t.data.subarray((region * 2 + 1) * MATERIAL_FLOATS, (region * 2 + 2) * MATERIAL_FLOATS);
  assert.equal(t.data.length, (REGION_STATES + 2) * 2 * MATERIAL_FLOATS);
  assert.deepEqual(Array.from(block(REGION_STATES).subarray(8, 12)), [2, 0, 0, 3]);
  assert.deepEqual(Array.from(block(REGION_STATES).subarray(6, 8)), [0.25, 0.5]);
  assert.deepEqual(Array.from(block(REGION_STATES + 1).subarray(0, 3)), [-0.5, 1, 1]);
  assert.ok(t.secondaryOf![1] !== 0);
});

test('only an object-space height keeps its statics out of merging', () => {
  assert.equal(optional.m!.ownSpace!(BUMP), true);
  assert.equal(optional.m!.ownSpace!({ name: 'm', bump: { texture: 0, factor: 1, heightSpace: 'world' } }), false);
  assert.equal(optional.m!.ownSpace!({ ...BUMP, unlit: true }), false);
  assert.equal(optional.m!.ownSpace!(PLAIN), false);
});

test('a height map is refused where it cannot be drawn, naming the material', () => {
  const refused = (m: MaterialDesc, message: RegExp): void =>
    assert.throws(() => tables([m]), (e: Error) => e instanceof EngineError && message.test(e.message), message.source);
  refused({ ...BUMP, glass: { transmission: 1 } }, /^material 0 \(wall\): a bump map cannot be combined with glass/);
  refused({ ...BUMP, hook: 'h' }, /cannot be combined with a hook/);
  refused({ name: 'm', bump: { texture: 9, factor: 1 } }, /bump\.texture 9 out of range/);
  refused({ name: 'm', bump: { texture: 0 } as never }, /bump\.factor must be a finite number/);
  refused({ name: 'm', bump: { texture: 0, factor: 1, heightSpace: 'view' } as never }, /bump\.heightSpace view/);
  refused({ name: 'm', bump: { texture: 0, factor: 1, strength: 1 } as never }, /bump\.strength is not a field/);
  refused({ ...BUMP, animatedUv: ['bump' as never] }, /animat/);
  refused({ name: 'm', secondaryUv: ['bump'] }, /secondaryUv names unavailable slot bump/);
});

test('the WebGPU text takes the slope from four taps and the mesh normal through the model', () => {
  const plain = forwardStatesWgsl(forwardModuleWgsl(0), FEATURE_BUMP);
  assert.equal(plain.match(/textureSample\(bumpTex/g)!.length, 4);
  assert.match(plain, /o\.bumpAxis = quatRotate\(f\.q, n\) \* f\.ps\.w;/);
  assert.match(plain, /let bumpIn = uv;/);
  assert.match(forwardStatesWgsl(forwardModuleWgsl(MODULE_STRETCH), FEATURE_BUMP), /n \* bumpRatios \* bumpRatios/);
  assert.match(forwardStatesWgsl(forwardModuleWgsl(MODULE_SECONDARY_UV), FEATURE_BUMP), /in\.secondaryUv, bumpMore/);
});

test('the WebGL 2 texts hand the same axis from the vertex stage, and the support list takes the bit', async () => {
  await loadForwardText({ glass: false, clearcoat: false, specular: false, secondaryUv: false, customEnvironment: false });
  const o = optionsOf(materialFeatures(BUMP), 0, 0, false, 0, FEATURE_BUMP);
  assert.match(forwardStatesGlsl(forwardFragmentGlsl(o), FEATURE_BUMP), /uniform sampler2D bumpTex;/);
  const vertex = bumpVertexGlsl(forwardVertexGlsl(o, glVertexLayout('static').glsl), FEATURE_BUMP);
  assert.match(vertex, /out vec3 v_bumpAxis;/);
  assert.equal(bumpVertexGlsl('untouched', FEATURE_AO), 'untouched');
  assert.equal(unsupportedFeatures(materialFeatures(BUMP), FEATURE_BUMP), null);
});
