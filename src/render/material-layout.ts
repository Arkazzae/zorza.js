// Material parameter block: one entry per material in the group 1 storage
// array, indexed by the instance's material slot. Materials that share a
// texture set share a bind group, so a grid of spheres that differ only in
// factors is a single instanced draw.
//
// The array is made of regions of N blocks, N the scene's material count
// (ARCHITECTURE §20, Material features): region k holds a feature's block of
// material i at block k·N + i, region numbers fixed per feature (REGION_*).
// The shaders that read a region beyond 0 find N in the frame uniform's
// counts.w. A scene allocates the regions up to the highest one its materials
// use and leaves those no material uses zero, so a scene without placed or
// specular materials has region 0 alone, as it always had, and the default
// text reads nothing else.
//   region 0  the parameters (MaterialStruct below)
//   regions 1 and 2  the texture placements of a material that places a texture differently from its others
//             (MaterialDesc.normalUv, ormUv, emissiveUv; placement blocks A and B below)
//   region 3  KHR_materials_specular (MaterialDesc.specular; the specular block below)
//   regions 4 and 5  the glass factors and the two glass texture placements
//   region 6  the base colour's placement of a material whose base colour is animated (MaterialDesc.animatedUv;
//             the base placement block below; docs/architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23)
//   region 7  the slots of a material that reads the secondary UV set
//   region 8  a hooked material's hook parameters (MaterialDesc.hookParams; hooks.ts HookParam: 12 floats,
//             packed in the hook's declaration order), allocated when a material's hook declares any, and read in
//             the vertex stage too, through the group 1 layout of such materials (materials.ts GROUP_HOOK)
//   region 9  KHR_materials_clearcoat (MaterialDesc.clearcoat; the coat block below)
//
// The ambient cube's and the shadow passes' uniform records are at the end of this file: they are small tables the same
// shaders and renderers read, and a file of their own cost a chunk.

import { EngineError } from '../core/assert.ts';
import { defineStruct, f32Index } from './struct-layout.ts';

export const MaterialStruct = defineStruct('MaterialParams', [
  // linear RGBA factor
  ['baseColor', 'vec4f'],
  // rgb linear emissive factor (HDR), w alpha cutoff (mask mode)
  ['emissive', 'vec4f'],
  // x roughness, y metallic, z normal scale, w occlusion strength
  ['pbr', 'vec4f'],
]);

export const MATERIAL_FLOATS = MaterialStruct.size >> 2;
export const M_BASE_COLOR = f32Index(MaterialStruct, 'baseColor');
export const M_EMISSIVE = f32Index(MaterialStruct, 'emissive');
export const M_PBR = f32Index(MaterialStruct, 'pbr');

/** Region numbers: material i's block of a region is block region · N + i. */
export const REGION_PARAMETERS = 0;
export const REGION_PLACEMENT_A = 1;
export const REGION_PLACEMENT_B = 2;
export const REGION_SPECULAR = 3;
export const REGION_GLASS = 4;
export const REGION_GLASS_PLACEMENT = 5;
export const REGION_BASE_PLACEMENT = 6;
export const REGION_SECONDARY_UV = 7;
export const REGION_HOOK = 8;
export const REGION_CLEARCOAT = 9;

export const UV1_NORMAL = 1 << 1;
export const UV1_ORM = 1 << 2;
export const UV1_EMISSIVE = 1 << 3;
export const UV1_SPECULAR = 1 << 4;
export const UV1_TRANSMISSION = 1 << 5;
export const UV1_THICKNESS = 1 << 6;
export const UV1_SPECULAR_COLOR = 1 << 7;
export const MS_COLOR_UV_LINEAR = M_BASE_COLOR;
export const MS_COLOR_UV_OFFSET = M_EMISSIVE;
export const M_SECONDARY_SLOTS = M_EMISSIVE + 2;

/** The regions a scene's parameter array has: up to the highest one its materials use (`base`: an animated base colour). */
export function materialRegions(
  placed: boolean, specular: boolean, base = false, glass = false, secondaryUv = false, hookParams = false, clearcoat = false,
): number {
  if (clearcoat) return REGION_CLEARCOAT + 1;
  if (hookParams) return REGION_HOOK + 1;
  if (secondaryUv) return REGION_SECONDARY_UV + 1;
  return base ? REGION_BASE_PLACEMENT + 1 : glass ? REGION_GLASS_PLACEMENT + 1 : specular ? REGION_SPECULAR + 1 : placed ? REGION_PLACEMENT_B + 1 : REGION_PARAMETERS + 1;
}

// Placement block A (N + i), as float indices into the block. A 2×2 linear part is (a, b, c, d),
// u' = a·u + b·v + offset.x, v' = c·u + d·v + offset.y.
/** baseColor: linear part of the normal map's placement. */
export const MA_NORMAL_LINEAR = M_BASE_COLOR;
/** emissive.xy: offset of the normal map's placement. */
export const MA_NORMAL_OFFSET = M_EMISSIVE;
/** emissive.zw: offset of the ORM texture's placement. */
export const MA_ORM_OFFSET = M_EMISSIVE + 2;
/** pbr: linear part of the ORM texture's placement. */
export const MA_ORM_LINEAR = M_PBR;

// Placement block B (2·N + i).
/** baseColor: linear part of the emissive texture's placement. */
export const MB_EMISSIVE_LINEAR = M_BASE_COLOR;
/** emissive.xy: offset of the emissive texture's placement. */
export const MB_EMISSIVE_OFFSET = M_EMISSIVE;
/**
 * emissive.zw: the normal map's tangent as (x, y) on the vertex tangent and bitangent; pbr.x: ±1 multiplying
 * the handedness (uv-affine.ts tangentFrame of the normal map's placement after the material's fold:
 * the whole map from the stored uv0, to which the vertex tangents belong).
 */
export const MB_NORMAL_FRAME = M_EMISSIVE + 2;
export const MB_NORMAL_HANDED = M_PBR;

/** Glass block: transmission, thickness, reciprocal attenuation distance and IOR (baseColor); attenuation RGB and edge fade (fallback: original alpha class) in emissive; baked scale and dispersion (pbr). */
export const MG_FACTORS = M_BASE_COLOR;
export const MG_ATTENUATION = M_EMISSIVE;
export const MG_SCALE = M_PBR;
export const MG_DISPERSION = M_PBR + 3;
export const MG_TRANSMISSION_LINEAR = M_BASE_COLOR;
export const MG_THICKNESS_LINEAR = M_EMISSIVE;
export const MG_TRANSMISSION_OFFSET = M_PBR;
export const MG_THICKNESS_OFFSET = M_PBR + 2;

// Specular block (3·N + i), in scenes with a KHR_materials_specular material.
/**
 * baseColor: rgb the dielectric's f0 before its specular textures, f0 from the ior (DIELECTRIC_F0, ior 1.5)
 * × specular.color, which may exceed 1 (the shader clamps the product with the texture); w specular.strength.
 */
export const MS_FACTOR = M_BASE_COLOR;
/** emissive: linear part of the specular textures' placement on uv0 (identity without one). */
export const MS_UV_LINEAR = M_EMISSIVE;
/** pbr.xy: offset of the specular textures' placement. */
export const MS_UV_OFFSET = M_PBR;

// Coat block (9·N + i), in scenes with a KHR_materials_clearcoat material (materials.ts FEATURE_CLEARCOAT).
/** baseColor: x clearcoat.strength, y clearcoat.roughness, z the coat normal map's scale. */
export const MC_FACTORS = M_BASE_COLOR;
/** emissive: linear part of the coat textures' placement on uv0 (one serves the three; identity without one). */
export const MC_UV_LINEAR = M_EMISSIVE;
/** pbr.xy: offset of the coat textures' placement. */
export const MC_UV_OFFSET = M_PBR;

// Base placement block (6·N + i), in scenes with a material whose base colour is animated (FEATURE_BASE_UV).
/** baseColor: linear part of the base colour texture's placement on uv0 (Material.setTextureTransform writes it). */
export const MP_BASE_LINEAR = M_BASE_COLOR;
/** emissive.xy: offset of the base colour texture's placement. */
export const MP_BASE_OFFSET = M_EMISSIVE;

/**
 * WGSL expression for `count` floats at float index `at` of the MaterialParams value `v`: a whole
 * field, its xy or zw half, or one component. The placement code of the forward shader is written
 * with it, so the shader reads what the indices above say and nothing is typed twice.
 */
export function materialFloatsWgsl(v: string, at: number, count: 1 | 2 | 4): string {
  for (const [name, offset] of Object.entries(MaterialStruct.offset)) {
    const local = at - (offset >> 2);
    if (local < 0 || local >= 4) continue;
    if (count === 4 && local === 0) return `${v}.${name}`;
    if (count === 2 && (local === 0 || local === 2)) return `${v}.${name}.${local === 0 ? 'xy' : 'zw'}`;
    if (count === 1) return `${v}.${name}.${'xyzw'[local]}`;
  }
  throw new EngineError(`MaterialParams: no ${count} floats at index ${at}`);
}

// Uniform records for the ambient cube and the shadow depth passes.

export const AmbientStruct = defineStruct('AmbientParams', [
  // The sky and ground are premultiplied by intensity / pi. The sky's w carries envIntensity.
  ['sky', 'vec4f'], ['ground', 'vec4f'], ['up', 'vec4f'],
]);
export const AMBIENT_SKY = f32Index(AmbientStruct, 'sky');
export const AMBIENT_GROUND = f32Index(AmbientStruct, 'ground');
export const AMBIENT_UP = f32Index(AmbientStruct, 'up');

const VIEW_PROJECTION = ['viewProj', 'mat4x4f'] as const;

export const ShadowViewStruct = defineStruct('ShadowView', [VIEW_PROJECTION]);
export const HookShadowViewStruct = defineStruct('ShadowView', [
  VIEW_PROJECTION,
  // Frame time, material stride, instance field stride, and padding.
  ['hook', 'vec4f'],
]);
export const SHADOW_VIEW_PROJECTION = f32Index(ShadowViewStruct, 'viewProj');
export const SHADOW_VIEW_HOOK = f32Index(HookShadowViewStruct, 'hook');
