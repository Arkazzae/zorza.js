// Material system: uploads TextureDescs, writes one parameter block per
// material into a storage array, and creates one group-1 bind group per
// distinct texture set and sampler state (one sampler per state, kept by the
// engine). A material resolves to (bind group, parameter slot, pipeline
// variant); instances carry the slot, draws carry the bind group.

import { fail } from '../core/assert.ts';
import { compose as composeUv, invert as invertUv, isIdentity as isIdentityUv, tangentFrame } from '../core/math/uv-affine.ts';
import { createBufferWithData, createTexture, type GpuMemory } from '../gpu/resources.ts';
import { fitCompressedLevels, type BlockFormat, type CompressedLevels } from '../gpu/texture-levels.ts';
import { DIELECTRIC_F0 } from './brdf.ts';
import { resolveMaterial, type ResolvedMaterial, type ResolvedTexture } from './content-defaults.ts';
import type { MaterialClearcoat, MaterialDesc, MaterialSampler, MaterialSpecular, MeshDesc, TextureDesc, TexturePixels, TextureSlot } from './content-types.ts';
import type { FogSpace } from './fog.ts';
import type { HookParam } from './hooks.ts';
import { fitSize, textureSourceKind } from './texture-sources.ts';
import {
  MATERIAL_FLOATS, MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET,
  MB_NORMAL_FRAME, MB_NORMAL_HANDED, MP_BASE_LINEAR, MP_BASE_OFFSET, MS_FACTOR, MS_UV_LINEAR, MS_UV_OFFSET, M_BASE_COLOR, M_EMISSIVE, M_PBR,
  MG_ATTENUATION, MG_DISPERSION, MG_FACTORS, MG_SCALE, MG_THICKNESS_LINEAR, MG_THICKNESS_OFFSET, MG_TRANSMISSION_LINEAR, MG_TRANSMISSION_OFFSET,
  MS_COLOR_UV_LINEAR, MS_COLOR_UV_OFFSET, M_SECONDARY_SLOTS, REGION_HOOK, REGION_SECONDARY_UV, UV1_SPECULAR_COLOR,
  REGION_BASE_PLACEMENT, REGION_GLASS, REGION_GLASS_PLACEMENT, REGION_PLACEMENT_A, REGION_PLACEMENT_B, REGION_SPECULAR, materialRegions,
  MC_FACTORS, MC_UV_LINEAR, MC_UV_OFFSET, REGION_CLEARCOAT,
} from './material-layout.ts';


export const ALPHA_OPAQUE = 0;
export const ALPHA_MASK = 1;
export const ALPHA_BLEND = 2;

/** Texture set bits: which material slots hold a texture (forward pipelines specialise on them). */
export const TEX_BASE = 1;
export const TEX_NORMAL = 2;
export const TEX_ORM = 4;
export const TEX_EMISSIVE = 8;
export const TEX_ALL = 15;
/**
 * Placement bits, above the texture bits: the slot's texture is sampled at its own transform of uv0
 * (MaterialDesc.normalUv, ormUv, emissiveUv). A material with any of them draws with the forward
 * module that has the placement code; the base colour texture always samples uv0 itself.
 */
export const UVX_NORMAL = 16;
export const UVX_ORM = 32;
export const UVX_EMISSIVE = 64;
export const UVX_SHIFT = 4;
export const UVX_ALL = UVX_NORMAL | UVX_ORM | UVX_EMISSIVE;
/**
 * Above the placement bits: the material is unlit (MaterialDesc.unlit), so its set holds at most TEX_BASE
 * besides this bit. Its variants come from the extended forward module, which skips the light loops.
 */
export const UNLIT = 128;
/** Values a texture set can take: 4 texture bits, 3 placement bits and the unlit bit. */
export const TEXTURE_SETS = 256;

/**
 * KHR_materials_specular states (MaterialDesc.specular), a field of the feature word (FEATURE_SPECULAR, above the
 * vertex colours): 0 without the extension; FACTORS when it has no texture; otherwise which specular textures are
 * sampled. One image that holds both (its RGB the colour, its A the weight) is one texture bound to both slots and
 * sampled twice, at the same texel: one state fewer (30 720 variant numbers instead of 36 864) for a second sample
 * that hits the texel the first one fetched. Every state but 0 draws with the specular forward module and the
 * specular group-1 layout.
 */
export const SPECULAR_FACTORS = 1;
export const SPECULAR_WEIGHT_MAP = 2;
export const SPECULAR_COLOR_MAP = 3;
export const SPECULAR_BOTH_MAPS = 4;
/** Values the specular state can take. */
export const SPECULAR_STATES = 5;

/** The specular state of a material (SPECULAR_*); 0 without the extension, and on an unlit material, which it excludes. */
export function materialSpecular(m: MaterialDesc): number {
  const s = m.specular;
  if (m.unlit === true) return 0;
  if (!s && !hasGlass(m) && (m.ior === undefined || m.ior === 1.5)) return 0;
  const weight = has(s?.texture), color = has(s?.colorTexture);
  return weight ? (color ? SPECULAR_BOTH_MAPS : SPECULAR_WEIGHT_MAP) : color ? SPECULAR_COLOR_MAP : SPECULAR_FACTORS;
}

/*
 * The feature word (ARCHITECTURE §20, Material features): one 32-bit word per material on a geometry, the OR of the
 * material's half (materialFeatures) and the geometry's (geometryFeatures). It selects the forward pipeline's
 * module, layouts and override constants; forward-pipelines.ts gives every word an index for the engine's life,
 * and the variant number is index × 12 + base variant.
 *   bits 0–7    the texture set (TEX_*, UVX_*, UNLIT; materialTextures)          material
 *   bit 8       vertex colours in uv.zw (MeshDesc.vertexColors)                  geometry
 *   bits 9–11   the specular state (SPECULAR_*, 0–4; materialSpecular)          material
 *   bits 12–15  glass, transmission map, thickness map, blended stand-in      material
 *   bit 16      channel-dependent refraction for exact glass                   material
 *   bits 17–20  KHR_materials_clearcoat: the coat, its strength, roughness and normal maps (FEATURE_CLEARCOAT*) material
 *   bits 21–23  reserved
 *   bit 24      an animated base-colour placement (FEATURE_BASE_UV)               material
 *   bit 25      morph targets (MeshDesc.morph)                                    geometry
 *   bit 26      fog (SceneOptions.fog, unless MaterialDesc.fog is false)          scene and material
 *   bit 27      additive blending (MaterialDesc.alphaMode 'additive')            material
 *   bit 28      forward pass writes display sRGB (SceneOptions.fog.space 'srgb') scene
 *   bit 29      independent secondary material UVs                             geometry
 *   bit 30      per-axis instance scale: the stretch twin rows (FEATURE_STRETCH)  geometry
 *   bit 31      a mirrored stretch, front faces clockwise (FEATURE_MIRROR)        geometry
 * Bits 0–11 are the fields the variant number was the product of before the word, so a word with nothing above
 * them is its own index and its variant keeps the number it had. Bit 31 makes the word negative as a JavaScript
 * int32; the table (forward-variants.ts) stores words as int32 and only masks them, never compares them.
 */
/** The texture set's bits. */
export const FEATURE_TEXTURES = 0xff;
/** The geometry has vertex colours. */
export const FEATURE_COLORS = 1 << 8;
/** The specular state's field: (word & FEATURE_SPECULAR) >> FEATURE_SPECULAR_SHIFT. */
export const FEATURE_SPECULAR_SHIFT = 9;
export const FEATURE_SPECULAR = 7 << FEATURE_SPECULAR_SHIFT;
/** Bits 0–11: the fields of the variant number before the word. */
export const FEATURE_LOW = 0xfff;
/**
 * The engine's glass (ARCHITECTURE §20): its opaque and mask items take sort class 3 with code 15 (sort.ts itemKey) and
 * cast no shadow, and statics of it are spawned into the dynamic set (static-world.ts).
 */
export const FEATURE_GLASS = 1 << 12;
export const FEATURE_TRANSMISSION_MAP = 1 << 13;
export const FEATURE_THICKNESS_MAP = 1 << 14;
export const FEATURE_GLASS_FALLBACK = 1 << 15;
export const FEATURE_DISPERSION = 1 << 16;
/**
 * KHR_materials_clearcoat (MaterialDesc.clearcoat): the coat, and which of its textures the pipeline samples. Its
 * variants draw with the coat text of their module (shaders/forward.wgsl.ts MODULE_CLEARCOAT) and the coat group-1
 * layout (GROUP_CLEARCOAT); a material without a coat keeps its word and its pipeline.
 */
export const FEATURE_CLEARCOAT = 1 << 17;
export const FEATURE_CLEARCOAT_MAP = 1 << 18;
export const FEATURE_CLEARCOAT_ROUGHNESS_MAP = 1 << 19;
export const FEATURE_CLEARCOAT_NORMAL_MAP = 1 << 20;
export const FEATURE_CLEARCOAT_ALL = FEATURE_CLEARCOAT | FEATURE_CLEARCOAT_MAP | FEATURE_CLEARCOAT_ROUGHNESS_MAP | FEATURE_CLEARCOAT_NORMAL_MAP;
/**
 * A baked impostor (MaterialDesc.impostor): its variants draw with the impostor text of their module
 * (shaders/impostor-draw.wgsl.ts, MODULE_IMPOSTOR), which builds a camera-facing quad from the instance and reads the
 * colour atlas in the base colour slot and the normal atlas in the ORM slot (four linear channels; the normal slot keeps
 * two); the grid and kind are in the material's pbr.z and
 * pbr.w (an impostor has no normal scale or occlusion of its own). A material without one keeps its word.
 */
export const FEATURE_IMPOSTOR = 1 << 21;

/** The impostor bit of a material's word. */
export function impostorFeatures(m: MaterialDesc): number {
  return m.impostor !== undefined && m.impostor !== null ? FEATURE_IMPOSTOR : 0;
}

/** The coat of a material that has one drawn: lit, with a factor above 0. Null otherwise. */
export function materialCoat(m: MaterialDesc): MaterialClearcoat | null {
  const c = m.clearcoat;
  return m.unlit !== true && c !== undefined && c !== null && (c.factor ?? 0) > 0 ? c : null;
}

/** The coat bits (FEATURE_CLEARCOAT*) of a material's word. */
export function clearcoatFeatures(m: MaterialDesc): number {
  const c = materialCoat(m);
  if (c === null) return 0;
  return FEATURE_CLEARCOAT | (has(c.texture) ? FEATURE_CLEARCOAT_MAP : 0) | (has(c.roughnessTexture) ? FEATURE_CLEARCOAT_ROUGHNESS_MAP : 0)
    | (has(c.normalTexture) ? FEATURE_CLEARCOAT_NORMAL_MAP : 0);
}

function hasGlass(m: MaterialDesc): m is MaterialDesc & { glass: NonNullable<MaterialDesc['glass']> } {
  return m.unlit !== true && m.glass != null && m.glass.transmissionFactor > 0;
}

function glassFeatures(m: MaterialDesc, fallback: boolean): number {
  if (!hasGlass(m)) return 0;
  const g = m.glass, hasVolume = (g.thicknessFactor ?? 0) > 0;
  const disperses = !fallback && hasVolume && Math.fround(g.dispersion ?? 0) > 0 && Math.fround(m.ior ?? 1.5) > 1;
  return FEATURE_GLASS | (has(g.transmissionTexture) ? FEATURE_TRANSMISSION_MAP : 0)
    | (hasVolume && has(g.thicknessTexture) ? FEATURE_THICKNESS_MAP : 0)
    | (disperses ? FEATURE_DISPERSION : 0)
    | (fallback ? FEATURE_GLASS_FALLBACK : 0);
}

/**
 * An animated base-colour placement (ARCHITECTURE §8, Material animation): MaterialDesc.animatedUv lists 'baseColor',
 * so the base colour texture is sampled at the placement in the material's block of region 6 (material-layout.ts
 * REGION_BASE_PLACEMENT), which Scene.setTextureTransform writes. Its variants draw with the base placement text of
 * their module (shaders/forward.wgsl.ts MODULE_BASE_UV); a material without it keeps its word and its pipeline.
 */
export const FEATURE_BASE_UV = 1 << 24;
/** The geometry has morph targets. */
export const FEATURE_MORPH = 1 << 25;
/**
 * The material is drawn with fog: the scene was built with fog (SceneOptions.fog) and the material does not opt out
 * (MaterialDesc.fog false). Decided at scene build and kept in the material's half of the word, so a scene without
 * fog has no word with this bit and draws exactly what it drew before fog existed (ARCHITECTURE §17).
 */
export const FEATURE_FOG = 1 << 26;
/**
 * The material adds its light (MaterialDesc.alphaMode 'additive'): a blended material (ALPHA_BLEND) whose fragment
 * returns colour × alpha with alpha 0, so the engine's one blend state (one, one-minus-src-alpha) adds it to what lies
 * behind and hides nothing (ARCHITECTURE §7). Its variants draw with the fs_additive entry point of the additive
 * module (shaders/forward.wgsl.ts); a material without it keeps its word and its pipeline.
 */
export const FEATURE_ADDITIVE = 1 << 27;
/** Every material in a display-fog scene writes sRGB, including materials with fog disabled. */
export const FEATURE_DISPLAY_COLOR = 1 << 28;
/** Geometry carries a second material UV vertex stream. */
export const FEATURE_SECONDARY_UV = 1 << 29;
/**
 * A stretch twin row (ARCHITECTURE §5, Instance data): the geometry is drawn by instances with a per-axis scale, whose
 * ratios the vertex stage reads from the region behind the transform slots (the stretch entry points).
 */
export const FEATURE_STRETCH = 1 << 30;
/**
 * A mirror twin row: the per-axis scale has an odd number of negative components, so the pipeline's front faces are
 * clockwise. Always with FEATURE_STRETCH; the module and entry points are the stretch ones.
 */
export const FEATURE_MIRROR = 1 << 31;

/**
 * The material's half of its feature words: its texture set, its specular state, the additive bit for an additive
 * material and, in a scene built with fog (`fog`), the fog bit unless the material opts out.
 */
export function materialFeatures(m: MaterialDesc, fog: FogSpace | null = null, glassFallback = false): number {
  return featuresOfPlacement(m, materialPlacement(m), fog, glassFallback);
}

function featuresOfPlacement(m: MaterialDesc, p: MaterialPlacement, fog: FogSpace | null, glassFallback: boolean): number {
  return texturesOfPlacement(m, p) | (materialSpecular(m) << FEATURE_SPECULAR_SHIFT)
    | (fog !== null && m.fog !== false ? FEATURE_FOG : 0) | (fog === 'srgb' ? FEATURE_DISPLAY_COLOR : 0)
    | (m.alphaMode === 'additive' ? FEATURE_ADDITIVE : 0) | (p.base !== null ? FEATURE_BASE_UV : 0)
    | glassFeatures(m, glassFallback) | clearcoatFeatures(m) | impostorFeatures(m);
}

/** The geometry's half of the feature words of the materials drawn on a mesh: vertex colours and morph targets. */
export function geometryFeatures(mesh: Pick<MeshDesc, 'vertexColors' | 'morph' | 'secondaryUv'>): number {
  return (mesh.vertexColors === true ? FEATURE_COLORS : 0) | (mesh.morph ? FEATURE_MORPH : 0) | (mesh.secondaryUv ? FEATURE_SECONDARY_UV : 0);
}

/** The specular state (SPECULAR_*) in a feature word. */
export function featureSpecular(word: number): number {
  return (word & FEATURE_SPECULAR) >> FEATURE_SPECULAR_SHIFT;
}

/**
 * Group-1 features: the texture-bearing features of a material, each with its textures at fixed binding numbers of
 * group 1 after the engine's six (bindings.ts): specular at 6 and 7, glass at 8 and 9.
 */
export const GROUP_SPECULAR = 1;
export const GROUP_GLASS = 2;
/**
 * A material whose vertex hook declares parameters (hooks.ts HookParam): its parameter array is read in the vertex
 * stage too (forward-pipelines.ts materialLayoutFor), forward and depth. Not part of the feature word: the hook decides
 * it (materialHookGroup), and the hook's own pipelines are the only ones that take the layout.
 */
export const GROUP_HOOK = 4;
/** KHR_materials_clearcoat: the coat's three textures at 19–21 (bindings.ts CLEARCOAT_TEXTURES). */
export const GROUP_CLEARCOAT = 8;
/** A hook's texture count (0–8) in a group features word, from this bit: group 1 binds them at 10… (hookTextureBindings). */
export const GROUP_HOOK_TEXTURES_SHIFT = 4;

/**
 * The group features a hook's materials and pipelines take: GROUP_HOOK when its vertex hook reads parameters or it
 * samples textures, and its texture count. 0 for a hook that needs neither, whose groups are the engine's.
 */
export function hookGroupOf(h: Pick<MaterialHook, 'vertex' | 'params' | 'textures'>): number {
  const textures = h.textures.length;
  return (textures > 0 || (h.vertex && h.params.length > 0) ? GROUP_HOOK : 0) | (textures << GROUP_HOOK_TEXTURES_SHIFT);
}

/** The group-1 features (GROUP_*) of a feature word: which textures beyond the engine's six its layout has. */
export function groupFeatures(word: number): number {
  return ((word & FEATURE_SPECULAR) !== 0 ? GROUP_SPECULAR : 0) | ((word & FEATURE_GLASS) !== 0 ? GROUP_GLASS : 0)
    | ((word & FEATURE_CLEARCOAT) !== 0 ? GROUP_CLEARCOAT : 0);
}

/**
 * The texture set of a material: TEX_* bits of the slots that hold a texture, and UVX_* bits of
 * those among them that are placed by a transform of their own (an identity one does not count,
 * an animated one always does; materialPlacement). An unlit material samples its base colour
 * texture only: TEX_BASE at most, and UNLIT.
 */
export function materialTextures(m: MaterialDesc): number {
  return texturesOfPlacement(m, materialPlacement(m));
}

function texturesOfPlacement(m: MaterialDesc, p: MaterialPlacement): number {
  // An impostor reads both atlases, lit or not: the normal atlas (in the ORM slot) holds the depth its parallax needs.
  if (m.impostor !== undefined && m.impostor !== null) return TEX_BASE | TEX_ORM | (m.unlit === true ? UNLIT : 0);
  if (m.unlit === true) return (has(m.baseColorTexture) ? TEX_BASE : 0) | UNLIT;
  return (has(m.baseColorTexture) ? TEX_BASE : 0) | (has(m.normalTexture) ? TEX_NORMAL : 0)
    | (has(m.ormTexture) ? TEX_ORM : 0) | (has(m.emissiveTexture) ? TEX_EMISSIVE : 0)
    | (p.normal !== null ? UVX_NORMAL : 0) | (p.orm !== null ? UVX_ORM : 0) | (p.emissive !== null ? UVX_EMISSIVE : 0);
}

const has = (t: number | undefined | null): boolean => t !== undefined && t !== null;

/*
 * Material animation (ARCHITECTURE §8, Material animation; owner decision 23). MaterialDesc.animatedUv lists the slots
 * whose placement Scene.setTextureTransform may move; it is known at scene build, where their variants compile. An
 * animated slot is always placed in the fragment stage, from its block of the parameter array (the base colour from
 * region 6, FEATURE_BASE_UV; normal, ORM and emissive from the placement regions, UVX_*; the specular textures from
 * their block, which always places them), so moving it is a write to that block and one upload, for every instance
 * and static drawn with the material. When the animated slot is the one uv0 carries (the first textured one: base
 * colour, then normal, ORM, emissive, specular), nothing is folded into the records: they carry the mesh's UVs (and an
 * instance's own UV transform), and every textured slot of the material is placed in the fragment stage relative to
 * them, the others at their own placement composed with what would have been folded.
 */
/** Animated slot bits (MaterialTables.animatedOf, from MaterialDesc.animatedUv), in the order the first textured slot is chosen in. */
export const ANIM_BASE = 1;
export const ANIM_NORMAL = 2;
export const ANIM_ORM = 4;
export const ANIM_EMISSIVE = 8;
export const ANIM_SPECULAR = 16;
export const ANIM_TRANSMISSION = 32;
export const ANIM_THICKNESS = 64;

/** The animated slot bit of a texture slot name (ANIM_*), 0 for anything else. Allocation-free. */
export function textureSlotBit(slot: TextureSlot | string): number {
  switch (slot) {
    case 'baseColor': return ANIM_BASE;
    case 'normal': return ANIM_NORMAL;
    case 'orm': return ANIM_ORM;
    case 'emissive': return ANIM_EMISSIVE;
    case 'specular': return ANIM_SPECULAR;
    case 'transmission': return ANIM_TRANSMISSION;
    case 'thickness': return ANIM_THICKNESS;
    default: return 0;
  }
}

/** The ANIM_* bits of the slots that hold a texture the material samples (an unlit material samples base colour only). */
export function sampledSlots(m: MaterialDesc): number {
  if (m.unlit === true) return has(m.baseColorTexture) ? ANIM_BASE : 0;
  const s = m.specular, glass = glassFeatures(m, false);
  return (has(m.baseColorTexture) ? ANIM_BASE : 0) | (has(m.normalTexture) ? ANIM_NORMAL : 0) | (has(m.ormTexture) ? ANIM_ORM : 0)
    | (has(m.emissiveTexture) ? ANIM_EMISSIVE : 0)
    | (s != null && (has(s.texture) || has(s.colorTexture)) ? ANIM_SPECULAR : 0)
    | (glass & FEATURE_TRANSMISSION_MAP ? ANIM_TRANSMISSION : 0) | (glass & FEATURE_THICKNESS_MAP ? ANIM_THICKNESS : 0);
}

/** The ANIM_* bits of MaterialDesc.animatedUv among the sampled slots (what is not is refused by the scene build). */
export function animatedSlots(m: MaterialDesc): number {
  const list = m.animatedUv;
  if (!Array.isArray(list)) return 0;
  let bits = 0;
  for (const s of list) bits |= textureSlotBit(s);
  return bits & sampledSlots(m);
}

/** How a material's textures are placed (materialPlacement): what the records fold, and each slot's own placement. */
export interface MaterialPlacement {
  /** uv0 scale and offset folded into the instance records, [su, sv, ou, ov]; null when none is. */
  readonly fold: ArrayLike<number> | null;
  /**
   * Each slot's placement relative to uv0 as the records carry it, [a, b, c, d, tx, ty], applied in the fragment stage;
   * null when the slot samples uv0 as it is. `base` is non-null only on a material whose base colour is animated
   * (FEATURE_BASE_UV); `specular` is the specular textures' one placement, which their block always applies.
   */
  readonly base: ArrayLike<number> | null;
  readonly normal: ArrayLike<number> | null;
  readonly orm: ArrayLike<number> | null;
  readonly emissive: ArrayLike<number> | null;
  readonly specular: ArrayLike<number> | null;
  readonly transmission: ArrayLike<number> | null;
  readonly thickness: ArrayLike<number> | null;
  /** The coat textures' one placement (MaterialClearcoat.uv), which the coat block always applies. */
  readonly clearcoat: ArrayLike<number> | null;
  /** ANIM_* bits of the animated slots. */
  readonly animated: number;
  /** The first textured slot is animated, so nothing is folded and every slot is placed relative to the mesh's UVs. */
  readonly unfolded: boolean;
}

function secondarySlots(m: MaterialDesc): number {
  let bits = 0;
  if (m.secondaryUv) for (const slot of m.secondaryUv) bits |= slot === 'specularColor' ? UV1_SPECULAR_COLOR : textureSlotBit(slot);
  return bits;
}

const IDENTITY_UV: readonly number[] = [1, 0, 0, 1, 0, 0];

/**
 * A material's placements as the renderer applies them. A material without animated slots is placed as it always
 * was: uvScaleOffset folded into the records (an identity one is no placement), normalUv, ormUv and emissiveUv in the
 * fragment stage where they are not the identity. An animated slot is placed in the fragment stage even at the
 * identity. When the first textured slot is animated (`unfolded`), uvScaleOffset is not folded: the base colour is
 * placed at baseColorUv ∘ uvScaleOffset and every other slot at its own placement ∘ uvScaleOffset, each in the
 * fragment stage unless that is the identity and the slot is not animated.
 */
export function materialPlacement(m: MaterialDesc): MaterialPlacement {
  const animated = animatedSlots(m), sampled = sampledSlots(m), secondary = secondarySlots(m);
  const basis = sampled & -sampled;
  const unfolded = basis !== 0 && (animated & basis) !== 0;
  const so = m.uvScaleOffset;
  const foldIdentity = so === undefined || (so[0] === 1 && so[1] === 1 && so[2] === 0 && so[3] === 0);
  const fold: readonly number[] | null = foldIdentity ? null : [so[0], so[1], so[2], so[3]];
  // What would be folded, as a map: what every slot of an unfolded material is composed with.
  const f = fold === null ? null : [fold[0], 0, 0, fold[1], fold[2], fold[3]];
  const lit = m.unlit !== true;
  const onRaw = (own: ArrayLike<number> | undefined): ArrayLike<number> | undefined =>
    unfolded && f !== null ? composeUv([0, 0, 0, 0, 0, 0], own ?? IDENTITY_UV, f) : own;
  const slot = (bit: number, own: ArrayLike<number> | undefined): ArrayLike<number> | null => {
    if ((sampled & bit) === 0) return null;
    const placed = (secondary & bit) !== 0 ? own : onRaw(own);
    if (placed !== undefined && !isIdentityUv(placed)) return placed;
    return animated & bit ? IDENTITY_UV : null;
  };
  const sp = lit && m.specular !== undefined && m.specular !== null ? m.specular : null;
  return {
    fold: unfolded ? null : fold,
    // An animated base colour is the first textured slot, so its material is unfolded.
    base: animated & ANIM_BASE ? onRaw(m.baseColorUv) ?? IDENTITY_UV : null,
    normal: lit ? slot(ANIM_NORMAL, m.normalUv) : null,
    orm: lit ? slot(ANIM_ORM, m.ormUv) : null,
    emissive: lit ? slot(ANIM_EMISSIVE, m.emissiveUv) : null,
    specular: sp === null ? null : (secondary & ANIM_SPECULAR ? sp.uv : onRaw(sp.uv)) ?? null,
    transmission: slot(ANIM_TRANSMISSION, m.glass?.transmissionUv),
    thickness: slot(ANIM_THICKNESS, m.glass?.thicknessUv),
    clearcoat: lit && m.clearcoat ? onRaw(m.clearcoat.uv) ?? null : null,
    animated,
    unfolded,
  };
}

/** ALPHA_* class of a material. An additive material is blended: its feature word (FEATURE_ADDITIVE) says how. */
export function alphaClass(m: MaterialDesc, glassFallback = false): number {
  return (glassFallback && hasGlass(m)) || m.alphaMode === 'blend' || m.alphaMode === 'additive' ? ALPHA_BLEND : m.alphaMode === 'mask' ? ALPHA_MASK : ALPHA_OPAQUE;
}

/** A material's sampler state with every field resolved (MaterialDesc.sampler over MaterialDesc.wrap over the defaults). */
export interface SamplerState {
  readonly addressModeU: 'repeat' | 'clamp-to-edge' | 'mirror-repeat';
  readonly addressModeV: 'repeat' | 'clamp-to-edge' | 'mirror-repeat';
  readonly magFilter: 'linear' | 'nearest';
  readonly minFilter: 'linear' | 'nearest';
  readonly mipmapFilter: 'linear' | 'nearest' | 'none';
}

const ADDRESS_MODES: readonly string[] = ['repeat', 'clamp-to-edge', 'mirror-repeat'];
const FILTERS: readonly string[] = ['linear', 'nearest'];
const MIPMAP_FILTERS: readonly string[] = ['linear', 'nearest', 'none'];

/** Key of the sampler state every material without `sampler` or `wrap` has: the engine's sampler of before. */
export const DEFAULT_SAMPLER_KEY = 'repeat|repeat|linear|linear|linear';
/** Key of `wrap: 'clamp'` without `sampler`. */
export const CLAMP_SAMPLER_KEY = 'clamp-to-edge|clamp-to-edge|linear|linear|linear';

/** The resolved sampler state of a material; fails, naming it, on a value that is not a sampler state. */
export function materialSamplerState(m: MaterialDesc, where = `material ${m.name}`): SamplerState {
  if (m.wrap !== undefined && m.wrap !== 'repeat' && m.wrap !== 'clamp') fail(`${where}: bad wrap ${String(m.wrap)}`);
  const wrap = m.wrap === 'clamp' ? 'clamp-to-edge' : 'repeat';
  const s = m.sampler ?? {};
  const pick = <T extends string>(key: keyof MaterialSampler, options: readonly string[], fallback: T): T => {
    const v = s[key];
    if (v === undefined) return fallback;
    if (!options.includes(v)) fail(`${where}: bad sampler.${key} ${String(v)}`);
    return v as T;
  };
  return {
    addressModeU: pick('addressModeU', ADDRESS_MODES, wrap),
    addressModeV: pick('addressModeV', ADDRESS_MODES, wrap),
    magFilter: pick('magFilter', FILTERS, 'linear'),
    minFilter: pick('minFilter', FILTERS, 'linear'),
    mipmapFilter: pick('mipmapFilter', MIPMAP_FILTERS, 'linear'),
  };
}

/** One string per distinct sampler state: materials with equal keys use one GPUSampler. */
export function samplerKey(s: SamplerState): string {
  return `${s.addressModeU}|${s.addressModeV}|${s.magFilter}|${s.minFilter}|${s.mipmapFilter}`;
}

/**
 * The GPUSamplerDescriptor of a sampler state. Anisotropic filtering (the tier's `anisotropy`) is kept
 * only where WebGPU allows it, with every filter linear. 'none' between mip levels clamps the level of
 * detail instead of asking for a texture without mips, because one image may feed a material that
 * mipmaps and one that does not: with equal linear filters the clamp is 0; with a nearest filter it
 * is 0.25 under a nearest mipmap filter, which still picks the full-size level, because at a clamp
 * of 0 a minified texture was filtered with the magnification filter (measured on Vulkan, ARCHITECTURE §8).
 */
export function samplerDescriptor(s: SamplerState, anisotropy: number, label: string): GPUSamplerDescriptor {
  const linear = s.magFilter === 'linear' && s.minFilter === 'linear';
  const mipmapFilter = s.mipmapFilter === 'none' ? (linear ? 'linear' : 'nearest') : s.mipmapFilter;
  const d: GPUSamplerDescriptor = {
    label,
    addressModeU: s.addressModeU, addressModeV: s.addressModeV,
    magFilter: s.magFilter, minFilter: s.minFilter, mipmapFilter,
    maxAnisotropy: linear && mipmapFilter === 'linear' ? Math.max(1, Math.min(16, anisotropy | 0)) : 1,
  };
  if (s.mipmapFilter === 'none') d.lodMaxClamp = linear ? 0 : 0.25;
  return d;
}

/** Shared resources for every scene: neutral default textures and samplers. */
export interface MaterialDefaults {
  /** 1×1 white sRGB (base colour, emissive). */
  white: GPUTexture;
  /** 1×1 flat normal (0.5, 0.5) in rg8unorm. */
  flatNormal: GPUTexture;
  /** 1×1 white linear ORM: occlusion 1, roughness × 1, metallic × 1. */
  whiteLinear: GPUTexture;
  repeatSampler: GPUSampler;
  clampSampler: GPUSampler;
  /** Material samplers by samplerKey: the two above from the start, others made at scene build as content asks for them. */
  readonly samplers: Map<string, GPUSampler>;
  /** The tier's anisotropy, for samplers made later. */
  readonly anisotropy: number;
}

export function createMaterialDefaults(device: GPUDevice, mem: GpuMemory, anisotropy: number): MaterialDefaults {
  const solid = (label: string, format: GPUTextureFormat, bytes: number[]): GPUTexture => {
    const texture = createTexture(device, mem, { label, size: [1, 1], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture }, new Uint8Array(bytes), { bytesPerRow: 256 }, [1, 1]);
    return texture;
  };
  const sampler = (mode: 'repeat' | 'clamp-to-edge'): GPUSampler => device.createSampler(samplerDescriptor(
    { addressModeU: mode, addressModeV: mode, magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' }, anisotropy, `material.${mode}`,
  ));
  const repeatSampler = sampler('repeat'), clampSampler = sampler('clamp-to-edge');
  return {
    white: solid('default.white', 'rgba8unorm-srgb', [255, 255, 255, 255]),
    flatNormal: solid('default.normal', 'rg8unorm', [128, 128]),
    whiteLinear: solid('default.orm', 'rgba8unorm', [255, 255, 255, 255]),
    repeatSampler,
    clampSampler,
    samplers: new Map([[DEFAULT_SAMPLER_KEY, repeatSampler], [CLAMP_SAMPLER_KEY, clampSampler]]),
    anisotropy,
  };
}

/** The engine's sampler for a state: one per distinct state, made the first time a scene build asks (never in a frame). */
export function materialSampler(device: GPUDevice, defaults: MaterialDefaults, s: SamplerState): GPUSampler {
  const key = samplerKey(s);
  let sampler = defaults.samplers.get(key);
  if (sampler === undefined) {
    sampler = device.createSampler(samplerDescriptor(s, defaults.anisotropy, `material.${key}`));
    defaults.samplers.set(key, sampler);
  }
  return sampler;
}

export function formatFor(t: ResolvedTexture): GPUTextureFormat {
  switch (t.usage) {
    case 'baseColor':
    case 'emissive':
    case 'specular':
      if (t.colorSpace !== 'srgb') fail(`texture ${t.name}: ${t.usage} must be srgb`);
      return 'rgba8unorm-srgb';
    case 'normal':
      if (t.colorSpace !== 'linear') fail(`texture ${t.name}: normal must be linear`);
      return 'rg8unorm';
    case 'transmission':
    case 'thickness':
    case 'orm':
      if (t.colorSpace !== 'linear') fail(`texture ${t.name}: ${t.usage} must be linear`);
      return 'rgba8unorm';
    default:
      return fail(`texture ${(t as TextureDesc).name}: unknown usage ${(t as TextureDesc).usage}`);
  }
}

/**
 * The block format of a compressed texture (TextureDesc.compressed): checked against its usage, which must sample it as
 * formatFor's format, and against what the device offers. Load time.
 */
export function blockFormatFor(t: ResolvedTexture, blocks: BlockSupport): GPUTextureFormat {
  const block = t.compressed!.format, wanted = formatFor(t);
  if (BLOCK_SAMPLES_AS[block] !== wanted) {
    fail(`texture ${t.name}: ${t.usage} (${t.colorSpace}) needs ${blockFor(wanted)} blocks, got ${block}`);
  }
  const missing = blocks(block);
  if (missing !== null) {
    fail(`texture ${t.name}: ${block} needs ${missing}, which this device does not offer; give the image instead (a pack reader picks it when told engine.caps)`);
  }
  return block;
}

/** The block format that samples as `format`, for messages. */
function blockFor(format: GPUTextureFormat): string {
  return (Object.keys(BLOCK_SAMPLES_AS) as BlockFormat[]).find(b => BLOCK_SAMPLES_AS[b] === format) ?? format;
}

/** The uncompressed format each block format samples as: what a slot of that format accepts (createMaterialSet). */
const BLOCK_SAMPLES_AS: Readonly<Record<BlockFormat, GPUTextureFormat>> = {
  'bc7-rgba-unorm-srgb': 'rgba8unorm-srgb', 'bc7-rgba-unorm': 'rgba8unorm', 'bc5-rg-unorm': 'rg8unorm',
};

/** The format a texture of `format` is sampled as: itself, or a block format's uncompressed equivalent. */
export function sampledFormat(format: GPUTextureFormat): GPUTextureFormat {
  return BLOCK_SAMPLES_AS[format as BlockFormat] ?? format;
}

/**
 * A texture's pixels as uploadTextures (texture-upload.ts) receives them from decodeTextures, and the WebGPU format of
 * its usage: for block-compressed levels (fitted to the size, one level without mipmaps) their block format.
 */
export interface DecodedTextures {
  readonly sources: (ImageBitmap | TexturePixels | CompressedLevels)[];
  readonly formats: GPUTextureFormat[];
}

/**
 * What the device lacks to sample `format` (a feature or extension name, for the error), or null when it can. Given by
 * the renderer: WebGPU's texture-compression-bc, WebGL 2's EXT_texture_compression_bptc and _rgtc.
 */
export type BlockSupport = (format: BlockFormat) => string | null;

/**
 * The backend-neutral half of uploadTextures (texture-upload.ts; both renderers upload the result): checks every
 * description, then decodes and downsizes as uploadTextures describes. The bitmaps it makes are the caller's to close once uploaded
 * (those that are not the description's own image). `deviceMax` is the device's texture side (WebGPU's
 * maxTextureDimension2D, WebGL 2's MAX_TEXTURE_SIZE): block-compressed levels that cannot start within it fail here,
 * naming the texture, before anything is decoded.
 */
export async function decodeTextures(
  descs: readonly ResolvedTexture[], maxSize: number, deviceMax: number, blocks: BlockSupport,
): Promise<DecodedTextures> {
  const kinds = descs.map(textureSourceKind);
  // An editable texture (a scene edit writes rectangles to it, RFC 22) is RGBA8 at its image's size on every tier: the
  // rectangles are in its image's texels.
  const editable = descs.map((t) => (t as { readonly editable?: boolean }).editable === true);
  descs.forEach((t, i) => {
    if (editable[i] && kinds[i] === 'compressed') fail(`texture ${t.name}: an editable texture is written as RGBA8; give it its image, not block-compressed levels`);
  });
  const formats = descs.map((t, i) => kinds[i] === 'compressed' ? blockFormatFor(t, blocks) : formatFor(t));
  const fitted = descs.map((t, i) => kinds[i] === 'compressed' ? fitBlocks(t, maxSize, deviceMax) : null);
  const decode: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
  const sources = await Promise.all(descs.map(async (t, i): Promise<ImageBitmap | TexturePixels | CompressedLevels> => {
    const kind = kinds[i];
    if (kind === 'compressed') {
      const fit = fitted[i]!;
      return t.mipmaps === false && fit.levels.length > 1 ? { ...fit, levels: fit.levels.slice(0, 1) } : fit;
    }
    let bmp: ImageBitmap;
    // An editable one is not shrunk to the tier's size, only refused past the device's.
    const cap = editable[i] ? deviceMax : maxSize;
    if (kind === 'pixels') {
      const p = t.image as TexturePixels;
      if (fitSize(p.width, p.height, cap) === null) return p;
      if (editable[i]) fail(`texture ${t.name}: an editable texture keeps its ${p.width} × ${p.height} texels, past the device's ${deviceMax}`);
      // Too large for the tier: made the bitmap a caller would have made, and shrunk below as every bitmap is.
      const data = p.data instanceof Uint8ClampedArray ? p.data : new Uint8ClampedArray(p.data.buffer, p.data.byteOffset, p.data.byteLength);
      bmp = await createImageBitmap(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, p.width, p.height), decode);
    } else if (kind === 'bitmap') bmp = t.image as ImageBitmap;
    else {
      const source = kind === 'canvas' ? t.image as HTMLCanvasElement | OffscreenCanvas : new Blob([t.bytes as Uint8Array<ArrayBuffer>], { type: t.mime });
      try {
        bmp = await createImageBitmap(source, decode);
      } catch (e) {
        return fail(`texture ${t.name}: the browser could not read its ${kind === 'canvas' ? 'canvas' : `${t.mime} bytes`} (${(e as Error).message})`);
      }
    }
    const fit = fitSize(bmp.width, bmp.height, cap);
    if (fit !== null && editable[i]) fail(`texture ${t.name}: an editable texture keeps its ${bmp.width} × ${bmp.height} texels, past the device's ${deviceMax}`);
    if (fit !== null) {
      const source = bmp;
      bmp = await createImageBitmap(bmp, { ...decode, resizeWidth: fit[0], resizeHeight: fit[1], resizeQuality: 'high' });
      if (source !== t.image) source.close();
    }
    return bmp;
  }));
  return { sources, formats };
}

/**
 * A texture's block-compressed levels from the first that fits both sizes (fitCompressedLevels). The chain stops early
 * when it runs out of levels or the next one is not whole blocks: past the tier's size it uploads as it is, but past
 * the device's limit it fails here, where a decoded image would have shrunk, rather than leave a texture the device
 * refuses (an error after the fact on WebGPU, none at all on WebGL 2).
 */
function fitBlocks(t: ResolvedTexture, maxSize: number, deviceMax: number): CompressedLevels {
  const src = t.compressed!, fit = fitCompressedLevels(src, Math.min(maxSize, deviceMax));
  if (Math.max(fit.width, fit.height) > deviceMax) {
    fail(`texture ${t.name}: its ${src.format} levels cannot start below ${fit.width} × ${fit.height} (the next level is missing or not `
      + `whole 4 × 4 blocks), and this device's textures are at most ${deviceMax} texels a side`);
  }
  return fit;
}

/**
 * The scene's materials: the tables (backend-neutral) with P, the backend's copy of the parameter blocks (a storage
 * buffer on WebGPU, a table on WebGL 2), and G, a texture set (a bind group on WebGPU). Code that reads only the
 * tables takes MaterialSet.
 */
export interface MaterialSet<P = unknown, G = unknown> {
  /** Parameter blocks: N per region (material-layout.ts), region 0 the materials' parameters (group 1, binding 0). */
  readonly params: P;
  /** N, the number of materials: the stride of the parameter regions, which the frame uniform's counts.w carries. */
  readonly count: number;
  readonly bindGroups: G[];
  /**
   * What the shadow pass binds as group 1 for each of bindGroups: the same group, except for the groups of
   * KHR_materials_specular materials, whose layout has the specular textures; for them a group of the plain
   * layout on the same parameters, sampler and textures. The same array as bindGroups when there are none.
   */
  readonly shadowBindGroups: G[];
  /** The full key of each group (materialGroupKeys) to its index in bindGroups: a scene edit's material reuses a group. */
  readonly keys?: Map<string, number>;
  /** The plain-layout groups by plain key, made for the shadow pass of KHR_materials_specular materials. */
  readonly plainGroups?: Map<string, G>;
  /**
   * Per material: the material's half of its feature words (materialFeatures): its texture set (TEX_* bits of the
   * slots that hold a texture, UVX_* bits of those placed on their own, UNLIT), its specular state, FEATURE_ADDITIVE for
   * an additive material and, in a scene with fog, FEATURE_FOG. The bits above TEX_ALL, the specular state and the fog
   * and additive bits are part of the bind group's key.
   */
  readonly featuresOf: Uint32Array;
  /** Per material: index into bindGroups. */
  readonly bindGroupOf: Uint16Array;
  /** Per material: ALPHA_* class. */
  readonly alphaOf: Uint8Array;
  /** Per material: 1 when double-sided (no culling). */
  readonly doubleSidedOf: Uint8Array;
  /** Per material: 1 when it places its textures with a scale and offset (`uv`), which the record writers fold into uv0. */
  readonly uvFold: Uint8Array;
  /** Per material: uv0 scale xy and offset zw (MaterialDesc.uvScaleOffset; 1, 1, 0, 0 without one). */
  readonly uv: Float32Array;
  /** Per material: which UV transform its geometry was packed with (MaterialDesc.uvBaked): 0 none, equal numbers equal transforms. */
  readonly uvBakeOf: Uint16Array;
  /** Per material: its name, for messages. */
  readonly names: readonly string[];
  /**
   * The scene's copy of `params` (MaterialTables.data). Scene.setTextureTransform writes the blocks of animated slots
   * here and widens the dirty range; the frame's upload point (uploadMaterialParams) writes that range as one.
   */
  readonly data: Float32Array;
  /** Floats [dirtyFirst, dirtyEnd) of `data` changed since the last upload; empty when dirtyEnd ≤ dirtyFirst. */
  dirtyFirst: number;
  dirtyEnd: number;
  /** Per material: ANIM_* bits of its animated slots (MaterialDesc.animatedUv). */
  readonly animatedOf: Uint8Array;
  readonly secondaryOf?: Uint8Array;
  /** Per material: the id of its hook (hooks.ts HookDef.id; MaterialDesc.hook), 0 for none; absent where hooks are not drawn (WebGL 2 so far). */
  readonly hookOf?: Uint8Array;
  /** Per material: 1 when its hook casts no shadow (HookDesc.castShadows): its items take class 3 and stay out of the depth pass. */
  readonly noCastOf?: Uint8Array;
  /** Per material: its hook's parameters (hooks.ts HookParam), empty for none; present when a material's hook declares any. */
  readonly hookParamsOf?: readonly (readonly HookParam[])[];
  /**
   * Per animated material: 6 numbers, the inverse of the map from the stored uv0 to uv0 as the records carry it (the
   * fold after the packer's bake), which carries a slot's whole transform to its placement relative to the records.
   */
  readonly unseen: Float64Array;
  /** Per material: 1 when `unseen` is the identity (no fold and no bake), so a slot's placement is its transform as given. */
  readonly unseenIdentity: Uint8Array;
}

/** Everything of a MaterialSet that needs no GPU: the parameter data and the per-material tables. */
export interface MaterialTables {
  /**
   * Parameter blocks in regions of N, one block per material each (material-layout.ts): region 0 the parameters,
   * 1 and 2 the placements when `placed`, 3 the specular blocks when `specular`, 6 the base placements when `base`;
   * as many regions as the highest one used, those no material uses left zero.
   */
  readonly data: Float32Array;
  /** A material places a texture on its own, so the placement regions are filled. */
  readonly placed: boolean;
  /** A material has KHR_materials_specular, so the specular region is filled. */
  readonly specular: boolean;
  /** A material has a coat (KHR_materials_clearcoat), so the coat region is filled and shadows bind plain groups. */
  readonly clearcoat?: boolean;
  /** A material's base colour is animated (FEATURE_BASE_UV), so the base placement region is filled. */
  readonly base: boolean;
  readonly featuresOf: Uint32Array;
  readonly alphaOf: Uint8Array;
  readonly doubleSidedOf: Uint8Array;
  readonly uvFold: Uint8Array;
  readonly uv: Float32Array;
  readonly uvBakeOf: Uint16Array;
  readonly names: readonly string[];
  readonly animatedOf: Uint8Array;
  readonly secondaryOf?: Uint8Array;
  readonly hookOf: Uint8Array;
  readonly noCastOf: Uint8Array;
  readonly hookParamsOf?: readonly (readonly HookParam[])[];
  readonly unseen: Float64Array;
  readonly unseenIdentity: Uint8Array;
}

/** KHR_materials_clearcoat's numbers and textures (MaterialDesc.clearcoat); refuses a coat on transmission. */
function checkClearcoat(m: MaterialDesc, where: string, textureCount: number): void {
  const c = m.clearcoat!;
  if (typeof c !== 'object') fail(`${where}: clearcoat must be an object`);
  for (const key of ['factor', 'roughnessFactor'] as const) {
    const v = c[key];
    if (v !== undefined && !(typeof v === 'number' && v >= 0 && v <= 1)) fail(`${where}: clearcoat.${key} must be a number in [0, 1], not ${String(v)}`);
  }
  if (c.normalScale !== undefined && !(typeof c.normalScale === 'number' && Number.isFinite(c.normalScale))) fail(`${where}: clearcoat.normalScale must be a finite number`);
  for (const key of ['texture', 'roughnessTexture', 'normalTexture'] as const) {
    const t = c[key];
    if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: clearcoat.${key} ${t} out of range`);
  }
  if (c.uv !== undefined) {
    if (c.uv.length < 6) fail(`${where}: clearcoat.uv needs 6 numbers`);
    for (let k = 0; k < 6; k++) if (!Number.isFinite(c.uv[k])) fail(`${where}: clearcoat.uv has a non-finite number`);
  }
  if (materialCoat(m) !== null && hasGlass(m)) fail(`${where}: clearcoat with transmission (glass) is not drawn yet; give the material one or the other`);
}

/**
 * An impostor material (MaterialDesc.impostor): a grid of 1 to 64, both atlases, mask mode, and none of what its text
 * does not draw (a hook, a coat, glass, specular, texture placements, a second UV set, animated UVs).
 */
function validateImpostor(m: MaterialDesc, where: string): void {
  const im = m.impostor!;
  if (im === null || typeof im !== 'object') fail(`${where}: impostor must be { grid, kind? }`);
  if (!(Number.isInteger(im.grid) && im.grid >= 1 && im.grid <= 64)) fail(`${where}: impostor.grid ${String(im.grid)} is not a whole number from 1 to 64`);
  if (im.kind !== undefined && im.kind !== 'sphere' && im.kind !== 'hemisphere') fail(`${where}: impostor.kind ${String(im.kind)} is not 'sphere' or 'hemisphere'`);
  if (!has(m.baseColorTexture) || !has(m.ormTexture)) fail(`${where}: an impostor needs its colour atlas as baseColorTexture and its normal atlas (a linear RGBA texture, usage 'orm') as ormTexture`);
  if (m.alphaMode !== 'mask') fail(`${where}: an impostor draws in mask mode (its coverage against alphaCutoff), not ${String(m.alphaMode)}`);
  const not: [boolean, string][] = [
    [m.hook !== undefined, 'a hook'], [m.clearcoat !== undefined && m.clearcoat !== null, 'clearcoat'], [m.glass !== undefined && m.glass !== null, 'glass'],
    [m.specular !== undefined && m.specular !== null, 'specular'], [has(m.normalTexture) || has(m.emissiveTexture), 'normal or emissive texture'],
    [m.normalUv !== undefined || m.ormUv !== undefined || m.emissiveUv !== undefined || m.baseColorUv !== undefined || m.uvScaleOffset !== undefined || m.uvBaked !== undefined, 'texture placements'],
    [(m.secondaryUv?.length ?? 0) > 0, 'a second UV set'], [(m.animatedUv?.length ?? 0) > 0, 'animated UVs'],
  ];
  for (const [bad, what] of not) if (bad) fail(`${where}: an impostor takes no ${what}`);
}

export function validateMaterial(m: MaterialDesc, i: number, textureCount: number): void {
  const where = `material ${i} (${m.name})`;
  if (!m.baseColorFactor || m.baseColorFactor.length < 4) fail(`${where}: baseColorFactor needs 4 numbers`);
  if (!m.emissiveFactor || m.emissiveFactor.length < 3) fail(`${where}: emissiveFactor needs 3 numbers`);
  if (m.alphaMode !== 'opaque' && m.alphaMode !== 'mask' && m.alphaMode !== 'blend' && m.alphaMode !== 'additive') {
    fail(`${where}: bad alphaMode ${String(m.alphaMode)} (opaque, mask, blend or additive)`);
  }
  if (m.unlit !== undefined && typeof m.unlit !== 'boolean') fail(`${where}: unlit must be a boolean`);
  if (m.fog !== undefined && typeof m.fog !== 'boolean') fail(`${where}: fog must be a boolean`);
  if (m.hookParams !== undefined && m.hook === undefined) fail(`${where}: hookParams needs a hook (MaterialDesc.hook) whose parameters they set`);
  if (m.impostor !== undefined) validateImpostor(m, where);
  if (m.hookTextures !== undefined && m.hook === undefined) fail(`${where}: hookTextures needs a hook (MaterialDesc.hook) whose textures they give`);
  for (const key of ['baseColorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture'] as const) {
    const t = m[key];
    if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: ${key} ${t} out of range`);
  }
  const numbers = (a: ArrayLike<number> | undefined, n: number, key: string): void => {
    if (a === undefined) return;
    if (a.length < n) fail(`${where}: ${key} needs ${n} numbers`);
    for (let k = 0; k < n; k++) if (!Number.isFinite(a[k])) fail(`${where}: ${key} has a non-finite number`);
  };
  for (const [key, n] of [['uvScaleOffset', 4], ['normalUv', 6], ['ormUv', 6], ['emissiveUv', 6], ['uvBaked', 5], ['baseColorUv', 6]] as const) {
    numbers(m[key], n, key);
  }
  if (m.secondaryUv !== undefined) {
    if (!Array.isArray(m.secondaryUv)) fail(`${where}: secondaryUv must be an array of texture slots`);
    for (const slot of m.secondaryUv) {
      const bound = slot === 'specularColor' ? m.unlit !== true && has(m.specular?.colorTexture)
        : slot === 'specular' ? m.unlit !== true && has(m.specular?.texture)
        : (sampledSlots(m) & textureSlotBit(slot)) !== 0;
      if (!bound || String(slot) === 'baseColor') fail(`${where}: secondaryUv names unavailable slot ${String(slot)}`);
    }
  }
  if (m.clearcoat !== undefined && m.clearcoat !== null) checkClearcoat(m, where, textureCount);
  if (m.animatedUv !== undefined) {
    if (!Array.isArray(m.animatedUv)) fail(`${where}: animatedUv must be an array of texture slots`);
    const sampled = sampledSlots(m);
    for (const slot of m.animatedUv as readonly string[]) {
      const bit = textureSlotBit(slot);
      if (bit === 0) fail(`${where}: animatedUv: unknown slot ${String(slot)} (baseColor, normal, orm, emissive, specular, transmission or thickness)`);
      if ((sampled & bit) === 0) {
        fail(`${where}: animatedUv lists ${slot}, which has no texture the material samples${m.unlit === true ? ' (an unlit material samples base colour only)' : ''}`);
      }
    }
  }
  if (m.baseColorUv !== undefined && (animatedSlots(m) & ANIM_BASE) === 0) {
    fail(`${where}: baseColorUv is read only on a material whose base colour is animated (animatedUv lists 'baseColor')`);
  }
  const s = m.specular;
  if (s !== undefined) {
    if (typeof s !== 'object' || s === null) fail(`${where}: specular must be an object`);
    if (s.factor !== undefined && !Number.isFinite(s.factor)) fail(`${where}: specular.factor must be a finite number`);
    numbers(s.colorFactor, 3, 'specular.colorFactor');
    numbers(s.uv, 6, 'specular.uv');
    numbers(s.colorUv, 6, 'specular.colorUv');
    for (const key of ['texture', 'colorTexture'] as const) {
      const t = s[key];
      if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: specular.${key} ${t} out of range`);
    }
  }
  if (m.ior !== undefined && (!Number.isFinite(m.ior) || (m.ior !== 0 && m.ior < 1))) {
    fail(`${where}: ior must be zero or a finite number at least one`);
  }
  const g = m.glass;
  if (g !== undefined) {
    if (typeof g !== 'object' || g === null) fail(`${where}: glass must be an object`);
    if (!(g.transmissionFactor >= 0 && g.transmissionFactor <= 1)) fail(`${where}: glass.transmissionFactor must be in [0, 1]`);
    if (g.thicknessFactor !== undefined && (!Number.isFinite(g.thicknessFactor) || g.thicknessFactor < 0)) {
      fail(`${where}: glass.thicknessFactor must be finite and non-negative`);
    }
    if (g.dispersion !== undefined && (!Number.isFinite(g.dispersion) || g.dispersion < 0)) {
      fail(`${where}: glass.dispersion must be finite and non-negative`);
    }
    if (g.attenuationDistance !== undefined && !(g.attenuationDistance > 0)) fail(`${where}: glass.attenuationDistance must be positive`);
    numbers(g.attenuationColor, 3, 'glass.attenuationColor');
    if (g.attenuationColor !== undefined) {
      for (let k = 0; k < 3; k++) if (g.attenuationColor[k] < 0 || g.attenuationColor[k] > 1) fail(`${where}: glass.attenuationColor must be in [0, 1]`);
    }
    numbers(g.transmissionUv, 6, 'glass.transmissionUv');
    numbers(g.thicknessUv, 6, 'glass.thicknessUv');
    numbers(g.thicknessScale, 3, 'glass.thicknessScale');
    if (g.thicknessScale !== undefined) {
      for (let k = 0; k < 3; k++) if (g.thicknessScale[k] < 0) fail(`${where}: glass.thicknessScale must be non-negative`);
    }
    for (const key of ['transmissionTexture', 'thicknessTexture'] as const) {
      const t = g[key];
      if (t != null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: glass.${key} ${t} out of range`);
    }
  }
  materialSamplerState(m, where);
}

/**
 * Validates the materials and builds their parameter data and tables (pure; createMaterialSet uploads them). `fog`:
 * the scene was built with fog, so the materials that do not opt out carry FEATURE_FOG.
 */
export function buildMaterialTables(
  descs: readonly MaterialDesc[], textureCount: number, fog: FogSpace | null = null, glassFallback = false,
): MaterialTables {
  return buildResolvedMaterialTables(descs.map(resolveMaterial), textureCount, fog, glassFallback);
}

/**
 * `hooks`: the scene's registered hooks by name (hooks.ts HookRegistry.byName), which MaterialDesc.hook names; null
 * where hooks are not drawn, so a material naming one is refused.
 */
export function buildResolvedMaterialTables(
  descs: readonly ResolvedMaterial[], textureCount: number, fog: FogSpace | null, glassFallback: boolean, needsSecondary = false,
  hooks: ReadonlyMap<string, MaterialHook> | null = null,
): MaterialTables {
  const n = descs.length;
  if (n === 0) fail('scene has no materials');
  if (n > 65535) fail('too many materials');
  const featuresOf = new Uint32Array(n);
  const placements: MaterialPlacement[] = [];
  let placed = false, specular = false, base = false, glass = false, clearcoat = false;
  for (let i = 0; i < n; i++) {
    validateMaterial(descs[i], i, textureCount);
    const p = materialPlacement(descs[i]);
    placements.push(p);
    featuresOf[i] = featuresOfPlacement(descs[i], p, fog, glassFallback);
    if (featuresOf[i] & UVX_ALL) placed = true;
    if (featuresOf[i] & FEATURE_SPECULAR) specular = true;
    if (featuresOf[i] & FEATURE_BASE_UV) base = true;
    if (featuresOf[i] & FEATURE_GLASS) glass = true;
    if (featuresOf[i] & FEATURE_CLEARCOAT) clearcoat = true;
  }
  const hookOf = new Uint8Array(n), noCastOf = new Uint8Array(n);
  let hookParams = false;
  for (let i = 0; i < n; i++) {
    // An impostor casts no shadow: its items sort with the non-casting solids (sort.ts CLASS_NO_CAST).
    if (featuresOf[i] & FEATURE_IMPOSTOR) noCastOf[i] = 1;
    const hook = hookOf[i] = hookId(descs[i], i, featuresOf[i], hooks);
    if (hook === 0) continue;
    const def = hooks!.get(descs[i].hook!)!;
    noCastOf[i] = def.castShadows ? 0 : 1;
    if (def.params.length > 0) hookParams = true;
  }
  // Regions of N blocks up to the highest one a material uses; one, as it always was, when none needs more.
  const secondaryOf = needsSecondary || descs.some(m => m.secondaryUv?.length) ? Uint8Array.from(descs, secondarySlots) : undefined;
  const data = new Float32Array(MATERIAL_FLOATS * materialRegions(placed, specular, base, glass, secondaryOf !== undefined, hookParams, clearcoat) * n);
  // Hook parameters: material i's block of region 8, zero where the material sets none. Checked for every hooked
  // material: a name only matches a parameter of a hook that declares some, so the region exists when one is written.
  for (let i = 0; i < n; i++) {
    if (hookOf[i] === 0) continue;
    writeHookParams(descs[i], i, hooks!.get(descs[i].hook!)!, data, (REGION_HOOK * n + i) * MATERIAL_FLOATS);
    checkHookTextures(descs[i], i, hooks!.get(descs[i].hook!)!, textureCount);
  }
  const animatedOf = new Uint8Array(n);
  const unseen = new Float64Array(n * 6);
  const unseenIdentity = new Uint8Array(n);
  const alphaOf = new Uint8Array(n);
  const doubleSidedOf = new Uint8Array(n);
  const uvFold = new Uint8Array(n);
  const uv = new Float32Array(n * 4);
  const uvBakeOf = new Uint16Array(n);
  const bakes = new Map<string, number>();
  const frame = [1, 0, 1];
  const place = (linear: number, offset: number, t: ArrayLike<number>): void => {
    for (let k = 0; k < 4; k++) data[linear + k] = t[k];
    data[offset] = t[4]; data[offset + 1] = t[5];
  };
  for (let i = 0; i < n; i++) {
    const m = descs[i], p = placements[i];
    const o = i * MATERIAL_FLOATS;
    for (let k = 0; k < 4; k++) data[o + M_BASE_COLOR + k] = m.baseColorFactor[k];
    for (let k = 0; k < 3; k++) data[o + M_EMISSIVE + k] = m.emissiveFactor[k];
    data[o + M_EMISSIVE + 3] = m.alphaMode === 'mask' ? m.alphaCutoff : 0;
    data[o + M_PBR] = m.roughnessFactor;
    data[o + M_PBR + 1] = m.metallicFactor;
    // An impostor's grid and kind take the place of the normal scale and occlusion strength it has no use for.
    data[o + M_PBR + 2] = m.impostor ? m.impostor.grid : m.normalScale;
    data[o + M_PBR + 3] = m.impostor ? (m.impostor.kind === 'hemisphere' ? 1 : 0) : m.occlusionStrength;
    alphaOf[i] = alphaClass(m, glassFallback);
    doubleSidedOf[i] = m.doubleSided ? 1 : 0;
    const so = p.fold;
    uv[i * 4] = 1; uv[i * 4 + 1] = 1;
    // An identity placement is no placement: such a material's records are written exactly as without one. Nor is
    // anything folded for a material whose first textured slot is animated (materialPlacement).
    if (so !== null) {
      uvFold[i] = 1;
      for (let k = 0; k < 4; k++) uv[i * 4 + k] = so[k];
    }
    animatedOf[i] = p.animated;
    if (p.animated !== 0) placeAnimated(m, i, so, unseen, unseenIdentity);
    if (m.uvBaked !== undefined) {
      const key = Array.prototype.slice.call(m.uvBaked, 0, 5).join(',');
      let id = bakes.get(key);
      if (id === undefined) { id = bakes.size + 1; bakes.set(key, id); }
      uvBakeOf[i] = id;
    }
    if (secondaryOf) {
      const side = (REGION_SECONDARY_UV * n + i) * MATERIAL_FLOATS;
      data[side + M_SECONDARY_SLOTS] = secondaryOf[i];
      const sp = m.specular;
      const color = sp?.colorUv;
      const colorUv = color && p.unfolded && !(secondaryOf[i] & UV1_SPECULAR_COLOR) && m.uvScaleOffset
        ? composeUv([0, 0, 0, 0, 0, 0], color, [m.uvScaleOffset[0], 0, 0, m.uvScaleOffset[1], m.uvScaleOffset[2], m.uvScaleOffset[3]])
        : color;
      place(side + MS_COLOR_UV_LINEAR, side + MS_COLOR_UV_OFFSET, colorUv ?? p.specular ?? IDENTITY_UV);
    }
    if (specular) {
      // Every material has the block, so a specular pipeline reads defined numbers whatever material it is given;
      // one without the extension holds the extension's defaults, which draw as the plain dielectric.
      const sb = (REGION_SPECULAR * n + i) * MATERIAL_FLOATS, sp: MaterialSpecular = m.specular ?? {};
      const color = sp.colorFactor ?? [1, 1, 1], ior = m.ior ?? 1.5;
      const f0 = ior === 1.5 ? DIELECTRIC_F0 : ((ior - 1) / (ior + 1)) ** 2;
      for (let k = 0; k < 3; k++) data[sb + MS_FACTOR + k] = f0 * color[k];
      data[sb + MS_FACTOR + 3] = sp.factor ?? 1;
      place(sb + MS_UV_LINEAR, sb + MS_UV_OFFSET, featuresOf[i] & FEATURE_SPECULAR ? p.specular ?? IDENTITY_UV : IDENTITY_UV);
    }
    if (featuresOf[i] & FEATURE_GLASS) {
      const g = m.glass!, block = (REGION_GLASS * n + i) * MATERIAL_FLOATS;
      data[block + MG_FACTORS] = g.transmissionFactor;
      data[block + MG_FACTORS + 1] = g.thicknessFactor ?? 0;
      data[block + MG_FACTORS + 2] = 1 / (g.attenuationDistance ?? Infinity);
      data[block + MG_FACTORS + 3] = m.ior ?? 1.5;
      if (glassFallback) data[block + MG_ATTENUATION + 3] = alphaClass(m);
      if (featuresOf[i] & FEATURE_DISPERSION) data[block + MG_DISPERSION] = g.dispersion!;
      for (let k = 0; k < 3; k++) {
        data[block + MG_ATTENUATION + k] = g.attenuationColor?.[k] ?? 1;
        data[block + MG_SCALE + k] = g.thicknessScale?.[k] ?? 1;
      }
      const uv = (REGION_GLASS_PLACEMENT * n + i) * MATERIAL_FLOATS;
      place(uv + MG_TRANSMISSION_LINEAR, uv + MG_TRANSMISSION_OFFSET, p.transmission ?? IDENTITY_UV);
      place(uv + MG_THICKNESS_LINEAR, uv + MG_THICKNESS_OFFSET, p.thickness ?? IDENTITY_UV);
    }
    if (placed) {
      // A slot without a placement of its own keeps the identity, whatever the pipeline reads.
      const a = (REGION_PLACEMENT_A * n + i) * MATERIAL_FLOATS, b = (REGION_PLACEMENT_B * n + i) * MATERIAL_FLOATS;
      const normalUv = p.normal ?? IDENTITY_UV;
      place(a + MA_NORMAL_LINEAR, a + MA_NORMAL_OFFSET, normalUv);
      place(a + MA_ORM_LINEAR, a + MA_ORM_OFFSET, p.orm ?? IDENTITY_UV);
      place(b + MB_EMISSIVE_LINEAR, b + MB_EMISSIVE_OFFSET, p.emissive ?? IDENTITY_UV);
      // The vertex tangents belong to the stored uv0, before the scale this material folds into the record:
      // the frame is that of the whole map from the stored uv0 to the normal map's UV (placement · fold).
      const su = uv[i * 4], sv = uv[i * 4 + 1];
      // An animated normal map's frame is made as setTextureTransform makes it (animatedFrame), so a constant track
      // writes the floats the build wrote; every other material's as it always was.
      const linear = [normalUv[0] * su, normalUv[1] * sv, normalUv[2] * su, normalUv[3] * sv];
      if (p.animated & ANIM_NORMAL) animatedFrame(frame, linear);
      else tangentFrame(frame, linear);
      data[b + MB_NORMAL_FRAME] = frame[0]; data[b + MB_NORMAL_FRAME + 1] = frame[1];
      data[b + MB_NORMAL_HANDED] = frame[2];
    }
    if (featuresOf[i] & FEATURE_CLEARCOAT) {
      // The coat block (material-layout.ts MC_*): read by the coat variants only, so only a coated material writes one.
      const c = m.clearcoat!, cb = (REGION_CLEARCOAT * n + i) * MATERIAL_FLOATS;
      data[cb + MC_FACTORS] = c.factor ?? 0;
      data[cb + MC_FACTORS + 1] = c.roughnessFactor ?? 0;
      data[cb + MC_FACTORS + 2] = c.normalScale ?? 1;
      place(cb + MC_UV_LINEAR, cb + MC_UV_OFFSET, p.clearcoat ?? IDENTITY_UV);
    }
    if (base) {
      // Every material has the block when one has it; only an animated base colour's is read (FEATURE_BASE_UV).
      const c = (REGION_BASE_PLACEMENT * n + i) * MATERIAL_FLOATS;
      place(c + MP_BASE_LINEAR, c + MP_BASE_OFFSET, p.base ?? IDENTITY_UV);
    }
  }
  return {
    data, placed, specular, ...(clearcoat ? { clearcoat } : {}), base, featuresOf, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf, names: descs.map(m => m.name), animatedOf,
    unseen, unseenIdentity, hookOf, noCastOf, ...(secondaryOf ? { secondaryOf } : {}),
    ...(hookParams ? { hookParamsOf: descs.map((m, i) => hookOf[i] === 0 ? NO_PARAMS : hooks!.get(m.hook!)!.params) } : {}),
  };
}

/** What the material tables need of a registered hook (hooks.ts HookDef). */
export interface MaterialHook {
  readonly id: number;
  readonly castShadows: boolean;
  readonly vertex: boolean;
  /** It declares `fn light` (hooks.ts HookDef.light), which an unlit material has no light loops for. */
  readonly light?: boolean;
  readonly params: readonly HookParam[];
  readonly textures: readonly string[];
}

const NO_PARAMS: readonly HookParam[] = [];
const NO_HOOK_TEXTURES: readonly (number | null)[] = [];

/** Refuses a material's hookTextures that name no texture of its hook, or no texture of the scene. */
function checkHookTextures(m: MaterialDesc, i: number, def: MaterialHook, textureCount: number): void {
  const given = m.hookTextures;
  if (given === undefined) return;
  const where = `material ${i} (${m.name}): hookTextures`;
  if (given === null || typeof given !== 'object' || Array.isArray(given)) fail(`${where} must be an object of texture indices by name`);
  for (const [name, t] of Object.entries(given)) {
    if (!def.textures.includes(name)) fail(`${where}: '${name}' is not a texture of hook '${m.hook}' (${def.textures.join(', ') || 'it samples none'})`);
    if (!(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: ${name} is texture ${String(t)}, not one of the scene's ${textureCount}`);
  }
}

/** The texture of each of its hook's textures a material gives (MaterialDesc.hookTextures), in binding order; null for white. */
export function materialHookTextures(m: MaterialDesc, hooks: ReadonlyMap<string, MaterialHook> | null): readonly (number | null)[] {
  if (m.hook === undefined || hooks === null) return NO_HOOK_TEXTURES;
  const h = hooks.get(m.hook);
  if (h === undefined || h.textures.length === 0) return NO_HOOK_TEXTURES;
  return h.textures.map((name) => m.hookTextures?.[name] ?? null);
}

/** GROUP_HOOK for a material whose vertex hook declares parameters, else 0. */
export function materialHookGroup(m: MaterialDesc, hooks: ReadonlyMap<string, MaterialHook> | null): number {
  if (m.hook === undefined || hooks === null) return 0;
  const h = hooks.get(m.hook);
  return h === undefined ? 0 : hookGroupOf(h);
}

/**
 * Writes material i's hook parameters (MaterialDesc.hookParams) into its hook block at float `block`, refusing a name
 * its hook does not declare or a value that does not fit the parameter's type.
 */
function writeHookParams(m: MaterialDesc, i: number, def: MaterialHook, data: Float32Array, block: number): void {
  const values = m.hookParams;
  if (values === undefined) return;
  const where = `material ${i} (${m.name}): hookParams`;
  if (values === null || typeof values !== 'object' || Array.isArray(values)) fail(`${where} must be an object of parameter values by name`);
  for (const [name, v] of Object.entries(values)) {
    const p = def.params.find((q) => q.name === name);
    if (p === undefined) {
      fail(`${where}: '${name}' is not a parameter of hook '${m.hook}' (${def.params.map((q) => q.name).join(', ') || 'it declares none'})`);
    }
    const list: ArrayLike<number> = typeof v === 'number' ? [v] : v;
    if (list === null || typeof list !== 'object' || list.length !== p.width) {
      fail(`${where}: ${name} is a ${p.type}, which takes ${p.width === 1 ? 'a number' : `${p.width} numbers`}`);
    }
    for (let k = 0; k < p.width; k++) {
      if (typeof list[k] !== 'number' || !Number.isFinite(list[k])) fail(`${where}: ${name} has ${String(list[k])}, not a finite number`);
      data[block + p.offset + k] = list[k];
    }
  }
}

/** Each material's hook id, refused as the material set refuses them: for numbering a scene's variants before its set exists. */
export function materialHookIds(
  descs: readonly ResolvedMaterial[], hooks: ReadonlyMap<string, MaterialHook>, fog: FogSpace | null, glassFallback: boolean,
): Uint8Array {
  return Uint8Array.from(descs, (m, i) => hookId(m, i, materialFeatures(m, fog, glassFallback), hooks));
}

/** The id of material i's hook (0 for none); refuses a hook the scene has not registered, or one on a material that cannot take one yet. */
function hookId(m: MaterialDesc, i: number, features: number, hooks: ReadonlyMap<string, MaterialHook> | null): number {
  if (m.hook === undefined) return 0;
  const where = `material ${i} (${m.name})`;
  if (typeof m.hook !== 'string') fail(`${where}: hook must be the name of a hook the scene registers`);
  if (hooks === null) fail(`${where}: hook '${m.hook}': hooks are drawn on WebGPU only so far`);
  const def = hooks.get(m.hook);
  if (def === undefined) fail(`${where}: hook '${m.hook}' is not one of the scene's hooks (SceneOptions.hooks)`);
  if (features & FEATURE_ADDITIVE) fail(`${where}: hook '${m.hook}': an additive material cannot take a hook yet`);
  if (features & FEATURE_GLASS) fail(`${where}: hook '${m.hook}': a glass material cannot take a hook yet`);
  if (def.light === true && (features & UNLIT) !== 0) fail(`${where}: hook '${m.hook}' has a light function, and an unlit material draws its base colour without lights`);
  return def.id;
}

/**
 * The inverse of the map from the stored uv0 to uv0 as material i's records carry it, the fold after the packer's bake
 * (MaterialDesc.uvBaked), into unseen[6i …]; unseenIdentity[i] = 1 when there is neither. Fails, naming the material,
 * when that map collapses the UVs, as no transform could then be placed from them.
 */
function placeAnimated(m: MaterialDesc, i: number, fold: ArrayLike<number> | null, unseen: Float64Array, unseenIdentity: Uint8Array): void {
  const baked = m.uvBaked;
  const bakeIdentity = baked === undefined || (baked[0] === 1 && baked[1] === 0 && baked[2] === 0 && baked[3] === 1);
  if (fold === null && bakeIdentity) {
    unseenIdentity[i] = 1;
    unseen.set(IDENTITY_UV, i * 6);
    return;
  }
  // As placeMaterialUv (texture-transform.ts) computes it, so a slot's transform as given lands on the numbers the
  // pack reader gave the material's placement of it.
  const seen = fold === null ? [1, 0, 0, 1, 0, 0] : [fold[0], 0, 0, fold[1], fold[2], fold[3]];
  const map = bakeIdentity ? seen : composeUv([0, 0, 0, 0, 0, 0], seen, [baked[0], baked[1], baked[2], baked[3], 0, 0]);
  const inverse = invertUv([0, 0, 0, 0, 0, 0], map);
  if (inverse === null) fail(`material ${i} (${m.name}): animatedUv: its uvScaleOffset${bakeIdentity ? '' : ' and its baked UV transform'} collapse the UVs, so no transform can be placed from them`);
  unseen.set(inverse, i * 6);
}

/**
 * uv-affine.ts tangentFrame with its length from Math.sqrt: Math.hypot allocates a number on every call from optimised
 * code (measured on Node 26: 16 bytes a call), and setTextureTransform must not. The same frame within a rounding.
 */
function animatedFrame(out: { [i: number]: number }, m: ArrayLike<number>): void {
  const sign = m[0] * m[3] - m[1] * m[2] < 0 ? -1 : 1;
  const x = sign * m[3], y = sign * m[2];
  const l = Math.sqrt(x * x + y * y);
  out[0] = l > 0 ? x / l : 1;
  out[1] = l > 0 ? y / l : 0;
  out[2] = l > 0 ? sign : 1;
}

// Scratch of setTextureTransform: the call's numbers, the slot's transform, its placement, and the normal map's frame.
const animIn = new Float64Array(5);
const animT = new Float64Array(6), animR = new Float64Array(6), animLinear = new Float64Array(4), animFrame = new Float64Array(3);
/** Below this a placement's distance from the identity is rounding: placeMaterialUv's IDENTITY_EPS. */
const ANIM_IDENTITY_EPS = 1e-7;

/**
 * Scene.setTextureTransform: the texture transform of `slot` of `material` becomes T(offset) · R(rotation) · S(scale)
 * (KHR_texture_transform's matrix, texture-transform.ts affineOfTransform) from the mesh's UVs as stored. Its placement
 * relative to what the records carry (the transform after the inverse of the fold and the bake, MaterialSet.unseen)
 * is written into the slot's block of `data`, for a normal map with its tangent frame, and the blocks that changed
 * widen the dirty range; an unchanged value marks nothing. Throws an EngineError for a material out of range, an
 * unknown slot, a slot the material does not list in animatedUv, or a non-finite number. Allocation-free.
 */
export function setTextureTransform(
  set: MaterialSet, material: number, slot: TextureSlot, offsetU: number, offsetV: number, rotation: number, scaleU: number, scaleV: number,
): void {
  // The numbers go to the work through an array: this function is small enough to be inlined into its callers, and a
  // double passed to a call that is not inlined is boxed (allocated) by V8.
  const a = animIn;
  a[0] = offsetU; a[1] = offsetV; a[2] = rotation; a[3] = scaleU; a[4] = scaleV;
  placeTextureTransform(set, material, slot);
}

/** setTextureTransform's work, on the numbers in animIn. */
function placeTextureTransform(set: MaterialSet, material: number, slot: TextureSlot): void {
  const a = animIn, offsetU = a[0], offsetV = a[1], rotation = a[2], scaleU = a[3], scaleV = a[4];
  const n = set.count;
  if (!(Number.isInteger(material) && material >= 0 && material < n)) fail(`setTextureTransform: material ${material} out of range (the scene has ${n})`);
  const bit = textureSlotBit(slot);
  if (bit === 0) fail(`setTextureTransform: unknown slot ${String(slot)} (baseColor, normal, orm, emissive, specular, transmission or thickness)`);
  if ((set.animatedOf[material] & bit) === 0) {
    fail(`setTextureTransform: material ${material} (${set.names[material]}) does not list ${slot} in animatedUv, so its variant does not place it`);
  }
  if (!(Number.isFinite(offsetU) && Number.isFinite(offsetV) && Number.isFinite(rotation) && Number.isFinite(scaleU) && Number.isFinite(scaleV))) {
    fail(`setTextureTransform: (${offsetU}, ${offsetV}, ${rotation}, ${scaleU}, ${scaleV}) is not finite`);
  }
  // T · R · S, as affineOfTransform: no rotation keeps the zeros exact.
  const t = animT;
  if (rotation === 0) {
    t[0] = scaleU; t[1] = 0; t[2] = 0; t[3] = scaleV;
  } else {
    const c = Math.cos(rotation), s = Math.sin(rotation);
    t[0] = scaleU * c; t[1] = scaleV * s; t[2] = -scaleU * s; t[3] = scaleV * c;
  }
  t[4] = offsetU; t[5] = offsetV;
  let r = t;
  if (set.unseenIdentity[material] === 0) {
    // placement = T ∘ unseen, as placeMaterialUv composes it; rounding next to the identity is the identity, as there.
    const u = set.unseen, k = material * 6;
    r = animR;
    r[0] = t[0] * u[k] + t[1] * u[k + 2]; r[1] = t[0] * u[k + 1] + t[1] * u[k + 3];
    r[2] = t[2] * u[k] + t[3] * u[k + 2]; r[3] = t[2] * u[k + 1] + t[3] * u[k + 3];
    r[4] = t[0] * u[k + 4] + t[1] * u[k + 5] + t[4]; r[5] = t[2] * u[k + 4] + t[3] * u[k + 5] + t[5];
    if (isIdentityUv(r, ANIM_IDENTITY_EPS)) { r[0] = 1; r[1] = 0; r[2] = 0; r[3] = 1; r[4] = 0; r[5] = 0; }
  }
  // Block k·N + material of region k starts at float k·stride + own (no closure: this is called every frame).
  const data = set.data, stride = n * MATERIAL_FLOATS, own = material * MATERIAL_FLOATS;
  const secondary = set.secondaryOf?.[material] ?? 0;
  const primary = r;
  if (secondary & bit) r = t;
  switch (bit) {
    case ANIM_BASE: {
      const b = REGION_BASE_PLACEMENT * stride + own;
      if (writePlacement(data, b + MP_BASE_LINEAR, b + MP_BASE_OFFSET, r)) markParams(set, b);
      break;
    }
    case ANIM_NORMAL: {
      const a = REGION_PLACEMENT_A * stride + own, b = REGION_PLACEMENT_B * stride + own;
      if (writePlacement(data, a + MA_NORMAL_LINEAR, a + MA_NORMAL_OFFSET, r)) markParams(set, a);
      // The frame of the whole map from the stored uv0 (placement · fold), as buildMaterialTables makes it.
      const su = set.uv[material * 4], sv = set.uv[material * 4 + 1], l = animLinear, f = animFrame;
      l[0] = r[0] * su; l[1] = r[1] * sv; l[2] = r[2] * su; l[3] = r[3] * sv;
      animatedFrame(f, l);
      if (writeFloats(data, b + MB_NORMAL_FRAME, f, 0, 2) | writeFloats(data, b + MB_NORMAL_HANDED, f, 2, 1)) markParams(set, b);
      break;
    }
    case ANIM_ORM: {
      const a = REGION_PLACEMENT_A * stride + own;
      if (writePlacement(data, a + MA_ORM_LINEAR, a + MA_ORM_OFFSET, r)) markParams(set, a);
      break;
    }
    case ANIM_EMISSIVE: {
      const b = REGION_PLACEMENT_B * stride + own;
      if (writePlacement(data, b + MB_EMISSIVE_LINEAR, b + MB_EMISSIVE_OFFSET, r)) markParams(set, b);
      break;
    }
    case ANIM_TRANSMISSION:
    case ANIM_THICKNESS: {
      const b = REGION_GLASS_PLACEMENT * stride + own, transmission = bit === ANIM_TRANSMISSION;
      const linear = transmission ? MG_TRANSMISSION_LINEAR : MG_THICKNESS_LINEAR;
      const offset = transmission ? MG_TRANSMISSION_OFFSET : MG_THICKNESS_OFFSET;
      if (writePlacement(data, b + linear, b + offset, r)) markParams(set, b);
      break;
    }
    default: {
      const b = REGION_SPECULAR * stride + own;
      if (writePlacement(data, b + MS_UV_LINEAR, b + MS_UV_OFFSET, r)) markParams(set, b);
      if (set.secondaryOf) {
        const side = REGION_SECONDARY_UV * stride + own;
        if (writePlacement(data, side + MS_COLOR_UV_LINEAR, side + MS_COLOR_UV_OFFSET, secondary & UV1_SPECULAR_COLOR ? t : primary)) markParams(set, side);
      }
    }
  }
}

/**
 * data[at …] = src[from …], `count` numbers as float32; 1 when that changed a float. Numbers go through arrays, never as
 * arguments: a double passed to a call that is not inlined is boxed.
 */
function writeFloats(data: Float32Array, at: number, src: Float64Array, from: number, count: number): number {
  let changed = 0;
  for (let k = 0; k < count; k++) {
    const v = Math.fround(src[from + k]);
    if (data[at + k] !== v) { data[at + k] = v; changed = 1; }
  }
  return changed;
}

/** A 2×3 placement into its linear part (4 floats) and offset (2); true when that changed a float. */
function writePlacement(data: Float32Array, linear: number, offset: number, r: Float64Array): boolean {
  return (writeFloats(data, linear, r, 0, 4) | writeFloats(data, offset, r, 4, 2)) !== 0;
}

/** setHookParam's numbers (as animIn: no boxed doubles across a call). */
const hookIn = new Float64Array(4);

/**
 * Scene.setHookParam: writes parameter `name` of material `material`'s hook into its hook block (region 8) and widens
 * the dirty range when a float changed; the frame's upload point writes it. Throws on a material out of range, a name
 * its hook does not declare or a non-finite value among the parameter's floats. Allocation-free.
 */
export function setHookParam(set: MaterialSet, material: number, name: string, x: number, y?: number, z?: number, w?: number): void {
  const a = hookIn;
  a[0] = x; a[1] = y ?? Number.NaN; a[2] = z ?? Number.NaN; a[3] = w ?? Number.NaN;
  writeHookParam(set, material, name);
}

/** setHookParam's work, on the numbers in hookIn. */
function writeHookParam(set: MaterialSet, material: number, name: string): void {
  const n = set.count, a = hookIn;
  if (!(Number.isInteger(material) && material >= 0 && material < n)) fail(`setHookParam: material ${material} out of range (the scene has ${n})`);
  const params = set.hookParamsOf?.[material];
  let p: HookParam | undefined;
  if (params !== undefined) for (let k = 0; k < params.length; k++) if (params[k].name === name) { p = params[k]; break; }
  if (p === undefined) fail(`setHookParam: material ${material} (${set.names[material]}) has no hook parameter ${String(name)}`);
  for (let k = 0; k < p.width; k++) {
    if (!Number.isFinite(a[k])) fail(`setHookParam: ${name} of material ${material} (${set.names[material]}) is a ${p.type}: ${p.width} finite numbers`);
  }
  const block = (REGION_HOOK * n + material) * MATERIAL_FLOATS, data = set.data;
  let changed = false;
  for (let k = 0; k < p.width; k++) {
    const v = Math.fround(a[k]);
    if (data[block + p.offset + k] !== v) { data[block + p.offset + k] = v; changed = true; }
  }
  if (changed) markParams(set, block);
}

/** Widens the dirty range of `set.data` to the block starting at float `block`. */
function markParams(set: MaterialSet, block: number): void {
  const end = block + MATERIAL_FLOATS;
  if (set.dirtyEnd <= set.dirtyFirst) { set.dirtyFirst = block; set.dirtyEnd = end; return; }
  if (block < set.dirtyFirst) set.dirtyFirst = block;
  if (end > set.dirtyEnd) set.dirtyEnd = end;
}

/**
 * The frame's upload point for material parameters: writes the dirty range of the scene's copy (setTextureTransform)
 * to `params` as one range and empties it; returns the bytes written (0 when nothing changed). Allocation-free.
 */
export function uploadMaterialParams(device: GPUDevice, set: MaterialSet<GPUBuffer>): number {
  if (set.dirtyEnd <= set.dirtyFirst) return 0;
  const first = set.dirtyFirst * 4, bytes = (set.dirtyEnd - set.dirtyFirst) * 4;
  device.queue.writeBuffer(set.params, first, set.data.buffer, set.data.byteOffset + first, bytes);
  set.dirtyFirst = 0; set.dirtyEnd = 0;
  return bytes;
}

/**
 * A material may be drawn on geometry packed for another one (a spawn or static `materials` override)
 * only when its textures expect the UVs that geometry has: the packer wrote a transform that rotates or
 * mirrors, or TEXCOORD_1, into the UVs of the parts of the material that asked for it. Untextured
 * materials fit anywhere. Fails at load, naming both.
 */
export function checkMaterialOverride(
  t: Pick<MaterialTables, 'uvBakeOf' | 'featuresOf' | 'names' | 'secondaryOf'>, own: number, material: number, where: string, geometry = 0,
): void {
  if (overrideFits(t, own, material, geometry)) return;
  if (t.secondaryOf?.[material] && !(geometry & FEATURE_SECONDARY_UV)) {
    fail(`${where}: material ${material} (${t.names[material]}) needs the mesh's secondary UV stream`);
  }
  if (((t.featuresOf[material] ^ t.featuresOf[own]) & FEATURE_IMPOSTOR) !== 0) {
    fail(`${where}: material ${material} (${t.names[material]}) cannot replace material ${own} (${t.names[own]}): an impostor material draws only on an impostor quad, which draws only with one`);
  }
  fail(
    `${where}: material ${material} (${t.names[material]}) cannot replace material ${own} (${t.names[own]}): `
    + `${t.uvBakeOf[material] ? 'its texture transform was written into the UVs of its own geometry when packing' : 'the geometry was packed with the texture transform of its own material in its UVs'}, `
    + 'so its textures would be misplaced here',
  );
}

/** checkMaterialOverride's rule without its message, for a caller that may not allocate one (Scene.setMaterial). */
export function overrideFits(t: Pick<MaterialTables, 'uvBakeOf' | 'featuresOf' | 'secondaryOf'>, own: number, material: number, geometry = 0): boolean {
  if (t.secondaryOf?.[material] && !(geometry & FEATURE_SECONDARY_UV)) return false;
  // An impostor material draws on an impostor quad, and an impostor quad with one: only one replaces the other.
  if (((t.featuresOf[material] ^ t.featuresOf[own]) & FEATURE_IMPOSTOR) !== 0) return false;
  const textured = (t.featuresOf[material] & TEX_ALL) !== 0 || featureSpecular(t.featuresOf[material]) > SPECULAR_FACTORS
    || (t.featuresOf[material] & (FEATURE_TRANSMISSION_MAP | FEATURE_THICKNESS_MAP)) !== 0;
  return material === own || !textured || t.uvBakeOf[material] === t.uvBakeOf[own];
}

/**
 * Uploads the parameter blocks and creates the group-1 bind groups. `featureLayout` gives the group-1 layout of a
 * set of group features (GROUP_*; forward-pipelines.ts materialLayoutFor), the plain one being `layout`; it is asked
 * only for the sets the scene's materials have, so other scenes never create those layouts. `fog`: the scene was built
 * with fog (buildMaterialTables).
 */
/**
 * The keys of material i's texture set (MaterialSet.bindGroupOf numbers the distinct full keys in material order, on
 * either backend): [the plain key, which the shadow pass's group shares, and the full key].
 */
export function materialGroupKeys(
  m: ResolvedMaterial, i: number, tables: Pick<MaterialTables, 'featuresOf' | 'alphaOf' | 'doubleSidedOf'>, sampler: SamplerState,
  hookGroup = 0, hookTextures: readonly (number | null)[] = NO_HOOK_TEXTURES,
): [string, string] {
  const { featuresOf, alphaOf, doubleSidedOf } = tables;
  // The placement bits are part of the key: the dynamic sort key takes the pipeline's texture set from the bind group.
  // The sampler state is too: one sampler serves the material's textures, here and in the shadow pass's alpha test.
  // And GROUP_HOOK (materialHookGroup), which gives the group, the shadow pass's included, a layout of its own.
  const key = `${m.baseColorTexture ?? -1}|${m.normalTexture ?? -1}|${m.ormTexture ?? -1}|${m.emissiveTexture ?? -1}|${samplerKey(sampler)}|${(featuresOf[i] & FEATURE_TEXTURES) >> UVX_SHIFT}${hookGroup !== 0 ? `|hook${hookGroup}` : ''}${hookTextures.length > 0 ? `|ht${hookTextures.join(':')}` : ''}`;
  // So is the specular state, which also decides the pipeline, and with it the specular textures: the key holds
  // the material's half of the feature word, the texture bits through the textures themselves.
  const word = featuresOf[i], spec = featureSpecular(word), sp = m.specular ?? {};
  const glass = word & FEATURE_GLASS ? m.glass! : null;
  const transmission = word & FEATURE_TRANSMISSION_MAP ? glass?.transmissionTexture : undefined;
  const thickness = word & FEATURE_THICKNESS_MAP ? glass?.thicknessTexture : undefined;
  // The glass sort code replaces the base variant, so its group also distinguishes sidedness and alpha.
  const dispersionKey = word & FEATURE_DISPERSION ? '|dispersion' : '';
  const glassKey = glass === null ? '' : `|g${alphaOf[i]}:${doubleSidedOf[i]}|${transmission ?? -1}|${thickness ?? -1}`;
  // And the fog bit, which picks the fog module: in a scene with fog, a material that opts out on the same textures
  // as one that does not draws with its own group and pipeline. Only a word with the bit adds to the key, so a scene
  // without fog keys its groups as before. The shadow pass ignores fog: the plain group is shared through `key`.
  const fogKey = featuresOf[i] & FEATURE_FOG ? '|fog' : '';
  // The additive bit likewise (it picks the additive module and entry point): an additive and a blended material on
  // the same textures draw with groups of their own, and content without additive materials keys its groups as before.
  const addKey = featuresOf[i] & FEATURE_ADDITIVE ? '|add' : '';
  // And the animated base placement bit (it picks the base placement text), likewise only when set.
  const baseKey = featuresOf[i] & FEATURE_BASE_UV ? '|buv' : '';
  // And the coat: its bits (which textures its variant samples) and the textures, only on a coated material's word.
  const cc = word & FEATURE_CLEARCOAT ? m.clearcoat! : null;
  const coatKey = cc === null ? '' : `|c${(word & FEATURE_CLEARCOAT_ALL) >> 17}|${cc.texture ?? -1}|${cc.roughnessTexture ?? -1}|${cc.normalTexture ?? -1}`;
  // And the impostor bit (it picks the impostor text): a plain material on an impostor's textures draws with its own group.
  const impostorKey = word & FEATURE_IMPOSTOR ? '|imp' : '';
  // And the hook: the sort key holds no feature index, so a hooked material whose group would match a plain one's (a
  // hook without textures or vertex parameters) needs a group of its own, or both draw in one run with one pipeline.
  const hookKey = m.hook !== undefined ? `|h:${m.hook}` : '';
  const fullKey = (spec === 0 ? key : `${key}|s${spec}|${sp.texture ?? -1}|${sp.colorTexture ?? -1}`) + fogKey + addKey + baseKey + glassKey + dispersionKey + coatKey + impostorKey + hookKey;
  return [key, fullKey];
}

/** What makes a material's bind groups (createMaterialSet, and a scene edit's materials). */
export interface MaterialGroupContext {
  readonly device: GPUDevice;
  readonly layout: GPUBindGroupLayout;
  readonly defaults: MaterialDefaults;
  readonly params: GPUBuffer;
  readonly featureLayout?: (groupFeatures: number) => GPUBindGroupLayout;
  /** By texture index; a missing one is not referred to. */
  readonly textures: readonly (GPUTexture | undefined)[];
  readonly textureDescs: readonly (Pick<ResolvedTexture, 'name' | 'usage' | 'target'> | undefined)[];
}

/**
 * The bind group of material `i`, the first of its full key, to be group `groupIndex` of the set, and the
 * plain-layout group the shadow pass binds for it:
 * the same group, or for a KHR_materials_specular material one made for its plain key unless `plain` has it (made
 * groups are added to `plain`).
 */
export function makeMaterialGroup(
  ctx: MaterialGroupContext, m: ResolvedMaterial, i: number, word: number, key: string, plain: Map<string, GPUBindGroup>, groupIndex: number,
  hookGroup = 0, hookTextures: readonly (number | null)[] = NO_HOOK_TEXTURES,
): { readonly group: GPUBindGroup; readonly plain: GPUBindGroup } {
  const { device, layout, defaults, params, featureLayout, textures, textureDescs } = ctx;
  const sampler = materialSamplerState(m);
  const spec = featureSpecular(word), sp = m.specular ?? {};
  const glass = word & FEATURE_GLASS ? m.glass! : null;
  const transmission = word & FEATURE_TRANSMISSION_MAP ? glass?.transmissionTexture : undefined;
  const thickness = word & FEATURE_THICKNESS_MAP ? glass?.thicknessTexture : undefined;
  // A texture fits a slot when its GPU format does: base colour, emissive and specular share
  // rgba8unorm-srgb (one image may feed all), normal and ORM have their own formats.
  const pick = (index: number | undefined, usage: TextureDesc['usage'], fallback: GPUTexture): GPUTexture => {
    if (index === undefined || index === null) return fallback;
    const t = textures[index] ?? fail(`material ${i} (${m.name}): texture ${index} is not in the scene`);
    // A view target (TextureDesc.target) holds the scene colour's float format: a colour slot samples it as linear.
    const target = textureDescs[index]?.target !== undefined && (usage === 'baseColor' || usage === 'emissive');
    if (!target && sampledFormat(t.format) !== fallback.format) {
      fail(`texture ${textureDescs[index]?.name} (${textureDescs[index]?.usage}, ${t.format}) cannot be used as ${usage} (${fallback.format})`);
    }
    return t;
  };
  const label = `material set ${groupIndex}`;
  const entries: GPUBindGroupEntry[] = [
    { binding: 0, resource: { buffer: params } },
    { binding: 1, resource: materialSampler(device, defaults, sampler) },
    { binding: 2, resource: pick(m.baseColorTexture, 'baseColor', defaults.white).createView() },
    { binding: 3, resource: pick(m.normalTexture, 'normal', defaults.flatNormal).createView() },
    { binding: 4, resource: pick(m.ormTexture, 'orm', defaults.whiteLinear).createView() },
    { binding: 5, resource: pick(m.emissiveTexture, 'emissive', defaults.white).createView() },
  ];
  // The hook's textures (hooks.ts HOOK_TEXTURE_BINDING…), any float texture of the scene, white where the material gives
  // none, and the material's sampler again for them.
  if (hookTextures.length > 0) {
    for (let k = 0; k < hookTextures.length; k++) {
      const t = hookTextures[k];
      entries.push({ binding: 10 + k, resource: (t === null ? defaults.white : textures[t] ?? fail(`material ${i} (${m.name}): texture ${t} is not in the scene`)).createView() });
    }
    entries.push({ binding: 18, resource: materialSampler(device, defaults, sampler) });
  }
  // A material with group-1 textures beyond the engine's (specular, glass, the coat) has a group of its own and binds
  // the plain one in the shadow pass.
  const coat = word & FEATURE_CLEARCOAT ? m.clearcoat! : null;
  const extra = spec !== 0 || coat !== null;
  let plainGroup = plain.get(key);
  if (!extra || plainGroup === undefined) {
    // A vertex hook with parameters reads them through a layout of its own (materialHookGroup).
    if (hookGroup !== 0 && !featureLayout) fail(`material ${i} (${m.name}): a vertex hook with parameters needs the extended material layout`);
    const plainLayout = hookGroup === 0 ? layout : featureLayout!(hookGroup);
    plainGroup = device.createBindGroup({ label: `${label}${extra ? '.shadow' : ''}`, layout: plainLayout, entries });
    plain.set(key, plainGroup);
  }
  if (!extra) return { group: plainGroup, plain: plainGroup };
  if (!featureLayout) fail(`material ${i} (${m.name}): KHR_materials_specular, glass or a clear coat needs the extended material layout`);
  const group = device.createBindGroup({
    label,
    layout: featureLayout(groupFeatures(word) | hookGroup),
    entries: [
      ...entries,
      ...(spec === 0 ? [] : [
        { binding: 6, resource: pick(sp.texture, 'specular', defaults.white).createView() },
        { binding: 7, resource: pick(sp.colorTexture, 'specular', defaults.white).createView() },
      ]),
      ...(coat === null ? [] : [
        { binding: 19, resource: pick(coat.texture, 'orm', defaults.whiteLinear).createView() },
        { binding: 20, resource: pick(coat.roughnessTexture, 'orm', defaults.whiteLinear).createView() },
        { binding: 21, resource: pick(coat.normalTexture, 'normal', defaults.flatNormal).createView() },
      ]),
      ...(glass === null ? [] : [
        { binding: 8, resource: pick(transmission, 'transmission', defaults.whiteLinear).createView() },
        { binding: 9, resource: pick(thickness, 'thickness', defaults.whiteLinear).createView() },
      ]),
    ],
  });
  return { group, plain: plainGroup };
}

/**
 * Copies material i of `tables` (built for `n` materials) into slot i of `set`, for each i of `indices`: its parameter
 * blocks, at the set's stride (zero in the regions the set has past the tables'), and its per-material entries; the
 * blocks are marked for upload. This is how a scene edit adds materials within the set's capacity (RFC 22). Their bind
 * group indices are the caller's to set.
 */
export function writeMaterialSlots<P, G>(set: MaterialSet<P, G>, tables: MaterialTables, n: number, indices: readonly number[]): void {
  const regions = n === 0 ? 1 : tables.data.length / (MATERIAL_FLOATS * n), N = set.count, setRegions = set.data.length / (MATERIAL_FLOATS * N);
  if (!(regions <= setRegions)) fail(`material set: ${regions} parameter regions do not fit the set's ${setRegions}`);
  let lo = Infinity, hi = -Infinity;
  const names = set.names as string[];
  for (const i of indices) {
    if (!(i >= 0 && i < N && i < n)) fail(`material set: slot ${i} is outside the set (${N}) or the tables (${n})`);
    for (let k = 0; k < setRegions; k++) {
      const from = (k * n + i) * MATERIAL_FLOATS, to = (k * N + i) * MATERIAL_FLOATS;
      // A region past the tables' (no material of theirs uses it) is zero, as a build leaves it for a material that does not.
      if (k < regions) set.data.set(tables.data.subarray(from, from + MATERIAL_FLOATS), to);
      else set.data.fill(0, to, to + MATERIAL_FLOATS);
      lo = Math.min(lo, to);
      hi = Math.max(hi, to + MATERIAL_FLOATS);
    }
    set.featuresOf[i] = tables.featuresOf[i];
    set.alphaOf[i] = tables.alphaOf[i];
    set.doubleSidedOf[i] = tables.doubleSidedOf[i];
    set.uvFold[i] = tables.uvFold[i];
    set.uv.set(tables.uv.subarray(i * 4, i * 4 + 4), i * 4);
    set.uvBakeOf[i] = tables.uvBakeOf[i];
    names[i] = tables.names[i];
    set.animatedOf[i] = tables.animatedOf[i];
    set.unseen.set(tables.unseen.subarray(i * 6, i * 6 + 6), i * 6);
    set.unseenIdentity[i] = tables.unseenIdentity[i];
    if (set.hookOf) set.hookOf[i] = tables.hookOf[i];
    if (set.noCastOf) set.noCastOf[i] = tables.noCastOf[i];
    if (set.secondaryOf && tables.secondaryOf) set.secondaryOf[i] = tables.secondaryOf[i];
  }
  if (lo < hi) {
    set.dirtyFirst = set.dirtyEnd > set.dirtyFirst ? Math.min(set.dirtyFirst, lo) : lo;
    set.dirtyEnd = Math.max(set.dirtyEnd, hi);
  }
}

/**
 * `tables` (of `n` materials) with room for `capacity`: every per-material array that long, its slots past `n` zero
 * (no hook, casting, opaque) or empty names, and the parameter regions at stride `capacity` instead of `n` (block k of
 * material i at k · capacity + i). With `capacity` equal to `n`, `tables` itself.
 */
export function withCapacity(tables: MaterialTables, n: number, capacity: number): MaterialTables {
  if (capacity === n) return tables;
  if (!(Number.isInteger(capacity) && capacity > n)) fail(`material set: capacity ${capacity} is below the ${n} materials`);
  const grown = <T extends Uint8Array | Uint16Array | Uint32Array | Float32Array | Float64Array>(a: T, per: number): T => {
    const b = new (a.constructor as new (length: number) => T)(capacity * per);
    b.set(a);
    return b;
  };
  const regions = n === 0 ? 1 : tables.data.length / (MATERIAL_FLOATS * n);
  const data = new Float32Array(MATERIAL_FLOATS * regions * capacity);
  for (let k = 0; k < regions; k++) {
    data.set(tables.data.subarray(k * n * MATERIAL_FLOATS, (k + 1) * n * MATERIAL_FLOATS), k * capacity * MATERIAL_FLOATS);
  }
  return {
    ...tables, data,
    featuresOf: grown(tables.featuresOf, 1), alphaOf: grown(tables.alphaOf, 1), doubleSidedOf: grown(tables.doubleSidedOf, 1),
    uvFold: grown(tables.uvFold, 1), uv: grown(tables.uv, 4), uvBakeOf: grown(tables.uvBakeOf, 1),
    names: [...tables.names, ...new Array<string>(capacity - n).fill('')], animatedOf: grown(tables.animatedOf, 1),
    ...(tables.secondaryOf ? { secondaryOf: grown(tables.secondaryOf, 1) } : {}),
    hookOf: grown(tables.hookOf, 1), noCastOf: grown(tables.noCastOf, 1), unseen: grown(tables.unseen, 6),
    unseenIdentity: grown(tables.unseenIdentity, 1),
    ...(tables.hookParamsOf ? { hookParamsOf: [...tables.hookParamsOf, ...new Array<readonly HookParam[]>(capacity - n).fill(NO_PARAMS)] } : {}),
  };
}

/**
 * The GPU half of the materials: the parameter buffer and the bind groups. `capacity` (default the number of
 * materials) sizes the per-material tables and the parameter regions, so that a scene edit can add materials up to it
 * without moving a block (RFC 22); MaterialSet.count is the capacity, which the frame uniform carries as the stride.
 */
export function createMaterialSet(
  device: GPUDevice, mem: GpuMemory, layout: GPUBindGroupLayout, defaults: MaterialDefaults,
  descs: readonly ResolvedMaterial[], textureDescs: readonly Pick<ResolvedTexture, 'name' | 'usage' | 'target'>[], textures: readonly GPUTexture[],
  featureLayout?: (groupFeatures: number) => GPUBindGroupLayout, fog: FogSpace | null = null, glassFallback = false, needsSecondary = false,
  hooks: ReadonlyMap<string, MaterialHook> | null = null, capacity = descs.length,
): MaterialSet<GPUBuffer, GPUBindGroup> {
  const n = descs.length;
  const tables = withCapacity(buildResolvedMaterialTables(descs, textures.length, fog, glassFallback, needsSecondary, hooks), n, capacity);
  const { data, featuresOf, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf, names, animatedOf, unseen, unseenIdentity } = tables;
  const bindGroupOf = new Uint16Array(capacity);
  const keys = new Map<string, number>();
  const bindGroups: GPUBindGroup[] = [];
  // Plain-layout groups by their key, for the shadow pass of specular materials (MaterialSet.shadowBindGroups).
  const plain = new Map<string, GPUBindGroup>();
  const shadowBindGroups: GPUBindGroup[] = tables.specular || tables.clearcoat === true ? [] : bindGroups;
  const params = createBufferWithData(device, mem, 'material params', data, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const ctx: MaterialGroupContext = { device, layout, defaults, params, featureLayout, textures, textureDescs };
  for (let i = 0; i < n; i++) {
    const m = descs[i];
    const hookGroup = materialHookGroup(m, hooks), hookTextures = materialHookTextures(m, hooks);
    const [key, fullKey] = materialGroupKeys(m, i, tables, materialSamplerState(m), hookGroup, hookTextures);
    let g = keys.get(fullKey);
    if (g === undefined) {
      g = bindGroups.length;
      keys.set(fullKey, g);
      const made = makeMaterialGroup(ctx, m, i, featuresOf[i], key, plain, g, hookGroup, hookTextures);
      bindGroups.push(made.group);
      if (shadowBindGroups !== bindGroups) shadowBindGroups.push(made.plain);
    }
    bindGroupOf[i] = g;
  }
  device.queue.writeBuffer(params, 0, data);
  return {
    params, count: capacity, bindGroups, shadowBindGroups, keys, plainGroups: plain, featuresOf, bindGroupOf, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf, names,
    data, dirtyFirst: 0, dirtyEnd: 0, animatedOf, unseen, unseenIdentity, hookOf: tables.hookOf, noCastOf: tables.noCastOf,
    ...(tables.hookParamsOf ? { hookParamsOf: tables.hookParamsOf } : {}),
    ...(tables.secondaryOf ? { secondaryOf: tables.secondaryOf } : {}),
  };
}

/** The least room for materials an editable scene's material set has (SceneEdits; RFC 22). */
export const EDITABLE_MATERIALS = 64;
