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
//             packed in the hook's declaration order), allocated when a material's hook declares any, or a hook of
//             an editable scene does (an edit's material may name it), and read in the vertex stage too, through
//             the group 1 layout of such materials (materials.ts GROUP_HOOK)
//   region 9  KHR_materials_clearcoat (MaterialDesc.clearcoat; the coat block below)
//
// The ambient cube's and the shadow passes' uniform records are at the end of this file: they are small tables the same
// shaders and renderers read, and a file of their own cost a chunk.
//
// Also here, so that they are not files of their own: the BRDF constants, the frame uniform block and the tone
// map tables, which every first frame loads with this layout.

import { EngineError } from '../core/assert.ts';
import { defineStruct, f32Index } from './struct-layout.ts';
import { DIELECTRIC_F0 } from '../core/assert.ts';
import { type FieldDef } from './struct-layout.ts';
import { pbrNeutral } from '../core/math/color.ts';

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

// The metallic-roughness BRDF (ARCHITECTURE §7): the constants live here once
// and feed both shaders/pbr.wgsl.ts and the CPU mirror below, which the tests
// integrate over the hemisphere (white furnace) and compare, function by
// function, with the WGSL text translated to JavaScript. Every function is
// one colour channel: the shader applies the same arithmetic per channel.

/** Lowest perceptual roughness (α = 0.045² ≈ 0.002): glTF says α must not be 0, where GGX is a delta. */
export const MIN_ROUGHNESS = 0.045;
/** Side length of the shared environment table storing GGX E and its Schlick grazing share B. */
export const ENVIRONMENT_BRDF_SIZE = 64;
// The dielectric's f0 lives in core because the standalone GI producer weights its bounce with it too.
export { DIELECTRIC_F0 };

/**
 * Fit of the single-scattering directional albedo E_ss(μ, r) of the specular lobe
 * with F = 1, μ = N·V, r the perceptual roughness (tools/brdf-fit.ts):
 * E = K − (1 − x) · Σ ALBEDO_FIT[i][j] xⁱ rʲ, x = q / (Q + q), q = r² tan θ_v.
 * Scaled by K = 1 + ε so that it never falls below E_ss: the compensation then
 * never adds energy. Measured over r ∈ [MIN_ROUGHNESS, 1], μ ∈ [1e-4, 1], in single
 * precision: E_ss / E = 0.9779 … 0.9998.
 */
export const ALBEDO_FIT_Q = 2;
export const ALBEDO_FIT_K = 1.010204;
export const ALBEDO_FIT: readonly (readonly number[])[] = [
  [-0.02150661, 0.3790547, -2.499672, 5.837808, -2.993464],
  [0.02832677, 2.204507, -7.702027, 10.41469, -4.329532],
  [4.268402, -16.25113, 67.20862, -111.1877, 57.15614],
  [-10.49939, 31.30791, -131.7733, 221.1764, -113.6308],
  [6.670011, -18.10885, 76.38844, -127.8671, 65.85739],
];

/**
 * Specular anti-aliasing: the distribution is averaged over the normals one pixel holds, with the
 * paraboloid kernel 2 / (π k) · (1 − r² / k) of squared radius k in slope space. k is this
 * constant times the larger of |∂n/∂x|² and |∂n/∂y|² (n the geometric normal): (j / 2π)², j the
 * first zero of the Bessel function J₂, which puts the first zero of the kernel's spectrum on
 * the pixel grid's fundamental frequency, so the light a highlight smaller than a pixel sends to
 * the pixels around it depends least on where between their centres it lies.
 */
export const FOOTPRINT_KERNEL = (5.135622301840684 / (2 * Math.PI)) ** 2;
/** Largest squared change of the normal across a pixel the kernel follows (0.42² rad², 24°): beyond it slope space stops being flat. */
export const FOOTPRINT_MAX = 0.18;
/**
 * Squared distance from the half-vector, in kernel radii, beyond which the average is taken to be the
 * distribution itself: out there the two differ by 4 k / (3 d²) to first order, 0.33 % at 20 radii.
 */
export const FOOTPRINT_REACH = 400;

/** GGX normal distribution D(h), α = `a`. */
export function distributionGgx(NoH: number, a: number): number {
  const a2 = a * a;
  const f = (NoH * a2 - NoH) * NoH + 1;
  return a2 / (Math.PI * f * f);
}

/** Squared radius k of the pixel's kernel from `d2`, the larger of |∂n/∂x|² and |∂n/∂y|². */
export function footprintKernel(d2: number): number {
  return FOOTPRINT_KERNEL * Math.min(d2, FOOTPRINT_MAX);
}

/**
 * GGX averaged over the pixel: D convolved in slope space with the paraboloid kernel of squared
 * radius `k`, in closed form. With d = tan θ_h and T = √((d² − k)² + α² (2 (d² + k) + α²)) it is
 * 2 α² (z − ln(1 + z)) / (π k² cos⁴ θ_h), z = (k − d² − α² + T) / (2 α²), written here so that
 * no difference of nearly equal numbers is taken: n is 2 z / (k cos² θ_h). Far from the
 * half-vector the average and the distribution agree, because the kernel has no tail, so beyond
 * √FOOTPRINT_REACH kernel radii, and everywhere on a flat surface (k = 0), this is
 * distributionGgx: most lights of most pixels cost what they cost without the kernel.
 */
export function distributionGgxFiltered(NoH: number, a: number, k: number): number {
  const a2 = a * a;
  const c2 = NoH * NoH;
  const s2 = 1 - c2;
  const kc = k * c2;
  const ac = a2 * c2;
  if (s2 > FOOTPRINT_REACH * kc) { const f = s2 + ac; return a2 / (Math.PI * f * f); }
  const p = s2 - kc;
  const t = Math.sqrt(p * p + ac * (2 * (s2 + kc) + ac));
  const e = ac - p;
  let num = e + t + 2 * ac;
  let den = ac * (t + s2 + ac);
  if (e < 0) { num = 2 * (t - e + 2 * s2); den = (t - e) * (t + s2 + ac); }
  const n = num / den;
  const z = 0.5 * kc * n;
  // z − ln(1 + z) loses its digits for small z: its series there, to z⁸.
  if (z < 0.25) { return a2 * n * n * (0.5 + z * (-1 / 3 + z * (0.25 + z * (-0.2 + z * (1 / 6 + z * (-1 / 7 + z * 0.125)))))) * (0.5 / Math.PI); }
  return a2 * n * n * (z - Math.log(1 + z)) / (2 * Math.PI * z * z);
}

/**
 * Roughness of the prefiltered environment lookup for a pixel of kernel `k`: α² widened by the
 * (capped) squared change of the normal across the pixel, k / FOOTPRINT_KERNEL. A prefiltered
 * cube can only be asked for a roughness, so this term keeps a widening (Tokuyoshi and Kaplanyan 2019).
 */
export function footprintRoughness(a: number, k: number): number {
  return Math.sqrt(Math.sqrt(Math.min(a * a + k * (1 / FOOTPRINT_KERNEL), 1)));
}

/** Height-correlated Smith visibility G / (4 N·L N·V). */
export function visibilitySmithGgxCorrelated(NoV: number, NoL: number, a: number): number {
  const a2 = a * a;
  const gv = NoL * Math.sqrt(NoV * NoV * (1 - a2) + a2);
  const gl = NoV * Math.sqrt(NoL * NoL * (1 - a2) + a2);
  return 0.5 / Math.max(gv + gl, 1e-5);
}

/** Schlick's (1 − V·H)⁵. */
export function schlickWeight(VoH: number): number {
  const m = 1 - VoH;
  const m2 = m * m;
  return m2 * m2 * m;
}

/** The fit of E_ss above. */
export function specularAlbedo(NoV: number, roughness: number): number {
  const s = roughness * roughness * Math.sqrt(Math.max(1 - NoV * NoV, 0));
  const x = s / (ALBEDO_FIT_Q * NoV + s);
  let p = 0;
  for (let i = ALBEDO_FIT.length - 1; i >= 0; i--) {
    const row = ALBEDO_FIT[i];
    let c = 0;
    for (let j = row.length - 1; j >= 0; j--) c = c * roughness + row[j];
    p = p * x + c;
  }
  return ALBEDO_FIT_K - (1 - x) * p;
}

/** Multiple-scattering compensation of the specular lobe (Turquin 2019): 1 + f0 (1 / E_ss − 1). */
export function energyCompensation(f0: number, albedo: number): number {
  return 1 + f0 * Math.max(1 / albedo - 1, 0);
}

/**
 * One channel of f · N·L for one light: specular F D V · `ms` plus Lambert diffuse
 * weighted by the dielectric Fresnel (glTF's fresnel_mix). `diffuseColor` is
 * base colour × (1 − metallic); `f0` mixes DIELECTRIC_F0 and the base colour by metallic.
 * D is averaged over the pixel's kernel `k` (0: the plain distribution); V and `ms` are not,
 * they hardly change across a pixel.
 */
export function brdfTerms(NoV: number, NoL: number, NoH: number, VoH: number, a: number, k: number, f0: number, diffuseColor: number, ms: number): number {
  const w = schlickWeight(VoH);
  const F = f0 + (1 - f0) * w;
  const spec = F * (distributionGgxFiltered(NoH, a, k) * visibilitySmithGgxCorrelated(NoV, NoL, a)) * ms;
  const diff = (1 - DIELECTRIC_F0) * (1 - w) * diffuseColor * (1 / Math.PI);
  return (diff + spec) * NoL;
}

/**
 * brdfTerms with KHR_materials_specular (the pipelines of materials that have it). The dielectric's f0 is
 * d0 = min(DIELECTRIC_F0 × specular colour, 1) × s per channel and its f90 the weight s, so with the metal mixed in
 * by metallic `f0` is mix(d0, base colour, metallic) and `f90` mix(s, 1, metallic). The diffuse part is weighted by
 * 1 − max over the channels of the dielectric's Fresnel d0 + (s − d0) w, which is 1 − `d0Max` − (s − `d0Max`) w,
 * `d0Max` the largest channel of d0 (the extension's max_value; w ≥ 0 keeps the largest channel the largest).
 * With s = 1 and d0 = DIELECTRIC_F0 this is brdfTerms.
 */
export function brdfTermsSpecular(
  NoV: number, NoL: number, NoH: number, VoH: number, a: number, k: number, f0: number, f90: number, d0Max: number, s: number,
  diffuseColor: number, ms: number,
): number {
  const w = schlickWeight(VoH);
  const F = f0 + (f90 - f0) * w;
  const spec = F * (distributionGgxFiltered(NoH, a, k) * visibilitySmithGgxCorrelated(NoV, NoL, a)) * ms;
  const diff = (1 - d0Max - (s - d0Max) * w) * diffuseColor * (1 / Math.PI);
  return (diff + spec) * NoL;
}

// The frame uniform block (group 0, binding 0): written once per frame with a
// single writeBuffer. Fields marked "reserved" are consumed by passes that do
// not exist yet (probes) so adding them later changes no layout and
// recompiles nothing that was not going to be compiled at load. New fields go
// at the end: the output shader compiles the same struct.

export const LIGHT_LAYERS = 8;
/** Shadow views (a spot light 1, a point light 6, a directional light one per cascade). */
export const MAX_SHADOW_VIEWS = 32;
export const MAX_CASCADES = 4;

const FRAME_FIELDS: readonly FieldDef[] = [
  ['viewProj', 'mat4x4f'],
  ['view', 'mat4x4f'],
  ['proj', 'mat4x4f'],
  ['invViewProj', 'mat4x4f'],
  // xyz camera position, w near plane distance
  ['camera', 'vec4f'],
  // x seconds, y dt, z frame index as float (for noise), w 1 when the scene's ambient cube holds light, else 0
  // (ambient.ts, ARCHITECTURE §23): at 0 the forward text reads neither the ambient cube nor the environment
  ['time', 'vec4f'],
  // render target: width, height, 1/width, 1/height
  ['viewport', 'vec4f'],
  // canvas (output pass target): width, height, 1/width, 1/height
  ['output', 'vec4f'],
  // eight light-layer intensities, layer i at layers[i >> 2][i & 3]
  ['layers', 'vec4f', 2],
  // x exposure (linear multiplier), y environment intensity, z environment max mip, w render scale
  ['exposure', 'vec4f'],
  // x bloom strength (reserved), y dither amplitude in 8-bit LSB, z tone map mode, w 1 for GGX environment mips
  ['post', 'vec4f'],
  // x light count, y lightmap layers per atlas, z frame index, w the scene's material count N: the stride of the
  // material parameter regions (material-layout.ts), read by the texts of placed and specular materials only
  ['counts', 'vec4u'],
  // per shadow view: world → (atlas page u, v, depth, w) (the tile placement is baked in)
  ['shadowMatrices', 'mat4x4f', MAX_SHADOW_VIEWS],
  // x atlas page size, y 1/size, z the instance fields' stride in vec4f (instance-fields.ts; read by hooks that read
  // fields, written only by scenes that declare them), w unused
  ['shadowAtlas', 'vec4f'],
  // xy the temporal resolve's jitter this frame in raster pixels (x right, y down), 0 on a frame it does not jitter:
  // what a material whose base colour is a view target takes back where it samples it (view-unjitter.ts). zw unused.
  // Reset at the start of each view before the resolve (taa-frame.ts, gl/taa.ts) can override it.
  ['jitter', 'vec4f'],
  // Reserved: keeps the shared WGSL/GLSL frame block layout. Irradiance grids use a separate buffer.
  ['probeDims', 'vec4u'],
  // clustered lighting: grid dimensions xyz, w = 1 when clusterGrid is valid this frame (else the flat loop)
  ['clusterDims', 'vec4u'],
  // clustered lighting: x slice near, y log2 depth scale, z log2 depth bias, w unused
  ['clusterDepth', 'vec4f'],
  // per shadow view: tile clamp rectangle in page uv (min xy, max xy), inset half a texel
  ['shadowRects', 'vec4f', MAX_SHADOW_VIEWS],
  // per shadow view: x page (array layer), y texel size in metres (directional) or per metre of
  // distance (spot, point), z normal offset and w offset towards the light, both in texels
  ['shadowParams', 'vec4f', MAX_SHADOW_VIEWS],
  // far view depth of each cascade of the cascaded directional light
  ['cascadeSplits', 'vec4f'],
  // x cascade count, y fraction of each cascade cross-faded into the next, z view depth where the
  // first cascade starts (0 under perspective), w unused
  ['cascadeInfo', 'vec4f'],
  // x directional light count, yzw their light indices
  ['directional', 'vec4u'],
];

export const FrameStruct = defineStruct('Frame', FRAME_FIELDS);
/**
 * The frame block as the fog modules declare it (ARCHITECTURE §17): FrameStruct and one vec4 after it, which only the
 * fog modules declare and read, so the text of every other module is what it was. The buffer has this size; the
 * field is uploaded only for a scene with fog (uploadFrameUniforms).
 */
export const FrameFogStruct = defineStruct('Frame', [
  ...FRAME_FIELDS,
  // fog colour (scene-linear RGB or display sRGB), w density (per metre)
  ['fog', 'vec4f'],
]);

export const FRAME_FLOATS = FrameFogStruct.size >> 2;
export const F_VIEW_PROJ = f32Index(FrameStruct, 'viewProj');
export const F_VIEW = f32Index(FrameStruct, 'view');
export const F_PROJ = f32Index(FrameStruct, 'proj');
export const F_INV_VIEW_PROJ = f32Index(FrameStruct, 'invViewProj');
export const F_CAMERA = f32Index(FrameStruct, 'camera');
export const F_TIME = f32Index(FrameStruct, 'time');
export const F_VIEWPORT = f32Index(FrameStruct, 'viewport');
export const F_OUTPUT = f32Index(FrameStruct, 'output');
export const F_LAYERS = f32Index(FrameStruct, 'layers');
export const F_EXPOSURE = f32Index(FrameStruct, 'exposure');
export const F_POST = f32Index(FrameStruct, 'post');
export const F_COUNTS = f32Index(FrameStruct, 'counts');
export const F_SHADOW_MATRICES = f32Index(FrameStruct, 'shadowMatrices');
export const F_SHADOW_ATLAS = f32Index(FrameStruct, 'shadowAtlas');
export const F_JITTER = f32Index(FrameStruct, 'jitter');
export const F_CLUSTER_DIMS = f32Index(FrameStruct, 'clusterDims');
export const F_CLUSTER_DEPTH = f32Index(FrameStruct, 'clusterDepth');
export const F_SHADOW_RECTS = f32Index(FrameStruct, 'shadowRects');
export const F_SHADOW_PARAMS = f32Index(FrameStruct, 'shadowParams');
export const F_CASCADE_SPLITS = f32Index(FrameStruct, 'cascadeSplits');
export const F_CASCADE_INFO = f32Index(FrameStruct, 'cascadeInfo');
export const F_DIRECTIONAL = f32Index(FrameStruct, 'directional');
export const F_FOG = f32Index(FrameFogStruct, 'fog');

export const TONEMAP_PBR_NEUTRAL = 0;
export const TONEMAP_NONE = 1;

export interface FrameUniforms {
  readonly f32: Float32Array;
  readonly u32: Uint32Array;
  readonly buffer: GPUBuffer;
}

export const FRAME_WGSL = FrameStruct.wgsl + /* wgsl */ `
const LIGHT_LAYERS: u32 = ${LIGHT_LAYERS}u;
const TONEMAP_PBR_NEUTRAL: u32 = ${TONEMAP_PBR_NEUTRAL}u;
const TONEMAP_NONE: u32 = ${TONEMAP_NONE}u;
`;

// Tone mapping operators: the constants live here once and feed both the CPU
// reference implementations (tests, tools) and the WGSL chunk in
// shaders/post-tonemap.wgsl.ts, so the two cannot drift apart. Inputs are
// linear Rec.709/sRGB-primaries scene values after exposure; outputs are
// linear display values in [0, 1] that the output pass encodes to sRGB.

/** Tone mapper ids written to the post uniform. 0 and 1 match TONEMAP_PBR_NEUTRAL / TONEMAP_NONE in frame-uniforms.ts. */
export const TONEMAP_NEUTRAL = 0;
export const TONEMAP_LINEAR = 1;
export const TONEMAP_ACES = 2;
export const TONEMAP_AGX = 3;

// Khronos PBR Neutral (Khronos 3D Commerce, 2024).
export const NEUTRAL_START_COMPRESSION = 0.8 - 0.04;
export const NEUTRAL_DESATURATION = 0.15;

// Linear Rec.709 to ACEScg measured on the RGB basis vectors using OCIO's
// cg-config-v1.0.0_aces-v1.3_ocio-v2.1. The RRT and ODT saturation factors
// operate in AP1, with its own luminance weights.
const REC709_TO_AP1 = [0.61309743, 0.33952314, 0.04737945, 0.07019372, 0.91635388, 0.01345240, 0.02061559, 0.10956977, 0.86981463];
const AP1_LUMA = [0.27222872, 0.67408177, 0.05368951];
function saturation(amount: number): number[] {
  return Array.from({ length: 9 }, (_, i) => (1 - amount) * AP1_LUMA[i % 3] + (i % 4 === 0 ? amount : 0));
}
function product(a: number[], b: number[]): number[] {
  return Array.from({ length: 9 }, (_, i) => {
    const row = i - i % 3, col = i % 3;
    return a[row] * b[col] + a[row + 1] * b[3 + col] + a[row + 2] * b[6 + col];
  });
}
export const ACES_INPUT_ROWS = product(saturation(0.96), REC709_TO_AP1);
export const ACES_OUTPUT_ROWS = product(invert3(REC709_TO_AP1), saturation(0.93));

// Least-squares fit in t = x/(1+x), on 100 neutral patches from −5 to +6.6
// stops around 0.18. Target: 95% of the 0.5.0 display response and 5% of
// the OCIO ACES 1.0 SDR Video response, both in linear display light.
export const ACES_NUMERATOR = [4.24309983, 0.08545270, -0.00001604755];
export const ACES_DENOMINATOR = [3.38027324, -0.12504562];

// Approximate the AgX inset by mixing 20% achromatic light into each
// channel. The inverse restores the gamut after the contrast curve.
const AGX_WEIGHTS = [0.21, 0.392, 0.398];
export const AGX_INSET_COLUMNS = Array.from({ length: 9 }, (_, i) => 0.2 * AGX_WEIGHTS[Math.floor(i / 3)] + (i % 4 === 0 ? 0.8 : 0));
export const AGX_OUTSET_COLUMNS = invert3(AGX_INSET_COLUMNS);
// Two saturating curves meet at middle grey with a common slope. The
// three parameters were fitted to Sobotka's AgX Default Contrast response
// (https://github.com/sobotka/AgX) in stops relative to scene grey 0.18.
export const AGX_SLOPE = 0.12125;
export const AGX_TOE_POWER = 3;
export const AGX_SHOULDER_POWER = 3.25;
export const AGX_SHADOW_STOPS = 10;
export const AGX_LIGHT_STOPS = 6.5;

/** Column-major 3×3 from row-major. */
export function rowsToColumns(m: readonly number[]): number[] {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

function mulColumns(out: Float64Array, m: readonly number[], x: number, y: number, z: number): void {
  out[0] = m[0] * x + m[3] * y + m[6] * z;
  out[1] = m[1] * x + m[4] * y + m[7] * z;
  out[2] = m[2] * x + m[5] * y + m[8] * z;
}

export const ACES_INPUT_COLUMNS = rowsToColumns(ACES_INPUT_ROWS);
export const ACES_OUTPUT_COLUMNS = rowsToColumns(ACES_OUTPUT_ROWS);
const t3 = new Float64Array(3);

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

export const toneMapNeutral = pbrNeutral;

function acesResponse(v: number): number {
  const t = v / (1 + v);
  return ((ACES_NUMERATOR[0] * t + ACES_NUMERATOR[1]) * t + ACES_NUMERATOR[2])
    / ((ACES_DENOMINATOR[0] * t + ACES_DENOMINATOR[1]) * t + 1);
}

/** Display-encoded AgX contrast at an exposure relative to middle grey. */
export function agxContrast(stops: number): number {
  const range = stops < 0 ? AGX_SHADOW_STOPS : AGX_LIGHT_STOPS;
  const power = stops < 0 ? AGX_TOE_POWER : AGX_SHOULDER_POWER;
  const u = Math.min(Math.abs(stops) / range, 1);
  const bend = (2 * AGX_SLOPE * range) ** power - 1;
  return 0.5 + Math.sign(stops) * AGX_SLOPE * range * u / (1 + bend * u ** power) ** (1 / power);
}

function mapPrimaries(out: Float64Array, r: number, g: number, b: number, input: readonly number[],
  output: readonly number[], curve: (x: number) => number): void {
  mulColumns(t3, input, r, g, b);
  mulColumns(out, output, curve(t3[0]), curve(t3[1]), curve(t3[2]));
}

export function toneMapAces(out: Float64Array, r: number, g: number, b: number): Float64Array {
  mapPrimaries(out, r, g, b, ACES_INPUT_COLUMNS, ACES_OUTPUT_COLUMNS, acesResponse);
  for (let k = 0; k < 3; k++) out[k] = clamp01(out[k]);
  return out;
}

const agxResponse = (x: number): number => agxContrast(Math.log2(Math.max(x, 1e-10) / 0.18));

export function toneMapAgx(out: Float64Array, r: number, g: number, b: number): Float64Array {
  mapPrimaries(out, r, g, b, AGX_INSET_COLUMNS, AGX_OUTSET_COLUMNS, agxResponse);
  for (let k = 0; k < 3; k++) out[k] = clamp01(out[k]) ** 2.2;
  return out;
}

/** Dispatch by id (TONEMAP_*); TONEMAP_LINEAR passes through. */
export function toneMap(out: Float64Array, mode: number, r: number, g: number, b: number): Float64Array {
  if (mode === TONEMAP_ACES) return toneMapAces(out, r, g, b);
  if (mode === TONEMAP_AGX) return toneMapAgx(out, r, g, b);
  if (mode === TONEMAP_LINEAR) { out[0] = r; out[1] = g; out[2] = b; return out; }
  return toneMapNeutral(out, r, g, b);
}

/** Inverse of a row-major or column-major 3×3 (the same layout out). */
function invert3(m: readonly number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

const ACES_INPUT_INVERSE = invert3(ACES_INPUT_COLUMNS);
const ACES_OUTPUT_INVERSE = invert3(ACES_OUTPUT_COLUMNS);
const AGX_INSET_INVERSE = invert3(AGX_INSET_COLUMNS);
const AGX_OUTSET_INVERSE = invert3(AGX_OUTSET_COLUMNS);

export function acesFitInverse(y: number): number {
  const a = ACES_NUMERATOR[0] - y * ACES_DENOMINATOR[0];
  const b = ACES_NUMERATOR[1] - y * ACES_DENOMINATOR[1];
  const c = ACES_NUMERATOR[2] - y;
  const t = -2 * c / (b + Math.sqrt(Math.max(0, b * b - 4 * a * c)));
  return Math.max(0, t) / Math.max(1e-12, 1 - t);
}

/** Invert the toe or shoulder in exposure space. */
export function agxInverse(y: number): number {
  const range = y < 0.5 ? AGX_SHADOW_STOPS : AGX_LIGHT_STOPS;
  const power = y < 0.5 ? AGX_TOE_POWER : AGX_SHOULDER_POWER;
  const fraction = Math.min(1, Math.abs(y - 0.5) * 2);
  const limit = (2 * AGX_SLOPE * range) ** power;
  const u = fraction / (limit - (limit - 1) * fraction ** power) ** (1 / power);
  return 0.18 * 2 ** (Math.sign(y - 0.5) * u * range);
}

/**
 * The inverse of toneMap: the exposed scene-referred colour (linear) that `mode` maps to the linear display colour
 * (r, g, b) in [0, 1]. Exact (to rounding) for every colour the tone mapper produces; a colour it cannot produce (a
 * channel of 1, which every curve here only approaches, or a saturation beyond its gamut) gives the nearest the steps
 * of the inverse reach, never NaN.
 */
export function invertToneMap(out: Float64Array, mode: number, r: number, g: number, b: number): Float64Array {
  const top = 1 - 1e-6;
  r = Math.min(Math.max(r, 0), top); g = Math.min(Math.max(g, 0), top); b = Math.min(Math.max(b, 0), top);
  if (mode === TONEMAP_LINEAR) { out[0] = r; out[1] = g; out[2] = b; return out; }
  if (mode === TONEMAP_ACES) {
    mulColumns(t3, ACES_OUTPUT_INVERSE, r, g, b);
    const x = acesFitInverse(t3[0]), y = acesFitInverse(t3[1]), z = acesFitInverse(t3[2]);
    mulColumns(out, ACES_INPUT_INVERSE, x, y, z);
  } else if (mode === TONEMAP_AGX) {
    mulColumns(t3, AGX_OUTSET_INVERSE, Math.pow(r, 1 / 2.2), Math.pow(g, 1 / 2.2), Math.pow(b, 1 / 2.2));
    mulColumns(out, AGX_INSET_INVERSE, agxInverse(t3[0]), agxInverse(t3[1]), agxInverse(t3[2]));
  } else {
    // PBR Neutral: the largest channel out is the compressed peak; undo the compression, then the offset.
    const newPeak = Math.max(r, g, b);
    if (newPeak >= NEUTRAL_START_COMPRESSION) {
      const d = 1 - NEUTRAL_START_COMPRESSION;
      const peak = (d * d) / (1 - newPeak) - d + NEUTRAL_START_COMPRESSION;
      const k = 1 - 1 / (NEUTRAL_DESATURATION * (peak - newPeak) + 1);
      const s = peak / newPeak;
      r = ((r - newPeak * k) / (1 - k)) * s; g = ((g - newPeak * k) / (1 - k)) * s; b = ((b - newPeak * k) / (1 - k)) * s;
    }
    // Before the curve, offset = x − 6.25x² below a smallest channel of 0.08, else 0.04; after it the smallest channel is
    // 6.25x², or x − 0.04.
    const m = Math.max(0, Math.min(r, g, b));
    const offset = m >= 0.04 ? 0.04 : 0.4 * Math.sqrt(m) - m;
    out[0] = r + offset; out[1] = g + offset; out[2] = b + offset;
  }
  out[0] = Math.max(0, out[0]); out[1] = Math.max(0, out[1]); out[2] = Math.max(0, out[2]);
  return out;
}

/** IEC 61966-2-1 sRGB encoding of a linear value in [0, 1]. */
export function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** Exposure, tone mapping and sRGB encoding, also used for clear colour when the forward pass stores sRGB. */
export function sceneToDisplay(out: Float64Array, mode: number, exposure: number, r: number, g: number, b: number): Float64Array {
  toneMap(out, mode, Math.max(r * exposure, 0), Math.max(g * exposure, 0), Math.max(b * exposure, 0));
  out[0] = linearToSrgb(clamp01(out[0]));
  out[1] = linearToSrgb(clamp01(out[1]));
  out[2] = linearToSrgb(clamp01(out[2]));
  return out;
}

/** WGSL literal for a number (always with a decimal point or exponent). */
export function wgslFloat(v: number): string {
  const s = String(v);
  return /[.eE]/.test(s) ? s : `${s}.0`;
}

/** `mat3x3f(...)` from a column-major array. */
export function wgslMat3(columns: readonly number[]): string {
  return `mat3x3f(${columns.map(wgslFloat).join(', ')})`;
}

export const ACES_INPUT_WGSL = wgslMat3(ACES_INPUT_COLUMNS);
export const ACES_OUTPUT_WGSL = wgslMat3(ACES_OUTPUT_COLUMNS);

// Debug ramp (PostSettings.debugRamp): the output pass replaces the scene with DEBUG_RAMP_BANDS
// horizontal bands. Bands 0–6 are the hues below at 2^(EV_MIN + EV_SPAN · x) across the canvas,
// band 7 is a linear dark gradient 0 … DEBUG_RAMP_DARK (banding and dither check).
export const DEBUG_RAMP_BANDS = 8;
export const DEBUG_RAMP_EV_MIN = -8;
export const DEBUG_RAMP_EV_SPAN = 14;
export const DEBUG_RAMP_DARK = 0.05;
export const DEBUG_RAMP_HUES: readonly (readonly [number, number, number])[] = [
  [1, 1, 1], [1, 0.05, 0.02], [1, 0.35, 0.05], [1, 0.8, 0.1], [0.1, 1, 0.15], [0.05, 0.25, 1], [0.8, 0.45, 0.32],
];

/** Scene-referred value of the debug ramp at canvas uv (CPU twin of the shader). */
export function debugRampValue(out: Float64Array, u: number, v: number): Float64Array {
  const band = Math.min(Math.floor(v * DEBUG_RAMP_BANDS), DEBUG_RAMP_BANDS - 1);
  if (band === DEBUG_RAMP_BANDS - 1) { out[0] = out[1] = out[2] = u * DEBUG_RAMP_DARK; return out; }
  const k = Math.pow(2, DEBUG_RAMP_EV_MIN + DEBUG_RAMP_EV_SPAN * u);
  const h = DEBUG_RAMP_HUES[band];
  out[0] = h[0] * k; out[1] = h[1] * k; out[2] = h[2] * k;
  return out;
}

/** Reuses the display conversion while its mapper, exposure, and source RGB match. */
export function displayClearAt(out: Float64Array, seen: Float64Array, mode: number, scene: {
  readonly exposure: number;
  readonly clearColor: ArrayLike<number>;
}): Float64Array {
  const { exposure, clearColor: rgb } = scene;
  if (seen[0] !== mode || seen[1] !== exposure || seen[2] !== rgb[0] || seen[3] !== rgb[1] || seen[4] !== rgb[2]) {
    seen[0] = mode; seen[1] = exposure; seen[2] = rgb[0]; seen[3] = rgb[1]; seen[4] = rgb[2];
    sceneToDisplay(out, mode, exposure, rgb[0], rgb[1], rgb[2]);
  }
  return out;
}
