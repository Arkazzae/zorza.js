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
//
// A scene with a KHR_materials_specular material (MaterialDesc.specular) gives
// each material one specular block more. It doubles the stride the placement
// blocks are laid out with, so the placed text, which finds them at
// arrayLength / 3 and twice that, finds them unchanged; the specular block of
// material i is block arrayLength / 2 + i, in the half of the parameter (or
// first placement) region no material slot reaches:
//   no placement:   [N parameters][N specular]
//   placements:     [N parameters][N unused][N placement A][N specular][N placement B][N unused]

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

// Specular block (arrayLength / 2 + i), in scenes with a KHR_materials_specular material.
/**
 * baseColor: rgb the dielectric's f0 before its specular textures, f0 from the ior (DIELECTRIC_F0, ior 1.5)
 * × specularColorFactor, which may exceed 1 (the shader clamps the product with the texture); w specularFactor.
 */
export const MS_FACTOR = M_BASE_COLOR;
/** emissive: linear part of the specular textures' placement on uv0 (identity without one). */
export const MS_UV_LINEAR = M_EMISSIVE;
/** pbr.xy: offset of the specular textures' placement. */
export const MS_UV_OFFSET = M_PBR;

/**
 * Where a scene's blocks lie: `stride` blocks per region (N, or 2·N with specular blocks), the placement
 * blocks of material i at stride + i and 2·stride + i, its specular block at total / 2 + i.
 */
export function materialBlocks(n: number, placed: boolean, specular: boolean): { stride: number; total: number; specular: number } {
  const stride = specular ? 2 * n : n;
  const total = placed ? MATERIAL_PLACEMENT_BLOCKS * stride : stride;
  return { stride, total, specular: total >> 1 };
}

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
