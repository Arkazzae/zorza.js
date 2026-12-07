// Material animation (ARCHITECTURE §8, Material animation; owner decision 23): MaterialDesc.animatedUv marks the slots
// Scene.setTextureTransform may move, which are then placed in the fragment stage from the material's parameter
// blocks (the base colour from region 6, FEATURE_BASE_UV). Checked here: the placements a scene build gives such a
// material (nothing folded when its first textured slot is animated); the refusals; what setTextureTransform writes
// (the slot's transform after the inverse of what the records carry), how a constant track and an identity one
// compare with the build and with the unanimated material; the dirty range and its one upload; allocation; the
// per-instance UV transform and setMaterial on top of it; statics and spawned instances moving together in a scene;
// and the one shader edit, its module names and pipeline names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getHeapStatistics } from 'node:v8';
import * as uvAffine from '../../src/core/math/uv-affine.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import type { MaterialDesc, TextureSlot } from '../../src/render/content-types.ts';
import {
  ALPHA_BLEND, ANIM_BASE, ANIM_NORMAL, FEATURE_BASE_UV, TEX_BASE, UNLIT, UVX_EMISSIVE, UVX_NORMAL, UVX_ORM, buildMaterialTables, materialFeatures,
  setTextureTransform, uploadMaterialParams, type MaterialSet,
} from '../../src/render/materials.ts';
import {
  MATERIAL_FLOATS, MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET, MB_NORMAL_FRAME,
  MB_NORMAL_HANDED, MP_BASE_LINEAR, MP_BASE_OFFSET, MS_UV_LINEAR, MS_UV_OFFSET, REGION_BASE_PLACEMENT, REGION_PLACEMENT_A, REGION_PLACEMENT_B,
  REGION_SPECULAR,
} from '../../src/render/material-layout.ts';
import {
  createFeatureTable, createForwardPipelines, ensureForwardVariants, featureIndex, moduleFeatures, variantOf,
} from '../../src/render/forward-pipelines.ts';
import { createDynamicSet, prepareDynamic, setDynamicMaterial, setDynamicUvTransform, spawnDynamic, type DynamicSet } from '../../src/render/dynamic-draws.ts';
import { INSTANCE_FLOATS, I_UV0 } from '../../src/render/instance-layout.ts';
import { LAYOUT_STATIC, MI_UV0 } from '../../src/render/meshes.ts';
import forwardWgsl, {
  FORWARD_BASE_UV_EDITS, MODULE_ADDITIVE, MODULE_BASE_UV, MODULE_EXTENDED, MODULE_FOG, MODULE_MORPH, MODULE_PLACED, MODULE_SPECULAR,
  MODULE_STRETCH, forwardModuleName, forwardModuleWgsl,
} from '../../shaders/forward.wgsl.ts';
import { createEngine, lookAt, type MeshDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { countingDevice, fakeContent, frustum, installFakeWebGpu } from './fakes.ts';

const f32 = Math.fround;

function mat(name: string, over: Partial<MaterialDesc> = {}): MaterialDesc {
  return {
    name, ...over,
  };
}

/** A MaterialSet over the tables, as createMaterialSet makes it, without a GPU. */
function setOf(descs: MaterialDesc[], textures = 6): MaterialSet<GPUBuffer, GPUBindGroup> {
  const t = buildMaterialTables(descs, textures);
  const n = descs.length;
  return {
    ...t, count: n, params: { label: 'material params' } as unknown as GPUBuffer, bindGroups: [{} as GPUBindGroup],
    shadowBindGroups: [{} as GPUBindGroup], bindGroupOf: new Uint16Array(n), dirtyFirst: 0, dirtyEnd: 0,
  } as MaterialSet<GPUBuffer, GPUBindGroup>;
}

/** `count` floats of material i's block in `region`, from float `at` of the block. */
const block = (s: Pick<MaterialSet, 'data' | 'count'>, region: number, i: number, at: number, count: number): number[] =>
  Array.from(s.data.subarray((region * s.count + i) * MATERIAL_FLOATS + at, (region * s.count + i) * MATERIAL_FLOATS + at + count));
/** A slot's placement as a 2×3 map, read from its block. */
function placementOf(s: MaterialSet, i: number, slot: TextureSlot): number[] {
  const [region, lin, off] = slot === 'baseColor' ? [REGION_BASE_PLACEMENT, MP_BASE_LINEAR, MP_BASE_OFFSET]
    : slot === 'normal' ? [REGION_PLACEMENT_A, MA_NORMAL_LINEAR, MA_NORMAL_OFFSET] : slot === 'orm' ? [REGION_PLACEMENT_A, MA_ORM_LINEAR, MA_ORM_OFFSET]
      : slot === 'emissive' ? [REGION_PLACEMENT_B, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET] : [REGION_SPECULAR, MS_UV_LINEAR, MS_UV_OFFSET];
  return [...block(s, region, i, lin, 4), ...block(s, region, i, off, 2)];
}
const T = (ou: number, ov: number, r: number, su: number, sv: number): number[] => affineOfTransform({ offset: [ou, ov], rotation: r, scale: [su, sv] });
const asF32 = (a: ArrayLike<number>): number[] => Array.from(a, (x) => f32(x));
const compose = (a: ArrayLike<number>, b: ArrayLike<number>): number[] => uvAffine.compose(uvAffine.create(), a, b);
const inverse = (a: ArrayLike<number>): number[] => uvAffine.invert(uvAffine.create(), a)!;
const apply = (m: ArrayLike<number>, u: number, v: number): [number, number] => { const o = [0, 0]; uvAffine.apply(o, 0, m, u, v); return [o[0], o[1]]; };
const near = (a: ArrayLike<number>, b: ArrayLike<number>, eps: number, label: string): void => {
  assert.equal(a.length, b.length, label);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= eps, `${label}: [${Array.from(a)}] vs [${Array.from(b)}]`);
};
const bits = (a: Float32Array): number[] => Array.from(new Uint32Array(a.buffer, a.byteOffset, a.length));

// Textures: 0 base colour, 1 normal, 2 ORM, 3 emissive, 4 specular.
const WATER = mat('water', {
  baseColorTexture: 0, normalTexture: 1, ormTexture: 2, uvScaleOffset: [3, 3, 0.25, 0], normalUv: [1.5, 0, 0, 1.5, 0.1, 0],
  animatedUv: ['baseColor', 'normal'],
});
const TILED_NORMAL = mat('tiled, normal animated', { baseColorTexture: 0, normalTexture: 1, uvScaleOffset: [2, 2, 0.5, 0], animatedUv: ['normal'] });

test('an animated base colour folds nothing: its placement starts at uvScaleOffset (region 6), every other slot is placed from the mesh UVs', () => {
  const s = setOf([WATER, mat('plain', { baseColorTexture: 0, uvScaleOffset: [3, 3, 0.25, 0] })]);
  assert.equal(s.uvFold[0], 0, 'nothing folded into the records');
  assert.deepEqual(Array.from(s.uv.subarray(0, 4)), [1, 1, 0, 0]);
  assert.equal(s.uvFold[1], 1, 'the unanimated material folds as before');
  assert.ok(s.featuresOf[0] & FEATURE_BASE_UV);
  assert.equal(s.featuresOf[0] & (UVX_NORMAL | UVX_ORM | UVX_EMISSIVE), UVX_NORMAL | UVX_ORM, 'the ORM texture, which shared the fold, is placed now');
  assert.equal(s.featuresOf[1] & FEATURE_BASE_UV, 0);
  assert.equal(s.animatedOf[0], ANIM_BASE | ANIM_NORMAL);
  assert.equal(s.data.length, 7 * 2 * MATERIAL_FLOATS, 'regions up to 6');
  const F = [3, 0, 0, 3, 0.25, 0];
  assert.deepEqual(placementOf(s, 0, 'baseColor'), asF32(F));
  assert.deepEqual(placementOf(s, 0, 'normal'), asF32(compose([1.5, 0, 0, 1.5, 0.1, 0], F)));
  assert.deepEqual(placementOf(s, 0, 'orm'), asF32(F));
  assert.deepEqual(placementOf(s, 1, 'baseColor'), [1, 0, 0, 1, 0, 0], 'a material without the bit keeps the identity block');
  // The normal map's frame: of the whole map from the stored uv0, here its placement alone.
  const frame = uvAffine.tangentFrame([0, 0, 0], compose([1.5, 0, 0, 1.5, 0.1, 0], F));
  assert.deepEqual([...block(s, REGION_PLACEMENT_B, 0, MB_NORMAL_FRAME, 2), ...block(s, REGION_PLACEMENT_B, 0, MB_NORMAL_HANDED, 1)], asF32(frame));
  // Unlit: base colour only, with its placement; the bit takes the base placement text of the extended module.
  const unlit = mat('unlit', { unlit: true, baseColorTexture: 0, alphaMode: 'blend', animatedUv: ['baseColor'] });
  assert.equal(materialFeatures(unlit), TEX_BASE | UNLIT | FEATURE_BASE_UV);
  assert.equal(moduleFeatures(materialFeatures(unlit)), MODULE_EXTENDED | MODULE_BASE_UV);
  // baseColorUv: the starting placement relative to the placed uv0.
  const rotated = setOf([mat('rotated', { baseColorTexture: 0, uvScaleOffset: [2, 2, 0, 0], baseColorUv: T(0.5, 0, 0.3, 1, 1), animatedUv: ['baseColor'] })]);
  assert.deepEqual(placementOf(rotated, 0, 'baseColor'), asF32(compose(T(0.5, 0, 0.3, 1, 1), [2, 0, 0, 2, 0, 0])));
});

test('an animated slot after the first keeps the fold, and is placed in the fragment stage even at the identity', () => {
  const s = setOf([TILED_NORMAL, mat('same, not animated', { baseColorTexture: 0, normalTexture: 1, uvScaleOffset: [2, 2, 0.5, 0] })]);
  assert.equal(s.uvFold[0], 1);
  assert.deepEqual(Array.from(s.uv.subarray(0, 4)), [2, 2, 0.5, 0]);
  assert.equal(s.featuresOf[0] & (UVX_NORMAL | FEATURE_BASE_UV), UVX_NORMAL);
  assert.equal(s.featuresOf[1] & UVX_NORMAL, 0, 'the same material unanimated samples uv0 as it was');
  assert.deepEqual(placementOf(s, 0, 'normal'), [1, 0, 0, 1, 0, 0]);
  assert.equal(s.unseenIdentity[0], 0);
  near(Array.from(s.unseen.subarray(0, 6)), inverse([2, 0, 0, 2, 0.5, 0]), 0, 'unseen: the inverse of the fold');
  assert.equal(s.data.length, 3 * 2 * MATERIAL_FLOATS, 'no base region without an animated base colour');
});

test('the refusals: at scene build, naming the material', () => {
  const build = (m: Partial<MaterialDesc>): void => { buildMaterialTables([mat('m', m)], 6); };
  assert.throws(() => build({ baseColorTexture: 0, animatedUv: ['albedo' as TextureSlot] }), (e: unknown) => e instanceof EngineError && /material 0 \(m\): animatedUv: unknown slot albedo/.test(e.message));
  assert.throws(() => build({ baseColorTexture: 0, animatedUv: ['normal'] }), /animatedUv lists normal, which has no texture the material samples/);
  assert.throws(() => build({ unlit: true, baseColorTexture: 0, normalTexture: 1, animatedUv: ['normal'] }), /an unlit material samples base colour only/);
  assert.throws(() => build({ baseColorTexture: 0, animatedUv: ['specular'] }), /lists specular/);
  assert.throws(() => build({ baseColorTexture: 0, baseColorUv: [1, 0, 0, 1, 0, 0] }), /baseColorUv is read only on a material whose base colour is animated/);
  assert.throws(() => build({ baseColorTexture: 0, animatedUv: 'baseColor' as unknown as TextureSlot[] }), /animatedUv must be an array/);
  assert.throws(() => build({ baseColorTexture: 0, baseColorUv: [1, 0, 0, 1, NaN, 0], animatedUv: ['baseColor'] }), /baseColorUv has a non-finite number/);
  assert.throws(() => build({ baseColorTexture: 0, normalTexture: 1, uvScaleOffset: [0, 1, 0, 0], animatedUv: ['normal'] }), /collapse the UVs/);
  build({ baseColorTexture: 0, specular: { colorTexture: 4 }, animatedUv: ['specular', 'baseColor'] });
});

test('setTextureTransform writes the slot\'s transform after the inverse of what the records carry, a normal map\'s frame with it', () => {
  const s = setOf([WATER, TILED_NORMAL, mat('specular', { baseColorTexture: 0, specular: { texture: 4 }, uvScaleOffset: [4, 1, 0, 0], animatedUv: ['specular'] }),
    mat('orm, emissive', { ormTexture: 2, emissiveTexture: 3, animatedUv: ['orm', 'emissive'] })]);
  // Unfolded: the placement is the transform itself.
  setTextureTransform(s, 0, 'baseColor', 0.1, 0.2, 0.3, 2, 3);
  assert.deepEqual(placementOf(s, 0, 'baseColor'), asF32(T(0.1, 0.2, 0.3, 2, 3)));
  // Folded at [2, 2, 0.5, 0]: the normal map samples placement(fold(stored uv)) = T(stored uv).
  const t = T(0.1, 0, Math.PI / 3, 4, 3);
  setTextureTransform(s, 1, 'normal', 0.1, 0, Math.PI / 3, 4, 3);
  const p = placementOf(s, 1, 'normal');
  for (const [u, v] of [[0, 0], [1, 0], [0.3, 0.8]]) near(apply(p, ...apply([2, 0, 0, 2, 0.5, 0], u, v)), apply(t, u, v), 1e-5, 'normal map UV');
  // The frame of the whole map from the stored uv0 (uv-affine.ts tangentFrame; setTextureTransform's own square root
  // keeps it from allocating, so it may differ in the last bit of a double).
  const frame = uvAffine.tangentFrame([0, 0, 0], [p[0] * 2, p[1] * 2, p[2] * 2, p[3] * 2]);
  near([...block(s, REGION_PLACEMENT_B, 1, MB_NORMAL_FRAME, 2), ...block(s, REGION_PLACEMENT_B, 1, MB_NORMAL_HANDED, 1)], frame, 1e-7, 'frame');
  assert.ok(frame[1] < -0.9, 'turned by the rotation');
  // The specular textures' block, and the ORM and emissive ones.
  setTextureTransform(s, 2, 'specular', 0, 0.5, 0, 8, 2);
  near(placementOf(s, 2, 'specular'), compose(T(0, 0.5, 0, 8, 2), inverse([4, 0, 0, 1, 0, 0])), 1e-6, 'specular');
  setTextureTransform(s, 3, 'orm', 0.5, 0, 0, 2, 2);
  setTextureTransform(s, 3, 'emissive', 0, 0, Math.PI, -1, 1);
  assert.deepEqual(placementOf(s, 3, 'orm'), asF32(T(0.5, 0, 0, 2, 2)));
  assert.deepEqual(placementOf(s, 3, 'emissive'), asF32(T(0, 0, Math.PI, -1, 1)));
  // Refused at the call, and nothing written.
  const before = bits(s.data);
  const engineError = (re: RegExp) => (e: unknown): boolean => e instanceof EngineError && re.test(e.message);
  assert.throws(() => setTextureTransform(s, 4, 'baseColor', 0, 0, 0, 1, 1), engineError(/material 4 out of range \(the scene has 4\)/));
  assert.throws(() => setTextureTransform(s, 0.5, 'baseColor', 0, 0, 0, 1, 1), engineError(/out of range/));
  assert.throws(() => setTextureTransform(s, 0, 'albedo' as TextureSlot, 0, 0, 0, 1, 1), engineError(/unknown slot albedo/));
  assert.throws(() => setTextureTransform(s, 1, 'baseColor', 0, 0, 0, 1, 1), engineError(/material 1 \(tiled, normal animated\) does not list baseColor in animatedUv/));
  assert.throws(() => setTextureTransform(s, 0, 'orm', 0, 0, 0, 1, 1), engineError(/does not list orm/));
  assert.throws(() => setTextureTransform(s, 0, 'baseColor', 0, NaN, 0, 1, 1), engineError(/not finite/));
  assert.throws(() => setTextureTransform(s, 0, 'baseColor', 0, 0, Infinity, 1, 1), engineError(/not finite/));
  assert.deepEqual(bits(s.data), before);
});

test('a constant track writes the floats the build wrote and marks nothing; an identity track draws what the unanimated material draws', () => {
  const descs = [WATER, TILED_NORMAL, mat('rotated start', { baseColorTexture: 0, baseColorUv: T(0.5, 0.25, 0.3, 2, 1), animatedUv: ['baseColor'] })];
  const s = setOf(descs), built = bits(s.data);
  // The build-time transforms, as a game or a constant track gives them: the whole transform from the mesh's UVs.
  setTextureTransform(s, 0, 'baseColor', 0.25, 0, 0, 3, 3);
  // normalUv ∘ uvScaleOffset = [4.5, 0, 0, 4.5, 0.475, 0].
  setTextureTransform(s, 0, 'normal', 1.5 * 0.25 + 0.1, 0, 0, 4.5, 4.5);
  setTextureTransform(s, 1, 'normal', 0.5, 0, 0, 2, 2);
  setTextureTransform(s, 2, 'baseColor', 0.5, 0.25, 0.3, 2, 1);
  assert.deepEqual(bits(s.data), built, 'bit for bit');
  assert.ok(s.dirtyEnd <= s.dirtyFirst, 'nothing marked');
  // Identity: the same records (nothing folded either way) and an identity placement, which placeUv applies exactly
  // (dot((1, 0), uv) + 0 is uv.x in float arithmetic), so the base colour samples uv0 as the unanimated material does.
  const a = setOf([mat('animated', { baseColorTexture: 0, animatedUv: ['baseColor'] })]), u = setOf([mat('still', { baseColorTexture: 0 })]);
  setTextureTransform(a, 0, 'baseColor', 0, 0, 0, 1, 1);
  assert.equal(a.uvFold[0], u.uvFold[0]);
  assert.deepEqual(Array.from(a.uv), Array.from(u.uv));
  assert.deepEqual(placementOf(a, 0, 'baseColor'), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(block(a, 0, 0, 0, MATERIAL_FLOATS), block(u, 0, 0, 0, MATERIAL_FLOATS), 'the parameters');
});

test('the dirty range: one range over the blocks that changed; uploadMaterialParams writes it once and empties it', () => {
  const descs = [mat('a'), TILED_NORMAL, mat('b'), mat('c', { baseColorTexture: 0, animatedUv: ['baseColor'] }), mat('d')];
  const s = setOf(descs), n = descs.length;
  const writes: [string, number, number, number][] = [];
  const device = { queue: { writeBuffer: (b: { label: string }, offset: number, data: ArrayBuffer, dataOffset: number, size: number) => {
    assert.equal(data, s.data.buffer);
    writes.push([b.label, offset, dataOffset, size]);
  } } } as unknown as GPUDevice;
  setTextureTransform(s, 3, 'baseColor', 0.5, 0, 0, 1, 1);
  assert.deepEqual([s.dirtyFirst, s.dirtyEnd], [(REGION_BASE_PLACEMENT * n + 3) * MATERIAL_FLOATS, (REGION_BASE_PLACEMENT * n + 4) * MATERIAL_FLOATS]);
  setTextureTransform(s, 1, 'normal', 0.5, 0, 0.2, 2, 2);
  assert.deepEqual([s.dirtyFirst, s.dirtyEnd], [(REGION_PLACEMENT_A * n + 1) * MATERIAL_FLOATS, (REGION_BASE_PLACEMENT * n + 4) * MATERIAL_FLOATS]);
  assert.equal(uploadMaterialParams(device, s), (REGION_BASE_PLACEMENT * n + 4 - (REGION_PLACEMENT_A * n + 1)) * MATERIAL_FLOATS * 4);
  assert.deepEqual(writes, [['material params', (REGION_PLACEMENT_A * n + 1) * MATERIAL_FLOATS * 4, (REGION_PLACEMENT_A * n + 1) * MATERIAL_FLOATS * 4,
    (REGION_BASE_PLACEMENT * n + 4 - (REGION_PLACEMENT_A * n + 1)) * MATERIAL_FLOATS * 4]]);
  assert.equal(uploadMaterialParams(device, s), 0);
  setTextureTransform(s, 1, 'normal', 0.5, 0, 0.2, 2, 2);
  assert.equal(uploadMaterialParams(device, s), 0, 'an unchanged value uploads nothing');
  assert.equal(writes.length, 1);
  // A rotation of the normal map alone changes its frame block (region 2) too; a scroll changes only region 1.
  setTextureTransform(s, 1, 'normal', 0.75, 0, 0.2, 2, 2);
  assert.deepEqual([s.dirtyFirst, s.dirtyEnd], [(REGION_PLACEMENT_A * n + 1) * MATERIAL_FLOATS, (REGION_PLACEMENT_A * n + 2) * MATERIAL_FLOATS]);
});

test('no allocation: four slots of 64 materials moved every frame', () => {
  const descs: MaterialDesc[] = [];
  for (let i = 0; i < 64; i++) descs.push(i % 2 === 0 ? WATER : TILED_NORMAL);
  const s = setOf(descs);
  const device = { queue: { writeBuffer: () => {} } } as unknown as GPUDevice;
  const offsets: number[] = [{} as unknown as number];
  offsets.length = 0;
  for (let k = 0; k < 64; k++) offsets.push(0.001 + k / 64);
  const frame = (f: number): void => {
    for (let i = 0; i < 64; i++) {
      const o = offsets[(f + i) & 63];
      if (i % 2 === 0) setTextureTransform(s, i, 'baseColor', o, 0.5, 0, 3, 3);
      setTextureTransform(s, i, 'normal', 0.25, o, o, 4.5, 4.5);
    }
    uploadMaterialParams(device, s);
  };
  // Every byte allocated in 2 000 frames, garbage included. Until V8's optimizing compile of the path is in, the
  // tier before it boxes the doubles passed to calls it does not inline, and when that compile lands (and whether a
  // deopt sends it back once) depends on the machine's load. So the path must settle: three clean rounds in a row
  // within ten seconds. A path that allocates once optimized never gets them and fails.
  const LIMIT = 32 * 1024;
  const round = (): number => {
    const before = getHeapStatistics().total_allocated_bytes;
    for (let f = 0; f < 2000; f++) frame(f);
    return getHeapStatistics().total_allocated_bytes - before;
  };
  const deadline = performance.now() + 10_000;
  let clean = 0, rounds = 0, last = 0;
  while (clean < 3 && performance.now() < deadline) {
    last = round();
    rounds++;
    clean = last < LIMIT ? clean + 1 : 0;
  }
  assert.equal(clean, 3, `still ${last} B allocated over 2 000 frames of 96 calls after ${rounds} rounds`);
});

// ---- dynamic instances: the record's uv0 words under the per-instance UV transform and setMaterial ----

function dynamicRig(descs: MaterialDesc[]): { set: DynamicSet; materials: MaterialSet; arena: ReturnType<typeof fakeContent>['arena']; counts: ReturnType<typeof countingDevice>['counts']; device: GPUDevice } {
  const { device, counts } = countingDevice();
  const { arena } = fakeContent([1]);
  arena.meshInfo.set([2, 1, -0.5, 0.25], MI_UV0);
  const materials = setOf(descs);
  materials.bindGroupOf.set(descs.map((_, i) => i));
  (materials as { bindGroups: unknown[] }).bindGroups = descs.map(() => ({}));
  const features = createFeatureTable();
  for (const w of materials.featuresOf) featureIndex(features, w, 'm');
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 8, 8, undefined, features);
  return { set, materials, arena, counts, device };
}
const uv0Of = (set: DynamicSet, it: number): number[] => Array.from(set.records.subarray(it * INSTANCE_FLOATS + I_UV0, it * INSTANCE_FLOATS + I_UV0 + 4));
/** The vertex stage's uv0: the unorm16 value q through the record's words. */
const seen = (rec: number[], qu: number, qv: number): [number, number] => [qu * rec[0] + rec[2], qv * rec[1] + rec[3]];
const RANGE = [2, 0, 0, 1, -0.5, 0.25];

test('the per-instance UV transform on an animated material: the records carry P ∘ mesh range, the base colour samples T ∘ P; T moving writes no record', () => {
  const { set, materials, arena, counts, device } = dynamicRig([WATER]);
  const slot = spawnDynamic(set, arena, materials, 0), it = set.firstItem[slot];
  assert.deepEqual(uv0Of(set, it), [2, 1, -0.5, 0.25], 'the mesh range alone: nothing folded');
  setDynamicUvTransform(set, arena, materials, slot, 2, 0.5, 0.1, 0.3);
  const P = [2, 0, 0, 0.5, 0.1, 0.3];
  setTextureTransform(materials, 0, 'baseColor', 0.2, 0.4, 0.25, 3, 3);
  prepareDynamic(set, arena, frustum(), 0, 0, 10);
  const b0 = counts.recordBytes;
  for (const [qu, qv] of [[0, 0], [1, 0], [0, 1], [0.3, 0.8]]) {
    const want = apply(compose(T(0.2, 0.4, 0.25, 3, 3), compose(P, RANGE)), qu, qv);
    near(apply(placementOf(materials, 0, 'baseColor'), ...seen(uv0Of(set, it), qu, qv)), want, 1e-5, 'base colour UV');
  }
  const words = uv0Of(set, it);
  setTextureTransform(materials, 0, 'baseColor', 0.7, 0.1, 0, 3, 3);
  setTextureTransform(materials, 0, 'normal', 0.7, 0.1, 1, 4, 4);
  prepareDynamic(set, arena, frustum(), 0, 0, 10);
  assert.deepEqual(uv0Of(set, it), words);
  assert.equal(counts.recordBytes, b0, 'no record uploaded');
});

test('setMaterial into and out of an animated material: the uv0 words a fresh spawn of each has, the instance\'s transform kept', () => {
  const plain = mat('plain', { baseColorTexture: 0, normalTexture: 1, uvScaleOffset: [3, 3, 0.25, 0] });
  const fresh = (material: number): number[] => {
    const r = dynamicRig([plain, WATER]);
    const slot = spawnDynamic(r.set, r.arena, r.materials, 0, { materials: [material] });
    setDynamicUvTransform(r.set, r.arena, r.materials, slot, 2, 0.5, 0.1, 0.3);
    return uv0Of(r.set, r.set.firstItem[slot]);
  };
  const { set, materials, arena } = dynamicRig([plain, WATER]);
  const slot = spawnDynamic(set, arena, materials, 0, { materials: [0] }), it = set.firstItem[slot];
  setDynamicUvTransform(set, arena, materials, slot, 2, 0.5, 0.1, 0.3);
  assert.deepEqual(uv0Of(set, it), fresh(0));
  setDynamicMaterial(set, arena, materials, slot, 1, undefined, null);
  assert.deepEqual(uv0Of(set, it), fresh(1), 'into the animated material: the fold is taken out');
  assert.deepEqual(uv0Of(set, it), asF32([4, 0.5, -0.9, 0.425]), 'P ∘ mesh range');
  setDynamicMaterial(set, arena, materials, slot, 0, undefined, null);
  assert.deepEqual(uv0Of(set, it), fresh(0), 'and out of it: the fold is back');
});

// ---- a scene: statics and spawned instances of one animated material ----

function quadMesh(name: string, material: number): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-1, 0, -1], aabbMax: [1, 0.1, 1], uvMin: [0, 0], uvMax: [2, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  };
}

test('a scene: statics and spawned instances of an animated material move together, through one write of the parameter blocks per frame', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const device = fake.device()!;
    // The static records as the build writes them, and every write that reaches a buffer.
    const mapped = new Map<string, ArrayBuffer>();
    const createBuffer = device.createBuffer.bind(device);
    (device as { createBuffer: GPUDevice['createBuffer'] }).createBuffer = (d) => {
      const b = createBuffer(d) as GPUBuffer & { getMappedRange(): ArrayBuffer };
      const get = b.getMappedRange.bind(b);
      b.getMappedRange = () => { const ab = get(); mapped.set(d.label ?? '', ab); return ab; };
      return b;
    };
    const writes: [string, number, number][] = [];
    const writeBuffer = device.queue.writeBuffer.bind(device.queue);
    (device.queue as { writeBuffer: unknown }).writeBuffer = (b: GPUBuffer, offset: number, data: BufferSource, dataOffset?: number, size?: number) => {
      writes.push([b.label, offset, size ?? 0]);
      (writeBuffer as (...a: unknown[]) => void)(b, offset, data, dataOffset, size);
    };
    const image = { width: 8, height: 8, close() {} } as unknown as ImageBitmap;
    const content: SceneContent = {
      meshes: [quadMesh('pool', 0), quadMesh('floor', 1)],
      textures: [{ name: 'water', usage: 'baseColor', colorSpace: 'srgb', image }, { name: 'waves', usage: 'normal', colorSpace: 'linear', image }],
      materials: [
        mat('water', { baseColorTexture: 0, normalTexture: 1, uvScaleOffset: [3, 3, 0, 0], animatedUv: ['baseColor', 'normal'] }),
        mat('floor', { baseColorTexture: 0, uvScaleOffset: [3, 3, 0, 0] }),
        // The same texture, animated and not: groups of their own (the bit is part of the bind group's key).
        mat('fall', { baseColorTexture: 0, animatedUv: ['baseColor'] }), mat('still', { baseColorTexture: 0 }),
      ],
      statics: [
        { mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }, { mesh: 0, position: [3, 0, 0], rotation: [0, 0, 0, 1], scale: 1 },
        { mesh: 1, position: [0, -0.1, 0], rotation: [0, 0, 0, 1], scale: 4 },
      ],
      lights: [{ kind: 'spot', position: [0, 5, 2], direction: [0, -1, -0.2], color: [1, 1, 1], intensity: 50, range: 20, layer: 0, innerAngle: (Math.PI / 4) * 0.8, outerAngle: Math.PI / 4, castShadows: true }],
    };
    const scene: Scene = await engine.createScene(content, { mergeStatics: false });
    const h = scene.spawn('pool');
    const camera = engine.createCamera();
    lookAt(camera, 0, 4, 9, 0, 0, 0);
    let now = 0;
    engine.frame(scene, camera, (now += 16.7));
    // Static records: the water's carry the mesh range alone, the floor's its fold.
    const recs = new Float32Array(mapped.get('static instances')!);
    const statics = [0, 1, 2].map((k) => Array.from(recs.subarray(k * INSTANCE_FLOATS + I_UV0, k * INSTANCE_FLOATS + I_UV0 + 4)));
    assert.deepEqual(statics.filter((w) => w[0] === 2 && w[1] === 1).length, 2, 'two water statics, unfolded');
    assert.deepEqual(statics.filter((w) => w[0] === 6 && w[1] === 3).length, 1, 'the floor, folded');
    const it = scene.internal.dynamic.firstItem[scene.slotOf(h)];
    assert.deepEqual(uv0Of(scene.internal.dynamic, it), [2, 1, 0, 0], 'the spawned water, unfolded');
    // One frame with the water moved: one write of the parameter array, no record written.
    writes.length = 0;
    scene.setTextureTransform(0, 'baseColor', 0.5, 0.25, 0, 3, 3);
    scene.setTextureTransform(0, 'normal', 0.1, 0.2, 0.3, 4, 4);
    engine.frame(scene, camera, (now += 16.7));
    const params = writes.filter((w) => w[0] === 'material params');
    const n = 4, F = MATERIAL_FLOATS * 4;
    assert.deepEqual(params, [['material params', (REGION_PLACEMENT_A * n) * F, (REGION_BASE_PLACEMENT * n + 1 - REGION_PLACEMENT_A * n) * F]]);
    assert.deepEqual(writes.filter((w) => /records|instances/.test(w[0])), [], 'no instance record');
    assert.deepEqual(placementOf(scene.internal.materials, 0, 'baseColor'), asF32(T(0.5, 0.25, 0, 3, 3)));
    // A frame without a change writes no parameters; a material not marked is refused at the call.
    writes.length = 0;
    scene.setTextureTransform(0, 'baseColor', 0.5, 0.25, 0, 3, 3);
    engine.frame(scene, camera, (now += 16.7));
    assert.deepEqual(writes.filter((w) => w[0] === 'material params'), []);
    assert.throws(() => scene.setTextureTransform(1, 'baseColor', 0.5, 0, 0, 1, 1), (e: unknown) => e instanceof EngineError && /material 1 \(floor\) does not list baseColor/.test(e.message));
    assert.notEqual(scene.internal.materials.bindGroupOf[2], scene.internal.materials.bindGroupOf[3]);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

// ---- the shader ----

test('the base placement text is the text it edits, one sampling line replaced, for every combination of the other module features', () => {
  const [anchor, replacement, count] = FORWARD_BASE_UV_EDITS[0];
  assert.equal(count, 1);
  assert.ok(forwardWgsl.includes(anchor));
  assert.match(replacement, /materials\[6u \* frame\.counts\.w \+ in\.ids\.x\]/);
  const others = [MODULE_PLACED, MODULE_EXTENDED, MODULE_MORPH, MODULE_SPECULAR, MODULE_FOG, MODULE_STRETCH, MODULE_ADDITIVE];
  for (let mask = 0; mask < 1 << others.length; mask++) {
    let f = 0;
    for (let k = 0; k < others.length; k++) if (mask & (1 << k)) f |= others[k];
    const text = forwardModuleWgsl(f | MODULE_BASE_UV);
    assert.equal(text.split(replacement).length, 2, `one edit in ${forwardModuleName(f | MODULE_BASE_UV)}`);
    assert.equal(text.split(replacement).join(anchor), forwardModuleWgsl(f), forwardModuleName(f));
    assert.equal(forwardModuleName(f | MODULE_BASE_UV), `${forwardModuleName(f)}.baseuv`);
  }
  assert.equal(forwardModuleName(MODULE_BASE_UV), 'forward.baseuv');
});

test('pipelines: the bit takes its own name, module and bind-group key; a word without it keeps its pipeline', async () => {
  const pipelines = new Map<string, GPURenderPipelineDescriptor>();
  const device = {
    createShaderModule: (d: { label: string }) => ({ label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) }),
    createBindGroupLayout: (d: { label: string }) => ({ label: d.label }),
    createPipelineLayout: (d: { label: string }) => ({ label: d.label }),
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => { pipelines.set(d.label as string, d); return Promise.resolve({ label: d.label }); },
  };
  const { forward, ready } = createForwardPipelines(createPipelineCache(device as unknown as GPUDevice), 'rgba16float', 4);
  await ready;
  const word = materialFeatures(mat('fall', { unlit: true, baseColorTexture: 0, alphaMode: 'blend', animatedUv: ['baseColor'] }));
  const v = variantOf(featureIndex(forward.features, word, 'fall'), LAYOUT_STATIC, ALPHA_BLEND, 1);
  const plain = variantOf(featureIndex(forward.features, word & ~FEATURE_BASE_UV, 'fall'), LAYOUT_STATIC, ALPHA_BLEND, 1);
  await ensureForwardVariants(forward, [v, plain]);
  const d = pipelines.get((forward.pipelines[v] as unknown as { label: string }).label)!;
  assert.equal(d.label, `forward.static.blend.double.rgba16float.x4.t${TEX_BASE | UNLIT}.baseuv`);
  assert.equal((d.fragment!.module as unknown as { label: string }).label, 'forward.extended.baseuv');
  assert.equal(pipelines.get((forward.pipelines[plain] as unknown as { label: string }).label)!.label, `forward.static.blend.double.rgba16float.x4.t${TEX_BASE | UNLIT}`);
});
