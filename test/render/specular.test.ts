// KHR_materials_specular in the renderer (ARCHITECTURE §5, §6, §7): the specular forward module is one of the
// four forward texts with a list of edits and nothing else, the specular blocks sit where the placed text does not
// look, a specular material's bind group has the specular layout and its shadow group the plain one, the
// specular state reaches the pipeline as a module, a layout and override constants of its own, and content without
// the extension compiles, binds and lays out exactly what it did before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import forwardWgsl, {
  FORWARD_SPECULAR_EDITS, forwardExtendedWgsl, forwardMorphWgsl, forwardPlacedWgsl, forwardSpecularWgsl,
} from '../../shaders/forward.wgsl.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { DIELECTRIC_F0 } from '../../src/render/material-layout.ts';
import { resolveMaterial, type ResolvedTexture } from '../../src/render/content-defaults.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import {
  BASE_VARIANTS, createForwardPipelines, CUSTOM_VARIANT_FIRST, ensureForwardVariants, featureIndex, featureWord, pipelineVariant, PIPELINE_VARIANTS,
  specularMaterialLayout, variantOf, variantSpecular, variantWord,
} from '../../src/render/forward-pipelines.ts';
import {
  MATERIAL_FLOATS, MA_NORMAL_LINEAR, MB_EMISSIVE_OFFSET, MS_FACTOR, MS_UV_LINEAR, MS_UV_OFFSET, REGION_PLACEMENT_A, REGION_PLACEMENT_B,
  REGION_SPECULAR,
} from '../../src/render/material-layout.ts';
import { materialRegions } from '../../src/render/material-options.ts';
import {
  ALPHA_MASK, ALPHA_OPAQUE, FEATURE_MORPH, SPECULAR_BOTH_MAPS, SPECULAR_COLOR_MAP, SPECULAR_FACTORS, SPECULAR_STATES, SPECULAR_WEIGHT_MAP, TEX_ALL, TEX_BASE, UVX_NORMAL, buildMaterialTables, checkMaterialOverride, featureSpecular, materialSpecular,
} from '../../src/render/materials.ts';
import { createMaterialSet, type MaterialDefaults } from '../../src/render/materials-webgpu.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC } from '../../src/render/meshes.ts';
import { forwardVariantsFor } from '../../src/render/renderer.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { installFakeWebGpu } from './fakes.ts';
import { FRAME_TYPICAL, frameSetName } from '../../src/render/forward-frame.ts';
import '../support/material-options.ts';
/** The forward module the engine makes at start-up: the base text in the typical frame set (forward-frame.ts). */
const START = `forward${frameSetName(FRAME_TYPICAL)}`;

const MATERIAL: MaterialDesc = {
  name: 'm', color: [0.8, 0.7, 0.6], roughness: 0.4,
};

test('shader texts: each specular module is its base text with the listed edits, and no other module knows them', () => {
  const bases: [boolean, boolean, boolean, string][] = [
    [false, false, false, forwardWgsl], [true, false, false, forwardPlacedWgsl()], [false, true, false, forwardExtendedWgsl(false)],
    [true, true, false, forwardExtendedWgsl(true)], [false, true, true, forwardMorphWgsl(false)], [true, true, true, forwardMorphWgsl(true)],
  ];
  for (const [placed, extended, morph, base] of bases) {
    let text = forwardSpecularWgsl(placed, extended, morph);
    assert.equal(forwardSpecularWgsl(placed, extended, morph), text, 'built once');
    // Undo the edits, last first: what is left is the text they were made from, byte for byte.
    for (const [anchor, replacement, count] of [...FORWARD_SPECULAR_EDITS].reverse()) {
      const parts = text.split(replacement);
      assert.equal(parts.length, count + 1, `${JSON.stringify(replacement.slice(0, 40))} occurs ${count} times`);
      text = parts.join(anchor);
    }
    assert.equal(text, base);
  }
  // The default texts and the shadow text have none of it.
  for (const text of [forwardWgsl, forwardPlacedWgsl(), forwardExtendedWgsl(false), forwardExtendedWgsl(true), forwardMorphWgsl(false), forwardMorphWgsl(true), shadowDepthWgsl]) {
    for (const word of ['MAP_SPECULAR', 'specularTex', 'specularColorTex', 'brdfSpecular', 'envBRDFApproxSpecular', 's.specular']) {
      assert.ok(!text.includes(word), word);
    }
  }
  const t = forwardSpecularWgsl(false, false);
  assert.ok(t.includes('@group(1) @binding(6) var specularTex: texture_2d<f32>;'));
  assert.ok(t.includes('@group(1) @binding(7) var specularColorTex: texture_2d<f32>;'));
  // The specular block, read where material-layout.ts puts it (region 3: block 3·N + slot, N the frame's counts.w),
  // field by field from its table.
  assert.equal(REGION_SPECULAR, 3);
  assert.ok(t.includes('let sp = materials[3u * frame.counts.w + in.ids.x];'));
  assert.ok(t.includes('let specularUv = vec2f(dot(sp.emissive.xy, uv), dot(sp.emissive.zw, uv)) + sp.pbr.xy;'));
  assert.ok(t.includes('var specularWeight = sp.baseColor.w;'));
});

test('specular states: none, factors alone, which textures; one texture for both is the state of both', () => {
  assert.equal(materialSpecular(MATERIAL), 0);
  assert.equal(materialSpecular({ ...MATERIAL, specular: {} }), SPECULAR_FACTORS);
  assert.equal(materialSpecular({ ...MATERIAL, specular: { strength: 0.5, color: [2, 1, 1] } }), SPECULAR_FACTORS);
  assert.equal(materialSpecular({ ...MATERIAL, specular: { strengthTexture: 1 } }), SPECULAR_WEIGHT_MAP);
  assert.equal(materialSpecular({ ...MATERIAL, specular: { colorTexture: 1 } }), SPECULAR_COLOR_MAP);
  assert.equal(materialSpecular({ ...MATERIAL, specular: { strengthTexture: 1, colorTexture: 2 } }), SPECULAR_BOTH_MAPS);
  assert.equal(materialSpecular({ ...MATERIAL, specular: { strengthTexture: 1, colorTexture: 1 } }), SPECULAR_BOTH_MAPS);
  assert.equal(SPECULAR_STATES, 5);
  // The extension excludes KHR_materials_unlit: an unlit material draws unlit.
  assert.equal(materialSpecular({ ...MATERIAL, unlit: true, specular: { strengthTexture: 1 } }), 0);
  // The state is bits 9–11 of the feature word, the highest of today's fields; without it every number is what it was.
  const v = pipelineVariant(LAYOUT_STATIC, ALPHA_MASK, 1, TEX_ALL, 1, SPECULAR_BOTH_MAPS);
  assert.equal(variantSpecular(v), SPECULAR_BOTH_MAPS);
  assert.equal(v % (12 * 256 * 2), pipelineVariant(LAYOUT_STATIC, ALPHA_MASK, 1, TEX_ALL, 1));
  // Below the custom pipelines, so the dynamic set's variant stays 16 bits.
  assert.ok(PIPELINE_VARIANTS <= CUSTOM_VARIANT_FIRST);
  assert.throws(() => buildMaterialTables([{ ...MATERIAL, specular: { color: [1, 1] } }], 0), /specular\.color needs 3 numbers/);
  assert.throws(() => buildMaterialTables([{ ...MATERIAL, specular: { strengthTexture: 2 } }], 2), /specular\.strengthTexture 2 out of range/);
  assert.throws(() => buildMaterialTables([{ ...MATERIAL, specular: { strength: NaN } }], 0), /specular\.strength must be a finite number/);
});

test('material blocks: none without the extension; a specular block per material in region 3, where no other text looks', () => {
  const plain = buildMaterialTables([MATERIAL, { ...MATERIAL, name: 'n' }], 0);
  assert.equal(plain.specular, false);
  assert.equal(plain.data.length, 2 * MATERIAL_FLOATS);
  const spec: MaterialDesc = { ...MATERIAL, name: 's', specular: { strength: 0.5, color: [10, 2, 0.5], colorTexture: 0, uv: [2, 0, 0, 3, 0.25, 0.5] } };
  // Without placements: [N parameters][N zero][N zero][N specular]; the specular text reads block 3·N + i.
  let t = buildMaterialTables([MATERIAL, spec, { ...MATERIAL, name: 'f', specular: {} }], 1);
  assert.equal(t.specular, true);
  assert.deepEqual(Array.from(t.featuresOf).map(featureSpecular), [0, SPECULAR_COLOR_MAP, SPECULAR_FACTORS]);
  const N = 3;
  assert.equal(materialRegions(false, true), 4);
  assert.equal(t.data.length, 4 * N * MATERIAL_FLOATS);
  // The parameter blocks are what they are without the extension, and the placement regions no material uses are zero.
  assert.deepEqual(Array.from(t.data.subarray(0, N * MATERIAL_FLOATS)), Array.from(buildMaterialTables([MATERIAL, { ...spec, specular: undefined }, MATERIAL], 1).data));
  assert.ok(t.data.subarray(N * MATERIAL_FLOATS, 3 * N * MATERIAL_FLOATS).every((x) => x === 0));
  const block = (data: Float32Array, b: number): number[] => Array.from(data.subarray(b * MATERIAL_FLOATS, (b + 1) * MATERIAL_FLOATS));
  const f32 = (x: number): number => Math.fround(x);
  const specularBlock = (color: number[], factor: number, uv: number[]): number[] => {
    const out = new Array<number>(MATERIAL_FLOATS).fill(0);
    for (let k = 0; k < 3; k++) out[MS_FACTOR + k] = f32(DIELECTRIC_F0 * color[k]);
    out[MS_FACTOR + 3] = factor;
    for (let k = 0; k < 4; k++) out[MS_UV_LINEAR + k] = uv[k];
    out[MS_UV_OFFSET] = uv[4]; out[MS_UV_OFFSET + 1] = uv[5];
    return out;
  };
  assert.deepEqual(block(t.data, 3 * N + 0), specularBlock([1, 1, 1], 1, [1, 0, 0, 1, 0, 0]));
  assert.deepEqual(block(t.data, 3 * N + 1), specularBlock([10, 2, 0.5], 0.5, [2, 0, 0, 3, 0.25, 0.5]));
  assert.deepEqual(block(t.data, 3 * N + 2), specularBlock([1, 1, 1], 1, [1, 0, 0, 1, 0, 0]));
  // With placements as well: the same four regions, the placements in 1 and 2 where the placed text reads them.
  const placedMaterial: MaterialDesc = { ...MATERIAL, name: 'p', normalTexture: 0, normalUv: [2, 0, 0, 2, 0.5, 0] };
  t = buildMaterialTables([placedMaterial, spec, MATERIAL], 1);
  assert.equal(t.placed && t.specular, true);
  assert.equal(t.data.length, 4 * N * MATERIAL_FLOATS);
  assert.deepEqual([REGION_PLACEMENT_A, REGION_PLACEMENT_B, REGION_SPECULAR], [1, 2, 3]);
  // Placement A of material 0 is the normal map's; B carries the emissive offset (identity here).
  assert.deepEqual(block(t.data, N + 0).slice(MA_NORMAL_LINEAR, MA_NORMAL_LINEAR + 4), [2, 0, 0, 2]);
  assert.deepEqual(block(t.data, 2 * N + 0).slice(MB_EMISSIVE_OFFSET, MB_EMISSIVE_OFFSET + 2), [0, 0]);
  assert.deepEqual(block(t.data, 3 * N + 1), specularBlock([10, 2, 0.5], 0.5, [2, 0, 0, 3, 0.25, 0.5]));
  // The placement regions are the ones a scene without the extension has, block for block.
  const placedOnly = buildMaterialTables([placedMaterial, { ...spec, specular: undefined }, MATERIAL], 1);
  assert.equal(placedOnly.data.length, 3 * N * MATERIAL_FLOATS);
  assert.deepEqual(Array.from(t.data.subarray(0, 3 * N * MATERIAL_FLOATS)), Array.from(placedOnly.data));
  // A material textured only in its specular slots is textured: it cannot replace one packed with other UVs.
  const o = buildMaterialTables([{ ...MATERIAL, uvBaked: [0, 1, -1, 0, 0], colorTexture: 0 }, { ...MATERIAL, specular: { strengthTexture: 0 } }, { ...MATERIAL, specular: {} }], 1);
  assert.throws(() => checkMaterialOverride(o, 0, 1, 'x'), /cannot replace material 0/);
  assert.doesNotThrow(() => checkMaterialOverride(o, 0, 2, 'x'));
});

/** A device that records bind groups with the label of their layout. */
function recordingDevice() {
  const groups: { label: string; layout: string; entries: number[] }[] = [];
  const texture = (format: string) => ({ format, createView: () => ({ format }) });
  const device = {
    createBuffer: (d: { label: string; size: number }) => ({
      label: d.label, size: d.size, destroy() {}, getMappedRange: () => new ArrayBuffer(d.size), unmap() {},
    }),
    createBindGroup: (d: { label: string; layout: { label: string }; entries: { binding: number }[] }) => {
      const g = { label: d.label, layout: d.layout.label, entries: d.entries.map((e) => e.binding) };
      groups.push(g);
      return g;
    },
    createSampler: (d: { label: string }) => ({ label: d.label }),
    queue: { writeBuffer() {} },
  };
  const defaults = {
    white: texture('rgba8unorm-srgb'), flatNormal: texture('rg8unorm'), whiteLinear: texture('rgba8unorm'),
    repeatSampler: {}, clampSampler: {}, samplers: new Map([['repeat|repeat|linear|linear|linear', {}]]), anisotropy: 1,
  } as unknown as MaterialDefaults;
  return { device: device as unknown as GPUDevice, defaults, groups, texture };
}

test('bind groups: the specular layout for specular materials, the plain layout for their shadows, nothing new without them', () => {
  const { device, defaults, groups, texture } = recordingDevice();
  const plainLayout = { label: 'forward.material' } as unknown as GPUBindGroupLayout;
  let asked = 0;
  const specLayout = (): GPUBindGroupLayout => { asked++; return { label: 'forward.material.specular' } as unknown as GPUBindGroupLayout; };
  const descs: Pick<ResolvedTexture, 'name' | 'usage'>[] = [{ name: 'c', usage: 'color' }, { name: 's', usage: 'specular' }];
  const textures = [texture('rgba8unorm-srgb'), texture('rgba8unorm-srgb')] as unknown as GPUTexture[];
  // Without the extension: the groups of before, and the shadow pass binds the very same ones.
  let set = createMaterialSet(device, createMemory(), plainLayout, defaults, [MATERIAL, { ...MATERIAL, name: 'b', colorTexture: 0 }].map(resolveMaterial), descs, textures, specLayout);
  assert.equal(asked, 0);
  assert.equal(set.shadowBindGroups.length, 2);
  assert.ok(set.shadowBindGroups.every((g, i) => g === set.bindGroups[i]));
  assert.deepEqual(groups.map((g) => [g.label, g.layout, g.entries.length]), [['material set 0', 'forward.material', 6], ['material set 1', 'forward.material', 6]]);
  groups.length = 0;
  // With it: one group per state and texture pair; each specular group has a plain twin for the shadow pass, shared
  // with a plain material of the same textures.
  const materials: MaterialDesc[] = [
    { ...MATERIAL, colorTexture: 0 },
    { ...MATERIAL, name: 'shared', colorTexture: 0, specular: { strengthTexture: 1, colorTexture: 1 } },
    { ...MATERIAL, name: 'factors', colorTexture: 0, specular: { strength: 0 } },
    { ...MATERIAL, name: 'shared too', colorTexture: 0, specular: { strengthTexture: 1, colorTexture: 1, strength: 0.2 } },
  ];
  set = createMaterialSet(device, createMemory(), plainLayout, defaults, materials.map(resolveMaterial), descs, textures, specLayout);
  assert.ok(asked > 0);
  assert.deepEqual(Array.from(set.bindGroupOf), [0, 1, 2, 1]);
  assert.deepEqual(Array.from(set.featuresOf).map(featureSpecular), [0, SPECULAR_BOTH_MAPS, SPECULAR_FACTORS, SPECULAR_BOTH_MAPS]);
  const label = (g: GPUBindGroup): string => (g as unknown as { layout: string }).layout;
  assert.deepEqual(set.bindGroups.map(label), ['forward.material', 'forward.material.specular', 'forward.material.specular']);
  assert.deepEqual(set.shadowBindGroups.map(label), ['forward.material', 'forward.material', 'forward.material']);
  assert.equal(set.shadowBindGroups[1], set.bindGroups[0]);
  assert.equal(set.shadowBindGroups[2], set.bindGroups[0]);
  assert.deepEqual((set.bindGroups[1] as unknown as { entries: number[] }).entries, [0, 1, 2, 3, 4, 5, 6, 7]);
  // A specular texture must be an sRGB RGBA texture, as both of its slots are.
  assert.throws(
    () => createMaterialSet(device, createMemory(), plainLayout, defaults, [{ ...MATERIAL, specular: { strengthTexture: 0 } }].map(resolveMaterial), [descs[0]], [texture('rgba8unorm')] as unknown as GPUTexture[], specLayout),
    /cannot be used as specular \(rgba8unorm-srgb\)/,
  );
});

/** A device that records what the forward pipelines are created with. */
function recordingCache() {
  const modules: string[] = [];
  const pipelines = new Map<string, GPURenderPipelineDescriptor>();
  const device = {
    createShaderModule: (d: { label: string }) => { modules.push(d.label); return { label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) }; },
    createBindGroupLayout: (d: { label: string; entries: unknown[] }) => ({ label: d.label, entries: d.entries }),
    createPipelineLayout: (d: { label: string; bindGroupLayouts: unknown[] }) => ({ label: d.label, groups: d.bindGroupLayouts }),
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => { pipelines.set(d.label as string, d); return Promise.resolve({ label: d.label }); },
  };
  return { cache: createPipelineCache(device as unknown as GPUDevice), modules, pipelines };
}

test('the specular state reaches the pipeline: its module, its layout and its constants, and nothing at start-up', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  assert.deepEqual(modules, [START]);
  assert.ok(!cache.bindGroupLayouts.has('forward.material.specular') && !cache.pipelineLayouts.has('forward.specular'));
  const factors = pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, TEX_BASE, 0, SPECULAR_FACTORS);
  const colorOnly = pipelineVariant(LAYOUT_STATIC, ALPHA_MASK, 1, TEX_ALL, 0, SPECULAR_COLOR_MAP);
  const both = pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, TEX_ALL | UVX_NORMAL, 1, SPECULAR_BOTH_MAPS);
  const weight = pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, 0, 0, SPECULAR_WEIGHT_MAP);
  await ensureForwardVariants(forward, [factors, colorOnly, both, weight]);
  assert.deepEqual(modules, [START, 'forward.specular', 'forward.placed.extended.specular']);
  const get = (v: number): GPURenderPipelineDescriptor => pipelines.get((forward.pipelines.get(v) as unknown as { label: string }).label)!;
  const layoutOf = (d: GPURenderPipelineDescriptor): string => (d.layout as unknown as { label: string }).label;
  for (const v of [factors, colorOnly, both, weight]) {
    assert.equal(layoutOf(get(v)), 'forward.specular');
    assert.equal(((get(v).layout as unknown as { groups: unknown[] }).groups[1]), specularMaterialLayout(forward));
  }
  assert.equal(((specularMaterialLayout(forward) as unknown as { entries: unknown[] }).entries).length, 8);
  let d = get(factors);
  assert.equal(d.label, 'forward.static.opaque.back.rgba16float.x4.t1.s1');
  assert.deepEqual(d.fragment!.constants, { MAP_BASE: 1, MAP_NORMAL: 0, MAP_ORM: 0, MAP_EMISSIVE: 0, MAP_SPECULAR: 0, MAP_SPECULAR_COLOR: 0 });
  assert.equal(d.vertex.constants, undefined);
  d = get(colorOnly);
  assert.deepEqual(d.fragment!.constants, { MAP_BASE: 1, MAP_NORMAL: 1, MAP_ORM: 1, MAP_EMISSIVE: 1, MAP_SPECULAR: 0, MAP_SPECULAR_COLOR: 1 });
  d = get(both);
  assert.equal(d.label, 'forward.static.opaque.back.rgba16float.x4.t31.vc.s4');
  assert.deepEqual(d.vertex.constants, { VERTEX_COLOR: 1 });
  assert.deepEqual(d.fragment!.constants, {
    MAP_BASE: 1, MAP_NORMAL: 1, MAP_ORM: 1, MAP_EMISSIVE: 1, UVX_NORMAL: 1, UVX_ORM: 0, UVX_EMISSIVE: 0, UNLIT: 0,
    MAP_SPECULAR: 1, MAP_SPECULAR_COLOR: 1,
  });
  d = get(weight);
  assert.deepEqual(d.fragment!.constants, { MAP_BASE: 0, MAP_NORMAL: 0, MAP_ORM: 0, MAP_EMISSIVE: 0, MAP_SPECULAR: 1, MAP_SPECULAR_COLOR: 0 });
});

test('a specular material on a mesh with morph targets: its word holds the state and the morph bit, with the morph specular module and layout', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  const word = featureWord(TEX_ALL | UVX_NORMAL, 0, SPECULAR_BOTH_MAPS) | FEATURE_MORPH;
  const plainWord = featureWord(TEX_BASE, 0, SPECULAR_FACTORS) | FEATURE_MORPH;
  const twin = variantOf(featureIndex(forward.features, word, 'm'), LAYOUT_SKINNED, ALPHA_MASK, 0);
  const plainTwin = variantOf(featureIndex(forward.features, plainWord, 'm'), LAYOUT_STATIC, ALPHA_OPAQUE, 0);
  assert.equal(variantWord(forward.features, twin), word);
  assert.equal(featureSpecular(variantWord(forward.features, twin)), SPECULAR_BOTH_MAPS);
  assert.equal(twin % BASE_VARIANTS, pipelineVariant(LAYOUT_SKINNED, ALPHA_MASK, 0, 0));
  await ensureForwardVariants(forward, [twin, plainTwin]);
  assert.deepEqual(modules.slice(1).sort(), ['forward.morph.specular', 'forward.placed.morph.specular']);
  const d = pipelines.get((forward.pipelines.get(twin) as unknown as { label: string }).label)!;
  assert.equal(d.label, 'forward.skinned.mask.back.rgba16float.x4.t31.s4.morph');
  const layout = d.layout as unknown as { label: string; groups: unknown[] };
  assert.equal(layout.label, 'forward.morph.specular');
  assert.equal(layout.groups[1], specularMaterialLayout(forward));
  assert.equal(layout.groups[2], forward.morphDrawLayout);
  assert.equal(d.vertex.entryPoint, 'vs_skinned_morph');
  assert.deepEqual(d.vertex.constants, { VERTEX_COLOR: 0 });
  assert.deepEqual(d.fragment!.constants, {
    MAP_BASE: 1, MAP_NORMAL: 1, MAP_ORM: 1, MAP_EMISSIVE: 1, UVX_NORMAL: 1, UVX_ORM: 0, UVX_EMISSIVE: 0, UNLIT: 0, MAP_SPECULAR: 1, MAP_SPECULAR_COLOR: 1,
  });
  const e = pipelines.get((forward.pipelines.get(plainTwin) as unknown as { label: string }).label)!;
  assert.equal(e.label, 'forward.static.opaque.back.rgba16float.x4.t1.s1.morph');
  assert.equal((e.vertex.module as unknown as { label: string }).label, 'forward.morph.specular');
});

/** A quad with one position target, packed and read back: a mesh with morph targets. */
async function morphedQuad(): Promise<MeshDesc> {
  const g = new GltfBuilder();
  const prim = {
    attributes: {
      POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
      TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2'),
    },
    indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }),
    targets: [{ POSITION: g.accessor([0, 0, 0.2, 0, 0, 0.4, 0, 0, 0.1, 0, 0, 0.3], 'VEC3') }],
  };
  g.scene([g.node({ mesh: g.mesh({ name: 'morphed', primitives: [prim], weights: [0] }) })]);
  const content = await (await openPack(buildPack([{ file: 'morphed.glb', bytes: g.glb() }], { codecs: nodeCodecs }).bytes)).content();
  assert.ok(content.meshes[0].morph !== undefined);
  return content.meshes[0];
}

function quadMesh(name: string, material: number, x = 0, y = 0): MeshDesc {
  const vertices = new Uint8Array(4 * 24);
  const dv = new DataView(vertices.buffer);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], k) => {
    dv.setUint16(k * 24, u * 65535, true);
    dv.setUint16(k * 24 + 2, v * 65535, true);
    dv.setUint16(k * 24 + 6, 65535, true);
    dv.setInt16(k * 24 + 12, 32767, true);
    dv.setUint16(k * 24 + 16, u * 65535, true);
    dv.setUint16(k * 24 + 18, v * 65535, true);
  });
  return {
    name, layout: 'static', vertexCount: 4, vertices, indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [x, y, 0], aabbMax: [x + 1, y + 1, 0], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  };
}

test('variants of a scene: content without the extension asks for what it did before', () => {
  const plain = {
    meshes: [quadMesh('a', 0), quadMesh('b', 1)], textures: [], statics: [], lights: [],
    materials: [MATERIAL, { ...MATERIAL, name: 'n', alphaMode: 'mask', doubleSided: true }],
  } satisfies SceneContent;
  assert.deepEqual([...forwardVariantsFor(plain)].sort((a, b) => a - b), [pipelineVariant(0, 0, 0, 0), pipelineVariant(0, 1, 1, 0)].sort((a, b) => a - b));
  const withSpecular = forwardVariantsFor({ ...plain, materials: [...plain.materials, { ...MATERIAL, name: 's', specular: { strength: 0.5 } }] });
  assert.deepEqual([...withSpecular].map(variantSpecular).sort(), [0, 0, SPECULAR_FACTORS]);
});

test('a scene with specular materials draws, morph targets and shadows included, with no late compile and plain groups for the shadow pass', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  const image = { width: 4, height: 4, close() {} } as unknown as ImageBitmap;
  // A mesh with morph targets (mesh 5) drawn with the textured specular material, placed and spawned.
  const morphed = await morphedQuad();
  const content: SceneContent = {
    meshes: [
      quadMesh('floor', 0, -2, -2), quadMesh('a', 1), quadMesh('b', 2, 2), quadMesh('c', 3, 4), quadMesh('d', 4, -2),
      { ...morphed, submeshes: morphed.submeshes.map((sub) => ({ ...sub, material: 1 })) },
    ],
    textures: [
      { name: 'base', usage: 'color', colorSpace: 'srgb', image },
      { name: 'spec', usage: 'specular', colorSpace: 'srgb', image },
      { name: 'normal', usage: 'normal', colorSpace: 'linear', image },
    ],
    materials: [
      MATERIAL,
      { ...MATERIAL, name: 'shared', colorTexture: 0, specular: { strengthTexture: 1, colorTexture: 1, color: [10, 10, 10] } },
      { ...MATERIAL, name: 'grille', colorTexture: 0, alphaMode: 'mask', doubleSided: true, specular: { colorTexture: 1, uv: [2, 0, 0, 2, 0, 0] } },
      { ...MATERIAL, name: 'placed', normalTexture: 2, normalUv: [2, 0, 0, 2, 0, 0], specular: { strength: 0 } },
      { ...MATERIAL, name: 'plain twin', colorTexture: 0 },
    ],
    statics: [
      ...[0, 1, 2, 3, 4].map((mesh) => ({ mesh, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 })),
      { mesh: 5, position: [0, 2, 0], rotation: [0, 0, 0, 1], scale: 1, morphWeights: [0.5] },
    ],
    lights: [{ kind: 'spot', position: [0, 0, 4], direction: [0, 0, -1], color: [1, 1, 1], intensity: 20, range: 20, layer: 0, innerAngle: 1 * 0.8, outerAngle: 1, castShadows: true }],
  };
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 6, 0, 0, 0);
  const scene = await engine.createScene(content, { keepMergedSources: true });
  const a = scene.add('b');
  a.position.set(0, 3, 0);
  const b = scene.add(5, { morphWeights: [1] });
  b.position.set(1, 2, 0);
  // The first frame renders the shadow view: statics from their bundles, the spawned instances from the per-frame lists.
  engine.frame(scene, camera, 16);
  const shadowDraws = (scene.internal as unknown as { shadows: { draws: number } }).shadows.draws;
  engine.frame(scene, camera, 32);
  assert.ok(shadowDraws > 0, `${shadowDraws} shadow draws`);
  assert.equal(engine.stats.lateCompiles, 0);
  assert.equal(engine.stats.gpuErrors, 0);
  assert.deepEqual(fake.misuse, []);
  const internal = scene.internal as unknown as { materials: { shadowBindGroups: GPUBindGroup[]; bindGroups: GPUBindGroup[] } };
  assert.notEqual(internal.materials.shadowBindGroups, internal.materials.bindGroups);
  scene.destroy();
  engine.destroy();
  fake.restore();
});
