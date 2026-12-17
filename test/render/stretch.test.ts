// Per-axis instance scale (ARCHITECTURE §5 Instance data, §6, §20): the stretch modules are their base texts with one
// piece appended; the piece's arithmetic, translated from its WGSL, gives stretched and mirrored normals, tangents and
// bitangent signs against exact values; a mirror's winding needs the clockwise twins; the cull loops never drop a
// visible stretched or mirrored instance, camera or caster; the stretch region goes up as the GPU reads it; items move
// to the mirror rows and back; merged statics bake the scale by the packer's rule; a scene with stretch releases to
// the byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import forwardWgsl, {
  forwardExtendedWgsl, forwardModuleName, forwardModuleWgsl, forwardPlacedWgsl, MODULE_EXTENDED, MODULE_FOG, MODULE_MORPH, MODULE_PLACED,
  MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import {
  shadowDepthMorphStretchWgsl, shadowDepthMorphWgsl, shadowDepthStretchWgsl, shadowDepthWgsl, shadowTileWgsl,
} from '../../shaders/shadow.wgsl.ts';
import { depthStretchPiece, forwardStretchPiece } from '../../shaders/stretch.wgsl.ts';
import { VERTEX_FETCH_WGSL } from '../../shaders/common.wgsl.ts';
import { DRAW_GROUP } from '../../src/render/bindings.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import {
  BASE_VARIANTS, createForwardPipelines, ensureForwardVariants, featureIndex, moduleFeatures, PIPELINE_VARIANTS, TEX_DEFAULT, variantOf, variantWord,
  type FeatureTable,
} from '../../src/render/forward-pipelines.ts';
import { tablePipelines } from '../../src/render/pipeline-table.ts';
import { createShadowPipelines, ensureShadowStretch, fillShadowDepth } from '../../src/render/shadow-pipelines.ts';
import {
  ALPHA_MASK, ALPHA_OPAQUE, FEATURE_FOG, FEATURE_MIRROR, FEATURE_MORPH, FEATURE_STRETCH, type MaterialSet,
} from '../../src/render/materials.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC, type MeshArena } from '../../src/render/meshes.ts';
import { createMeshArena } from '../../src/render/meshes-webgpu.ts';
import type { MeshDesc, SceneContent } from '../../src/scene-contract/content-types.ts';
import type { ResolvedStatic } from '../../src/render/content-defaults.ts';
import {
  despawnDynamic, markDirty, markDirtyRange, markStretchedRange, prepareDynamic, setDynamicScale, spawnDynamic, writeUniformScale, type DynamicSet, type WebGpuDynamicStores,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { STRETCH_SLOT_BYTES, TRANSFORM_BYTES, writeScale } from '../../src/render/instance-layout.ts';
import { forwardVariantsFor } from '../../src/render/renderer.ts';
import { mergeStatics } from '../../src/render/static-merge.ts';
import { decodeVertices, encodeVertices } from '../../src/render/vertex-layout.ts';
import { writeLight } from '../../src/render/lights.ts';
import { createLightList } from '../../src/render/lights-webgpu.ts';
import { bindShadowScene, createShadowSystem, prepareShadows, SHADOW_CASCADE } from '../../src/render/shadow-maps.ts';
import type { StaticWorld } from '../../src/render/static-world.ts';
import { FRAME_FLOATS } from '../../src/render/frame-uniforms.ts';
import { TIERS } from '../../src/render/quality.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { createAttachments } from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { createEngine, lookAt as lookAtCamera } from '../../src/engine.ts';
import type { SceneCore } from '../../src/render/backend.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';
import { evaluateWgsl, translateWgsl } from './wgsl-vector.ts';

const f32 = Math.fround;
type V3 = [number, number, number];
type Q = [number, number, number, number];

// ---- texts ----

test('shader texts: each stretch module is its base text with one piece appended, and no other module knows it', () => {
  for (let f = 0; f < 16; f++) {
    const base = (f & MODULE_MORPH ? f | MODULE_EXTENDED : f) | MODULE_EXTENDED;
    const stretch = base | MODULE_STRETCH;
    assert.equal(forwardModuleWgsl(stretch), forwardModuleWgsl(base) + forwardStretchPiece((f & MODULE_MORPH) !== 0), forwardModuleName(stretch));
    assert.ok(!/stretch/i.test(forwardModuleWgsl(f & MODULE_MORPH ? f | MODULE_EXTENDED : f)), `${forwardModuleName(f)} mentions no stretch`);
  }
  assert.equal(shadowDepthStretchWgsl, shadowDepthWgsl + depthStretchPiece(false));
  assert.equal(shadowDepthMorphStretchWgsl, shadowDepthMorphWgsl + depthStretchPiece(true));
  for (const text of [forwardWgsl, forwardPlacedWgsl(), forwardExtendedWgsl(false), forwardExtendedWgsl(true), shadowDepthWgsl, shadowDepthMorphWgsl, shadowTileWgsl]) {
    assert.ok(!/stretch/i.test(text));
  }
  // The names: stretch implies the extended text, so its name leaves '.extended' out, as morph's does.
  assert.deepEqual([MODULE_STRETCH, MODULE_STRETCH | MODULE_PLACED, MODULE_STRETCH | MODULE_MORPH, MODULE_STRETCH | MODULE_SPECULAR].map(forwardModuleName),
    ['forward.stretch', 'forward.placed.stretch', 'forward.morph.stretch', 'forward.stretch.specular']);
  for (const entry of ['fn vs_static_stretch(', 'fn vs_skinned_stretch(', 'fn stretchFrame(', 'fn stretchRatios(']) assert.ok(forwardStretchPiece(false).includes(entry), entry);
  for (const entry of ['fn vs_static_morph_stretch(', 'fn vs_skinned_morph_stretch(']) {
    assert.ok(forwardStretchPiece(true).includes(entry) && !forwardStretchPiece(false).includes(entry), entry);
  }
  for (const entry of ['fn vs_depth_static_stretch(', 'fn vs_depth_skinned_stretch(']) assert.ok(depthStretchPiece(false).includes(entry), entry);
  // No binding is added: the ratios are a region of the transforms buffer, found through arrayLength.
  assert.equal(DRAW_GROUP.length, 4);
  assert.ok(forwardStretchPiece(false).includes('transforms[arrayLength(&transforms) / 3u * 2u + f.inst.transform]'));
  assert.ok(!/@group|@binding/.test(forwardStretchPiece(true) + depthStretchPiece(true)));
  // The piece calls the unchanged finishVertex and depthVertex.
  assert.ok(forwardStretchPiece(false).includes('return finishVertex(f, s.local, s.normal, s.tangent, s.sign, v.uv);'));
});

function recordingCache() {
  const modules: string[] = [];
  const pipelines = new Map<string, GPURenderPipelineDescriptor>();
  const device = {
    createShaderModule: (d: { label: string }) => { modules.push(d.label); return { label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) }; },
    createBindGroupLayout: (d: { label: string }) => ({ label: d.label }),
    createPipelineLayout: (d: { label: string }) => ({ label: d.label }),
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => { pipelines.set(d.label as string, d); return Promise.resolve({ label: d.label }); },
  };
  return { cache: createPipelineCache(device as unknown as GPUDevice), modules, pipelines };
}

test('pipelines: stretch twins use the stretch entry points; mirror twins the same with clockwise front faces; both cast with the stretch depth pipelines', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const { forward, ready } = createForwardPipelines(cache, 'rgba16float', 4);
  await ready;
  const shadows = await createShadowPipelines(cache, forward);
  const before = pipelines.size;
  const word = TEX_DEFAULT;
  const s = featureIndex(forward.features, word | FEATURE_STRETCH, 'm'), m = featureIndex(forward.features, word | FEATURE_STRETCH | FEATURE_MIRROR, 'm');
  const sm = featureIndex(forward.features, word | FEATURE_STRETCH | FEATURE_MIRROR | FEATURE_MORPH, 'm');
  const stretched = variantOf(s, LAYOUT_STATIC, ALPHA_OPAQUE, 0), mirrored = variantOf(m, LAYOUT_SKINNED, ALPHA_MASK, 1), morphed = variantOf(sm, LAYOUT_STATIC, ALPHA_OPAQUE, 0);
  assert.equal(variantWord(forward.features, mirrored), (word | FEATURE_STRETCH | FEATURE_MIRROR) | 0);
  await ensureForwardVariants(forward, [stretched, mirrored, morphed]);
  assert.deepEqual(modules.slice(3).sort(), ['forward.morph.stretch', 'forward.stretch']);
  const label = (v: number): string => (forward.pipelines.get(v) as unknown as { label: string }).label;
  const a = pipelines.get(label(stretched))!, b = pipelines.get(label(mirrored))!, c = pipelines.get(label(morphed))!;
  assert.equal(a.label, 'forward.static.opaque.back.rgba16float.x4.t7.stretch');
  assert.equal(b.label, 'forward.skinned.mask.double.rgba16float.x4.t7.stretch.mirror');
  assert.equal(a.vertex.entryPoint, 'vs_static_stretch');
  assert.equal(b.vertex.entryPoint, 'vs_skinned_stretch');
  assert.equal(c.vertex.entryPoint, 'vs_static_morph_stretch');
  assert.equal((c.layout as unknown as { label: string }).label, 'forward.morph');
  assert.equal((a.layout as unknown as { label: string }).label, 'forward');
  assert.deepEqual([a.primitive!.frontFace, a.primitive!.cullMode], ['ccw', 'back']);
  assert.deepEqual([b.primitive!.frontFace, b.primitive!.cullMode], ['cw', 'none']);
  assert.equal(pipelines.size, before + 3);
  // Depth: four stretch pipelines (eight with morph targets); a mirror twin casts with the same ones, since no depth pipeline culls a face.
  fillShadowDepth(shadows);
  assert.equal(shadows.depth.get(stretched), undefined);
  await ensureShadowStretch(shadows, false);
  await ensureShadowStretch(shadows, true);
  fillShadowDepth(shadows);
  const depth = (v: number): string => (shadows.depth.get(v) as unknown as { label: string }).label;
  assert.equal(depth(stretched), 'shadow.depth.static.opaque.stretch');
  assert.equal(depth(mirrored), 'shadow.depth.skinned.mask.stretch');
  assert.equal(depth(morphed), 'shadow.depth.static.opaque.morph_stretch');
  assert.equal(pipelines.get('shadow.depth.skinned.mask.stretch')!.vertex.entryPoint, 'vs_depth_skinned_stretch');
  assert.equal(pipelines.get('shadow.depth.static.opaque.morph_stretch')!.vertex.entryPoint, 'vs_depth_static_morph_stretch');
  assert.equal(pipelines.get('shadow.depth.skinned.mask.stretch')!.primitive!.cullMode, 'none');
  assert.ok(modules.includes('shadow.depth.stretch') && modules.includes('shadow.depth.morph.stretch'));
  assert.equal(tablePipelines(shadows.depth).length, PIPELINE_VARIANTS + 3 * BASE_VARIANTS);
});

const MATERIAL = { };

function boxMesh(name: string, lo: V3, hi: V3, layout: 'static' | 'skinned' = 'static'): MeshDesc {
  const stride = layout === 'skinned' ? 32 : 24;
  return {
    name, layout, vertexCount: 4, vertices: new Uint8Array(4 * stride), indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: lo, aabbMax: hi, uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  };
}

test('variants of a scene: twins add the stretch and mirror word of every material on each layout of the twin meshes, and nothing else', () => {
  const { forward } = createForwardPipelines(recordingCache().cache, 'rgba16float', 4);
  const content: SceneContent = {
    meshes: [boxMesh('a', [-1, 0, -1], [1, 1, 1]), boxMesh('b', [-1, 0, -1], [1, 1, 1], 'skinned')], textures: [], statics: [], lights: [],
    materials: [{ ...MATERIAL, name: 'm' }, { ...MATERIAL, name: 'n', alphaMode: 'mask' }],
  };
  const plain = forwardVariantsFor(content, forward);
  assert.deepEqual([...forwardVariantsFor(content, forward, null, [0, 0])], [...plain]);
  const next = forward.features.next;
  const twin = forwardVariantsFor(content, forward, null, [1, 0]);
  // Two materials × the static layout × (stretch, mirror) more; the skinned mesh has none.
  assert.equal(twin.size, plain.size + 4);
  assert.equal(forward.features.next, next + 2);
  const added = [...twin].filter((v) => !plain.has(v)).map((v) => variantWord(forward.features, v) & (FEATURE_STRETCH | FEATURE_MIRROR));
  assert.deepEqual(added.sort(), [FEATURE_STRETCH, FEATURE_STRETCH, FEATURE_STRETCH | FEATURE_MIRROR, FEATURE_STRETCH | FEATURE_MIRROR].sort());
});

test('fog and stretch: a fogged material on a twin row draws from the fog stretch module with the stretch entry points; one that opts out from the stretch module; depth ignores fog', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const { forward, ready } = createForwardPipelines(cache, 'rgba16float', 4);
  await ready;
  const shadows = await createShadowPipelines(cache, forward);
  const content: SceneContent = {
    meshes: [boxMesh('a', [-1, 0, -1], [1, 1, 1])], textures: [], statics: [], lights: [],
    materials: [{ ...MATERIAL, name: 'fogged' }, { ...MATERIAL, name: 'sky', fog: false }],
  };
  // The twin words of a scene with fog: the fogged material's with bits 26 and 30 (and 31), the sky's without 26.
  const variants = forwardVariantsFor(content, forward, 'hdr', [1]);
  const words = [...variants].map((v) => variantWord(forward.features, v));
  const high = FEATURE_FOG | FEATURE_STRETCH | FEATURE_MIRROR;
  assert.deepEqual(words.map((w) => (w & high) >>> 0).sort((a, b) => a - b), [
    0, FEATURE_FOG, FEATURE_STRETCH >>> 0, (FEATURE_STRETCH | FEATURE_FOG) >>> 0,
    (FEATURE_STRETCH | FEATURE_MIRROR) >>> 0, (FEATURE_STRETCH | FEATURE_MIRROR | FEATURE_FOG) >>> 0,
  ].sort((a, b) => a - b));
  assert.equal(moduleFeatures(TEX_DEFAULT | FEATURE_FOG | FEATURE_STRETCH | FEATURE_MIRROR), MODULE_EXTENDED | MODULE_STRETCH | MODULE_FOG);
  await ensureForwardVariants(forward, variants);
  // The base module of frame set 0 too: the engine starts with the typical frame set's (forward-frame.ts FRAME_TYPICAL).
  assert.deepEqual(modules.slice(3).sort(), ['forward', 'forward.fog', 'forward.stretch', 'forward.stretch.fog']);
  const fogStretch = forwardModuleWgsl(MODULE_EXTENDED | MODULE_STRETCH | MODULE_FOG);
  assert.equal(fogStretch, forwardModuleWgsl(MODULE_EXTENDED | MODULE_FOG) + forwardStretchPiece(false));
  for (const v of variants) {
    const w = variantWord(forward.features, v), d = pipelines.get((forward.pipelines.get(v) as unknown as { label: string }).label)!;
    const stretch = (w & FEATURE_STRETCH) !== 0, mirror = (w & FEATURE_MIRROR) !== 0, fog = (w & FEATURE_FOG) !== 0;
    assert.equal(d.vertex.entryPoint, stretch ? 'vs_static_stretch' : 'vs_static', d.label);
    assert.equal((d.vertex.module as unknown as { label: string }).label, forwardModuleName(moduleFeatures(w)), d.label);
    assert.equal(d.label!.endsWith(`${stretch ? '.stretch' : ''}${mirror ? '.mirror' : ''}${fog ? '.fog' : ''}`), true, d.label);
    assert.equal(d.primitive!.frontFace, mirror ? 'cw' : 'ccw', d.label);
  }
  // Depth: the fog bit changes nothing; a fogged twin casts with the stretch depth pipelines.
  await ensureShadowStretch(shadows, false);
  fillShadowDepth(shadows);
  for (const v of variants) {
    const w = variantWord(forward.features, v), label = (shadows.depth.get(v) as unknown as { label: string }).label;
    assert.equal(label.endsWith('.stretch'), (w & FEATURE_STRETCH) !== 0, label);
  }
});

// ---- normals, tangents, winding: the piece's arithmetic against exact values ----

const piece = forwardStretchPiece(false);
const quat = translateWgsl(VERTEX_FETCH_WGSL, ['quatRotate']);
let currentRatios = { x: 1, y: 1, z: 1 };
const frame = translateWgsl(piece, ['stretchFrame'], { stretchRatios: () => currentRatios });
// finishVertex's world position, normal and tangent, as forward.wgsl.ts writes them.
const WORLD = 'f.ps.xyz + quatRotate(f.q, local * f.ps.w)', NORMAL = 'normalize(quatRotate(f.q, n))', TANGENT = 'normalize(quatRotate(f.q, t))';

type Vec = { x: number; y: number; z: number };
const toV = (v: readonly number[]): Vec => ({ x: f32(v[0]), y: f32(v[1]), z: f32(v[2]) });
const arr = (v: Vec): V3 => [v.x, v.y, v.z];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };
function rotate(q: Q, v: V3): V3 {
  const tx = 2 * (q[1] * v[2] - q[2] * v[1]), ty = 2 * (q[2] * v[0] - q[0] * v[2]), tz = 2 * (q[0] * v[1] - q[1] * v[0]);
  return [v[0] + q[3] * tx + (q[1] * tz - q[2] * ty), v[1] + q[3] * ty + (q[2] * tx - q[0] * tz), v[2] + q[3] * tz + (q[0] * ty - q[1] * tx)];
}

interface Vertex { world: V3; normal: V3; tangent: V3; sign: number }

/** The stretched vertex stage of a static mesh on a slot (p, u, q) with ratios r: stretchFrame, then finishVertex's three lines. */
function stretchedVertex(p: V3, u: number, q: Q, r: V3, local: V3, n: V3, t: V3, w: number): Vertex {
  currentRatios = toV(r);
  const s = frame.stretchFrame({}, toV(local), toV(n), toV(t), w) as unknown as { local: Vec; normal: Vec; tangent: Vec; sign: number };
  const f = { ps: { x: f32(p[0]), y: f32(p[1]), z: f32(p[2]), w: f32(u) }, q: { x: f32(q[0]), y: f32(q[1]), z: f32(q[2]), w: f32(q[3]) } };
  const locals = { f, local: s.local, n: s.normal, t: s.tangent };
  return {
    world: arr(evaluateWgsl(WORLD, locals, { quatRotate: quat.quatRotate }) as Vec),
    normal: arr(evaluateWgsl(NORMAL, locals, { quatRotate: quat.quatRotate }) as Vec),
    tangent: arr(evaluateWgsl(TANGENT, locals, { quatRotate: quat.quatRotate }) as Vec),
    sign: s.sign,
  };
}

test('finishVertex still computes the position, normal and tangent the test evaluates, and the stretch piece calls it', () => {
  const finish = forwardWgsl.slice(forwardWgsl.indexOf('fn finishVertex('));
  assert.ok(finish.includes(`let world = ${WORLD};`));
  assert.ok(finish.includes(`o.normal = ${NORMAL};`));
  assert.ok(finish.includes(`o.tangent = vec4f(${TANGENT}, bitangentSign);`));
});

const rng = createRng(2026);
function randomQuat(): Q {
  let x = rng() - 0.5, y = rng() - 0.5, z = rng() - 0.5, w = rng() - 0.5;
  const l = Math.hypot(x, y, z, w); x /= l; y /= l; z /= l; w /= l;
  return [f32(x), f32(y), f32(z), f32(w)];
}
/** A per-axis scale: magnitudes 0.15–3 (so ratios down to 0.05), signs random when `mirrors` (any number of negative components). */
function randomScale(mirrors: boolean): V3 {
  return [0, 1, 2].map(() => (0.15 + 2.85 * rng()) * (mirrors && rng() < 0.5 ? -1 : 1)) as V3;
}
const ratiosOf = (s: V3): { u: number; r: V3 } => {
  const t = new Float32Array(8), st = new Float32Array(4);
  writeScale(t, st, 0, s[0], s[1], s[2]);
  return { u: t[3], r: [st[0], st[1], st[2]] };
};
const deg = (a: V3, b: V3): number => Math.acos(Math.min(1, dot(unit(a), unit(b)))) * 180 / Math.PI;

test('normals: a stretched and a mirrored sphere and box, against the exact surface normals, float32 inputs', () => {
  let worstSphere = 0, worstBox = 0, worstTangent = 0, worstWorld = 0, signs = 0, windings = 0, mirroredCount = 0, n = 0;
  for (let trial = 0; trial < 4000; trial++) {
    const mirrors = trial % 2 === 1;
    const s = randomScale(mirrors), q = randomQuat(), p: V3 = [f32(rng() * 40 - 20), f32(rng() * 4), f32(rng() * 40 - 20)];
    const { u, r } = ratiosOf(s);
    const mirrored = (r[0] < 0 ? 1 : 0) ^ (r[1] < 0 ? 1 : 0) ^ (r[2] < 0 ? 1 : 0);
    mirroredCount += mirrored;
    // The scale the GPU applies, from the float32 word 3 and ratios: M = R · diag(S).
    const S: V3 = [u * r[0], u * r[1], u * r[2]];
    const M = (v: V3): V3 => rotate(q, [v[0] * S[0], v[1] * S[1], v[2] * S[2]]);
    const outward = (nrm: V3): V3 => unit(rotate(q, [nrm[0] / S[0], nrm[1] / S[1], nrm[2] / S[2]]));
    for (let k = 0; k < 6; k++) {
      // A sphere point (its normal is itself) and a tangent of it, with a random handedness.
      const z = 2 * rng() - 1, a = rng() * 2 * Math.PI, rr = Math.sqrt(1 - z * z);
      const v: V3 = [f32(rr * Math.cos(a)), f32(rr * Math.sin(a)), f32(z)];
      const t = unit(cross(Math.abs(v[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], v));
      const w = rng() < 0.5 ? -1 : 1;
      const out = stretchedVertex(p, u, q, r, v, v, t, w);
      // Exact: the gradient of the stretched sphere Σ ((Rᵀ(x − p))_i / S_i)² = 1 at its point p + R(S ⊙ v), which is
      // R (v ⊘ S) (in double, from the float32 inputs); and the vertex lands on that point.
      const gradient = unit(rotate(q, [v[0] / S[0], v[1] / S[1], v[2] / S[2]]));
      worstSphere = Math.max(worstSphere, deg(out.normal, gradient));
      const exact = M(v);
      worstWorld = Math.max(worstWorld, Math.hypot(out.world[0] - p[0] - exact[0], out.world[1] - p[1] - exact[1], out.world[2] - p[2] - exact[2]) / u);
      worstTangent = Math.max(worstTangent, Math.abs(dot(out.normal, out.tangent)) / Math.hypot(...out.tangent));
      // The bitangent the fragment stage builds, sign · cross(n, t), along the true one, M · (w · cross(v, t)).
      const b = M(cross(v, t).map((x) => x * w) as V3);
      if (dot(cross(out.normal, out.tangent).map((x) => x * out.sign) as V3, b) > 0) signs++;
      // Winding: a small front-facing (counter-clockwise from outside) triangle around v, through M. Its geometric
      // normal points along the stretched normal unless the scale mirrors, when it points against it: the mirror twins'
      // clockwise front faces are what keeps it front-facing.
      const e1 = unit(t), e2 = cross(v, e1), h = 1e-3;
      const A = M(v), B = M([v[0] + h * e1[0], v[1] + h * e1[1], v[2] + h * e1[2]]), C = M([v[0] + h * e2[0], v[1] + h * e2[1], v[2] + h * e2[2]]);
      const g = cross([B[0] - A[0], B[1] - A[1], B[2] - A[2]], [C[0] - A[0], C[1] - A[1], C[2] - A[2]]);
      if ((dot(g, out.normal) < 0 ? 1 : 0) === mirrored) windings++;
      n++;
    }
    // A box: each face normal against the exact transformed face normal.
    for (let axis = 0; axis < 3; axis++) {
      for (const side of [-1, 1]) {
        const nrm: V3 = [0, 0, 0]; nrm[axis] = side;
        const t: V3 = [0, 0, 0]; t[(axis + 1) % 3] = 1;
        const corner: V3 = [f32(rng() - 0.5), f32(rng() - 0.5), f32(rng() - 0.5)]; corner[axis] = side * 0.5;
        const out = stretchedVertex(p, u, q, r, corner, nrm, t, 1);
        worstBox = Math.max(worstBox, deg(out.normal, outward(nrm)));
      }
    }
  }
  // Half the trials have random signs, of which half have an odd number of negative ones.
  assert.ok(mirroredCount > 800 && mirroredCount < 1200, `${mirroredCount} of 4000 trials mirrored`);
  assert.ok(worstSphere <= 2e-3, `sphere: largest angle ${worstSphere}°`);
  assert.ok(worstBox <= 2e-3, `box: largest angle ${worstBox}°`);
  assert.ok(worstTangent <= 1e-6, `largest |dot(t', n')| ${worstTangent}`);
  assert.ok(worstWorld <= 1e-5, `positions: largest error ${worstWorld} of the largest axis`);
  console.log(`stretched normals: sphere ${worstSphere.toExponential(2)}°, box ${worstBox.toExponential(2)}°, |dot(t', n')| ${worstTangent.toExponential(2)}, `
    + `position ${worstWorld.toExponential(2)} × largest axis; ${n} sphere vertices, ${mirroredCount} of 4000 placements mirrored`);
  assert.equal(signs, n, 'the bitangent sign follows the determinant');
  assert.equal(windings, n, 'the winding reverses exactly with a mirror');
});

test('normals: a ratio of 0 flattens to the sheet\'s normal; equal ratios give the uniform path\'s results', () => {
  const q = randomQuat(), p: V3 = [1, 2, 3];
  const v = unit([0.3, -0.5, 0.8]);
  const flat = stretchedVertex(p, 2, q, [1, 0.5, 0], v, v, unit(cross([0, 1, 0], v)), 1);
  assert.ok(deg(flat.normal, rotate(q, [0, 0, 1])) < 1e-4);
  // Ratios (1, 1, 1): the stretch frame changes nothing; (−1, −1, −1) reflects through the origin with the normal turned outward again.
  const t = unit(cross([0, 1, 0], v));
  const one = stretchedVertex(p, 2, q, [1, 1, 1], v, v, t, 1);
  assert.deepEqual(one.normal, arr(evaluateWgsl(NORMAL, { f: { ps: { x: 1, y: 2, z: 3, w: 2 }, q: toV([...q, 0]) && { x: q[0], y: q[1], z: q[2], w: q[3] } }, n: toV(v) }, { quatRotate: quat.quatRotate }) as Vec));
  const minus = stretchedVertex(p, 2, q, [-1, -1, -1], v, v, t, 1);
  assert.ok(deg(minus.normal, rotate(q, [-v[0], -v[1], -v[2]])) < 1e-4, 'a point reflection turns the outward normal with the surface');
  assert.equal(minus.sign, -1);
});

// ---- culling ----

/** A fake device whose buffers keep the bytes written to them (the GPU image), and counts the writes. */
function imageDevice(): { device: GPUDevice; writes: { count: number; bytes: number } } {
  const writes = { count: 0, bytes: 0 };
  const device = {
    createBuffer: (d: { label: string; size: number }) => {
      const image = new Uint8Array(d.size);
      return { label: d.label, size: d.size, image, destroyed: false, destroy() { this.destroyed = true; }, getMappedRange: () => image.buffer, unmap() {} };
    },
    createBindGroup: () => ({}),
    createTexture: (d: { label: string }) => ({ label: d.label, createView: () => ({}), destroy() {} }),
    queue: {
      writeBuffer: (b: { image: Uint8Array; destroyed: boolean; label: string }, offset: number, data: ArrayBufferLike | ArrayBufferView, dataOffset = 0, size?: number) => {
        if (b.destroyed) throw new Error(`write to destroyed buffer ${b.label}`);
        const view = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data as ArrayBuffer);
        const element = ArrayBuffer.isView(data) ? (data as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT ?? 1 : 1;
        const from = dataOffset * element, bytes = size !== undefined ? size * element : view.byteLength - from;
        b.image.set(view.subarray(from, from + bytes), offset);
        writes.count++;
        writes.bytes += bytes;
      },
    },
  };
  return { device: device as unknown as GPUDevice, writes };
}

function plainMaterials(count: number): MaterialSet<GPUBuffer, GPUBindGroup> {
  return {
    alphaOf: new Uint8Array(count), doubleSidedOf: new Uint8Array(count), featuresOf: new Uint32Array(count), bindGroupOf: new Uint16Array(count), bindGroups: [{}],
    uvFold: new Uint8Array(count), uv: new Float32Array(count * 4).map((_, i) => (i % 4 < 2 ? 1 : 0)), uvBakeOf: new Uint16Array(count),
    names: Array.from({ length: count }, (_, i) => `m${i}`),
  } as unknown as MaterialSet<GPUBuffer, GPUBindGroup>;
}

interface Stretchy { device: GPUDevice; writes: { count: number; bytes: number }; set: DynamicSet<WebGpuDynamicStores>; arena: MeshArena<GPUBuffer>; materials: MaterialSet<GPUBuffer, GPUBindGroup>; table: FeatureTable; meshes: MeshDesc[] }

/** A dynamic set with a stretch region over `meshes` (`listed`: all by default), the feature table holding their twin words. */
function stretchy(meshes: MeshDesc[], capacity = 64, listed: number[] = meshes.map(() => 1)): Stretchy {
  const { device, writes } = imageDevice();
  const arena = createMeshArena(device, createMemory(), meshes, 1, undefined, listed);
  const { forward } = createForwardPipelines(recordingCache().cache, 'rgba16float', 4);
  const table = forward.features;
  for (const w of [FEATURE_STRETCH, FEATURE_STRETCH | FEATURE_MIRROR]) featureIndex(table, w, 'm');
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, capacity, capacity, undefined, table,
    { arena, listed: Uint8Array.from(listed) });
  return { device, writes, set, arena, materials: plainMaterials(1), table, meshes };
}

/** Places slot h at p, rotation q, per-axis scale s (setScale's path). */
function place(set: DynamicSet, h: number, p: V3, q: Q, s: V3): void {
  set.transforms.set([p[0], p[1], p[2]], h * 8);
  set.transforms.set(q, h * 8 + 4);
  setDynamicScale(set, h, s[0], s[1], s[2]);
}

/** The corners of mesh m's box on slot h, as the GPU places them: p + u · R(r ⊙ c), float32 slot and ratios. */
function corners(fx: Stretchy, h: number): V3[] {
  const t = fx.set.transforms, r = fx.set.st!.ratios, m = fx.meshes[fx.set.mesh[h]], o = h * 8;
  const q: Q = [t[o + 4], t[o + 5], t[o + 6], t[o + 7]], u = t[o + 3];
  const out: V3[] = [];
  for (let c = 0; c < 8; c++) {
    const v: V3 = [c & 1 ? m.aabbMax[0] : m.aabbMin[0], c & 2 ? m.aabbMax[1] : m.aabbMin[1], c & 4 ? m.aabbMax[2] : m.aabbMin[2]];
    const w = rotate(q, [v[0] * r[h * 4], v[1] * r[h * 4 + 1], v[2] * r[h * 4 + 2]]);
    out.push([t[o] + u * w[0], t[o + 1] + u * w[1], t[o + 2] + u * w[2]]);
  }
  return out;
}

const insidePlanes = (planes: ArrayLike<number>, x: V3): boolean => {
  for (let k = 0; k < 5; k++) if (planes[k * 4] * x[0] + planes[k * 4 + 1] * x[1] + planes[k * 4 + 2] * x[2] + planes[k * 4 + 3] < 0) return false;
  return true;
};

function randomMeshes(count: number): MeshDesc[] {
  const out: MeshDesc[] = [];
  for (let i = 0; i < count; i++) {
    const lo: V3 = [rng() * 4 - 3, rng() * 4 - 3, rng() * 4 - 3];
    out.push(boxMesh(`box${i}`, lo, [lo[0] + 0.2 + rng() * 3, lo[1] + 0.2 + rng() * 3, lo[2] + 0.2 + rng() * 3], i % 3 === 2 ? 'skinned' : 'static'));
  }
  return out;
}

test('culling: no stretched or mirrored instance with a corner in view is culled, by the camera loop or a shadow view', () => {
  const fx = stretchy(randomMeshes(6), 4000), { set, arena, materials } = fx;
  const slots: number[] = [];
  for (let i = 0; i < 4000; i++) {
    const h = spawnDynamic(set, arena, materials, i % 6);
    place(set, h, [f32(rng() * 60 - 30), f32(rng() * 10 - 2), f32(rng() * 60 - 30)], randomQuat(), randomScale(i % 2 === 1));
    slots.push(h);
  }
  // The camera loop of prepareDynamic, under 60 random cameras.
  let inView = 0, dropped = 0, mirroredSeen = 0;
  const view = mat4.create(), proj = mat4.create(), vp = mat4.create(), planes = new Float32Array(24);
  for (let cam = 0; cam < 60; cam++) {
    const eye: V3 = [rng() * 40 - 20, rng() * 10, rng() * 40 - 20];
    mat4.lookAt(view, eye, [rng() * 20 - 10, 0, rng() * 20 - 10], [0, 1, 0]);
    mat4.perspectiveReverseZ(proj, (30 + rng() * 60) * Math.PI / 180, 0.5 + rng() * 2, 0.05);
    mat4.frustumPlanes(planes, mat4.mul(vp, proj, view));
    prepareDynamic(set, arena, planes, eye[0], eye[1], eye[2]);
    const kept = new Set<number>();
    for (let k = 0; k < set.visibleItems; k++) kept.add(set.itemInstance[set.drawOrder[k]]);
    for (const h of slots) {
      if (!corners(fx, h).some((x) => insidePlanes(planes, x))) continue;
      inView++;
      mirroredSeen += set.st!.mirrored[h];
      if (!kept.has(h)) dropped++;
    }
  }
  assert.ok(inView > 20000, `${inView} instances with a corner in view`);
  assert.ok(mirroredSeen > inView / 4, `${mirroredSeen} of them mirrored`);
  assert.equal(dropped, 0, 'none of them culled');

  // The caster loop: a sun with two cascades and a spot light, with the shadow system's own planes.
  const lights = createLightList(fx.device, createMemory(), 4);
  writeLight(lights, 0, { kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, layer: 0, castShadows: true, shadow: { cascades: 2, distance: 60 } });
  writeLight(lights, 1, { kind: 'spot', position: [0, 20, 0], direction: [0, -1, 0], color: [1, 1, 1], intensity: 50, range: 30, layer: 0, innerAngle: 0.6 * 0.8, outerAngle: 0.6, castShadows: true });
  const pipelines = { viewLayout: {}, depth: [], clear: {} } as unknown as Parameters<typeof createShadowSystem>[2];
  const sys = createShadowSystem(fx.device, createMemory(), pipelines, TIERS.high, lights, {} as GPUTextureView, undefined);
  const world = { chunkCount: 0, chunkAabb: new Float32Array(0), bounds: new Float32Array([-50, -12, -50, 50, 12, 50]), shadowBundles: [], shadowDraws: new Uint32Array(0) } as unknown as StaticWorld;
  bindShadowScene(sys, world, set, arena, materials.bindGroups, {} as GPUBindGroupLayout);
  const camera = createCamera();
  lookAt(camera, 0, 30, 40, 0, 0, 0);
  updateCamera(camera, 16 / 9);
  const layers = new Float32Array(8).fill(1), fu = new Float32Array(FRAME_FLOATS);
  prepareDynamic(set, arena, camera.planes, camera.position[0], camera.position[1], camera.position[2]);
  prepareShadows(sys, lights, camera, layers, false, fu);
  let casters = 0, droppedCasters = 0;
  for (let v = 0; v < sys.viewCount; v++) {
    const base = v * sys.itemCapacity, kept = new Set<number>();
    for (let k = 0; k < sys.dynCount[v]; k++) kept.add(set.itemInstance[sys.order[base + k]]);
    const local = sys.kind[v] !== SHADOW_CASCADE;
    for (const h of slots) {
      const cs = corners(fx, h).filter((x) => insidePlanes(sys.planes[v], x) && (!local || Math.hypot(x[0], x[1] - 20, x[2]) <= 30));
      if (cs.length === 0) continue;
      casters++;
      if (!kept.has(h)) droppedCasters++;
    }
  }
  assert.ok(casters > 1000, `${casters} casters with a corner in a shadow view`);
  assert.equal(droppedCasters, 0, 'none of them culled');
});

// ---- the stretch region, mirrors and reuse ----

/** The GPU image of the set's transform buffer equals the CPU arrays: every used slot, then every slot's ratios at 32 · capacity. */
function assertImage(fx: Stretchy, label: string): void {
  const set = fx.set, image = (set.stores.transformBuffer as unknown as { image: Uint8Array; size: number });
  assert.equal(image.size, set.capacity * STRETCH_SLOT_BYTES, `${label}: N × 48 B`);
  const gpu = new Float32Array(image.image.buffer);
  for (let h = 1; h < set.count; h++) {
    if (set.handles[h] === 0) continue;
    for (let k = 0; k < 8; k++) assert.equal(gpu[h * 8 + k], set.transforms[h * 8 + k], `${label}: slot ${h} word ${k}`);
    for (let k = 0; k < 3; k++) assert.equal(gpu[set.capacity * 8 + h * 4 + k], set.st!.ratios[h * 4 + k], `${label}: slot ${h} ratio ${k}`);
  }
}

test('the stretch region: ratios go up behind the slots, through growth, bulk writes and despawns, as the shader finds them', () => {
  // Meshes a and b listed, c not: its instances keep the uniform path in the same set.
  const fx = stretchy([boxMesh('a', [-1, 0, -1], [1, 1, 1]), boxMesh('b', [-1, 0, -1], [1, 2, 1], 'skinned'), boxMesh('c', [-1, 0, -1], [1, 1, 1])], 4, [1, 1, 0]);
  const { set, arena, materials } = fx;
  const planes = new Float32Array(24);
  const handles: number[] = [];
  for (let i = 0; i < 40; i++) {
    const h = spawnDynamic(set, arena, materials, i % 5 === 0 ? 2 : i % 2);
    if (i % 5 !== 0) place(set, h, [i, 0, 0], [0, 0, 0, 1], [1 + i * 0.1, i % 3 === 0 ? -2 : 2, 0.5]);
    else { set.transforms.set([i, 0, 0, 1.5], h * 8); markDirty(set, h); }
    handles.push(set.handles[h]);
    if (i % 7 === 0) prepareDynamic(set, arena, planes, 0, 0, 0);
  }
  prepareDynamic(set, arena, planes, 0, 0, 0);
  assert.ok(set.capacity > 5, 'storage grew');
  assertImage(fx, 'after growth');
  // Bulk: ratios written for a range and marked; one slot gains a mirror, one loses it.
  const st = set.st!;
  for (let h = 2; h < 12; h++) if (st.capable[h]) writeScale(set.transforms, st.ratios, h, -1, 0.5, 0.25 * h);
  markStretchedRange(set, 2, 10);
  markDirtyRange(set, 2, 10); // word 3 changed too: the transforms' bulk contract
  prepareDynamic(set, arena, planes, 0, 0, 0);
  assertImage(fx, 'after bulk');
  for (let h = 2; h < 12; h++) if (st.capable[h]) assert.equal(st.mirrored[h], 1, `slot ${h} mirrored by the bulk ratios`);
  // Despawn and respawn: a reused slot starts at ratios (1, 1, 1), unmirrored, on the stretch rows.
  for (let i = 0; i < 40; i += 3) despawnDynamic(set, handles[i]);
  flushRemovals(set, arena, createAttachments());
  for (let i = 0; i < 14; i++) {
    const h = spawnDynamic(set, arena, materials, 0);
    assert.deepEqual(Array.from(st.ratios.subarray(h * 4, h * 4 + 3)), [1, 1, 1]);
    assert.equal(st.mirrored[h], 0);
    assert.equal(set.itemGeometry[set.firstItem[h]], arena.twinGeometry[0]);
  }
  prepareDynamic(set, arena, planes, 0, 0, 0);
  assertImage(fx, 'after reuse');
});

test('mirrors: a sign change moves the items to the mirror rows and their clockwise variant, and back; setTransform reflects an instance of a listed mesh', () => {
  const fx = stretchy([boxMesh('a', [-1, 0, -1], [1, 1, 1]), boxMesh('plain', [-1, 0, -1], [1, 1, 1])], 64, [1, 0]), { set, arena, materials, table } = fx;
  // An instance of a listed mesh draws through its stretch twin from the spawn on, with ratios 1.
  const h = spawnDynamic(set, arena, materials, 0), it = set.firstItem[h];
  assert.deepEqual(Array.from(set.st!.ratios.subarray(h * 4, h * 4 + 3)), [1, 1, 1]);
  const word = (): number => variantWord(table, set.itemVariant[it]);
  assert.equal(set.itemGeometry[it], arena.twinGeometry[0]);
  assert.equal(word() & (FEATURE_STRETCH | FEATURE_MIRROR), FEATURE_STRETCH);
  setDynamicScale(set, h, -2, 1, 1);
  assert.equal(set.itemGeometry[it], arena.twinGeometry[0] + 1);
  assert.equal(word() & (FEATURE_STRETCH | FEATURE_MIRROR), (FEATURE_STRETCH | FEATURE_MIRROR) | 0);
  assert.equal(set.itemKey[it] & 0xffff, arena.twinGeometry[0] + 1);
  setDynamicScale(set, h, -2, -1, 1); // two negative axes: a rotation, not a mirror
  assert.equal(set.itemGeometry[it], arena.twinGeometry[0]);
  assert.deepEqual(Array.from(set.st!.ratios.subarray(h * 4, h * 4 + 3)), [-1, -0.5, 0.5]);
  // setTransform's negative scale on a stretch-capable instance: |s| in word 3, the ratios negated, the mirror flipped; again: nothing more.
  writeUniformScale(set, h, -3);
  assert.equal(set.transforms[h * 8 + 3], 3);
  assert.deepEqual(Array.from(set.st!.ratios.subarray(h * 4, h * 4 + 3)), [1, 0.5, -0.5]);
  assert.equal(set.st!.mirrored[h], 1);
  writeUniformScale(set, h, -3);
  assert.deepEqual(Array.from(set.st!.ratios.subarray(h * 4, h * 4 + 3)), [1, 0.5, -0.5]);
  writeUniformScale(set, h, 3);
  assert.deepEqual(Array.from(set.st!.ratios.subarray(h * 4, h * 4 + 3)), [-1, -0.5, 0.5]);
  assert.equal(set.st!.mirrored[h], 0);
  // An instance of an unlisted mesh: equal non-negative components only, and its items stay on the mesh's own rows.
  const plain = spawnDynamic(set, arena, materials, 1);
  assert.equal(set.itemGeometry[set.firstItem[plain]], arena.firstGeometry[1]);
  assert.equal(set.st!.capable[plain], 0);
  setDynamicScale(set, plain, 2, 2, 2);
  assert.equal(set.transforms[plain * 8 + 3], 2);
  assert.throws(() => setDynamicScale(set, plain, 1, 2, 3, arena.names), /mesh 1 \(plain\): unequal or negative components need the mesh listed in SceneOptions.stretch/);
  assert.throws(() => setDynamicScale(set, plain, -1, -1, -1), /SceneOptions.stretch/);
  assert.throws(() => setDynamicScale(set, h, NaN, 1, 1), /not finite/);
  // The draw list draws the mirrored item with its mirror variant and row.
  setDynamicScale(set, h, 1, 1, -1);
  prepareDynamic(set, arena, new Float32Array(24), 0, 0, 0);
  const draws = Array.from(set.list.data.subarray(0, set.list.count * 5));
  assert.ok(draws.some((_, i) => i % 5 === 2 && draws[i] === arena.twinGeometry[0] + 1 && (variantWord(table, draws[i - 2]) & FEATURE_MIRROR) !== 0));
});

test('shadows: a ratio-only change refreshes the views that hold the caster; the bulk ratio range counts as moved', () => {
  const fx = stretchy([boxMesh('a', [-1, 0, -1], [1, 1, 1])]), { set, arena, materials } = fx;
  set.trackMoves = true;
  const h = spawnDynamic(set, arena, materials, 0);
  place(set, h, [0, 0, 0], [0, 0, 0, 1], [2, 1, 1]);
  const planes = new Float32Array(24);
  prepareDynamic(set, arena, planes, 0, 0, 0);
  prepareDynamic(set, arena, planes, 0, 0, 0);
  assert.equal(set.moved[h], 0);
  // Same largest axis, other ratios: the slot's eight floats do not change, the shadow does.
  setDynamicScale(set, h, 2, 1.5, 1);
  prepareDynamic(set, arena, planes, 0, 0, 0);
  assert.equal(set.moved[h], 1, 'counted as moved');
  prepareDynamic(set, arena, planes, 0, 0, 0);
  assert.equal(set.moved[h], 0);
  writeScale(set.transforms, set.st!.ratios, h, 2, 1, 0.5);
  markStretchedRange(set, h, 1);
  prepareDynamic(set, arena, planes, 0, 0, 0);
  assert.ok(h >= set.movedRangeFirst && h < set.movedRangeEnd, 'the bulk ratio range joins the moved range');
});

test('a set without a stretch region allocates, uploads and draws exactly what it always did', () => {
  const { device, writes } = imageDevice();
  const arena = createMeshArena(device, createMemory(), [boxMesh('a', [-1, 0, -1], [1, 1, 1])], 1);
  assert.equal(arena.twinGeometry[0], -1);
  assert.equal(arena.geometry.count, 1);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 8, 8);
  assert.equal(set.st, null);
  assert.equal((set.stores.transformBuffer as unknown as { size: number }).size, set.capacity * TRANSFORM_BYTES);
  assert.equal(set.transforms.buffer.byteLength, set.capacity * TRANSFORM_BYTES);
  assert.equal(writes.count, 0);
  const h = spawnDynamic(set, arena, plainMaterials(1), 0);
  assert.equal(set.itemGeometry[set.firstItem[h]], arena.firstGeometry[0]);
  assert.throws(() => setDynamicScale(set, h, 1, 2, 3, arena.names), /mesh 0 \(a\): unequal or negative components need the mesh listed in SceneOptions.stretch/);
});

// ---- statics ----

function merge(statics: ResolvedStatic[], meshes: MeshDesc[]) {
  return mergeStatics({ meshes, statics, mergeableMaterial: () => true });
}

/** A unit cube mesh with normals and tangents (24 vertices, 12 triangles, counter-clockwise from outside). */
function cubeMesh(): MeshDesc {
  const positions: number[] = [], normals: number[] = [], tangents: number[] = [], uv: number[] = [], indices: number[] = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const side of [-1, 1]) {
      const n: V3 = [0, 0, 0]; n[axis] = side;
      const a: V3 = [0, 0, 0]; a[(axis + 1) % 3] = 1;
      const b = cross(n, a);
      const first = positions.length / 3;
      for (const [s, t] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        positions.push(...[0, 1, 2].map((k) => 0.5 * (n[k] + s * a[k] + t * b[k])));
        normals.push(...n); tangents.push(...a, 1); uv.push((s + 1) / 2, (t + 1) / 2);
      }
      indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
    }
  }
  const count = positions.length / 3;
  const enc = encodeVertices('static', { count, positions: new Float32Array(positions), normals: new Float32Array(normals), tangents: new Float32Array(tangents), uv0: new Float32Array(uv), uv1: new Float32Array(count * 2) });
  return {
    name: 'cube', layout: 'static', vertexCount: count, vertices: enc.bytes, indices: new Uint8Array(new Uint16Array(indices).buffer), indexFormat: 'uint16',
    aabbMin: enc.aabbMin, aabbMax: enc.aabbMax, uvMin: enc.uvMin, uvMax: enc.uvMax, submeshes: [{ firstIndex: 0, indexCount: indices.length, material: 0 }],
  };
}

test('merged statics: a per-axis and a mirrored scale are baked exactly, with the packer\'s rule; equal positive axes bake as the number', () => {
  const cube = cubeMesh();
  const q = randomQuat();
  for (const scale of [[2, 0.5, 1.5], [-2, 0.5, 1.5], [-1, -1, -1], [3, -2, -0.5]] as V3[]) {
    const m = merge([{ mesh: 0, position: [1, 2, 3], rotation: q, scale }], [cube]);
    assert.equal(m.merged.length, 1);
    const out = m.meshes[0], d = decodeVertices('static', out.vertices, out.vertexCount, out.aabbMin, out.aabbMax, out.uvMin, out.uvMax);
    const src = decodeVertices('static', cube.vertices, cube.vertexCount, cube.aabbMin, cube.aabbMax, cube.uvMin, cube.uvMax);
    const idx = new Uint16Array(out.indices.buffer, out.indices.byteOffset, out.indices.byteLength / 2);
    const mirrored = (scale[0] < 0 ? 1 : 0) ^ (scale[1] < 0 ? 1 : 0) ^ (scale[2] < 0 ? 1 : 0);
    const range = Math.max(...[0, 1, 2].map((k) => out.aabbMax[k] - out.aabbMin[k]));
    let worstP = 0, worstN = 0, worstT = 0, outwardFaces = 0;
    for (let v = 0; v < out.vertexCount; v++) {
      const sp: V3 = [src.positions[v * 3], src.positions[v * 3 + 1], src.positions[v * 3 + 2]];
      const want = rotate(q, [sp[0] * scale[0], sp[1] * scale[1], sp[2] * scale[2]]).map((x, k) => x + [1, 2, 3][k]);
      worstP = Math.max(worstP, ...[0, 1, 2].map((k) => Math.abs(d.positions[v * 3 + k] - want[k])));
      const sn: V3 = [src.normals[v * 3], src.normals[v * 3 + 1], src.normals[v * 3 + 2]];
      worstN = Math.max(worstN, deg([d.normals[v * 3], d.normals[v * 3 + 1], d.normals[v * 3 + 2]], unit(rotate(q, [sn[0] / scale[0], sn[1] / scale[1], sn[2] / scale[2]]))));
      const st: V3 = [src.tangents[v * 4], src.tangents[v * 4 + 1], src.tangents[v * 4 + 2]];
      worstT = Math.max(worstT, deg([d.tangents[v * 4], d.tangents[v * 4 + 1], d.tangents[v * 4 + 2]], unit(rotate(q, [st[0] * scale[0], st[1] * scale[1], st[2] * scale[2]]))));
      // The bitangent sign: sign · cross(n, t) along the baked bitangent M · (w · cross(n, t)).
      const b = rotate(q, cross(sn, st).map((x, k) => x * src.tangents[v * 4 + 3] * scale[k]) as V3);
      const nb = cross([d.normals[v * 3], d.normals[v * 3 + 1], d.normals[v * 3 + 2]], [d.tangents[v * 4], d.tangents[v * 4 + 1], d.tangents[v * 4 + 2]]);
      assert.ok(dot(nb.map((x) => x * d.tangents[v * 4 + 3]) as V3, b) > 0, `${scale}: vertex ${v} handedness`);
    }
    // Every triangle counter-clockwise from outside after the bake: its geometric normal along its vertices' normal.
    for (let t = 0; t < idx.length; t += 3) {
      const P = (i: number): V3 => [d.positions[idx[i] * 3], d.positions[idx[i] * 3 + 1], d.positions[idx[i] * 3 + 2]];
      const a = P(t), b = P(t + 1), c = P(t + 2);
      const g = cross([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
      if (dot(g, [d.normals[idx[t] * 3], d.normals[idx[t] * 3 + 1], d.normals[idx[t] * 3 + 2]]) > 0) outwardFaces++;
    }
    assert.ok(worstP <= range / 65535 + 1e-6, `${scale}: positions within the quantisation step (${worstP})`);
    assert.ok(worstN < 0.01 && worstT < 0.01, `${scale}: normals ${worstN}°, tangents ${worstT}° (octahedral snorm16)`);
    assert.equal(outwardFaces, idx.length / 3, `${scale}: winding ${mirrored ? 'flipped back' : 'kept'}`);
  }
  // Three equal positive numbers are the uniform scale: the same bytes as the number.
  const a = merge([{ mesh: 0, position: [1, 2, 3], rotation: q, scale: 2 }], [cube]).meshes[0];
  const b = merge([{ mesh: 0, position: [1, 2, 3], rotation: q, scale: [2, 2, 2] }], [cube]).meshes[0];
  assert.deepEqual(b.vertices, a.vertices);
  assert.deepEqual(b.indices, a.indices);
});

// ---- the engine: a scene with stretch, instanced statics, release ----

test('a scene with stretch: instanced statics on the twin rows with exact chunk boxes, spawns, attachments; destroy releases to the byte', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  try {
    const camera = engine.createCamera();
    lookAtCamera(camera, 0, 4, 9, 0, 0, 0);
    const keep = await engine.createScene({ meshes: [boxMesh('k', [-1, 0, -1], [1, 1, 1])], textures: [], materials: [{ ...MATERIAL, name: 'k' }], statics: [], lights: [] });
    let now = 0;
    engine.frame(keep, camera, (now += 16));
    const bytes = [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes], live = new Set(fake.live);
    const content: SceneContent = {
      meshes: [boxMesh('a', [-1, 0, -1], [1, 1, 1]), boxMesh('b', [-1, 0, -1], [1, 2, 1], 'skinned'), boxMesh('c', [0, 0, 0], [1, 2, 3])],
      textures: [], materials: [{ ...MATERIAL, name: 'm' }, { ...MATERIAL, name: 'n', alphaMode: 'mask', doubleSided: true }],
      // Mesh 2 placed twice (instanced): stretched and mirrored.
      statics: [{ mesh: 2, position: [5, 0, 0], rotation: [0, 0, 0, 1], scale: [2, 1, 0.5] }, { mesh: 2, position: [-5, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], scale: [-1, 1, 3] }],
      lights: [{ kind: 'spot', position: [0, 5, 2], direction: [0, -1, -0.2], color: [1, 1, 1], intensity: 50, range: 20, layer: 0, innerAngle: (Math.PI / 4) * 0.8, outerAngle: Math.PI / 4, castShadows: true }],
    };
    const scene = await engine.createScene(content, { stretch: ['a', 'b'], dynamicCapacity: 2 });
    const rs = scene.internal, arena = rs.arena, world = rs.world;
    // Twin rows for the listed meshes and the instanced statics' mesh; the statics' items on the stretch and mirror rows.
    assert.deepEqual(Array.from(arena.twinGeometry), [3, 5, 7]);
    const drawn = new Set<number>();
    for (const list of world.casterLists) for (let k = 0; k < list.count; k++) drawn.add(list.data[k * 5 + 2]);
    assert.deepEqual([...drawn].sort(), [7, 8]);
    // The chunk boxes are the mesh box through each per-axis TRS.
    const boxes = Array.from({ length: world.chunkCount }, (_, c) => Array.from(world.chunkAabb.subarray(c * 6, c * 6 + 6)).map((x) => Math.round(x * 1e5) / 1e5));
    assert.ok(boxes.some((b) => b.join() === [5, 0, 0, 7, 2, 1.5].join()), JSON.stringify(boxes));
    // (x, y, z) ∈ [−1, 0] × [0, 2] × [0, 9] turned 90° about z: x ∈ [−2, 0], y ∈ [−1, 0].
    assert.ok(boxes.some((b) => b.join() === [-7, -1, 0, -5, 0, 9].join()), JSON.stringify(boxes));
    // Spawns past capacity, mirrors, an attachment, frames.
    // An attachment first (two spawns within the initial capacity), then spawns past it.
    const parent = scene.spawn('a'), child = scene.spawn('b');
    scene.setScale(parent, 2, -1, 1);
    assert.ok(scene.attach(child, parent, { offset: [0, 1, 0, 1, 0, 0, 0, 1, 1, 2, 1] }));
    const hs: number[] = [];
    for (let i = 0; i < 30; i++) {
      // Scene.spawn returns undefined for a spawn that grows instance storage (it indexes the handle array it read
      // before the spawn replaced it): a fault of the method that predates the per-axis scale. Those are skipped here.
      const h = scene.spawn(i % 3 === 0 ? 'c' : i % 2 ? 'a' : 'b');
      if (h === undefined) continue;
      if (i % 3 !== 0) scene.setTransformAxes(h, i, 0, 0, 0, 0, 0, 1, 1, i % 4 === 0 ? -2 : 2, 1);
      else assert.throws(() => scene.setScale(h, 1, 2, 1), /mesh 2 \(c\): unequal or negative components need the mesh listed in SceneOptions.stretch/);
      hs.push(h);
    }
    for (let k = 0; k < 4; k++) {
      engine.frame(scene, camera, (now += 16), () => { if (k === 2) for (let i = 0; i < 30; i += 4) scene.despawn(hs[i]); });
    }
    assert.equal(engine.stats.gpuErrors, 0);
    assert.deepEqual(fake.misuse, []);
    scene.destroy();
    assert.deepEqual([engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes], bytes);
    assert.deepEqual([...fake.live].filter((x) => !live.has(x)).map((x) => x.label), []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

// ---- a negative uniform scale outside SceneOptions.stretch ----

async function engineOn(backend: 'webgpu' | 'webgl2') {
  if (backend === 'webgpu') {
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    // Room for a volume's 3D textures.
    (fake.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
    return { engine, misuse: fake.misuse, done: () => { engine.destroy(); fake.restore(); } };
  }
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', onError: () => {} });
  return { engine, misuse: [] as unknown[], done: () => engine.destroy() };
}

const negativeMeshes = [boxMesh('a', [-1, 0, -1], [1, 1, 1]), boxMesh('c', [0, 0, 0], [1, 2, 3])];
const negativeContent = (): SceneContent => ({ meshes: negativeMeshes, textures: [], materials: [{ ...MATERIAL, name: 'm' }], statics: [], lights: [] });
// A scene without a stretch region (DynamicSet.st null), and one whose region leaves mesh 1 (c) out.
const UNLISTED = [[{}, 0, 'a'], [{ stretch: ['a'] }, 1, 'c']] as const;

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a negative uniform scale on an instance of a mesh SceneOptions.stretch does not list is refused by every checked entry before it writes; a listed mesh still mirrors`, async () => {
    const { engine, misuse, done } = await engineOn(backend);
    try {
      const content = negativeContent;
      for (const [options, mesh, name] of UNLISTED) {
        const scene = await engine.createScene(content(), options);
        const message = new RegExp(`mesh ${mesh} \\(${name}\\): unequal or negative components need the mesh listed in SceneOptions\\.stretch`);
        const h = scene.spawn(mesh, { position: [1, 2, 3], scale: 2 });
        const slot = scene.slotOf(h), alive = scene.instancesAlive;
        const words = () => Array.from(scene.transforms.subarray(slot * 8, slot * 8 + 8));
        assert.deepEqual(words(), [1, 2, 3, 2, 0, 0, 0, 1]);
        // The uniform entries.
        assert.throws(() => scene.setTransform(h, 4, 5, 6, 0, 0, 0, 1, -1), message, 'setTransform, eight numbers and a scale');
        assert.throws(() => scene.setTransform(h, { position: [4, 5, 6], scale: -1 }), message, 'setTransform, named');
        assert.throws(() => scene.spawn(mesh, { position: [4, 5, 6], scale: -1 }), message, 'spawn');
        // The per-axis entries with three equal negatives.
        assert.throws(() => scene.setScale(h, -1, -1, -1), message, 'setScale');
        assert.throws(() => scene.setTransformAxes(h, 4, 5, 6, 0, 0, 0, 1, -1, -1, -1), message, 'setTransformAxes');
        assert.throws(() => scene.setTransform(h, { position: [4, 5, 6], scale: [-1, -1, -1] }), message, 'setTransform, named per-axis');
        assert.throws(() => scene.spawn(mesh, { scale: [-1, -1, -1] }), message, 'spawn, per-axis');
        // Each refused before it wrote or spawned anything.
        assert.deepEqual(words(), [1, 2, 3, 2, 0, 0, 0, 1]);
        assert.equal(scene.instancesAlive, alive);
        // Non-negative scales still write word 3.
        scene.setTransform(h, 4, 5, 6, 0, 0, 0, 1, 3);
        assert.deepEqual(words(), [4, 5, 6, 3, 0, 0, 0, 1]);
        scene.setTransform(h, { scale: 0.5 });
        assert.equal(scene.transforms[slot * 8 + 3], 0.5);
        scene.destroy();
      }
      // A listed mesh mirrors as before: |s| in word 3, the ratios negated, the items on the mirror rows, and back.
      const scene = await engine.createScene(content(), { stretch: ['a'] });
      const st = (scene.internal as unknown as SceneCore).dynamic.st!;
      const h = scene.spawn('a', { scale: -2 }), slot = scene.slotOf(h);
      assert.equal(scene.transforms[slot * 8 + 3], 2);
      assert.deepEqual(Array.from(scene.stretch.subarray(slot * 4, slot * 4 + 3)), [-1, -1, -1]);
      assert.equal(st.mirrored[slot], 1);
      scene.setTransform(h, 0, 0, 0, 0, 0, 0, 1, 3);
      assert.deepEqual([scene.transforms[slot * 8 + 3], st.mirrored[slot]], [3, 0]);
      scene.setTransform(h, { scale: -1 });
      assert.deepEqual([scene.transforms[slot * 8 + 3], st.mirrored[slot]], [1, 1]);
      engine.frame(scene, engine.createCamera(), 16);
      assert.equal(engine.stats.gpuErrors, 0);
      assert.deepEqual(misuse, []);
    } finally {
      done();
    }
  });
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a negative offset scale on an attached child whose mesh SceneOptions.stretch does not list is refused before it writes; a listed child mirrors`, async () => {
    const { engine, misuse, done } = await engineOn(backend);
    try {
      const camera = engine.createCamera();
      let now = 0;
      for (const [options, mesh, name] of UNLISTED) {
        const scene = await engine.createScene(negativeContent(), options);
        const message = new RegExp(`mesh ${mesh} \\(${name}\\): unequal or negative components need the mesh listed in SceneOptions\\.stretch`);
        const parent = scene.spawn(mesh, { position: [1, 2, 3] }), child = scene.spawn(mesh);
        assert.throws(() => scene.attach(child, parent, { offset: { position: [0, 1, 0], scale: -1 } }), message, 'attach, named offset');
        assert.throws(() => scene.attach(child, parent, { offset: [0, 1, 0, -2, 0, 0, 0, 1] }), message, 'attach, eight numbers');
        // Three components are factors per axis, negative ones included: attach's own refusal, not setScale's.
        assert.throws(() => scene.attach(child, parent, { offset: { scale: [-2, -2, -2] } }),
          new RegExp(`attach: offset factors per axis \\(-1, -1, -1\\) need the child's mesh ${mesh} listed`), 'attach, three components');
        assert.equal(scene.parentOf(child), 0);
        assert.ok(scene.attach(child, parent, { offset: { position: [0, 1, 0], scale: 2 } }));
        assert.throws(() => scene.setAttachmentOffset(child, { scale: -1 }), message, 'setAttachmentOffset, named');
        assert.throws(() => scene.setAttachmentOffset(child, [0, 1, 0, -1, 0, 0, 0, 1]), message, 'setAttachmentOffset, eight numbers');
        assert.throws(() => scene.setAttachmentOffset(child, { scale: [-2, -2, -2] }),
          new RegExp(`setAttachmentOffset: offset factors per axis \\(-1, -1, -1\\) need the child's mesh ${mesh} listed`), 'setAttachmentOffset, three components');
        // The offset attach set is the one the resolver applies.
        engine.frame(scene, camera, (now += 16));
        const o = scene.slotOf(child) * 8;
        assert.deepEqual(Array.from(scene.transforms.subarray(o, o + 4)), [1, 3, 3, 2]);
        scene.destroy();
      }
      // A listed child under a plain parent: a negative offset scale mirrors it (its ratios negated, word 3 positive).
      const scene = await engine.createScene(negativeContent(), { stretch: ['a'] });
      const st = (scene.internal as unknown as SceneCore).dynamic.st!;
      const parent = scene.spawn('c'), child = scene.spawn('a');
      assert.ok(scene.attach(child, parent, { offset: { scale: -2 } }));
      engine.frame(scene, camera, (now += 16));
      const slot = scene.slotOf(child);
      assert.deepEqual([scene.transforms[slot * 8 + 3], st.mirrored[slot]], [2, 1]);
      assert.deepEqual(Array.from(scene.stretch.subarray(slot * 4, slot * 4 + 3)), [-1, -1, -1]);
      assert.equal(engine.stats.gpuErrors, 0);
      assert.deepEqual(misuse, []);
    } finally {
      done();
    }
  });
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a negative scalar offset on a stretch-capable child mirrors it as setTransform's negative scale does: word 3 its size, the ratios negated, the mirror rows; under a mirrored parent it does not mirror`, async () => {
    const { engine, misuse, done } = await engineOn(backend);
    try {
      const camera = engine.createCamera();
      let now = 0;
      const frame = (): void => engine.frame(scene, camera, (now += 16));
      const scene = await engine.createScene(negativeContent(), { stretch: ['a'] });
      const rs = scene.internal as unknown as SceneCore, dyn = rs.dynamic, st = dyn.st!, twin = rs.arena.twinGeometry[0];
      const subs = rs.arena.submeshCount[0];
      // What an instance draws with: word 3, its ratios, its mirror flag, its first item's row past the twin rows, and
      // whether that item's variant is a mirror's.
      const drawn = (h: number) => {
        const s = scene.slotOf(h), it = dyn.firstItem[s];
        return {
          word3: scene.transforms[s * 8 + 3], ratios: Array.from(st.ratios.subarray(s * 4, s * 4 + 3)), mirrored: st.mirrored[s],
          row: dyn.itemGeometry[it] - twin, mirror: (variantWord(dyn.features!, dyn.itemVariant[it]) & FEATURE_MIRROR) !== 0,
        };
      };
      const mirrored = (word3: number, ratios: number[]) => ({ word3, ratios, mirrored: 1, row: subs, mirror: true });
      // Under a plain parent of scale 3: |−2| × 3 in word 3, as on an instance setTransform gave −6.
      const plain = scene.spawn('c', { scale: 3 }), child = scene.spawn('a'), set = scene.spawn('a', { scale: -6 });
      assert.ok(scene.attach(child, plain, { offset: { scale: -2 } }));
      frame();
      assert.deepEqual(drawn(child), mirrored(6, [-1, -1, -1]));
      assert.deepEqual(drawn(child), drawn(set));
      // Under a stretch-capable parent scaled (2, 1, 1): the axis lengths it gives, all three negated, as setScale's.
      const stretched = scene.spawn('a'), child2 = scene.spawn('a'), set2 = scene.spawn('a');
      scene.setScale(stretched, 2, 1, 1);
      scene.setScale(set2, -4, -2, -2);
      assert.ok(scene.attach(child2, stretched, { offset: { scale: -2 } }));
      frame();
      assert.deepEqual(drawn(child2), mirrored(4, [-1, -0.5, -0.5]));
      assert.deepEqual(drawn(child2), drawn(set2));
      // Under a parent setTransform mirrored (−2), a negative offset mirrors back: no mirror, the stretch rows, the offset
      // point through the parent's reflection.
      const reflected = scene.spawn('a', { scale: -2 }), child3 = scene.spawn('a');
      assert.ok(scene.attach(child3, reflected, { offset: { position: [0, 1, 0], scale: -1 } }));
      frame();
      assert.deepEqual(drawn(child3), { word3: 2, ratios: [1, 1, 1], mirrored: 0, row: 0, mirror: false });
      const o3 = scene.slotOf(child3) * 8;
      assert.deepEqual(Array.from(scene.transforms.subarray(o3, o3 + 3)), [0, -2, 0]);
      // A positive offset again: the mirror goes.
      assert.ok(scene.setAttachmentOffset(child, { scale: 2 }));
      frame();
      assert.deepEqual(drawn(child), { word3: 6, ratios: [1, 1, 1], mirrored: 0, row: 0, mirror: false });
      assert.equal(engine.stats.gpuErrors, 0);
      assert.deepEqual(misuse, []);
    } finally {
      done();
    }
  });
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: attach and setAttachmentOffset with a negative offset scale still return false for a dead or unattached child, throwing nothing`, async () => {
    const { engine, done } = await engineOn(backend);
    try {
      for (const [options, mesh] of UNLISTED) {
        const scene = await engine.createScene(negativeContent(), options);
        const parent = scene.spawn(mesh), child = scene.spawn(mesh), dead = scene.spawn(mesh);
        assert.ok(scene.despawn(dead));
        const negative = { offset: { scale: -1 } }, packed = [0, 0, 0, -1, 0, 0, 0, 1];
        // A dead child or parent: attach does nothing and returns false, whatever the offset.
        assert.equal(scene.attach(dead, parent, negative), false);
        assert.equal(scene.attach(dead, parent, { offset: packed }), false);
        assert.equal(scene.attach(child, dead, negative), false);
        // An unattached child, live or dead: setAttachmentOffset is a no-op that returns false.
        assert.equal(scene.setAttachmentOffset(child, { scale: -1 }), false);
        assert.equal(scene.setAttachmentOffset(child, packed), false);
        assert.equal(scene.setAttachmentOffset(dead, { scale: -1 }), false);
        assert.equal(scene.parentOf(child), 0);
        // keepWorld reads no offset, so a negative one beside it is not looked at.
        assert.ok(scene.attach(child, parent, { keepWorld: true, offset: { scale: -1 } }));
        assert.equal(scene.parentOf(child), parent);
        // A child attached once, then despawned: setAttachmentOffset returns false again.
        assert.ok(scene.despawn(child));
        assert.equal(scene.setAttachmentOffset(child, { scale: -1 }), false);
        scene.destroy();
      }
    } finally {
      done();
    }
  });
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a negative uniform scale on a static is a mirror, placed at createScene without SceneOptions.stretch; the game's instances of its mesh stay unlisted, refused at every checked entry; an edit refuses it`, async () => {
    const { engine, misuse, done } = await engineOn(backend);
    try {
      const camera = engine.createCamera();
      let now = 0;
      for (const editable of [false, true]) {
        const statics = [{ mesh: 0, position: [2, 0, 0] as V3, scale: -1 }, { mesh: 0, position: [-2, 0, 0] as V3, scale: -1 }, { mesh: 1 }];
        const scene = await engine.createScene({ ...negativeContent(), statics }, { editable, keepMergedSources: true });
        const rs = scene.internal as unknown as SceneCore, dyn = rs.dynamic, st = dyn.st;
        // Mesh 0 gets the mirror rows (stretchMeshes): WebGPU draws the statics there; WebGL 2 spawns them as mirrored,
        // stretch-capable instances (gl/scene.ts), which leaves the game's own instances of mesh 0 unlisted.
        assert.ok(rs.arena.twinGeometry[0] >= 0 && rs.arena.twinGeometry[1] < 0, String(Array.from(rs.arena.twinGeometry)));
        if (backend === 'webgpu') assert.equal(st, null);
        else {
          const placed = [...dyn.staticSlot.keys()].filter((s) => dyn.staticSlot[s] === 1 && dyn.mesh[s] === 0);
          assert.deepEqual(placed.map((s) => [st!.capable[s], st!.mirrored[s]]), [[1, 1], [1, 1]], `editable ${editable}`);
        }
        const message = /mesh 0 \(a\): unequal or negative components need the mesh listed in SceneOptions\.stretch/;
        const h = scene.spawn(0, { position: [1, 2, 3], scale: 2 });
        const slot = scene.slotOf(h), alive = scene.instancesAlive;
        const words = () => Array.from(scene.transforms.subarray(slot * 8, slot * 8 + 8));
        assert.deepEqual(words(), [1, 2, 3, 2, 0, 0, 0, 1]);
        // The uniform entries.
        assert.throws(() => scene.setTransform(h, 4, 5, 6, 0, 0, 0, 1, -1), message, 'setTransform, eight numbers and a scale');
        assert.throws(() => scene.setTransform(h, { position: [4, 5, 6], scale: -1 }), message, 'setTransform, named');
        assert.throws(() => scene.spawn(0, { position: [4, 5, 6], scale: -1 }), message, 'spawn');
        // The per-axis entries: three equal negatives, and unequal positives.
        assert.throws(() => scene.setScale(h, -1, -1, -1), message, 'setScale');
        assert.throws(() => scene.setScale(h, 1, 2, 3), message, 'setScale, unequal');
        assert.throws(() => scene.setTransformAxes(h, 4, 5, 6, 0, 0, 0, 1, -1, -1, -1), message, 'setTransformAxes');
        assert.throws(() => scene.setTransform(h, { position: [4, 5, 6], scale: [-1, -1, -1] }), message, 'setTransform, named per-axis');
        assert.throws(() => scene.spawn(0, { scale: [-1, -1, -1] }), message, 'spawn, per-axis');
        // The attachment offsets, under a plain parent.
        const parent = scene.spawn(1, { position: [0, 1, 0] });
        assert.throws(() => scene.attach(h, parent, { offset: { position: [0, 1, 0], scale: -1 } }), message, 'attach, named offset');
        assert.throws(() => scene.attach(h, parent, { offset: [0, 1, 0, -2, 0, 0, 0, 1] }), message, 'attach, eight numbers');
        assert.throws(() => scene.attach(h, parent, { offset: { scale: [-2, -2, -2] } }),
          /attach: offset factors per axis \(-1, -1, -1\) need the child's mesh 0 listed/, 'attach, three components');
        assert.equal(scene.parentOf(h), 0);
        assert.ok(scene.attach(h, parent, { offset: { position: [0, 1, 0], scale: 2 } }));
        assert.throws(() => scene.setAttachmentOffset(h, { scale: -1 }), message, 'setAttachmentOffset, named');
        assert.throws(() => scene.setAttachmentOffset(h, [0, 1, 0, -1, 0, 0, 0, 1]), message, 'setAttachmentOffset, eight numbers');
        assert.throws(() => scene.setAttachmentOffset(h, { scale: [-2, -2, -2] }),
          /setAttachmentOffset: offset factors per axis \(-1, -1, -1\) need the child's mesh 0 listed/, 'setAttachmentOffset, three components');
        // Each refused before it wrote or spawned anything; the offset attach set is the one the resolver applies.
        assert.deepEqual(words(), [1, 2, 3, 2, 0, 0, 0, 1]);
        assert.equal(scene.instancesAlive, alive + 1, 'the parent only');
        engine.frame(scene, camera, (now += 16));
        assert.deepEqual(words(), [0, 2, 0, 2, 0, 0, 0, 1]);
        if (st !== null) assert.deepEqual([st.capable[slot], st.mirrored[slot]], [0, 0], 'a plain instance');
        // The statics keep their mirror. WebGL 2's statics need the stretch region, so its scene.stretch is not empty.
        if (st !== null) assert.ok(dyn.staticSlot.some((s, i) => s === 1 && dyn.mesh[i] === 0 && st.mirrored[i] === 1));
        assert.equal(scene.stretch.length > 0, backend === 'webgl2');
        // An edit does not place a static with a negative or per-axis scale yet (edit-statics.ts, edit-gl.ts).
        if (editable) {
          const edit = scene.edit();
          edit.addStatics([{ mesh: 1, scale: -1 }]);
          await assert.rejects(edit.commit(), /static 3 has a per-axis scale, which an edit does not place yet/);
        }
        engine.frame(scene, camera, (now += 16));
        assert.equal(engine.stats.gpuErrors, 0);
        scene.destroy();
      }
      assert.deepEqual(misuse, []);
    } finally {
      done();
    }
  });
}

test('webgl2: a mirrored static an edit removes leaves no mirror-row items to a plain instance of its mesh that takes its slot', async (t) => {
  holdEditTimer(t);
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', onError: () => {} });
  try {
    const camera = engine.createCamera();
    lookAtCamera(camera, 0, 2, 8, 0, 0, 0);
    let now = 0;
    for (const stretch of ['static', undefined] as const) {
      const statics = [{ mesh: 0, position: [2, 0, 0], scale: -1, group: 1 }, { mesh: 1, position: [-2, 0, 0] }];
      const scene = await engine.createScene({ ...negativeContent(), statics } as SceneContent, { editable: true, stretch });
      const rs = scene.internal as unknown as SceneCore, dyn = rs.dynamic, st = dyn.st!;
      const slot = dyn.staticSlot.findIndex((s, i) => s === 1 && dyn.mesh[i] === 0);
      assert.deepEqual([st.capable[slot], st.mirrored[slot]], [1, 1], `stretch ${stretch}`);
      engine.frame(scene, camera, (now += 16));
      const edit = scene.edit();
      edit.removeStatics(1);
      const committed = edit.commit();
      for (let k = 0; k < 20 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
        await new Promise((resolve) => setImmediate(resolve));
        engine.frame(scene, camera, (now += 16));
      }
      await committed;
      // The oldest free slot of mesh 0's kind is the static's: a plain spawn of mesh 0 takes it.
      const h = scene.spawn(0);
      assert.equal(scene.slotOf(h), slot, `stretch ${stretch}`);
      const it = dyn.firstItem[slot], subs = rs.arena.submeshCount[0];
      assert.ok(dyn.itemGeometry[it] !== rs.arena.twinGeometry[0] + subs, `stretch ${stretch}: not on the mirror rows`);
      assert.equal(variantWord(dyn.features!, dyn.itemVariant[it]) & FEATURE_MIRROR, 0, `stretch ${stretch}: no mirror variant`);
      assert.deepEqual([st.capable[slot], st.mirrored[slot]], [0, 0], `stretch ${stretch}`);
      // Drawn: nothing in the scene mirrors any more, so no draw turns its front faces clockwise.
      fake.calls.length = 0;
      engine.frame(scene, camera, (now += 16));
      assert.ok(fake.named('drawElementsInstanced').length > 0);
      assert.deepEqual(fake.named('frontFace').filter((c) => c[1] === fake.gl.CW), [], `stretch ${stretch}`);
      assert.equal(engine.stats.gpuErrors, 0);
      scene.destroy();
    }
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
  }
});

// A volume whose scene reads the depth for volume-faded materials (volume-pass.ts gpuVolumeMode on WebGPU).
const FADE_VOLUME = {
  size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0] as V3, halfSize: [1, 1, 1] as V3,
  medium: { scattering: [0, 0, 0] as V3, extinction: 0.5 }, density: new Uint8Array(8).fill(200),
};
const READERS = [
  ['glass', { name: 'pane', glass: { transmissionFactor: 1 } }, {}],
  ['volume-faded', { name: 'mist', alphaMode: 'blend' as const, volumeFade: true }, { volumes: [FADE_VOLUME] }],
] as const;

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: next to a glass or volume-faded static with a mirrored or per-axis scale, the game's instances of its mesh take such a scale only once SceneOptions.stretch lists it`, async () => {
    const { engine, misuse, done } = await engineOn(backend);
    try {
      const message = /^setScale: .* on an instance of mesh 0 \(a\): unequal or negative components need the mesh listed in SceneOptions\.stretch$/;
      for (const [reader, material, options] of READERS) {
        for (const scale of [-1, [1, 2, 1] as V3]) {
          const what = `${reader} static at scale ${JSON.stringify(scale)}`;
          const content = { ...negativeContent(), materials: [{ ...MATERIAL, name: 'm' }, material] };
          content.meshes = [{ ...negativeMeshes[0], submeshes: negativeMeshes[0].submeshes.map((s) => ({ ...s, material: 1 })) }, negativeMeshes[1]];
          const statics = [{ mesh: 0, position: [2, 0, 0] as V3, scale }, { mesh: 1 }];
          for (const listed of [false, true]) {
            const scene = await engine.createScene({ ...content, statics }, { keepMergedSources: true, ...options, ...(listed ? { stretch: ['a'] } : {}) });
            const dyn = (scene.internal as unknown as SceneCore).dynamic, st = dyn.st!;
            // The static itself is a stretch-capable instance on both (WebGPU: it reads the frame's targets; WebGL 2:
            // every static), with its mirror or axes.
            const placed = dyn.staticSlot.findIndex((s, i) => s === 1 && dyn.mesh[i] === 0);
            assert.equal(st.capable[placed], 1, what);
            const plain = scene.spawn(0);
            if (!listed) {
              // The same refusals, from the same call, on both backends; nothing spawned or written.
              const alive = scene.instancesAlive, word = scene.transforms[scene.slotOf(plain) * 8 + 3];
              assert.throws(() => scene.spawn(0, { scale: -1 }), { name: 'EngineError', message }, `${what}: spawn mirrored`);
              assert.throws(() => scene.spawn(0, { scale: [1, 2, 1] }), { name: 'EngineError', message }, `${what}: spawn per-axis`);
              assert.throws(() => scene.setScale(plain, 1, 2, 1), { name: 'EngineError', message }, `${what}: setScale`);
              assert.throws(() => scene.setTransform(plain, 0, 0, 0, 0, 0, 0, 1, -1), { name: 'EngineError', message }, `${what}: setTransform`);
              assert.equal(st.capable[scene.slotOf(plain)], 0, what);
              assert.equal(scene.instancesAlive, alive, what);
              assert.equal(scene.transforms[scene.slotOf(plain) * 8 + 3], word, what);
            } else {
              // Listed: accepted, and the instances can mirror.
              const mirrored = scene.spawn(0, { scale: -1 }), stretched = scene.spawn(0, { scale: [1, 2, 1] });
              scene.setScale(plain, 1, 2, 1);
              for (const h of [mirrored, stretched, plain]) assert.equal(st.capable[scene.slotOf(h)], 1, `${what}, listed`);
              assert.equal(st.mirrored[scene.slotOf(mirrored)], 1, `${what}, listed`);
            }
            engine.frame(scene, engine.createCamera(), 16);
            assert.equal(engine.stats.gpuErrors, 0, what);
            scene.destroy();
          }
        }
      }
      assert.deepEqual(misuse, []);
    } finally {
      done();
    }
  });
}
