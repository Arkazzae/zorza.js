// The three forward bind groups (ARCHITECTURE §5) defined once: the table
// yields both the GPUBindGroupLayoutEntry lists and the WGSL declarations.
// Reserved bindings (probes) are part of the layout now and bound to dummies,
// so the probe pass plugs in without a layout change. Scenes without shadows
// or clustered lights bind 1-texel / 64-byte dummies in their place.

import { defineStruct } from './struct-layout.ts';

// GPUShaderStage values from the WebGPU spec; literals so this module loads in Node.
const VERTEX = 1;
const FRAGMENT = 2;

export interface BindingDef {
  readonly binding: number;
  readonly wgsl: string;
  readonly visibility: number;
  readonly entry: Omit<GPUBindGroupLayoutEntry, 'binding' | 'visibility'>;
}

/** Group 0 — frame: changes once per frame. */
export const FRAME_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<uniform> frame: Frame', visibility: VERTEX | FRAGMENT, entry: { buffer: { type: 'uniform' } } },
  // Light list sized at scene build; frame.counts.x lights are live.
  { binding: 1, wgsl: 'var<storage, read> lights: array<Light>', visibility: FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
  // Shadow atlas: one depth32float page per array layer (shadow-maps.ts).
  { binding: 2, wgsl: 'var shadowAtlas: texture_depth_2d_array', visibility: FRAGMENT, entry: { texture: { sampleType: 'depth', viewDimension: '2d-array' } } },
  { binding: 3, wgsl: 'var shadowSampler: sampler_comparison', visibility: FRAGMENT, entry: { sampler: { type: 'comparison' } } },
  { binding: 4, wgsl: 'var envCube: texture_cube<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: 'cube' } } },
  { binding: 5, wgsl: 'var envSampler: sampler', visibility: FRAGMENT, entry: { sampler: { type: 'filtering' } } },
  { binding: 6, wgsl: 'var lightmaps: texture_2d_array<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d-array' } } },
  { binding: 7, wgsl: 'var<storage, read> probes: array<vec4f>', visibility: VERTEX | FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
  // Clustered lighting (cluster-lights.ts): per-cluster (first, count) into clusterLights.
  { binding: 8, wgsl: 'var<storage, read> clusterGrid: array<vec2u>', visibility: FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
  // Clustered lighting: light indices referenced by clusterGrid, ascending within a cluster.
  { binding: 9, wgsl: 'var<storage, read> clusterLights: array<u32>', visibility: FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
  // The scene's ambient cube (environment.ts, ARCHITECTURE §23): the environment's irradiance × envIntensity and the
  // hemisphere, E/π, one level; read at level 0 by the shading normal when frame.time.w says it is not black.
  { binding: 10, wgsl: 'var ambientCube: texture_cube<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: 'cube' } } },
  // Shared GGX directional albedo (E, B) for custom environments. Studio scenes bind a black stand-in.
  { binding: 11, wgsl: 'var envBrdf: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
];

/** Group 1 — material: one bind group per distinct texture set. */
export const MATERIAL_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<storage, read> materials: array<MaterialParams>', visibility: FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
  { binding: 1, wgsl: 'var materialSampler: sampler', visibility: FRAGMENT, entry: { sampler: { type: 'filtering' } } },
  { binding: 2, wgsl: 'var baseColorTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 3, wgsl: 'var normalTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 4, wgsl: 'var ormTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 5, wgsl: 'var emissiveTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
];

/**
 * Group 1 of a material whose vertex hook declares parameters (materials.ts GROUP_HOOK): MATERIAL_GROUP with the
 * parameter array visible to the vertex stage too, where the hook reads the material's hook block.
 */
export const MATERIAL_GROUP_HOOK: readonly BindingDef[] = MATERIAL_GROUP.map(b => b.binding === 0 ? { ...b, visibility: VERTEX | FRAGMENT } : b);

/**
 * Group 1's bindings for a hook's textures (hooks.ts HOOK_TEXTURE_BINDING: 10…) and the sampler they share (18),
 * visible to both stages: a vertex hook samples them with textureSampleLevel. The hook's environment declares them.
 * `features` is the group features word: their count at GROUP_HOOK_TEXTURES_SHIFT, the id of their shapes at
 * GROUP_HOOK_DIMS_SHIFT. `shapes` lists the view dimensions of each id; hooks.ts adds one for a hook that declares
 * shapes, and without one every texture is the default, 2D.
 */
export const hookTextureBindings: { (features: number): BindingDef[]; shapes?: GPUTextureViewDimension[][] } = features => {
  const n = (features >>> 4) & 15;
  if (n === 0) return [];
  const out: BindingDef[] = [], shapes = hookTextureBindings.shapes?.[features >>> 24 & 127];
  for (let k = 0; k < n; k++) {
    // The hook's environment declares these itself (bindingsWgsl never takes them), so `wgsl` is empty.
    const viewDimension = shapes?.[k];
    out.push({ binding: 10 + k, wgsl: '', visibility: VERTEX | FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension } } });
  }
  out.push({ binding: 18, wgsl: '', visibility: VERTEX | FRAGMENT, entry: { sampler: { type: 'filtering' } } });
  return out;
};

/**
 * Group 1 of KHR_materials_specular materials (MaterialDesc.specular): MATERIAL_GROUP and these two
 * textures, both rgba8unorm-srgb (white where a material has none). The layout is created by the first
 * scene with such a material; the shadow pass binds a group of the plain layout for them (materials.ts).
 */
export const SPECULAR_TEXTURES: readonly BindingDef[] = [
  // specularTexture: the specular weight, in A (alpha is linear in an sRGB texture).
  { binding: 6, wgsl: 'var specularTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  // specularColorTexture: RGB, sRGB.
  { binding: 7, wgsl: 'var specularColorTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
];

/** Group 1 of glass: linear transmission (R) and thickness (G) maps. */
export const GLASS_TEXTURES: readonly BindingDef[] = [
  { binding: 8, wgsl: 'var transmissionTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 9, wgsl: 'var thicknessTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
];

/**
 * Group 1 of KHR_materials_clearcoat materials (materials.ts GROUP_CLEARCOAT): the coat's strength (R) and roughness (G),
 * linear, and its normal map (XY), after the hook textures and their sampler (10–18).
 */
export const CLEARCOAT_TEXTURES: readonly BindingDef[] = [
  { binding: 19, wgsl: 'var clearcoatTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 20, wgsl: 'var clearcoatRoughnessTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 21, wgsl: 'var clearcoatNormalTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
];

/**
 * Group 2 — draw: one bind group per draw list (static world, dynamic set).
 * instance_index → drawOrder → instances[] record → transforms[] slot.
 */
export const DRAW_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<storage, read> instances: array<Instance>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
  // Transforms, two vec4 per slot: (position, uniform scale), (rotation quaternion).
  { binding: 1, wgsl: 'var<storage, read> transforms: array<vec4f>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
  // Joint matrices, same 3×4 row layout.
  { binding: 2, wgsl: 'var<storage, read> joints: array<vec4f>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
  // Record index of each drawn instance, in draw order.
  { binding: 3, wgsl: 'var<storage, read> drawOrder: array<u32>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
];

/**
 * The two bindings a draw group adds for meshes with morph targets (morph.ts), in a layout of its own
 * (MORPH_DRAW_GROUP) that only the morph pipelines of a scene with such meshes use: DRAW_GROUP and every
 * module generated from it stay as they are. The vertex stage then reads 7 storage buffers of the 8 the
 * default device limit allows.
 */
export const MORPH_BINDINGS: readonly BindingDef[] = [
  // Deltas of every mesh with targets: snorm16 pairs, MORPH_WORDS per target and vertex (src/asset/pack-format.ts).
  { binding: 4, wgsl: 'var<storage, read> morphDeltas: array<u32>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
  // Per instance: a header and the targets whose weight is not 0, found through the record's posScale.w.
  { binding: 5, wgsl: 'var<storage, read> morphBlocks: array<vec4u>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
];

/** Group 2 of the morph pipelines: DRAW_GROUP and the morph bindings. */
export const MORPH_DRAW_GROUP: readonly BindingDef[] = [...DRAW_GROUP, ...MORPH_BINDINGS];

/**
 * Group 3 — targets (docs/design/20-custom-shaders.md#frame-slots-and-split-main-pass): what part B of a split main pass
 * samples. The engine's exact glass variants bind it. The
 * renderer makes the bind group the first frame that splits and again on resize, binds it at the start
 * of part B and after the static blend bundles (executing bundles clears a pass's bindings), and never
 * records it into a bundle.
 */
export const TARGETS_GROUP: readonly BindingDef[] = [
  // opaqueColor: part A's resolved colour, every mip level (levels above 0 are the glass's chain, piece G4).
  { binding: 0, wgsl: 'var opaqueColor: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  // Clamping, linear between texels and between levels.
  { binding: 1, wgsl: 'var opaqueSampler: sampler', visibility: FRAGMENT, entry: { sampler: { type: 'filtering' } } },
];

/** Transport sampled by blended materials and glass. */
export const VOLUME_FADE_GROUP: readonly BindingDef[] = [
  { binding: 2, wgsl: 'var volumeCoverage: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'unfilterable-float' } } },
  { binding: 3, wgsl: 'var volumeInterval: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'unfilterable-float' } } },
];

export const VOLUME_GLASS_GROUP: readonly BindingDef[] = [...TARGETS_GROUP, ...VOLUME_FADE_GROUP];

export function layoutEntries(defs: readonly BindingDef[]): GPUBindGroupLayoutEntry[] {
  return defs.map(d => ({ binding: d.binding, visibility: d.visibility, ...d.entry }) as GPUBindGroupLayoutEntry);
}

export function bindingsWgsl(group: number, defs: readonly BindingDef[]): string {
  return defs.map(d => `@group(${group}) @binding(${d.binding}) ${d.wgsl};`).join('\n') + '\n';
}

/**
 * A point or line set's block (line-pass.ts, group 1; gl/lines.ts, LINE_SET_BINDING), which both backends' line
 * shaders read: its model-to-world matrix and its size.
 */
export const LineSetStruct = defineStruct('LineSet', [
  ['world', 'mat4x4f'],
  // x point size or line width in output pixels, yzw unused
  ['size', 'vec4f'],
]);

/** Group 1 of the line pipelines: a set's block. */
export const LINE_SET_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<uniform> lineSet: LineSet', visibility: VERTEX | FRAGMENT, entry: { buffer: { type: 'uniform' } } },
];
