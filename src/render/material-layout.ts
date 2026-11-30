// Material parameter block: one entry per material in the group 1 storage
// array, indexed by the instance's material slot. Materials that share a
// texture set share a bind group, so a grid of spheres that differ only in
// factors is a single instanced draw.
//
// A scene with a material that places a texture differently from its others
// (MaterialDesc.normalUv, ormUv, emissiveUv) appends two more blocks per
// material behind the N parameter blocks: the array is then 3·N long, and
// material i's placements are blocks N + i and 2·N + i, read through the same
// struct by the pipeline variants compiled for such materials
// (shaders/forward.wgsl.ts). Every other scene and every other variant sees
// the N blocks and the struct below, unchanged.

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

/** Blocks per material when the scene has texture placements: the parameters and two placement blocks. */
export const MATERIAL_PLACEMENT_BLOCKS = 3;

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
  throw new Error(`MaterialParams: no ${count} floats at index ${at}`);
}
