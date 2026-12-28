// Texture placement in the renderer (ARCHITECTURE §6, §7): the fold into the instance record, the
// material blocks of the placed variants, the variant numbers and the two shader texts. What a
// material without a placement gets must be what it got before placements existed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import forwardWgsl, { FORWARD_PLACED_PIECES, forwardPlacedWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { spawnDynamic } from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { BASE_VARIANTS, pipelineVariant, variantTextures } from '../../src/render/forward-pipelines.ts';
import { INSTANCE_FLOATS, I_UV0, foldUv } from '../../src/render/instance-layout.ts';
import {
  MATERIAL_FLOATS, MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET,
  MB_NORMAL_FRAME, MB_NORMAL_HANDED, M_BASE_COLOR, M_EMISSIVE, M_PBR, MaterialStruct, REGION_PLACEMENT_A, REGION_PLACEMENT_B, materialFloatsWgsl,
} from '../../src/render/material-layout.ts';
import {
  TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UVX_EMISSIVE, UVX_NORMAL, UVX_ORM, buildMaterialTables, checkMaterialOverride,
  materialTextures,
} from '../../src/render/materials.ts';
import { mergeStatics } from '../../src/render/static-merge.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { builder, finish, quad } from '../../examples/shared/mesh-gen.ts';
import { countingDevice, fakeContent } from './fakes.ts';
import '../support/material-options.ts';

const BASE: MaterialDesc = {
  name: 'm', color: [0.5, 0.6, 0.7], emissive: [1, 2, 3], roughness: 0.4, metallic: 0.3, normalScale: 0.8,
  occlusionStrength: 0.9, alphaMode: 'mask', alphaCutoff: 0.25, doubleSided: false,
};
const ALL = { colorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 3 };

test('a material without a placement keeps its texture set, its variant number and its parameter block', () => {
  for (let set = 0; set <= TEX_ALL; set++) {
    const m: MaterialDesc = {
      ...BASE,
      ...(set & TEX_BASE ? { colorTexture: 0 } : {}), ...(set & TEX_NORMAL ? { normalTexture: 1 } : {}),
      ...(set & TEX_ORM ? { ormTexture: 2 } : {}), ...(set & TEX_EMISSIVE ? { emissiveTexture: 3 } : {}),
    };
    assert.equal(materialTextures(m), set);
    // The variant number is the one the 16 texture sets always had: set · 12 + layout · 6 + alpha · 2 + cull.
    for (let layout = 0; layout < 2; layout++) for (let alpha = 0; alpha < 3; alpha++) for (let ds = 0; ds < 2; ds++) {
      assert.equal(pipelineVariant(layout, alpha, ds, materialTextures(m)), set * BASE_VARIANTS + layout * 6 + alpha * 2 + ds);
    }
    // An identity placement, a placement of a slot without a texture and an identity scale and offset are none.
    const idle: MaterialDesc = { ...m, normalUv: [1, 0, 0, 1, 0, 0], uvScaleOffset: [1, 1, 0, 0], ...(set & TEX_EMISSIVE ? {} : { emissiveUv: [2, 0, 0, 2, 0, 0] }) };
    assert.equal(materialTextures(idle), set);
    const t = buildMaterialTables([idle], 4);
    assert.equal(t.placed, false);
    assert.equal(t.uvFold[0], 0);
  }
  const t = buildMaterialTables([{ ...BASE, ...ALL }, { ...BASE, name: 'n', alphaMode: 'opaque' }], 4);
  // One block per material, with the floats in the places the struct gives them.
  assert.equal(t.data.length, 2 * MATERIAL_FLOATS);
  assert.equal(MATERIAL_FLOATS, 12);
  const want = new Float32Array([0.5, 0.6, 0.7, 1, 1, 2, 3, 0.25, 0.4, 0.3, 0.8, 0.9]);
  assert.deepEqual(t.data.subarray(0, 12), want);
  want[7] = 0; // the cutoff is written for mask materials only
  assert.deepEqual(t.data.subarray(12, 24), want);
  assert.deepEqual(Array.from(t.featuresOf), [TEX_ALL, 0]);
  assert.deepEqual(Array.from(t.uvFold), [0, 0]);
  assert.deepEqual(Array.from(t.uv), [1, 1, 0, 0, 1, 1, 0, 0]);
  assert.deepEqual(Array.from(t.uvBakeOf), [0, 0]);
});

test('placement bits: one per textured slot that has a transform of its own, in a variant of its own', () => {
  const normalUv = affineOfTransform({ offset: [0.1, 0.2], rotation: 0.5, scale: [2, 2] });
  const m: MaterialDesc = { ...BASE, ...ALL, normalUv, emissiveUv: [1, 0, 0, 1, 0.5, 0] };
  assert.equal(materialTextures(m), TEX_ALL | UVX_NORMAL | UVX_EMISSIVE);
  assert.equal(materialTextures({ ...BASE, ...ALL, ormUv: [4, 0, 0, 1, 0, 0] }), TEX_ALL | UVX_ORM);
  const v = pipelineVariant(1, 1, 0, materialTextures(m));
  assert.equal(variantTextures(v), TEX_ALL | UVX_NORMAL | UVX_EMISSIVE);
  assert.ok(v >= 16 * BASE_VARIANTS);          // outside the 192 variants that exist without placements
  assert.ok(v < 65536);                         // the dynamic set keeps a variant in 16 bits
  for (const key of ['normalUv', 'ormUv', 'emissiveUv', 'uvScaleOffset'] as const) {
    assert.throws(() => buildMaterialTables([{ ...BASE, ...ALL, [key]: [1, 0, NaN, 1, 0, 0] }], 4), new RegExp(`material 0 \\(m\\): ${key} has a non-finite number`));
    assert.throws(() => buildMaterialTables([{ ...BASE, ...ALL, [key]: [1, 0] }], 4), new RegExp(`${key} needs`));
  }
});

test('placement blocks: regions 1 and 2 behind the parameter blocks, identity where a slot has none', () => {
  const normalUv = affineOfTransform({ offset: [0.1, 0.2], rotation: 0.5, scale: [-2, 2] });
  const descs: MaterialDesc[] = [
    { ...BASE, ...ALL },
    { ...BASE, ...ALL, name: 'placed', normalUv, ormUv: [4, 0, 0, 1, 0.25, 0.5], emissiveUv: [0, 1, -1, 0, 1, 0], uvScaleOffset: [3, 2, 0.25, 0] },
    { ...BASE, name: 'plain' },
  ];
  const t = buildMaterialTables(descs, 4);
  const n = descs.length;
  assert.equal(t.placed, true);
  assert.equal(t.data.length, 3 * n * MATERIAL_FLOATS);
  // The parameter blocks are what they are without placements.
  assert.deepEqual(t.data.subarray(0, n * MATERIAL_FLOATS), buildMaterialTables(descs.map(({ normalUv: _n, ormUv: _o, emissiveUv: _e, ...rest }) => rest), 4).data);
  const f32 = (a: ArrayLike<number>): number[] => Array.from(new Float32Array(a));
  const block = (plane: number, i: number, at: number, count: number): number[] => Array.from(t.data.subarray((plane * n + i) * MATERIAL_FLOATS + at, (plane * n + i) * MATERIAL_FLOATS + at + count));
  // Material 1: its three placements and the normal map's frame (mirrored: the handedness flips).
  assert.deepEqual(block(1, 1, MA_NORMAL_LINEAR, 4), f32(normalUv.slice(0, 4)));
  assert.deepEqual(block(1, 1, MA_NORMAL_OFFSET, 2), f32([0.1, 0.2]));
  assert.deepEqual(block(1, 1, MA_ORM_LINEAR, 4), [4, 0, 0, 1]);
  assert.deepEqual(block(1, 1, MA_ORM_OFFSET, 2), [0.25, 0.5]);
  assert.deepEqual(block(2, 1, MB_EMISSIVE_LINEAR, 4), [0, 1, -1, 0]);
  assert.deepEqual(block(2, 1, MB_EMISSIVE_OFFSET, 2), [1, 0]);
  const [fx, fy] = block(2, 1, MB_NORMAL_FRAME, 2);
  assert.ok(Math.abs(Math.hypot(fx, fy) - 1) < 1e-6);
  // The vertex tangents belong to the stored uv0, so the frame is that of the normal map's whole map from it:
  // its placement after the material's fold (scale 3 along u, 2 along v). The step x·T + y·B on the surface,
  // (x, −y) in the stored uv0, must move the normal map's u forward and leave its v alone.
  const total = [normalUv[0] * 3, normalUv[1] * 2, normalUv[2] * 3, normalUv[3] * 2];
  assert.ok(total[0] * fx - total[1] * fy > 0 && Math.abs(total[2] * fx - total[3] * fy) < 1e-6);
  const l = Math.hypot(4 * Math.cos(0.5), 6 * Math.sin(0.5));
  assert.ok(Math.abs(fx + 4 * Math.cos(0.5) / l) < 1e-6 && Math.abs(fy + 6 * Math.sin(0.5) / l) < 1e-6);
  // The placement alone gives another direction when the fold scales u and v differently: the frame is not that.
  assert.ok(Math.abs(fx + Math.cos(0.5)) > 1e-3);
  assert.deepEqual(block(2, 1, MB_NORMAL_HANDED, 1), [-1]);
  // Materials 0 and 2: identity placements and frame, whatever pipeline reads them.
  for (const i of [0, 2]) {
    assert.deepEqual(block(1, i, 0, 12), [1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1]);
    assert.deepEqual(block(2, i, 0, 12), [1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0]);
  }
  assert.deepEqual(Array.from(t.uvFold), [0, 1, 0]);
  assert.deepEqual(Array.from(t.uv.subarray(4, 8)), [3, 2, 0.25, 0]);
  // The blocks never share a float: linear parts and offsets are disjoint in both.
  assert.deepEqual([MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_OFFSET, MA_ORM_LINEAR], [M_BASE_COLOR, M_EMISSIVE, M_EMISSIVE + 2, M_PBR]);
  assert.deepEqual([MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET, MB_NORMAL_FRAME, MB_NORMAL_HANDED], [M_BASE_COLOR, M_EMISSIVE, M_EMISSIVE + 2, M_PBR]);
});

test('the fold: one multiply-add in the record does the mesh range and the material placement', () => {
  const f = new Float32Array(INSTANCE_FLOATS * 2);
  const o = INSTANCE_FLOATS;
  // mesh uv0 range: scale (5, 0.5), offset (−1, 0.25); material: scale (3, −2), offset (0.25, 1)
  f.set([5, 0.5, -1, 0.25], o + I_UV0);
  const before = f.slice();
  foldUv(f, o, new Float32Array([9, 9, 9, 9, 3, -2, 0.25, 1]), 4);
  assert.deepEqual(Array.from(f.subarray(o + I_UV0, o + I_UV0 + 4)), [15, -1, -2.75, 0.5]);
  // Nothing else in the record or its neighbour moves.
  for (let i = 0; i < f.length; i++) if (i < o + I_UV0 || i >= o + I_UV0 + 4) assert.equal(f[i], before[i]);
  // Folded dequantisation equals dequantising, then placing.
  for (const q of [0, 1 / 65535, 0.5, 1]) {
    const u = q * 5 - 1, v = q * 0.5 + 0.25;
    assert.ok(Math.abs(q * f[o + I_UV0] + f[o + I_UV0 + 2] - (u * 3 + 0.25)) < 1e-5);
    assert.ok(Math.abs(q * f[o + I_UV0 + 1] + f[o + I_UV0 + 3] - (v * -2 + 1)) < 1e-5);
  }
});

test('spawn writes the fold for materials that have one and the mesh range untouched for the others', () => {
  const { device } = countingDevice();
  const { arena, materials } = fakeContent([1, 1]);
  const m = materials as unknown as { uvFold: Uint8Array; uv: Float32Array; uvBakeOf: Uint16Array; featuresOf: Uint32Array };
  // Material 1 tiles ×3 and ×2 with an offset; the fake meshes have uv0 scale 1 and offset 1.
  m.uvFold[1] = 1;
  m.uv.set([3, 2, 0.25, 0.5], 4);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 8, 8);
  spawnDynamic(set, arena, materials, 0);
  spawnDynamic(set, arena, materials, 1, { materials: [1] });
  spawnDynamic(set, arena, materials, 1);
  const uv = (it: number): number[] => Array.from(set.records.subarray(it * INSTANCE_FLOATS + I_UV0, it * INSTANCE_FLOATS + I_UV0 + 4));
  const items = [1, 2, 3].map(slot => set.firstItem[slot]);
  assert.deepEqual(uv(items[0]), [1, 1, 1, 1]);
  assert.deepEqual(uv(items[1]), [3, 2, 3.25, 2.5]);      // the placement follows the material onto another mesh
  assert.deepEqual(uv(items[2]), [1, 1, 1, 1]);

  // A material whose geometry was packed with a transform in its UVs cannot move to other geometry.
  m.uvBakeOf[1] = 1;
  m.featuresOf[1] = TEX_BASE;
  assert.throws(() => spawnDynamic(set, arena, materials, 0, { materials: [1] }),
    /spawn: mesh 0 submesh 0: material 1 \(b\) cannot replace material 0 \(a\): its texture transform was written into the UVs of its own geometry/);
});

test('material overrides: allowed when the UVs fit, refused by name when they were packed for another transform', () => {
  const t = { uvBakeOf: new Uint16Array([0, 1, 1, 2, 0]), featuresOf: new Uint32Array([1, 1, 1, 1, 0]), features2Of: new Uint32Array(5), names: ['plain', 'turned', 'turned too', 'mirrored', 'untextured'] };
  assert.doesNotThrow(() => checkMaterialOverride(t, 1, 1, 'x'));
  assert.doesNotThrow(() => checkMaterialOverride(t, 1, 2, 'x'));       // packed with the same transform
  assert.doesNotThrow(() => checkMaterialOverride(t, 3, 4, 'x'));       // no textures: nothing to misplace
  assert.throws(() => checkMaterialOverride(t, 0, 1, 'static 7: submesh 0'), /static 7: submesh 0: material 1 \(turned\) cannot replace material 0 \(plain\)/);
  assert.throws(() => checkMaterialOverride(t, 1, 3, 'x'), /material 3 \(mirrored\) cannot replace material 1 \(turned\)/);
  assert.throws(() => checkMaterialOverride(t, 1, 0, 'x'), /material 0 \(plain\) cannot replace material 1 \(turned\): the geometry was packed with the texture transform of its own material/);
  // The ids come from MaterialDesc.uvBaked: equal transforms get equal ids.
  const tables = buildMaterialTables([
    { ...BASE }, { ...BASE, uvBaked: [0, 1, -1, 0, 0] }, { ...BASE, uvBaked: [0, 1, -1, 0, 0] }, { ...BASE, uvBaked: [-1, 0, 0, 1, 0] }, { ...BASE, uvBaked: [1, 0, 0, 1, 1] },
  ], 0);
  assert.deepEqual(Array.from(tables.uvBakeOf), [0, 1, 1, 2, 3]);
});

test('merged statics keep one material per merged mesh and its UVs, so the fold in their record places them alike', () => {
  const mk = (material: number): ReturnType<typeof finish> => { const b = builder(); quad(b, 2, 2, 3); return finish(b, 'q', { material }); };
  const meshes = [mk(0), mk(1), mk(0)];
  const statics = [0, 1, 2].map((mesh, i) => ({ mesh, position: [i * 3, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }));
  const r = mergeStatics({ meshes, statics, mergeableMaterial: () => true });
  assert.equal(r.merged.length, 2);
  for (const g of r.merged) {
    const merged = r.meshes[g.mesh];
    assert.equal(merged.submeshes.length, 1);
    assert.equal(merged.submeshes[0].material, g.material);
    // Every merged vertex has the uv0 of its source, within one step of the two 16-bit grids.
    const d = decodeVertices('static', merged.vertices, merged.vertexCount, merged.aabbMin, merged.aabbMax, merged.uvMin, merged.uvMax);
    const src = meshes[statics[g.sources[0]].mesh];
    const s = decodeVertices('static', src.vertices, src.vertexCount, src.aabbMin, src.aabbMax, src.uvMin, src.uvMax);
    const step = Math.max(merged.uvMax[0] - merged.uvMin[0], merged.uvMax[1] - merged.uvMin[1]) / 65535;
    for (let v = 0; v < src.vertexCount; v++) {
      const found = Array.from({ length: merged.vertexCount }, (_, k) => k).some(k =>
        Math.abs(d.uv0[k * 2] - s.uv0[v * 2]) <= 2 * step && Math.abs(d.uv0[k * 2 + 1] - s.uv0[v * 2 + 1]) <= 2 * step);
      assert.ok(found, `vertex ${v}`);
    }
  }
});

test('shader texts: the default forward module is the placed one without the placement pieces', () => {
  const placed = forwardPlacedWgsl();
  assert.equal(forwardPlacedWgsl(), placed);
  // The default text knows nothing of placements, and neither does shadow depth (it samples the folded uv0).
  for (const text of [forwardWgsl, shadowDepthWgsl]) for (const word of ['UVX_', 'placeUv', 'arrayLength', 'counts.w', 'uvNormal', 'uvOrm', 'uvEmissive']) {
    assert.ok(!text.includes(word), word);
  }
  // Take the three pieces out of the placed text and give the three samples their plain coordinate back.
  let t = placed;
  assert.equal(FORWARD_PLACED_PIECES.length, 3);
  for (const piece of FORWARD_PLACED_PIECES) {
    assert.equal(t.split(piece).length, 2, 'each piece is in the placed text once');
    t = t.replace(piece, '');
  }
  for (const [own, slot] of [['uvNormal', 'normalTex'], ['uvOrm', 'ormTex'], ['uvEmissive', 'emissiveTex']]) {
    const sample = `textureSample(${slot}, materialSampler, ${own})`;
    assert.equal(t.split(sample).length, 2, sample);
    t = t.replace(sample, `textureSample(${slot}, materialSampler, uv)`);
  }
  assert.equal(t, forwardWgsl);
  // The base colour texture samples uv0 itself in both: the fold placed it, and shadow depth agrees.
  assert.ok(placed.includes('textureSample(baseColorTex, materialSampler, uv)'));
  // The placed text reads the blocks the way material-layout.ts lays them out.
  assert.equal(materialFloatsWgsl('p', MA_NORMAL_LINEAR, 4), 'p.baseColor');
  assert.equal(materialFloatsWgsl('p', MA_ORM_OFFSET, 2), 'p.emissive.zw');
  assert.equal(materialFloatsWgsl('p', MB_NORMAL_HANDED, 1), 'p.pbr.x');
  assert.throws(() => materialFloatsWgsl('p', 1, 4));
  assert.ok(placed.includes('uvNormal = placeUv(p.baseColor, p.emissive.xy, uv);'));
  assert.ok(placed.includes('uvOrm = placeUv(p.pbr, p.emissive.zw, uv);'));
  assert.ok(placed.includes('uvEmissive = placeUv(p.baseColor, p.emissive.xy, uv);'));
  assert.ok(placed.includes('let frame = p.emissive.zw;'));
  // Regions 1 and 2: blocks N + slot and 2·N + slot, N the frame uniform's counts.w (material-layout.ts).
  assert.deepEqual([REGION_PLACEMENT_A, REGION_PLACEMENT_B], [1, 2]);
  assert.ok(placed.includes('let blocks = frame.counts.w;'));
  assert.equal(placed.split('materials[blocks + in.ids.x]').length, 3);
  assert.equal(placed.split('materials[2u * blocks + in.ids.x]').length, 3);
  assert.equal(MaterialStruct.size, 48);
});
