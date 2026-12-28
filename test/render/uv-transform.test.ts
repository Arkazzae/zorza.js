// Per-instance UV transforms (Instance.uvScale and Instance.uvOffset, ARCHITECTURE §5, §8, §15): uv0 = instance ∘ material ∘ mesh range,
// composed on the CPU into the record's uv0 words, so no shader text changes. Checked here against every case of
// KHR_texture_transform the pack reader places (folded, baked rotation and mirror, TEXCOORD_1, slots placed on their
// own), the sprite-cell helper, what is marked for upload and for the shadow views, lifecycle (reuse, rewrite,
// growth) and allocation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as uvAffine from '../../src/core/math/uv-affine.ts';
import { affineOfTransform, bakeFor, placeMaterialUv, slotRefs, type UvSlot } from '../../src/asset/texture-transform.ts';
import type { TocMaterial, TocTextureRef, TocTextureTransform } from '../../src/asset/pack-format.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import {
  despawnDynamic, prepareDynamic, rewriteDynamic, setDynamicTint, setDynamicUvTransform, spawnDynamic,
  UV_FLOATS, type DynamicSet,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { INSTANCE_BYTES, INSTANCE_FLOATS, I_UV0, spriteCell } from '../../src/render/instance-layout.ts';
import {
  MATERIAL_FLOATS, MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET,
  MS_UV_LINEAR, MS_UV_OFFSET, REGION_PLACEMENT_A, REGION_PLACEMENT_B, REGION_SPECULAR,
} from '../../src/render/material-layout.ts';
import { UVX_EMISSIVE, UVX_NORMAL, UVX_ORM, buildMaterialTables, type MaterialSet } from '../../src/render/materials.ts';
import { MESH_FLOATS, MI_UV0, type MeshArena } from '../../src/render/meshes.ts';
import { createAttachments } from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { countingDevice, fakeContent, fakeMaterials, frustum } from './fakes.ts';
import forwardWgsl from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import '../support/material-options.ts';

// ---- pack materials, as test/asset/texture-transform.test.ts makes them ----

const SAMPLER = { addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', mipmaps: true } as const;
const ref = (texture: number, transform: TocTextureTransform | null = null, texCoord = 0): TocTextureRef => ({ texture, texCoord, sampler: { ...SAMPLER }, transform });
const tr = (offset: [number, number], rotation: number, scale: [number, number]): TocTextureTransform => ({ offset, rotation, scale });
function tocMaterial(over: Partial<TocMaterial>): TocMaterial {
  const m: TocMaterial = {
    name: 'm', model: 0, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false, unlit: false,
    baseColorFactor: [1, 1, 1, 1], metallicFactor: 1, roughnessFactor: 1, emissiveFactor: [0, 0, 0], emissiveStrength: 1,
    normalScale: 1, occlusionStrength: 1, baseColorTexture: null, normalTexture: null, emissiveTexture: null,
    occlusion: null, roughness: null, metallic: null, ormPacked: false, ...over,
  };
  // What the packer writes into the UVs, as it does when packing.
  const bake = bakeFor(m);
  if (bake) m.uvBake = bake;
  return m;
}

/** The renderer's material for a pack material, as the pack reader maps it (pack-reader.ts toMaterialDesc). */
function descOf(m: TocMaterial): MaterialDesc {
  const p = placeMaterialUv(m);
  assert.deepEqual(p.notes, [], 'a case the renderer shows as the file asks');
  return {
    name: m.name, metallic: 1,
    ...(m.baseColorTexture ? { colorTexture: 0 } : {}), ...(m.normalTexture ? { normalTexture: 1 } : {}),
    ...(m.roughness ? { ormTexture: 2 } : {}), ...(m.emissiveTexture ? { emissiveTexture: 3 } : {}),
    ...(p.fold ? { uvScaleOffset: p.fold } : {}),
    ...(p.residual.normal ? { normalUv: p.residual.normal } : {}), ...(p.residual.orm ? { ormUv: p.residual.orm } : {}),
    ...(p.residual.emissive ? { emissiveUv: p.residual.emissive } : {}),
    // KHR_materials_specular: one placement for its textures, the colour texture's when it has one (toMaterialSpecular).
    ...(m.specular ? { specular: {
      strength: m.specular.factor, color: m.specular.colorFactor,
      ...(m.specular.texture ? { strengthTexture: 4 } : {}), ...(m.specular.colorTexture ? { colorTexture: 4 } : {}),
      ...((m.specular.colorTexture ? p.residual.specularColor : p.residual.specular) ? { uv: (m.specular.colorTexture ? p.residual.specularColor : p.residual.specular)! } : {}),
    } } : {}),
    ...(m.uvBake ? { uvBaked: [...m.uvBake.matrix, m.uvBake.texCoord] } : {}),
  };
}

/** A set and a one-mesh arena whose stored uv0 spans [−0.5, 1.5] × [0.25, 1.25], drawn with the scene materials `descs`. */
function rig(descs: MaterialDesc[]): { set: DynamicSet; arena: MeshArena; materials: MaterialSet; data: Float32Array; n: number; device: GPUDevice } {
  const { device } = countingDevice();
  const { arena } = fakeContent([1]);
  arena.meshInfo.set([2, 1, -0.5, 0.25], MI_UV0);
  const tables = buildMaterialTables(descs, 5);
  const n = descs.length;
  const materials = { ...tables, bindGroupOf: new Uint16Array(n), bindGroups: [{}] } as unknown as MaterialSet;
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 8, 8);
  return { set, arena, materials, data: tables.data, n, device };
}

const uv0Of = (set: DynamicSet, it: number): number[] => Array.from(set.records.subarray(it * INSTANCE_FLOATS + I_UV0, it * INSTANCE_FLOATS + I_UV0 + 4));
const bitsOf = (set: DynamicSet, it: number): number[] => Array.from(new Uint32Array(set.records.buffer, it * INSTANCE_BYTES, INSTANCE_FLOATS));

/** The forward and shadow vertex shaders' uv0: the unorm16 value q through the record's scale and offset. */
const seen = (rec: number[], qu: number, qv: number): [number, number] => [qu * rec[0] + rec[2], qv * rec[1] + rec[3]];
/**
 * The placed variant's placeUv: the slot's [a, b, c, d] and [tx, ty] from the material's placement blocks, on uv0; for the
 * specular textures their block's placement, which the specular variants always apply (the identity when there is none).
 */
function placed(data: Float32Array, n: number, slot: UvSlot, uv: [number, number]): [number, number] {
  const a = REGION_PLACEMENT_A * n * MATERIAL_FLOATS, b = REGION_PLACEMENT_B * n * MATERIAL_FLOATS, sp = REGION_SPECULAR * n * MATERIAL_FLOATS;
  const [lin, off] = slot === 'normal' ? [a + MA_NORMAL_LINEAR, a + MA_NORMAL_OFFSET] : slot === 'orm' ? [a + MA_ORM_LINEAR, a + MA_ORM_OFFSET]
    : slot === 'emissive' ? [b + MB_EMISSIVE_LINEAR, b + MB_EMISSIVE_OFFSET] : [sp + MS_UV_LINEAR, sp + MS_UV_OFFSET];
  return [data[lin] * uv[0] + data[lin + 1] * uv[1] + data[off], data[lin + 2] * uv[0] + data[lin + 3] * uv[1] + data[off + 1]];
}
const apply = (m: ArrayLike<number>, u: number, v: number): [number, number] => { const o = [0, 0]; uvAffine.apply(o, 0, m, u, v); return [o[0], o[1]]; };
const near = (a: ArrayLike<number>, b: ArrayLike<number>, eps: number, label: string): void => {
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= eps, `${label}: [${Array.from(a)}] vs [${Array.from(b)}]`);
};

// Instance transforms [scaleU, scaleV, offsetU, offsetV]: a sprite cell, a scroll, a mirror, a stretch.
const INSTANCE: [number, number, number, number][] = [[0.25, 0.5, 0.75, 0.5], [1, 1, 0.3, -0.7], [-1, 1, 1, 0], [3, 0.5, 0, 0.125]];
const QS: [number, number][] = [[0, 0], [1, 0], [0, 1], [0.3, 0.8], [1, 1]];

interface Case { name: string; m: TocMaterial; uses: UvSlot[] }
const CASES: Case[] = [
  { name: 'scale and offset folded into the record', m: tocMaterial({ baseColorTexture: ref(0, tr([0.25, 0.5], 0, [3, 2])), normalTexture: ref(1, tr([0.25, 0.5], 0, [3, 2])) }), uses: ['baseColor', 'normal'] },
  { name: 'a mirror folded as a negative scale (no normal map)', m: tocMaterial({ baseColorTexture: ref(0, tr([1, 0], 0, [-1, 1])), emissiveTexture: ref(3, tr([1, 0], 0, [-1, 1])) }), uses: ['baseColor', 'emissive'] },
  { name: 'a rotation baked into the UVs, its scale and offset folded', m: tocMaterial({ baseColorTexture: ref(0, tr([0.1, 0.2], 0.5, [2, 1.5])), normalTexture: ref(1, tr([0.1, 0.2], 0.5, [2, 1.5])) }), uses: ['baseColor', 'normal'] },
  { name: 'a mirror baked on a normal-mapped material', m: tocMaterial({ baseColorTexture: ref(0, tr([1, 0], 0, [-1, 1])), normalTexture: ref(1, tr([1, 0], 0, [-1, 1])) }), uses: ['baseColor', 'normal'] },
  { name: 'TEXCOORD_1 copied into uv0', m: tocMaterial({ emissiveTexture: ref(3, tr([0.5, 0], 0, [2, 2]), 1) }), uses: ['emissive'] },
  { name: 'placed variant: the normal map tiled and shifted on its own', m: tocMaterial({ baseColorTexture: ref(0), normalTexture: ref(1, tr([0.1, 0], 0, [2, 2])) }), uses: ['baseColor', 'normal'] },
  {
    name: 'placed variant: normal turned, ORM tiled, emissive mirrored and turned, on a tiled base',
    m: tocMaterial({
      baseColorTexture: ref(0, tr([0.25, 0], 0, [2, 2])), normalTexture: ref(1, tr([0, 0], Math.PI / 6, [2, 2])),
      roughness: { ...ref(2, tr([0, 0], 0, [4, 1])), channel: 'g' }, ormPacked: true, emissiveTexture: ref(3, tr([1, 0], Math.PI / 2, [-1, 1])),
    }),
    uses: ['baseColor', 'normal', 'orm', 'emissive'],
  },
  { name: 'placed variant on a baked rotation', m: tocMaterial({ baseColorTexture: ref(0, tr([0.1, 0.2], 0.5, [2, 1.5])), normalTexture: ref(1, tr([0.1, 0], 0, [2, 2])) }), uses: ['baseColor', 'normal'] },
  {
    name: 'KHR_materials_specular: its texture placed on its own, on a tiled base',
    m: tocMaterial({ baseColorTexture: ref(0, tr([0.25, 0], 0, [2, 2])), specular: { factor: 1, colorFactor: [1, 1, 1], texture: ref(4, tr([0.1, 0.3], 0, [3, 3])), colorTexture: null } }),
    uses: ['baseColor', 'specular'],
  },
  {
    name: 'KHR_materials_specular: its colour texture placed like the base colour',
    m: tocMaterial({ baseColorTexture: ref(0, tr([0.25, 0], 0, [2, 2])), specular: { factor: 1, colorFactor: [1, 1, 1], texture: null, colorTexture: ref(4, tr([0.25, 0], 0, [2, 2])) } }),
    uses: ['baseColor', 'specularColor'],
  },
];

test('composition: every slot samples T_slot ∘ T_basis⁻¹ ∘ P ∘ T_basis of the file UV, for every texture-transform case', () => {
  for (const { name, m, uses } of CASES) {
    const desc = descOf(m), { set, arena, materials, data, n } = rig([desc]);
    const refs = slotRefs(m);
    const basis = uses[0];
    const tBasis = affineOfTransform(refs[basis]!.transform), tBasisInv = uvAffine.invert(uvAffine.create(), tBasis)!;
    // The stored uv0 is the file's UV set through the bake's linear map (the packer's UvBake); undo it.
    const bake = m.uvBake ? [...m.uvBake.matrix, 0, 0] : uvAffine.create();
    const unbake = uvAffine.invert(uvAffine.create(), bake)!;
    const slot = spawnDynamic(set, arena, materials, 0), it = set.firstItem[slot];
    for (const P of INSTANCE) {
      setDynamicUvTransform(set, arena, materials, slot, P[0], P[1], P[2], P[3]);
      const rec = uv0Of(set, it), pAffine = [P[0], 0, 0, P[1], P[2], P[3]];
      for (const [qu, qv] of QS) {
        const file = apply(unbake, -0.5 + 2 * qu, 0.25 + qv);
        const uv0 = seen(rec, qu, qv);
        // The basis slot (base colour when it has a texture) samples uv0 itself: P after the material's own transform.
        const expectedBasis = apply(pAffine, ...apply(tBasis, file[0], file[1]));
        near(uv0, expectedBasis, 2e-5, `${name}, P ${P}: ${basis}`);
        for (const s of uses.slice(1)) {
          // The specular textures always go through their block's placement; the others only in a placed variant.
          const specular = s === 'specular' || s === 'specularColor';
          const residual = specular || (materials.featuresOf[0] & (s === 'normal' ? UVX_NORMAL : s === 'orm' ? UVX_ORM : UVX_EMISSIVE)) !== 0;
          const got = residual ? placed(data, n, s, uv0) : uv0;
          // P acts in the basis texture's UV space; every other slot keeps its placement relative to it.
          const tSlot = affineOfTransform(refs[s]!.transform);
          const expected = apply(tSlot, ...apply(tBasisInv, ...expectedBasis));
          near(got, expected, 5e-5, `${name}, P ${P}: ${s}${residual ? ' (placed)' : ''}`);
          // A slot that shares the basis transform samples exactly P after its own transform.
          if (JSON.stringify(refs[s]!.transform) === JSON.stringify(refs[basis]!.transform)) {
            near(got, apply(pAffine, ...apply(tSlot, file[0], file[1])), 2e-5, `${name}, P ${P}: ${s} after its own`);
          }
        }
      }
    }
  }
});

test('composition: where the slot\'s own placement and P commute, a placed slot samples P after its own transform', () => {
  // A pure scale on both, and a pure offset on both: R ∘ P = P ∘ R, so R ∘ P ∘ T = P ∘ T_slot.
  const pairs: [TocTextureTransform, [number, number, number, number]][] = [
    [tr([0, 0], 0, [2, 3]), [0.25, 0.5, 0, 0]],
    [tr([0.3, 0.1], 0, [1, 1]), [1, 1, 0.75, -0.25]],
  ];
  for (const [tn, P] of pairs) {
    const m = tocMaterial({ baseColorTexture: ref(0), normalTexture: ref(1, tn) });
    const { set, arena, materials, data, n } = rig([descOf(m)]);
    const slot = spawnDynamic(set, arena, materials, 0);
    setDynamicUvTransform(set, arena, materials, slot, ...P);
    const rec = uv0Of(set, set.firstItem[slot]);
    for (const [qu, qv] of QS) {
      const file: [number, number] = [-0.5 + 2 * qu, 0.25 + qv];
      near(placed(data, n, 'normal', seen(rec, qu, qv)), apply([P[0], 0, 0, P[1], P[2], P[3]], ...apply(affineOfTransform(tn), ...file)), 2e-5, `normal ${JSON.stringify(tn)}, P ${P}`);
    }
  }
  // And where they do not (a scroll on a normal map tiled ×2), the normal map moves as far on the surface as the base
  // colour does: twice as far in its own UV, the material moving as one.
  const m = tocMaterial({ baseColorTexture: ref(0), normalTexture: ref(1, tr([0, 0], 0, [2, 2])) });
  const { set, arena, materials, data, n } = rig([descOf(m)]);
  const slot = spawnDynamic(set, arena, materials, 0);
  const before = placed(data, n, 'normal', seen(uv0Of(set, set.firstItem[slot]), 0.5, 0.5));
  setDynamicUvTransform(set, arena, materials, slot, 1, 1, 0.1, 0);
  const after = placed(data, n, 'normal', seen(uv0Of(set, set.firstItem[slot]), 0.5, 0.5));
  near([after[0] - before[0], after[1] - before[1]], [0.2, 0], 1e-6, 'a scroll of 0.1 moves the ×2 normal map by 0.2 of its UV');
});

test('composition: the identity is no transform, values never compound, and the material\'s fold stays in', () => {
  // A mesh range with −0 in it: a fold of the identity would turn it into +0.
  const desc = descOf(tocMaterial({ baseColorTexture: ref(0, tr([0.25, 0.5], 0, [3, 2])) }));
  const { set, arena, materials } = rig([desc, { ...desc, name: 'plain', uvScaleOffset: undefined }]);
  arena.meshInfo.set([2, 1, -0, 0.25], MI_UV0);
  const folded = spawnDynamic(set, arena, materials, 0), plain = spawnDynamic(set, arena, materials, 0, { materials: [1] });
  const fresh = [bitsOf(set, set.firstItem[folded]), bitsOf(set, set.firstItem[plain])];
  assert.ok(Object.is(set.records[set.firstItem[plain] * INSTANCE_FLOATS + I_UV0 + 2], -0), 'the record holds the mesh range\'s −0');
  for (const h of [folded, plain]) {
    setDynamicUvTransform(set, arena, materials, h, 1, 1, 0, 0);
    assert.equal(set.uvx!.on[h], 0);
    assert.equal(set.coldCount, 2, 'spawns marked; the identity on a fresh instance changes nothing');
  }
  assert.deepEqual([bitsOf(set, set.firstItem[folded]), bitsOf(set, set.firstItem[plain])], fresh, 'the identity writes nothing');
  // Set twice, then another value, then the identity: each write starts from the mesh range and the material's fold.
  for (let k = 0; k < 3; k++) for (const h of [folded, plain]) setDynamicUvTransform(set, arena, materials, h, 0.5, 0.25, 0.125, 0.5 + k);
  const fold = desc.uvScaleOffset as number[];
  const expect = (mat: number[] | null, P: number[]): number[] => {
    let r = [2, 1, -0, 0.25];
    for (const t of mat ? [mat, P] : [P]) r = [Math.fround(r[0] * t[0]), Math.fround(r[1] * t[1]), Math.fround(r[2] * t[0] + t[2]), Math.fround(r[3] * t[1] + t[3])];
    return r;
  };
  assert.deepEqual(uv0Of(set, set.firstItem[folded]), expect(fold, [0.5, 0.25, 0.125, 2.5]));
  assert.deepEqual(uv0Of(set, set.firstItem[plain]), expect(null, [0.5, 0.25, 0.125, 2.5]));
  for (const h of [folded, plain]) setDynamicUvTransform(set, arena, materials, h, 1, 1, 0, 0);
  assert.deepEqual([bitsOf(set, set.firstItem[folded]), bitsOf(set, set.firstItem[plain])], fresh, 'back to the identity: the bits of a fresh spawn');
  assert.deepEqual(Array.from(set.uvx!.values.subarray(folded * UV_FLOATS, folded * UV_FLOATS + 4)), [1, 1, 0, 0]);
  assert.throws(() => setDynamicUvTransform(set, arena, materials, folded, 1, NaN, 0, 0), /setUvTransform: \(1, NaN, 0, 0\) is not finite/);
  assert.throws(() => setDynamicUvTransform(set, arena, materials, folded, 1, 1, Infinity, 0), /not finite/);
});

test('the shaders: forward and shadow depth both place uv0 with the record\'s words alone, so a transform there reaches both', () => {
  // What the composition relies on: no shader places uv0 before the record does (the placed slots' residuals come
  // after it, in the fragment stage), and shadow depth's alpha test reads the same uv0.
  assert.equal(forwardWgsl.split('uv.xy * inst.uv0.xy + inst.uv0.zw').length - 1, 1, 'forward: one uv0, from the record');
  assert.equal(shadowDepthWgsl.split('uv.xy * f.inst.uv0.xy + f.inst.uv0.zw').length - 1, 1, 'shadow depth: the same uv0');
  assert.match(shadowDepthWgsl, /textureSample\(baseColorTex, materialSampler, in\.uv\)\.a/, 'shadow depth alpha-tests base colour with it');
});

test('spriteCell: cells row by row from the top left, frames wrap both ways, fractions round down', () => {
  const out = new Float32Array(4), cell = (c: number, r: number, f: number): number[] => Array.from(spriteCell(new Float64Array(4), c, r, f));
  assert.equal(spriteCell(out, 4, 2, 0), out);
  assert.deepEqual(cell(4, 2, 0), [0.25, 0.5, 0, 0]);
  assert.deepEqual(cell(4, 2, 1), [0.25, 0.5, 0.25, 0]);
  assert.deepEqual(cell(4, 2, 3), [0.25, 0.5, 0.75, 0]);
  assert.deepEqual(cell(4, 2, 4), [0.25, 0.5, 0, 0.5]);
  assert.deepEqual(cell(4, 2, 7), [0.25, 0.5, 0.75, 0.5]);
  assert.deepEqual(cell(4, 2, 8), cell(4, 2, 0));
  assert.deepEqual(cell(4, 2, 8 * 1000 + 5), cell(4, 2, 5));
  assert.deepEqual(cell(4, 2, -1), cell(4, 2, 7));
  assert.deepEqual(cell(4, 2, -9), cell(4, 2, 7));
  assert.deepEqual(cell(4, 2, 2.99), cell(4, 2, 2));
  assert.deepEqual(cell(4, 2, -0.5), cell(4, 2, 7));
  for (const x of cell(4, 2, -0)) assert.ok(!Object.is(x, -0), 'frame −0 gives the offsets of frame 0, without −0');
  assert.deepEqual(cell(1, 1, 5), [1, 1, 0, 0], 'a sheet of one cell is the identity');
  // Through the record: cell k of a 3 × 3 sheet samples exactly that cell's square of the texture.
  const { set, arena, materials } = rig([descOf(tocMaterial({ baseColorTexture: ref(0) }))]);
  arena.meshInfo.set([1, 1, 0, 0], MI_UV0);
  const h = spawnDynamic(set, arena, materials, 0);
  for (let k = 0; k < 9; k++) {
    const c = spriteCell(new Float64Array(4), 3, 3, k);
    setDynamicUvTransform(set, arena, materials, h, c[0], c[1], c[2], c[3]);
    const rec = uv0Of(set, set.firstItem[h]);
    near(seen(rec, 0, 0), [(k % 3) / 3, Math.floor(k / 3) / 3], 1e-7, `cell ${k}, top left`);
    near(seen(rec, 1, 1), [(k % 3 + 1) / 3, (Math.floor(k / 3) + 1) / 3], 1e-7, `cell ${k}, bottom right`);
  }
});

test('uploads: a change marks the instance\'s records once and uploads exactly them; an unchanged value nothing', () => {
  const { device, counts } = countingDevice();
  const { arena, materials } = fakeContent([1, 2]);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 64, 128);
  const planes = frustum();
  const slots = Array.from({ length: 40 }, (_, i) => spawnDynamic(set, arena, materials, i & 1));
  prepareDynamic(set, arena, planes, 0, 0, 10);
  assert.equal(set.uvx, null, 'a set that never had a transform has no state');
  const two = slots[9], one = slots[20];
  const frame = (): number => { const b = counts.recordBytes; prepareDynamic(set, arena, planes, 0, 0, 10); return counts.recordBytes - b; };
  // 1/3 is not a float32: the value is compared as stored, so setting it again is no change.
  for (let k = 0; k < 2; k++) {
    setDynamicUvTransform(set, arena, materials, two, 1 / 3, 1 / 3, 2 / 3, 1 / 3);
    setDynamicUvTransform(set, arena, materials, one, 1 / 3, 1 / 3, 2 / 3, 1 / 3);
    const items = [set.firstItem[two], set.itemNext[set.firstItem[two]], set.firstItem[one]];
    if (k === 0) {
      assert.equal(set.uvx!.values.length, set.capacity * UV_FLOATS, 'the first call makes the state for every slot');
      assert.deepEqual(Array.from(set.coldList.subarray(0, set.coldCount)).sort((a, b) => a - b), items.sort((a, b) => a - b), 'the instances\' items, once each');
      assert.equal(frame(), 3 * INSTANCE_BYTES);
    } else {
      assert.equal(set.coldCount, 0, 'the same values again: nothing marked');
      assert.equal(frame(), 0);
    }
  }
  // A tint and a transform in the same frame: one upload of the record.
  setDynamicTint(set, one, 0.5, 0.5, 0.5, 1);
  setDynamicUvTransform(set, arena, materials, one, 0.5, 1, 0, 0);
  assert.equal(set.coldCount, 1);
  assert.equal(frame(), INSTANCE_BYTES);
});

test('lifecycle: a spawn into a reused slot starts at the identity, kept items included; a rewrite resets; growth keeps them', () => {
  const { device } = countingDevice();
  const { arena, materials } = fakeContent([1, 2]);
  arena.meshInfo.set([2, 1, -0.5, 0.25], MI_UV0);
  arena.meshInfo.set([1, 3, 0.5, -1], MESH_FLOATS + MI_UV0);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 8);
  const att = createAttachments();
  const planes = frustum();
  const items = (h: number): number[] => { const r: number[] = []; for (let it = set.firstItem[h], s = 0; s < set.itemCount[h]; s++, it = set.itemNext[it]) r.push(it); return r; };
  const a = spawnDynamic(set, arena, materials, 1), b = spawnDynamic(set, arena, materials, 0);
  const freshA = items(a).map(it => bitsOf(set, it)), freshB = items(b).map(it => bitsOf(set, it));
  setDynamicUvTransform(set, arena, materials, a, 0.5, 0.5, 0.5, 0);
  setDynamicUvTransform(set, arena, materials, b, 0.5, 0.5, 0, 0.5);
  prepareDynamic(set, arena, planes, 0, 0, 10);
  // Despawned and spawned again with the same mesh: the slot and its items are kept, and the uv0 words written back.
  const keptItems = items(a);
  despawnDynamic(set, set.handles[a]);
  flushRemovals(set, arena, att);
  const a2 = spawnDynamic(set, arena, materials, 1);
  assert.equal(a2, a, 'the same slot');
  assert.deepEqual(items(a2), keptItems, 'its items kept');
  assert.deepEqual(items(a2).map(it => bitsOf(set, it)), freshA, 'the records of a fresh spawn');
  for (const it of keptItems) assert.equal(set.coldMark[it], 1, 'and queued for upload');
  assert.equal(set.uvx!.on[a2], 0);
  // Despawned and spawned again as another mesh: the items are re-keyed and rewritten whole, without the transform.
  despawnDynamic(set, set.handles[b]);
  flushRemovals(set, arena, att);
  const c = spawnDynamic(set, arena, materials, 1);
  assert.equal(c, b, 'the same slot, another kind');
  assert.deepEqual(items(c).map(it => bitsOf(set, it).slice(I_UV0, I_UV0 + 4)), freshA.map(r => r.slice(I_UV0, I_UV0 + 4)));
  assert.equal(set.uvx!.on[c], 0);
  // A rewrite in place writes what a spawn writes: the identity.
  setDynamicUvTransform(set, arena, materials, c, 2, 2, 0, 0);
  rewriteDynamic(set, arena, materials, c);
  assert.deepEqual(items(c).map(it => bitsOf(set, it).slice(I_UV0, I_UV0 + 4)), freshA.map(r => r.slice(I_UV0, I_UV0 + 4)));
  assert.equal(set.uvx!.on[c], 0);
  // Growth: the instance keeps its transform and its records; new slots start at the identity.
  setDynamicUvTransform(set, arena, materials, c, 0.25, 0.5, 0.75, 0);
  const held = items(c).map(it => bitsOf(set, it));
  const capacity = set.capacity;
  while (set.capacity === capacity) spawnDynamic(set, arena, materials, 0);
  assert.ok(set.uvx!.values.length === set.capacity * UV_FLOATS && set.uvx!.on.length === set.capacity);
  assert.deepEqual(Array.from(set.uvx!.values.subarray(c * UV_FLOATS, c * UV_FLOATS + 4)), [0.25, 0.5, 0.75, 0]);
  assert.deepEqual(items(c).map(it => bitsOf(set, it)), held);
  for (let h = capacity; h < set.capacity; h++) assert.deepEqual(Array.from(set.uvx!.values.subarray(h * UV_FLOATS, h * UV_FLOATS + 4)), [1, 1, 0, 0]);
  const last = set.count - 1;
  assert.deepEqual(bitsOf(set, set.firstItem[last]).slice(I_UV0, I_UV0 + 4), freshB[0].slice(I_UV0, I_UV0 + 4));
});

test('shadow marking: only a visible, casting instance with a mask item is marked changed, and only on a change', () => {
  const { device } = countingDevice();
  const { arena } = fakeContent([1, 2]);
  const materials = fakeMaterials(); // 3 alpha-tests (mask), 0 is opaque, 1 blended
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 16, 32);
  set.trackMoves = true;
  const mask = spawnDynamic(set, arena, materials, 1, { materials: [0, 3] });
  const opaque = spawnDynamic(set, arena, materials, 0);
  const hidden = spawnDynamic(set, arena, materials, 0, { materials: [3], visible: false });
  const quiet = spawnDynamic(set, arena, materials, 0, { materials: [3], castShadows: false });
  prepareDynamic(set, arena, frustum(), 0, 0, 10);
  const changed = (): number[] => Array.from(set.changedList.subarray(0, set.changedCount));
  for (const h of [mask, opaque, hidden, quiet]) setDynamicUvTransform(set, arena, materials, h, 0.5, 0.5, 0.25, 0);
  assert.deepEqual(changed(), [mask]);
  prepareDynamic(set, arena, frustum(), 0, 0, 10);
  assert.equal(set.moved[mask], 1, 'counted as moved in the next prepare');
  setDynamicUvTransform(set, arena, materials, mask, 0.5, 0.5, 0.25, 0);
  assert.deepEqual(changed(), [], 'the same value: no change');
  set.trackMoves = false;
  setDynamicUvTransform(set, arena, materials, mask, 1, 1, 0, 0);
  assert.deepEqual(changed(), [], 'no shadow views: nothing to mark');
});

test('no allocation: 10 000 instances given a new transform every frame (and what it costs)', (t) => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const { device, counts } = countingDevice();
  const N = 10000;
  for (const subs of [1, 2]) {
    const { arena, materials } = fakeContent([subs]);
    const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, N, N * subs);
    const slots = new Int32Array(N);
    for (let i = 0; i < N; i++) slots[i] = spawnDynamic(set, arena, materials, 0);
    const planes = frustum();
    prepareDynamic(set, arena, planes, 0, 0, 10);
    // Offsets as tagged numbers (made once, as a game's own state would be): a double passed to a call that is not
    // inlined would otherwise be boxed by the harness itself.
    const offsets: number[] = [{} as unknown as number];
    offsets.length = 0;
    for (let k = 0; k < 64; k++) offsets.push(0.001 + k / 64);
    const frame = (f: number): void => {
      for (let i = 0; i < N; i++) setDynamicUvTransform(set, arena, materials, slots[i], 0.25, 0.5, offsets[(f + i) & 63], 0.5);
    };
    // Node's performance.now allocates: prepareDynamic's timers are stubbed while the heap is watched. A warm-up first:
    // optimising compiles, and compiling allocates.
    const now = performance.now;
    (performance as unknown as { now: () => number }).now = () => 0;
    try {
      for (let f = 0; f < 600; f++) { frame(f); prepareDynamic(set, arena, planes, 0, 0, 10); }
      // On a loaded machine the optimised code can arrive after the warm-up, and the code before it boxes numbers:
      // the window it arrives in grows by megabytes. A real allocation grows every window, so the smallest of up to
      // eight is held to the bound.
      let best = Infinity;
      for (let round = 0; round < 8 && best >= 64 * 1024; round++) {
        gc();
        const heap = process.memoryUsage().heapUsed;
        for (let f = 0; f < 300; f++) { frame(f); prepareDynamic(set, arena, planes, 0, 0, 10); }
        best = Math.min(best, process.memoryUsage().heapUsed - heap);
      }
      assert.ok(best < 64 * 1024, `the heap grew ${best} B over 300 frames of 10 000 transforms (the best window)`);
    } finally {
      (performance as unknown as { now: () => number }).now = now;
    }
    // Cost: the fastest of a few timed rounds of 60 frames, setter alone and with the frame's record upload.
    let set1 = Infinity, prep = Infinity;
    const b0 = counts.recordBytes, w0 = counts.writes;
    for (let round = 0; round < 5; round++) {
      const a = performance.now();
      for (let f = 0; f < 60; f++) frame(f);
      const b = performance.now();
      set1 = Math.min(set1, (b - a) / 60);
      const c = performance.now();
      prepareDynamic(set, arena, planes, 0, 0, 10);
      prep = Math.min(prep, performance.now() - c);
    }
    const bytes = (counts.recordBytes - b0) / 5, writes = (counts.writes - w0) / 5;
    assert.equal(bytes, N * subs * INSTANCE_BYTES, 'every record of every instance, once');
    t.diagnostic(`${subs} submesh(es): ${(set1 * 1e6 / N).toFixed(1)} ns per call (${set1.toFixed(3)} ms per frame of ${N}); `
      + `prepare with the records ${prep.toFixed(3)} ms; ${(bytes / 1048576).toFixed(2)} MiB of records in ${writes.toFixed(0)} writes per frame`);
  }
});
